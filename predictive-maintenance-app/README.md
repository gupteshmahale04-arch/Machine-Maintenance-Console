# Predictive Maintenance App (AI4I 2020)

FastAPI + scikit-learn DecisionTreeClassifier with a dark IoT dashboard.

## Run locally
```bash
python -m venv .venv
source .venv/bin/activate          # Windows: .venv\Scripts\activate
pip install -r requirements.txt
python train_model.py              # optional: app.py trains automatically if model.pkl is missing
uvicorn app:app --reload           # open http://127.0.0.1:8000
```

## Deploy on Render
1. Push this folder to a GitHub repo (keep `ai4i2020.csv` and `model.pkl` in it).
2. Render > New > Web Service > connect the repo.
3. Runtime: Python 3. Build command: `pip install -r requirements.txt`
4. Start command: `uvicorn app:app --host 0.0.0.0 --port $PORT`
5. Health check path: `/api/health`. (Railway and Heroku will pick up the `Procfile` automatically.)

## Deploy with Docker
```bash
docker build -t predictive-maintenance .
docker run -p 8000:8000 predictive-maintenance     # open http://localhost:8000
```

## API
- `GET /` dashboard
- `GET /api/health`
- `POST /api/predict` body: `{"type":"M","air_temperature":298.1,"process_temperature":308.6,"rotational_speed":1551,"torque":42.8,"tool_wear":0,"twf":0,"hdf":0,"pwf":0,"osf":0,"rnf":0}`

## Three modes in the dashboard
1. **Manual** - sliders, presets and failure-mode flags for a single reading.
2. **Batch File** - drop a CSV (see `static/sample_input.csv`). Required columns: `Type, Air temperature [K], Process temperature [K], Rotational speed [rpm], Torque [Nm], Tool wear [min]` (loose names like `rpm` or `air_temperature` also work). Optional: `TWF,HDF,PWF,OSF,RNF`, `Product ID`, `Machine failure`. Click **Download results CSV** to save every row with its prediction, probability, risk level and rule alerts. Limit: 20,000 rows / 8 MB.
3. **Live Stream** - built-in simulator over WebSocket (`/ws/live`), with live charts and an event log. Real devices can push readings:
```bash
curl -X POST http://127.0.0.1:8000/api/live/ingest -H "Content-Type: application/json" \
  -d '{"device_id":"press-01","type":"M","air_temperature":298.4,"process_temperature":308.9,"rotational_speed":1480,"torque":44.2,"tool_wear":120}'
```
Open the Live Stream tab first; every open dashboard shows the reading instantly.

When a file or device reading has no flag columns, HDF/PWF/OSF are derived from the dataset's documented sensor rules (TWF and RNF are set to 0). This is much more useful than all-zero flags with this model.

Note for hosting: the live stream uses WebSockets, which Render, Railway and Docker all support. Keep `uvicorn[standard]` in requirements.txt.
