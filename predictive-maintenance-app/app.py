"""FastAPI server for the AI4I 2020 Predictive Maintenance dashboard.

Modes
  * Manual      POST /api/predict
  * Batch file  POST /api/predict-batch   (raw CSV text in the request body)
  * Live        WS   /ws/live             (built-in simulator) and
                POST /api/live/ingest     (real devices push readings; broadcast to dashboards)
"""
import asyncio
import io
import json
import logging
import math
import random
import re
import time
import warnings
from pathlib import Path
from typing import List, Literal, Optional

import joblib
import numpy as np
import pandas as pd
from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from train_model import FEATURE_ORDER, MODEL_PATH, train_and_save

logger = logging.getLogger("predictive-maintenance")
logging.basicConfig(level=logging.INFO)

BASE_DIR = Path(__file__).resolve().parent
TYPE_ENCODING = {"H": 0, "L": 1, "M": 2}  # identical to sklearn LabelEncoder on ['H', 'L', 'M']
OVERSTRAIN_LIMIT = {"L": 11000.0, "M": 12000.0, "H": 13000.0}  # AI4I 2020 documented OSF thresholds

SENSOR_COLS = [
    "Air temperature [K]",
    "Process temperature [K]",
    "Rotational speed [rpm]",
    "Torque [Nm]",
    "Tool wear [min]",
]
FLAG_COLS = ["TWF", "HDF", "PWF", "OSF", "RNF"]
ALERT_TITLES = {
    "HDF": "Heat dissipation risk",
    "PWF": "Power out of range",
    "OSF": "Overstrain threshold exceeded",
    "TWF": "Tool near end of life",
}

MAX_BATCH_BYTES = 8 * 1024 * 1024
MAX_BATCH_ROWS = 20000


def load_model():
    """Load model.pkl; if it is missing or unreadable, train it from ai4i2020.csv."""
    if MODEL_PATH.exists():
        try:
            with warnings.catch_warnings():
                warnings.simplefilter("error")  # a version-mismatch warning means the pickle may be unsafe
                clf = joblib.load(MODEL_PATH)
            if list(getattr(clf, "feature_names_in_", [])) == FEATURE_ORDER:
                logger.info("Loaded model from %s", MODEL_PATH)
                return clf
            logger.warning("model.pkl features do not match expected order; retraining.")
        except Exception as exc:  # noqa: BLE001
            logger.warning("Could not load model.pkl (%s); retraining.", exc)
    else:
        logger.info("model.pkl not found; training from ai4i2020.csv")
    return train_and_save(verbose=False)


model = load_model()
FAIL_IDX = list(model.classes_).index(1) if 1 in list(model.classes_) else None

app = FastAPI(title="Predictive Maintenance API", version="2.0.0")
app.mount("/static", StaticFiles(directory=BASE_DIR / "static"), name="static")


# --------------------------------------------------------------------------- #
# Schemas
# --------------------------------------------------------------------------- #
class SensorFields(BaseModel):
    type: Literal["L", "M", "H"] = Field(..., description="Machine quality variant")
    air_temperature: float = Field(..., ge=270, le=330, description="Air temperature [K]")
    process_temperature: float = Field(..., ge=270, le=340, description="Process temperature [K]")
    rotational_speed: int = Field(..., ge=100, le=5000, description="Rotational speed [rpm]")
    torque: float = Field(..., ge=0, le=150, description="Torque [Nm]")
    tool_wear: int = Field(..., ge=0, le=500, description="Tool wear [min]")


class Telemetry(SensorFields):
    twf: Literal[0, 1] = 0
    hdf: Literal[0, 1] = 0
    pwf: Literal[0, 1] = 0
    osf: Literal[0, 1] = 0
    rnf: Literal[0, 1] = 0


class IngestReading(SensorFields):
    """A reading pushed by a real device. Flags are optional; when omitted they are derived from sensor rules."""
    device_id: str = Field("device-1", max_length=64)
    twf: Optional[Literal[0, 1]] = None
    hdf: Optional[Literal[0, 1]] = None
    pwf: Optional[Literal[0, 1]] = None
    osf: Optional[Literal[0, 1]] = None
    rnf: Optional[Literal[0, 1]] = None


