(function () {
  "use strict";

  var MAX_SHOWN = 200;
  var result = null;
  var fileName = "telemetry";

  function $(id) { return document.getElementById(id); }
  function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); }

  function showError(msg) {
    var e = $("batchError");
    e.hidden = !msg; e.textContent = msg || "";
  }

  /* ---------- Upload ---------- */
  var drop = $("dropzone"), input = $("batchFile");
  input.addEventListener("change", function () { if (input.files[0]) handleFile(input.files[0]); });
  ["dragenter", "dragover"].forEach(function (ev) {
    drop.addEventListener(ev, function (e) { e.preventDefault(); drop.classList.add("drag"); });
  });
  ["dragleave", "drop"].forEach(function (ev) {
    drop.addEventListener(ev, function (e) { e.preventDefault(); drop.classList.remove("drag"); });
  });
  drop.addEventListener("drop", function (e) {
    var f = e.dataTransfer && e.dataTransfer.files[0];
    if (f) handleFile(f);
  });

  function handleFile(file) {
    showError(null);
    fileName = file.name.replace(/\.[^.]+$/, "") || "telemetry";
    $("dropTitle").textContent = "Scoring " + file.name + "…";
    drop.classList.remove("loaded");
    $("downloadResults").disabled = true;

    file.text().then(function (text) {
      return fetch("/api/predict-batch", { method: "POST", headers: { "Content-Type": "text/csv" }, body: text });
    }).then(function (resp) {
      if (!resp.ok) {
        return resp.json().catch(function () { return {}; }).then(function (d) {
          throw new Error(typeof d.detail === "string" ? d.detail : "Server returned " + resp.status);
        });
      }
      return resp.json();
    }).then(function (res) {
      result = res;
      drop.classList.add("loaded");
      $("dropTitle").textContent = file.name + " scored";
      $("dropSub").textContent = res.summary.rows_scored.toLocaleString() + " rows analysed. Drop another file to replace it.";
      $("downloadResults").disabled = false;
      renderSummary(res.summary);
      renderTable();
    }).catch(function (err) {
      result = null;
      $("dropTitle").textContent = "Drop a CSV here or click to browse";
      showError(err.message);
      $("batchSummaryCard").hidden = true;
      $("batchTableCard").hidden = true;
    });
    input.value = "";
  }

  /* ---------- Summary ---------- */
  function stat(label, value, cls) {
    var d = document.createElement("div"); d.className = "stat " + (cls || "");
    var s = document.createElement("span"); s.textContent = label;
    var b = document.createElement("b"); b.textContent = value;
    d.appendChild(s); d.appendChild(b); return d;
  }

  function renderSummary(s) {
    var g = $("batchStats"); clear(g);
    g.appendChild(stat("Rows scored", s.rows_scored.toLocaleString()));
    g.appendChild(stat("Predicted failures", s.predicted_failures.toLocaleString(), s.predicted_failures ? "bad" : "good"));
    g.appendChild(stat("Warnings", s.warnings.toLocaleString(), s.warnings ? "warn" : "good"));
    g.appendChild(stat("Normal", s.low.toLocaleString(), "good"));
    g.appendChild(stat("Avg. failure prob.", s.avg_probability.toFixed(1) + "%"));
    if (s.accuracy !== null && s.accuracy !== undefined) {
      g.appendChild(stat("Accuracy vs. file labels", s.accuracy.toFixed(1) + "%", "good"));
      g.appendChild(stat("Real failures caught", s.failures_caught + " / " + s.actual_failures));
    }
    var notes = [];
    notes.push(s.flags_source === "file"
      ? "Failure-mode flags were read from your file."
      : "Your file has no complete set of flag columns, so HDF, PWF and OSF flags were derived from the sensor rules (TWF and RNF set to 0).");
    if (s.accuracy !== null && s.accuracy !== undefined) {
      notes.push("Accuracy is only a fair test on rows the model has not seen; the AI4I file includes its training data.");
    }
    if (s.rows_skipped) {
      notes.push(s.rows_skipped + " row(s) were skipped because of a missing or invalid value (CSV line" +
        (s.skipped_lines.length > 1 ? "s " : " ") + s.skipped_lines.join(", ") + (s.rows_skipped > s.skipped_lines.length ? ", …" : "") + ").");
    }
    $("batchNote").textContent = notes.join(" ");
    $("batchSummaryCard").hidden = false;
  }

  /* ---------- Table ---------- */
  function tag(risk) {
    var span = document.createElement("span");
    span.className = "tag " + (risk === "Critical" ? "bad" : risk === "Warning" ? "warn" : "ok");
    span.textContent = risk === "Critical" ? "Failure" : risk === "Warning" ? "Warning" : "Normal";
    return span;
  }

  function renderTable() {
    if (!result) return;
    var filter = $("batchFilter").value;
    var rows = result.rows.filter(function (r) { return filter === "all" || r["Risk level"] === filter; });
    var body = $("batchBody"); clear(body);
    rows.slice(0, MAX_SHOWN).forEach(function (r, i) {
      var tr = document.createElement("tr");
      var id = r["Product ID"] || r["UDI"] || String(i + 1);
      var vals = [id, r["Type"], Number(r["Air temperature [K]"]).toFixed(1), Number(r["Process temperature [K]"]).toFixed(1),
        r["Rotational speed [rpm]"], r["Torque [Nm]"], r["Tool wear [min]"], Math.round(r["Power [W]"])];
      vals.forEach(function (v) { var td = document.createElement("td"); td.textContent = v; tr.appendChild(td); });
      var tdR = document.createElement("td"); tdR.appendChild(tag(r["Risk level"])); tr.appendChild(tdR);
      var tdP = document.createElement("td"); tdP.textContent = r["Failure probability [%]"].toFixed(1) + "%"; tr.appendChild(tdP);
      var tdA = document.createElement("td"); tdA.textContent = r["Rule alerts"] || "-"; tr.appendChild(tdA);
      body.appendChild(tr);
    });
    if (!rows.length) {
      var tr = document.createElement("tr"); tr.className = "empty-row";
      var td = document.createElement("td"); td.colSpan = 11; td.textContent = "No rows match this filter.";
      tr.appendChild(td); body.appendChild(tr);
    }
    $("batchShown").textContent = "Showing " + Math.min(rows.length, MAX_SHOWN).toLocaleString() + " of " +
      rows.length.toLocaleString() + " rows. The downloaded file contains all " + result.rows.length.toLocaleString() + " rows.";
    $("batchTableCard").hidden = false;
  }
  $("batchFilter").addEventListener("change", renderTable);

  /* ---------- Results download ---------- */
  function csvCell(v) {
    if (v === null || v === undefined) return "";
    var s = String(v);
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  $("downloadResults").addEventListener("click", function () {
    if (!result) return;
    var cols = result.columns;
    var lines = [cols.map(csvCell).join(",")];
    result.rows.forEach(function (r) { lines.push(cols.map(function (c) { return csvCell(r[c]); }).join(",")); });
    var blob = new Blob(["﻿" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url; a.download = fileName + "_predictions.csv";
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  });
})();
