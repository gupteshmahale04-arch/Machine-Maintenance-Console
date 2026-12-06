(function () {
  "use strict";

  var MAX_POINTS = 60, MAX_LOG = 15;
  var ws = null, running = false;
  var points = [];            // {prob, power, risk}
  var counts = { n: 0, warn: 0, fail: 0 };

  function $(id) { return document.getElementById(id); }
  function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); }
  var COLORS = { Low: "#34d399", Warning: "#fbbf24", Critical: "#fb3a5d" };

  $("curlSnippet").textContent =
    "curl -X POST " + location.origin + "/api/live/ingest \\\n" +
    "  -H \"Content-Type: application/json\" \\\n" +
    "  -d '{\"device_id\":\"press-01\",\"type\":\"M\",\"air_temperature\":298.4,\n" +
    "       \"process_temperature\":308.9,\"rotational_speed\":1480,\n" +
    "       \"torque\":44.2,\"tool_wear\":120}'";

  /* ---------- Socket ---------- */
  function wsUrl() { return (location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/ws/live"; }

  function settings(action) {
    return JSON.stringify({ action: action, scenario: $("liveScenario").value, interval: parseFloat($("liveInterval").value) });
  }

  function setRunning(on) {
    running = on;
    var btn = $("liveBtn");
    btn.classList.toggle("streaming", on);
    btn.querySelector(".run-label").textContent = on ? "Stop Live Stream" : "Start Live Stream";
    $("tabLiveDot").classList.toggle("on", on);
    if (!on) {
      $("liveBadge").textContent = "Not streaming";
      $("liveNow").dataset.state = "idle";
    }
  }

  function connect(thenSend) {
    ws = new WebSocket(wsUrl());
    ws.onopen = function () { if (thenSend) ws.send(thenSend); };
    ws.onmessage = function (ev) {
      var m; try { m = JSON.parse(ev.data); } catch (e) { return; }
      if (m.kind === "reading") onReading(m);
      else if (m.kind === "status") setRunning(m.running);
    };
    ws.onclose = function () { ws = null; if (running) { setRunning(false); $("liveMeta").textContent = "Connection closed. Press Start to reconnect."; } };
    ws.onerror = function () { $("liveMeta").textContent = "Could not reach the live stream."; };
  }

  $("liveBtn").addEventListener("click", function () {
    if (running) {
      if (ws && ws.readyState === WebSocket.OPEN) ws.send(settings("stop")); else setRunning(false);
      return;
    }
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(settings("start"));
    else connect(settings("start"));
  });
  ["liveScenario", "liveInterval"].forEach(function (id) {
    $(id).addEventListener("change", function () { if (ws && ws.readyState === WebSocket.OPEN) ws.send(settings("config")); });
  });

  /* ---------- Readings ---------- */
  function onReading(m) {
    // A pushed device reading can arrive on an open socket even when the simulator is stopped.
    var risk = m.risk_level;
    counts.n++;
    if (risk === "Warning") counts.warn++;
    if (risk === "Critical") counts.fail++;
    $("lsCount").textContent = counts.n; $("lsWarn").textContent = counts.warn; $("lsFail").textContent = counts.fail;

    var cls = risk === "Critical" ? "bad" : risk === "Warning" ? "warn" : "ok";
    $("liveNow").dataset.state = cls;
    $("liveBadge").textContent = risk + " risk";
    $("liveProb").textContent = m.probability.toFixed(1);
    var t = m.telemetry;
    $("liveMeta").textContent = "Source: " + m.source + " · Type " + t.type + " · " + new Date(m.ts).toLocaleTimeString() +
      (m.rule_alerts.length ? " · Alerts: " + m.rule_alerts.join(", ") : "");
    var vals = { air: t.air.toFixed(1), proc: t.proc.toFixed(1), rpm: t.rpm, torque: t.torque.toFixed(1), wear: t.wear, power: Math.round(m.metrics.power_w).toLocaleString() };
    Object.keys(vals).forEach(function (k) { document.querySelector('#liveValues [data-k="' + k + '"]').textContent = vals[k]; });

    var banner = $("liveBanner");
    if (m.prediction === 1) {
      $("liveBannerText").textContent = " " + t.type + "-type machine from " + m.source + " at " + m.probability.toFixed(0) + "% failure probability" +
        (m.rule_alerts.length ? " (" + m.rule_alerts.join(", ") + ")" : "") + ".";
      banner.hidden = false;
    } else {
      banner.hidden = true;
    }

    points.push({ prob: m.probability, power: m.metrics.power_w, risk: risk });
    if (points.length > MAX_POINTS) points.shift();
    drawCharts();
    addLogRow(m, cls);
  }

  function addLogRow(m, cls) {
    var body = $("liveBody");
    var first = body.firstChild;
    if (first && first.classList && first.classList.contains("empty-row")) clear(body);
    var t = m.telemetry;
    var tr = document.createElement("tr");
    var cells = [new Date(m.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }), m.source, t.type, t.rpm,
      t.torque.toFixed(1), t.wear, Math.round(m.metrics.power_w).toLocaleString(), m.probability.toFixed(1) + "%"];
    cells.forEach(function (c) { var td = document.createElement("td"); td.textContent = c; tr.appendChild(td); });
    var td = document.createElement("td"), tag = document.createElement("span");
    tag.className = "tag " + cls; tag.textContent = m.prediction === 1 ? "Failure" : m.risk_level === "Warning" ? "Warning" : "Normal";
    td.appendChild(tag); tr.appendChild(td);
    var ta = document.createElement("td"); ta.textContent = m.rule_alerts.join(" ") || "-"; tr.appendChild(ta);
    body.insertBefore(tr, body.firstChild);
    while (body.children.length > MAX_LOG) body.removeChild(body.lastChild);
  }

  $("clearLive").addEventListener("click", function () {
    points = []; counts = { n: 0, warn: 0, fail: 0 };
    $("lsCount").textContent = "0"; $("lsWarn").textContent = "0"; $("lsFail").textContent = "0";
    var body = $("liveBody"); clear(body);
    var tr = document.createElement("tr"); tr.className = "empty-row";
    var td = document.createElement("td"); td.colSpan = 10; td.textContent = "Waiting for data.";
    tr.appendChild(td); body.appendChild(tr);
    drawCharts();
  });

  /* ---------- Canvas charts ---------- */
  function setup(canvas) {
    var dpr = window.devicePixelRatio || 1;
    var w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return null;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
    }
    var ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    return { ctx: ctx, w: w, h: h };
  }

  function drawChart(canvas, key, yMin, yMax, ticks, fmt, band) {
    var c = setup(canvas); if (!c) return;
    var ctx = c.ctx, padL = 46, padR = 10, padT = 8, padB = 8;
    var pw = c.w - padL - padR, ph = c.h - padT - padB;
    function y(v) { return padT + ph - ((Math.min(Math.max(v, yMin), yMax) - yMin) / (yMax - yMin)) * ph; }
    function x(i) { return padL + (points.length <= 1 ? pw : (i / (MAX_POINTS - 1)) * pw); }

    ctx.font = "11px 'JetBrains Mono', monospace"; ctx.textAlign = "right"; ctx.textBaseline = "middle";
    if (band) {
      ctx.fillStyle = "rgba(52, 211, 153, 0.10)";
      ctx.fillRect(padL, y(band[1]), pw, y(band[0]) - y(band[1]));
    }
    ticks.forEach(function (tv) {
      ctx.strokeStyle = "rgba(255,255,255,0.07)"; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(padL, y(tv)); ctx.lineTo(c.w - padR, y(tv)); ctx.stroke();
      ctx.fillStyle = "#8a94a8"; ctx.fillText(fmt(tv), padL - 8, y(tv));
    });
    if (!points.length) {
      ctx.fillStyle = "#8a94a8"; ctx.textAlign = "center"; ctx.fillText("Waiting for data…", padL + pw / 2, padT + ph / 2); return;
    }
    // area + line
    var grad = ctx.createLinearGradient(0, padT, 0, padT + ph);
    grad.addColorStop(0, "rgba(34, 211, 238, 0.28)"); grad.addColorStop(1, "rgba(34, 211, 238, 0)");
    ctx.beginPath();
    points.forEach(function (p, i) { if (i === 0) ctx.moveTo(x(i), y(p[key])); else ctx.lineTo(x(i), y(p[key])); });
    ctx.strokeStyle = "#22d3ee"; ctx.lineWidth = 2; ctx.lineJoin = "round"; ctx.stroke();
    ctx.lineTo(x(points.length - 1), padT + ph); ctx.lineTo(x(0), padT + ph); ctx.closePath(); ctx.fillStyle = grad; ctx.fill();
    // risk-coloured dots
    points.forEach(function (p, i) {
      ctx.beginPath(); ctx.arc(x(i), y(p[key]), i === points.length - 1 ? 5 : 3, 0, Math.PI * 2);
      ctx.fillStyle = COLORS[p.risk]; ctx.fill();
    });
  }

  function drawCharts() {
    drawChart($("chartProb"), "prob", 0, 100, [0, 50, 100], function (v) { return v + "%"; }, null);
    drawChart($("chartPower"), "power", 0, 13000, [0, 3500, 9000, 13000], function (v) { return (v / 1000).toFixed(v % 1000 ? 1 : 0) + "k"; }, [3500, 9000]);
  }

  window.addEventListener("resize", drawCharts);
  window.addEventListener("tabchange", function (e) {
    if (e.detail !== "live") return;
    setTimeout(drawCharts, 30);
    if (!ws) connect(null); // listen for pushed device readings even before the simulator is started
  });
  drawCharts();
})();