# --------------------------------------------------------------------------- #
# Single-reading helpers (manual mode)
# --------------------------------------------------------------------------- #
def engineer_features(t: Telemetry) -> dict:
    power_w = t.torque * (t.rotational_speed * 2 * math.pi / 60)
    temp_diff_k = t.process_temperature - t.air_temperature
    overstrain = t.tool_wear * t.torque
    return {"power_w": power_w, "temp_diff_k": temp_diff_k, "overstrain": overstrain}


def rule_alerts(t: Telemetry, eng: dict) -> List[dict]:
    """Physical failure conditions documented for the AI4I 2020 dataset."""
    alerts = []
    if eng["temp_diff_k"] < 8.6 and t.rotational_speed < 1380:
        alerts.append({"mode": "HDF", "title": "Heat dissipation risk",
                       "detail": f"Temp difference {eng['temp_diff_k']:.1f} K is below 8.6 K while speed is under 1380 rpm."})
    if eng["power_w"] < 3500 or eng["power_w"] > 9000:
        alerts.append({"mode": "PWF", "title": "Power out of range",
                       "detail": f"Power {eng['power_w']:.0f} W is outside the safe 3500-9000 W band."})
    limit = OVERSTRAIN_LIMIT[t.type]
    if eng["overstrain"] > limit:
        alerts.append({"mode": "OSF", "title": "Overstrain threshold exceeded",
                       "detail": f"Tool wear x torque = {eng['overstrain']:.0f} minNm exceeds the {limit:.0f} limit for type {t.type}."})
    if t.tool_wear >= 200:
        alerts.append({"mode": "TWF", "title": "Tool near end of life",
                       "detail": f"Tool wear of {t.tool_wear} min is in the 200-240 min replacement window."})
    return alerts


ACTIONS = {
    "HDF": "Inspect the cooling system and airflow; check heat exchangers and consider raising rotational speed.",
    "PWF": "Verify the drive and load balance; check for torque spikes or speed instability.",
    "OSF": "Reduce load or torque immediately and schedule a tool and spindle inspection.",
    "TWF": "Replace the cutting tool at the next opportunity; it is in the wear-out window.",
    "RNF": "Random failure flagged; run a general diagnostic sweep of sensors and wiring.",
}


def build_recommendations(prediction: int, risk: str, flags: dict, alerts: List[dict]) -> List[str]:
    recs: List[str] = []
    if prediction == 1:
        recs.append("Stop or derate the machine and schedule an immediate maintenance inspection.")
    modes = {a["mode"] for a in alerts} | {m for m, v in flags.items() if v}
    for mode in ("OSF", "HDF", "PWF", "TWF", "RNF"):
        if mode in modes:
            recs.append(ACTIONS[mode])
    if risk == "Low" and not recs:
        recs.append("Operating normally. Continue routine monitoring and the scheduled maintenance plan.")
    if risk == "Warning" and prediction == 0:
        recs.append("Increase monitoring frequency and plan preventive maintenance in the next window.")
    return recs


