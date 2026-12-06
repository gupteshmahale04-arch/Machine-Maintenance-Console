(function () {
  "use strict";

  var CIRC = 2 * Math.PI * 72; // gauge circumference, matches r=72

  var PRESETS = {
    normal:     { type: "M", air: 298.1, proc: 308.6, rpm: 1551, torque: 42.8, wear: 0,   flags: [] },
    overstrain: { type: "L", air: 298.2, proc: 308.7, rpm: 1380, torque: 68.5, wear: 210, flags: ["osf"] },
    heat:       { type: "L", air: 302.6, proc: 310.1, rpm: 1290, torque: 46.0, wear: 90,  flags: ["hdf"] },
    wear:       { type: "H", air: 299.4, proc: 309.2, rpm: 1620, torque: 38.0, wear: 238, flags: ["twf"] }
  };

  var FIELDS = ["air", "proc", "rpm", "torque", "wear"];
  var FLAG_KEYS = ["twf", "hdf", "pwf", "osf", "rnf"];
  var state = { type: "M", flags: { twf: 0, hdf: 0, pwf: 0, osf: 0, rnf: 0 } };
  var history = [];
  var MAX_HISTORY = 12;

  function $(id) { return document.getElementById(id); }
  var runBtn = $("runBtn");

  /* ---------- Sliders and numeric inputs ---------- */
  function setFill(rng) {
    var min = parseFloat(rng.min), max = parseFloat(rng.max);
    var pct = ((parseFloat(rng.value) - min) / (max - min)) * 100;
    rng.style.setProperty("--fill", Math.max(0, Math.min(100, pct)) + "%");
  }

  function decimals(step) { return step < 1 ? 1 : 0; }

  function setField(name, value) {
    var rng = $(name + "_rng"), num = $(name + "_num");
    var d = decimals(parseFloat(rng.step));
    var v = Number(value);
    rng.value = v;
    num.value = v.toFixed(d);
    setFill(rng);
  }

  function getVal(name) { return parseFloat($(name + "_num").value); }

  FIELDS.forEach(function (name) {
    var rng = $(name + "_rng"), num = $(name + "_num");
    rng.addEventListener("input", function () {
      num.value = parseFloat(rng.value).toFixed(decimals(parseFloat(rng.step)));
      setFill(rng);
      updateLive();
    });
    num.addEventListener("input", function () {
      var v = parseFloat(num.value);
      if (!isNaN(v)) { rng.value = v; setFill(rng); updateLive(); }
    });
    num.addEventListener("blur", function () {
      var v = parseFloat(num.value);
      if (isNaN(v)) v = parseFloat(rng.value);
      setField(name, v);
      updateLive();
    });
  });

  /* ---------- Type toggle ---------- */
  var typeButtons = Array.prototype.slice.call(document.querySelectorAll("#typeToggle button"));
  function setType(t) {
    state.type = t;
    typeButtons.forEach(function (b) {
      var on = b.dataset.type === t;
      b.classList.toggle("active", on);
      b.setAttribute("aria-checked", on ? "true" : "false");
    });
  }
  typeButtons.forEach(function (b) { b.addEventListener("click", function () { setType(b.dataset.type); }); });

  /* ---------- Failure flags ---------- */
  var flagButtons = Array.prototype.slice.call(document.querySelectorAll(".flag"));
  function setFlag(key, on) {
    state.flags[key] = on ? 1 : 0;
    var btn = document.querySelector('.flag[data-flag="' + key + '"]');
    btn.setAttribute("aria-pressed", on ? "true" : "false");
  }
  flagButtons.forEach(function (b) {
    b.addEventListener("click", function () { setFlag(b.dataset.flag, !state.flags[b.dataset.flag]); });
  });

  /* ---------- Animated counters ---------- */
  var counters = {};
  function animateCounter(id, target, digits) {
    var el = $(id);
    var from = counters[id] !== undefined ? counters[id] : 0;
    counters[id] = target;
    var start = null, dur = 450;
    if (el._raf) cancelAnimationFrame(el._raf);
    function step(ts) {
      if (start === null) start = ts;
      var p = Math.min((ts - start) / dur, 1);
      var eased = 1 - Math.pow(1 - p, 3);
      var val = from + (target - from) * eased;
      el.textContent = val.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
      if (p < 1) el._raf = requestAnimationFrame(step);
    }
    el._raf = requestAnimationFrame(step);
  }

  function updateLive() {
    var rpm = getVal("rpm"), torque = getVal("torque"), wear = getVal("wear");
    var air = getVal("air"), proc = getVal("proc");
    if ([rpm, torque, wear, air, proc].some(isNaN)) return;
    animateCounter("m_power", torque * (rpm * 2 * Math.PI / 60), 0);
    animateCounter("m_temp", proc - air, 1);
    animateCounter("m_over", wear * torque, 0);
  }

  /* ---------- Presets ---------- */
  Array.prototype.forEach.call(document.querySelectorAll("[data-preset]"), function (btn) {
    btn.addEventListener("click", function () {
      var p = PRESETS[btn.dataset.preset];
      setType(p.type);
      setField("air", p.air); setField("proc", p.proc); setField("rpm", p.rpm);
      setField("torque", p.torque); setField("wear", p.wear);
      FLAG_KEYS.forEach(function (k) { setFlag(k, p.flags.indexOf(k) !== -1); });
      updateLive();
    });
  });

  /* ---------- Result rendering ---------- */
  function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); }

  function showError(msg) {
    var e = $("errorMsg");
    if (!msg) { e.hidden = true; e.textContent = ""; return; }
    e.hidden = false; e.textContent = msg;
  }

  function renderResult(res) {
    var cls = res.risk_level === "Critical" ? "bad" : res.risk_level === "Warning" ? "warn" : "ok";
    var card = $("verdictCard");
    card.dataset.state = cls;

    var bar = $("gaugeBar");
    var prob = Math.max(0, Math.min(100, res.probability));
    // Show a sliver for 0% so the ring reads as "live" rather than empty
    bar.style.strokeDashoffset = String(CIRC * (1 - Math.max(prob, 1.5) / 100));
    animateCounter("gaugeNum", prob, prob % 1 === 0 ? 0 : 1);

    $("riskBadge").textContent = res.risk_level + " risk";
    $("verdictTitle").textContent = res.label;
    $("verdictSub").textContent = res.prediction === 1
      ? "The model classifies this telemetry as a machine failure."
      : res.rule_alerts.length
        ? "No failure predicted, but physical limits are being approached."
        : "All monitored parameters are within normal operating limits.";

    var recs = $("recList"); clear(recs);
    res.recommendations.forEach(function (r, i) {
      var li = document.createElement("li");
      li.textContent = r;
      li.style.animationDelay = (i * 80) + "ms";
      recs.appendChild(li);
    });

    var alertsBox = $("ruleAlerts"), list = $("ruleList"); clear(list);
    alertsBox.hidden = res.rule_alerts.length === 0;
    res.rule_alerts.forEach(function (a) {
      var li = document.createElement("li");
      var b = document.createElement("b"); b.textContent = a.mode;
      li.appendChild(b);
      li.appendChild(document.createTextNode(a.detail));
      list.appendChild(li);
    });

    var banner = $("alertBanner");
    if (res.prediction === 1) {
      $("alertBannerText").textContent = " Failure probability " + res.probability.toFixed(1) + "%. Immediate inspection recommended.";
      banner.hidden = false;
      banner.style.animation = "none"; void banner.offsetWidth; banner.style.animation = "";
    } else {
      banner.hidden = true;
    }
  }

  /* ---------- History ---------- */
  function renderHistory() {
    var body = $("historyBody"); clear(body);
    if (!history.length) {
      var tr = document.createElement("tr"); tr.className = "empty-row";
      var td = document.createElement("td"); td.colSpan = 10; td.textContent = "No diagnostics run yet.";
      tr.appendChild(td); body.appendChild(tr); return;
    }
    history.forEach(function (h, i) {
      var tr = document.createElement("tr");
      if (i === 0) tr.className = "new";
      var cells = [h.time, h.type, h.air.toFixed(1), h.proc.toFixed(1), h.rpm, h.torque.toFixed(1), h.wear, h.flags || "-", h.prob.toFixed(1) + "%"];
      cells.forEach(function (c) { var td = document.createElement("td"); td.textContent = c; tr.appendChild(td); });
      var td = document.createElement("td");
      var tag = document.createElement("span");
      tag.className = "tag " + h.cls; tag.textContent = h.result;
      td.appendChild(tag); tr.appendChild(td);
      body.appendChild(tr);
    });
  }
  $("clearHistory").addEventListener("click", function () { history = []; renderHistory(); });

  /* ---------- API ---------- */
  function setLoading(on) {
    runBtn.disabled = on;
    runBtn.classList.toggle("loading", on);
    runBtn.querySelector(".run-label").textContent = on ? "Analyzing…" : "Run Diagnostics";
  }

  function runDiagnostics() {
    var payload = {
      type: state.type,
      air_temperature: getVal("air"),
      process_temperature: getVal("proc"),
      rotational_speed: Math.round(getVal("rpm")),
      torque: getVal("torque"),
      tool_wear: Math.round(getVal("wear")),
      twf: state.flags.twf, hdf: state.flags.hdf, pwf: state.flags.pwf, osf: state.flags.osf, rnf: state.flags.rnf
    };
    if (Object.keys(payload).some(function (k) { return typeof payload[k] === "number" && isNaN(payload[k]); })) {
      showError("Please enter a valid number in every field.");
      return;
    }
    showError(null);
    setLoading(true);

    var minDelay = new Promise(function (r) { setTimeout(r, 450); }); // lets the spinner register on fast responses
    var request = fetch("/api/predict", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    }).then(function (resp) {
      if (!resp.ok) {
        return resp.json().catch(function () { return {}; }).then(function (data) {
          var detail = data && data.detail;
          var msg = Array.isArray(detail)
            ? detail.map(function (d) { return (d.loc || []).slice(1).join(".") + ": " + d.msg; }).join("; ")
            : "Server returned " + resp.status;
          throw new Error(msg);
        });
      }
      return resp.json();
    });

    Promise.all([request, minDelay]).then(function (out) {
      var res = out[0];
      renderResult(res);
      var active = FLAG_KEYS.filter(function (k) { return state.flags[k]; }).map(function (k) { return k.toUpperCase(); }).join(" ");
      history.unshift({
        time: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }),
        type: payload.type, air: payload.air_temperature, proc: payload.process_temperature,
        rpm: payload.rotational_speed, torque: payload.torque, wear: payload.tool_wear,
        flags: active, prob: res.probability,
        result: res.prediction === 1 ? "Failure" : (res.risk_level === "Warning" ? "Warning" : "Normal"),
        cls: res.prediction === 1 ? "bad" : (res.risk_level === "Warning" ? "warn" : "ok")
      });
      if (history.length > MAX_HISTORY) history.length = MAX_HISTORY;
      renderHistory();
    }).catch(function (err) {
      showError("Diagnostics failed: " + err.message);
    }).then(function () { setLoading(false); });
  }
  runBtn.addEventListener("click", runDiagnostics);

  /* ---------- Health check ---------- */
  function checkHealth() {
    var pill = $("apiStatus"), txt = $("apiStatusText");
    fetch("/api/health").then(function (r) { return r.json(); }).then(function (d) {
      var ok = d.status === "ok" && d.model_loaded;
      pill.className = "status-pill " + (ok ? "ok" : "down");
      txt.textContent = ok ? "Model online" : "Model unavailable";
    }).catch(function () {
      pill.className = "status-pill down"; txt.textContent = "API offline";
    });
  }

  /* ---------- Tabs ---------- */
  var tabButtons = Array.prototype.slice.call(document.querySelectorAll(".tab"));
  function showTab(name) {
    tabButtons.forEach(function (b) {
      var on = b.dataset.tab === name;
      b.classList.toggle("active", on);
      b.setAttribute("aria-selected", on ? "true" : "false");
    });
    ["manual", "batch", "live"].forEach(function (v) { $("view-" + v).hidden = v !== name; });
    window.dispatchEvent(new CustomEvent("tabchange", { detail: name }));
  }
  tabButtons.forEach(function (b) { b.addEventListener("click", function () { showTab(b.dataset.tab); }); });

  /* ---------- Init ---------- */
  (function init() {
    var p = PRESETS.normal;
    setType(p.type);
    setField("air", p.air); setField("proc", p.proc); setField("rpm", p.rpm);
    setField("torque", p.torque); setField("wear", p.wear);
    updateLive();
    renderHistory();
    checkHealth();
    setInterval(checkHealth, 30000);
  })();
})();