# --------------------------------------------------------------------------- #
# Vectorised scoring (batch + live)
# --------------------------------------------------------------------------- #
def score_frame(d: pd.DataFrame) -> pd.DataFrame:
    """Score a frame holding Type (letters), the 5 sensor columns and optionally some flag columns.

    Missing flag columns are derived from the documented physical rules (HDF, PWF, OSF);
    TWF and RNF default to 0 because they are not deterministic.
    """
    d = d.copy().reset_index(drop=True)
    d["Power [W]"] = d["Torque [Nm]"] * (d["Rotational speed [rpm]"] * 2 * np.pi / 60)
    d["Temp_diff [K]"] = d["Process temperature [K]"] - d["Air temperature [K]"]
    d["Overstrain"] = d["Tool wear [min]"] * d["Torque [Nm]"]

    limit = d["Type"].map(OVERSTRAIN_LIMIT)
    hdf_rule = (d["Temp_diff [K]"] < 8.6) & (d["Rotational speed [rpm]"] < 1380)
    pwf_rule = (d["Power [W]"] < 3500) | (d["Power [W]"] > 9000)
    osf_rule = d["Overstrain"] > limit
    twf_rule = d["Tool wear [min]"] >= 200

    for name, rule in (("HDF", hdf_rule), ("PWF", pwf_rule), ("OSF", osf_rule)):
        if name not in d:
            d[name] = rule.astype(int)
    for name in ("TWF", "RNF"):
        if name not in d:
            d[name] = 0

    X = d.copy()
    X["Type"] = X["Type"].map(TYPE_ENCODING)
    X = X[FEATURE_ORDER]
    pred = model.predict(X).astype(int)
    prob = model.predict_proba(X)[:, FAIL_IDX] * 100 if FAIL_IDX is not None else np.zeros(len(d))

    alert_flags = pd.DataFrame({"HDF": hdf_rule, "PWF": pwf_rule, "OSF": osf_rule, "TWF": twf_rule})
    names = list(alert_flags.columns)
    d["Rule alerts"] = [";".join(n for n, v in zip(names, row) if v) for row in alert_flags.to_numpy()]
    d["Prediction"] = pred
    d["Failure probability [%]"] = np.round(prob, 2)
    has_alert = alert_flags.any(axis=1).to_numpy()
    d["Risk level"] = np.where(pred == 1, "Critical", np.where((prob >= 30) | has_alert, "Warning", "Low"))
    for col in ("Power [W]", "Temp_diff [K]", "Overstrain"):
        d[col] = d[col].round(2)
    return d


def make_reading(values: dict, flags: dict, source: str) -> dict:
    """Score one live reading and return the JSON message sent to dashboards."""
    row = dict(values)
    for k, v in flags.items():
        if v is not None:
            row[k.upper()] = int(v)
    out = score_frame(pd.DataFrame([row])).iloc[0]
    return {
        "kind": "reading",
        "source": source,
        "ts": int(time.time() * 1000),
        "telemetry": {
            "type": str(out["Type"]),
            "air": float(out["Air temperature [K]"]),
            "proc": float(out["Process temperature [K]"]),
            "rpm": int(out["Rotational speed [rpm]"]),
            "torque": float(out["Torque [Nm]"]),
            "wear": int(out["Tool wear [min]"]),
        },
        "flags": {f: int(out[f]) for f in FLAG_COLS},
        "metrics": {
            "power_w": float(out["Power [W]"]),
            "temp_diff_k": float(out["Temp_diff [K]"]),
            "overstrain": float(out["Overstrain"]),
        },
        "prediction": int(out["Prediction"]),
        "probability": float(out["Failure probability [%]"]),
        "risk_level": str(out["Risk level"]),
        "rule_alerts": [m for m in str(out["Rule alerts"]).split(";") if m],
    }


# --------------------------------------------------------------------------- #
# Batch CSV
# --------------------------------------------------------------------------- #
def _key(s: str) -> str:
    return re.sub(r"[^a-z0-9]", "", str(s).lower())


COLUMN_ALIASES = {
    "type": "Type",
    "producttype": "Type",
    "airtemperature": "Air temperature [K]",
    "airtemperaturek": "Air temperature [K]",
    "airtemp": "Air temperature [K]",
    "processtemperature": "Process temperature [K]",
    "processtemperaturek": "Process temperature [K]",
    "processtemp": "Process temperature [K]",
    "rotationalspeed": "Rotational speed [rpm]",
    "rotationalspeedrpm": "Rotational speed [rpm]",
    "rpm": "Rotational speed [rpm]",
    "torque": "Torque [Nm]",
    "torquenm": "Torque [Nm]",
    "toolwear": "Tool wear [min]",
    "toolwearmin": "Tool wear [min]",
    "twf": "TWF", "hdf": "HDF", "pwf": "PWF", "osf": "OSF", "rnf": "RNF",
    "machinefailure": "Machine failure",
    "productid": "Product ID",
    "udi": "UDI",
}


@app.post("/api/predict-batch")
async def predict_batch(request: Request):
    raw = await request.body()
    if not raw:
        raise HTTPException(400, "The uploaded file is empty.")
    if len(raw) > MAX_BATCH_BYTES:
        raise HTTPException(413, f"File is too large (limit {MAX_BATCH_BYTES // (1024 * 1024)} MB).")
    try:
        df = pd.read_csv(io.StringIO(raw.decode("utf-8-sig", errors="replace")), sep=None, engine="python")
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(400, f"Could not read the file as CSV: {exc}") from exc

    df = df.rename(columns={c: COLUMN_ALIASES.get(_key(c), c) for c in df.columns})
    df = df.loc[:, ~df.columns.duplicated()]

    required = ["Type"] + SENSOR_COLS
    missing = [c for c in required if c not in df.columns]
    if missing:
        raise HTTPException(400, "Missing required column(s): " + ", ".join(missing) +
                            ". Expected: Type, Air temperature [K], Process temperature [K], "
                            "Rotational speed [rpm], Torque [Nm], Tool wear [min].")
    if len(df) == 0:
        raise HTTPException(400, "The file has a header but no data rows.")
    if len(df) > MAX_BATCH_ROWS:
        raise HTTPException(413, f"Too many rows ({len(df)}). The limit is {MAX_BATCH_ROWS} rows per file.")

    df["_line"] = np.arange(len(df)) + 2  # CSV line number (header is line 1)
    df["Type"] = df["Type"].astype(str).str.strip().str.upper()
    for c in SENSOR_COLS:
        df[c] = pd.to_numeric(df[c], errors="coerce")
    valid = (
        df["Type"].isin(TYPE_ENCODING)
        & df[SENSOR_COLS].notna().all(axis=1)
        & np.isfinite(df[SENSOR_COLS]).all(axis=1)
        & (df["Torque [Nm]"] >= 0) & (df["Rotational speed [rpm]"] > 0) & (df["Tool wear [min]"] >= 0)
    )
    skipped_lines = df.loc[~valid, "_line"].tolist()
    d = df[valid].copy()
    if d.empty:
        raise HTTPException(400, "No valid rows found. Check that Type is L, M or H and the sensor columns are numeric.")

    provided_flags = [f for f in FLAG_COLS if f in d.columns]
    for f in provided_flags:
        d[f] = (pd.to_numeric(d[f], errors="coerce").fillna(0) > 0).astype(int)
    flags_source = "file" if len(provided_flags) == len(FLAG_COLS) else "derived"

    id_cols = [c for c in ("Product ID", "UDI") if c in d.columns]
    has_actual = "Machine failure" in d.columns
    keep = id_cols + ["Type"] + SENSOR_COLS + provided_flags + (["Machine failure"] if has_actual else [])
    scored = score_frame(d[keep])

    columns = (id_cols + ["Type"] + SENSOR_COLS + FLAG_COLS +
               ["Power [W]", "Temp_diff [K]", "Overstrain", "Prediction", "Failure probability [%]",
                "Risk level", "Rule alerts"])
    if has_actual:
        actual = (pd.to_numeric(scored["Machine failure"], errors="coerce").fillna(0) > 0).astype(int)
        scored["Actual failure"] = actual
        scored["Correct"] = (scored["Prediction"] == actual).map({True: "yes", False: "no"})
        columns += ["Actual failure", "Correct"]

    summary = {
        "rows_in_file": int(len(df)),
        "rows_scored": int(len(scored)),
        "rows_skipped": int(len(skipped_lines)),
        "skipped_lines": [int(x) for x in skipped_lines[:10]],
        "predicted_failures": int((scored["Prediction"] == 1).sum()),
        "warnings": int(((scored["Risk level"] == "Warning")).sum()),
        "critical": int((scored["Risk level"] == "Critical").sum()),
        "low": int((scored["Risk level"] == "Low").sum()),
        "avg_probability": round(float(scored["Failure probability [%]"].mean()), 2),
        "flags_source": flags_source,
        "accuracy": round(float((scored["Prediction"] == scored["Actual failure"]).mean()) * 100, 2) if has_actual else None,
        "actual_failures": int(scored["Actual failure"].sum()) if has_actual else None,
    }
    if has_actual:
        tp = int(((scored["Prediction"] == 1) & (scored["Actual failure"] == 1)).sum())
        summary["failures_caught"] = tp

    rows = json.loads(scored[columns].to_json(orient="records"))
    return {"summary": summary, "columns": columns, "rows": rows}


# --------------------------------------------------------------------------- #
# Live data: hub, simulator, WebSocket, device ingest
# --------------------------------------------------------------------------- #
class Hub:
    """Tracks connected dashboards so device readings can be broadcast to all of them."""

    def __init__(self) -> None:
        self.clients: set = set()

    async def broadcast(self, message: dict) -> None:
        dead = []
        for ws in list(self.clients):
            try:
                await ws.send_json(message)
            except Exception:  # noqa: BLE001
                dead.append(ws)
        for ws in dead:
            self.clients.discard(ws)


hub = Hub()


def _clamp(v: float, lo: float, hi: float) -> float:
    return max(lo, min(hi, v))


class Simulator:
    """Generates plausible machine telemetry with optional injected fault episodes."""

    def __init__(self) -> None:
        self.mtype = random.choice(["L", "M", "M", "H"])
        self.air = random.uniform(298.0, 301.0)
        self.wear = random.randint(90, 170)
        self.fault: Optional[str] = None
        self.fault_left = 0
        self.cooldown = random.randint(6, 12)

    def _pick_fault(self) -> str:
        kinds = ["power", "heat"]
        needed = OVERSTRAIN_LIMIT[self.mtype] * 1.1 / max(self.wear, 1)
        if needed <= 74:
            kinds.append("overstrain")
        return random.choice(kinds)

    def step(self, scenario: str) -> dict:
        self.air = _clamp(self.air + random.gauss(0, 0.08), 296.0, 303.5)
        temp_diff = _clamp(random.gauss(10.4, 0.25), 9.2, 11.4)
        rpm = random.gauss(1540, 45)
        torque = _clamp(random.gauss(40, 4.5), 22, 58)
        self.wear += random.choice([1, 1, 2])
        if self.wear > 253:
            self.wear = 0

        if scenario == "normal":
            self.fault, self.fault_left = None, 0
        elif self.fault is None:
            self.cooldown -= 1
            if self.cooldown <= 0:
                self.fault = self._pick_fault()
                self.fault_left = random.randint(3, 6)
        else:
            self.fault_left -= 1
            if self.fault_left <= 0:
                self.fault = None
                self.cooldown = random.randint(5, 9) if scenario == "stress" else random.randint(18, 32)

        if self.fault == "power":
            torque, rpm = random.uniform(70, 75), random.gauss(1560, 20)
        elif self.fault == "heat":
            rpm, temp_diff = random.gauss(1290, 25), random.uniform(7.4, 8.3)
        elif self.fault == "overstrain":
            needed = OVERSTRAIN_LIMIT[self.mtype] * 1.1 / max(self.wear, 1)
            torque = _clamp(needed + random.uniform(0, 3), 30, 76)

        air = round(self.air, 1)
        return {
            "Type": self.mtype,
            "Air temperature [K]": air,
            "Process temperature [K]": round(air + temp_diff, 1),
            "Rotational speed [rpm]": int(round(_clamp(rpm, 1000, 2900))),
            "Torque [Nm]": round(torque, 1),
            "Tool wear [min]": int(self.wear),
        }


@app.websocket("/ws/live")
async def live_stream(ws: WebSocket):
    await ws.accept()
    hub.clients.add(ws)
    sim = Simulator()
    cfg = {"interval": 1.0, "scenario": "auto"}
    task: Optional[asyncio.Task] = None

    async def runner():
        while True:
            values = sim.step(cfg["scenario"])
            await ws.send_json(make_reading(values, {}, "simulator"))
            await asyncio.sleep(cfg["interval"])

    def apply_cfg(msg: dict) -> None:
        try:
            cfg["interval"] = _clamp(float(msg.get("interval", cfg["interval"])), 0.25, 10.0)
        except (TypeError, ValueError):
            pass
        if msg.get("scenario") in ("normal", "auto", "stress"):
            cfg["scenario"] = msg["scenario"]

    try:
        await ws.send_json({"kind": "hello", "interval": cfg["interval"], "scenario": cfg["scenario"]})
        while True:
            try:
                msg = json.loads(await ws.receive_text())
            except ValueError:
                continue
            action = msg.get("action")
            apply_cfg(msg)
            if action == "start" and (task is None or task.done()):
                task = asyncio.create_task(runner())
                await ws.send_json({"kind": "status", "running": True})
            elif action == "stop" and task is not None:
                task.cancel()
                task = None
                await ws.send_json({"kind": "status", "running": False})
    except WebSocketDisconnect:
        pass
    except Exception as exc:  # noqa: BLE001
        logger.info("live socket closed: %s", exc)
    finally:
        if task is not None:
            task.cancel()
        hub.clients.discard(ws)


@app.post("/api/live/ingest")
async def live_ingest(r: IngestReading):
    """Real devices POST a reading here; it is scored and pushed to every open dashboard."""
    values = {
        "Type": r.type,
        "Air temperature [K]": r.air_temperature,
        "Process temperature [K]": r.process_temperature,
        "Rotational speed [rpm]": r.rotational_speed,
        "Torque [Nm]": r.torque,
        "Tool wear [min]": r.tool_wear,
    }
    flags = {"TWF": r.twf, "HDF": r.hdf, "PWF": r.pwf, "OSF": r.osf, "RNF": r.rnf}
    reading = make_reading(values, flags, r.device_id)
    await hub.broadcast(reading)
    return {"delivered_to": len(hub.clients), "reading": reading}


# --------------------------------------------------------------------------- #
# Pages and manual prediction
# --------------------------------------------------------------------------- #
@app.get("/")
def index():
    return FileResponse(BASE_DIR / "templates" / "index.html")


@app.get("/api/health")
def health():
    return {"status": "ok", "model_loaded": model is not None, "n_features": int(model.n_features_in_),
            "live_dashboards": len(hub.clients)}


@app.post("/api/predict")
def predict(t: Telemetry):
    eng = engineer_features(t)
    flags = {"TWF": t.twf, "HDF": t.hdf, "PWF": t.pwf, "OSF": t.osf, "RNF": t.rnf}

    row = {
        "Type": TYPE_ENCODING[t.type],
        "Air temperature [K]": t.air_temperature,
        "Process temperature [K]": t.process_temperature,
        "Rotational speed [rpm]": t.rotational_speed,
        "Torque [Nm]": t.torque,
        "Tool wear [min]": t.tool_wear,
        **flags,
        "Power [W]": eng["power_w"],
        "Temp_diff [K]": eng["temp_diff_k"],
        "Overstrain": eng["overstrain"],
    }
    X = pd.DataFrame([row])[FEATURE_ORDER]

    prediction = int(model.predict(X)[0])
    probability = float(model.predict_proba(X)[0][FAIL_IDX]) * 100 if FAIL_IDX is not None else 0.0

    alerts = rule_alerts(t, eng)
    if prediction == 1:
        risk = "Critical"
    elif probability >= 30 or alerts:
        risk = "Warning"
    else:
        risk = "Low"

    return {
        "prediction": prediction,
        "label": "Machine Failure" if prediction == 1 else "Normal Operation",
        "probability": round(probability, 2),
        "engineered_metrics": {
            "power_w": round(eng["power_w"], 2),
            "temp_diff_k": round(eng["temp_diff_k"], 2),
            "overstrain": round(eng["overstrain"], 2),
        },
        "risk_level": risk,
        "rule_alerts": alerts,
        "sensor_only": not any(flags.values()),
        "recommendations": build_recommendations(prediction, risk, flags, alerts),
    }
