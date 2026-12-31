/*
 * BioTeva Monitor — aplicación (interfaz, cámara, ciclo de lectura).
 * Funciona igual como página local, app instalada (PWA) y extensión de Chrome.
 */
(function () {
  "use strict";

  const L = window.MonLogic, Seg = window.MonSeg;
  const $ = (sel, el) => (el || document).querySelector(sel);
  const $$ = (sel, el) => Array.from((el || document).querySelectorAll(sel));
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const HOUR = 3600000, DAY = 24 * HOUR;
  const SIM_W = 960, SIM_H = 540;

  const App = {
    store: null,
    settings: L.validateSettings({}).value,
    sensors: [L.defaultSensor("A"), L.defaultSensor("B")],
    running: false,
    nextAt: 0,
    lastCycleAt: null,
    busy: false,
    view: "dashboard",
    latest: {},
    prevThumbs: {},
    cam: { devices: [], streams: [], status: "off", error: "" },
    still: null,
    sim: { simulator: L.createSimulator(Date.now() % 100000), anomalies: {}, frame: null, frameAt: 0 },
    cal: { sensorId: "A", frozen: null, draft: null, field: "tempIn", drag: null, lastFrame: null, lastRect: null, candidates: null, candidatesAt: 0 },
    track: { state: {}, lastRealign: {}, lastPersist: 0, lastPreview: 0, tplRefreshed: {} },
    lastPurge: 0,
    wakeLock: null,
    installPrompt: null,
    isExtension: location.protocol === "chrome-extension:",
    chartRange: { preset: "24h", from: null, to: null, metric: "control", sensors: { A: true, B: true }, limits: true },
    histFilter: { from: null, to: null, sensor: "", page: 0 },
  };
  window.BioTevaMonitor = App; // depuración desde la consola

  // ─────────────────────────── utilidades ───────────────────────────

  function toast(msg, kind) {
    const host = $("#toasts");
    const el = document.createElement("div");
    el.className = "toast " + (kind || "");
    el.textContent = msg;
    host.appendChild(el);
    setTimeout(() => el.remove(), kind === "crit" ? 12000 : 6000);
  }

  const pad2 = (n) => (n < 10 ? "0" : "") + n;
  const fmtClock = (ms) => { const d = new Date(ms); return pad2(d.getHours()) + ":" + pad2(d.getMinutes()) + ":" + pad2(d.getSeconds()); };
  const toDateInput = (ms) => L.dayKey(ms);
  const sensorById = (id) => App.sensors.find((s) => s.id === id);
  const sevClass = (sev) => (sev === "CRITICAL" ? "crit" : sev === "WARNING" ? "warn" : "info");

  // Íconos del sistema de diseño: el estado nunca se comunica solo con color (color + ícono + palabra).
  const ICONS = {
    ok: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
    warn: '<path d="M12 3.5l9.5 16.5h-19z"/><path d="M12 10v4.5M12 17.2v.1"/>',
    crit: '<circle cx="12" cy="12" r="9"/><path d="M12 7.5v5.5M12 16.2v.1"/>',
    off: '<path d="M6 12h12"/>',
    info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5.5M12 7.8v.1"/>',
    up: '<path d="M12 19V5M6 11l6-6 6 6"/>',
    down: '<path d="M12 5v14M6 13l6 6 6-6"/>',
    flat: '<path d="M5 12h14M13 6l6 6-6 6"/>',
    lamp: '<path d="M9 18h6M10 21h4M12 3a6 6 0 0 0-3.5 10.9V16h7v-2.1A6 6 0 0 0 12 3z"/>',
  };
  const ico = (name, size) => '<svg width="' + (size || 18) + '" height="' + (size || 18) + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + (ICONS[name] || "") + "</svg>";

  const STATUS_UI = {
    NORMAL: { cls: "ok", box: "ok", icon: "ok", label: "Normal" },
    ATENCION: { cls: "warn", box: "warn", icon: "warn", label: "Atención" },
    FUERA_DE_RANGO: { cls: "crit", box: "crit", icon: "crit", label: "Fuera de límites" },
    SIN_DATOS: { cls: "off", box: "dashed", icon: "off", label: "Sin datos" },
    LECTURA_INCIERTA: { cls: "warn", box: "warn", icon: "warn", label: "Lectura dudosa" },
    CAMARA_DESCONECTADA: { cls: "crit", box: "crit", icon: "crit", label: "Cámara desconectada" },
    SENSOR_NO_DETECTADO: { cls: "crit", box: "crit", icon: "crit", label: "Sensor no visible" },
    SIN_LUZ: { cls: "warn", box: "warn", icon: "warn", label: "Sin luz" },
  };
  function statusChip(code) {
    const ui = STATUS_UI[code] || STATUS_UI.SIN_DATOS;
    return '<span class="chip ' + ui.cls + '">' + ico(ui.icon, 16) + esc(ui.label) + "</span>";
  }

  // ── formatos: coma decimal por defecto, horas «3:47 p. m.», tiempos «hace 2 min» ──
  App.ui = { decimal: "," };
  const fmt = (v, d) => { const s = L.num(v, d); return App.ui.decimal === "," ? s.replace(".", ",") : s; };
  /** Textos armados por la lógica («31.2 °C») con el separador decimal elegido. */
  const decTxt = (t) => (App.ui.decimal === "," ? String(t == null ? "" : t).replace(/(\d)\.(\d)/g, "$1,$2") : String(t == null ? "" : t));
  const fmtHour = (ms) => new Date(ms).toLocaleTimeString("es-CO", { hour: "numeric", minute: "2-digit" });
  const fmtDay = (ms) => {
    const k = L.dayKey(ms), now = Date.now();
    if (k === L.dayKey(now)) return "Hoy";
    if (k === L.dayKey(now - DAY)) return "Ayer";
    return new Date(ms).toLocaleDateString("es-CO", { weekday: "long", day: "numeric", month: "long" });
  };
  const fmtWhen = (ms) => (L.dayKey(ms) === L.dayKey(Date.now()) ? fmtHour(ms) : fmtDay(ms).toLowerCase() + ", " + fmtHour(ms));
  const fmtDur = (ms) => { const m = Math.max(0, Math.round(ms / 60000)); return m < 60 ? m + " min" : Math.floor(m / 60) + " h" + (m % 60 ? " " + (m % 60) + " min" : ""); };
  const fmtAgo = (ms) => { const d = Date.now() - ms; return d < 60000 ? "hace un momento" : d < DAY ? "hace " + fmtDur(d) : fmtWhen(ms); };
  const parseNum = (s) => { const n = Number(String(s == null ? "" : s).trim().replace(",", ".")); return String(s == null ? "" : s).trim() === "" || !isFinite(n) ? null : n; };
  function sevChip(sev) {
    const icon = sev === "CRITICAL" ? "⬣" : sev === "WARNING" ? "▲" : "i";
    return '<span class="chip ' + sevClass(sev) + '"><span class="chip-icon" aria-hidden="true">' + icon + "</span>" + esc(sev) + "</span>";
  }

  function download(blob, name) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
  }
  // Versión de la app (cámbiala junto con VERSION de sw.js al publicar).
  const APP_VERSION = "v33", APP_DATE = "31-dic-2026";
  const BACKUP_URL = "http://127.0.0.1:4479/api/backup";
  const u8ToB64 = (u8) => { let s = ""; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); };
  /** Tareas pesadas: si la app se cae a mitad de una, al reabrir se sabe cuál fue y no se repite en bucle. */
  const taskGet = (k) => { try { return JSON.parse(localStorage.getItem(k) || "null"); } catch (e) { return null; } };
  const taskSet = (k, v) => { try { if (v) localStorage.setItem(k, JSON.stringify(v)); else localStorage.removeItem(k); } catch (e) { /* sin localStorage */ } };
  async function heavyTask(name, fn) {
    taskSet("bt-task", { name, ts: Date.now() });
    try { const r = await fn(); const f = taskGet("bt-task-fail"); if (f && f.name === name) taskSet("bt-task-fail", null); return r; } finally { taskSet("bt-task", null); }
  }
  const taskBlocked = (name) => { const f = taskGet("bt-task-fail"); return !!(f && f.name === name && f.n >= 2 && Date.now() - f.ts < 12 * HOUR); };
  const gzip = async (text) => new Uint8Array(await new Response(new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer());
  /** Días con lecturas, del más antiguo a hoy. */
  async function daysWithData() {
    const out = [], now = Date.now();
    let t = await App.store.firstTs();
    while (t != null && t <= now) { const k = L.dayKey(t), b = L.dayBounds(k); if (await App.store.countRange(b.from, b.to)) out.push({ k, from: b.from, to: b.to }); t = b.to + 1; }
    return out;
  }
  /** Copia completa en un archivo comprimido: una línea con los ajustes y una por cada día. */
  async function fullBackupBlob() {
    const cs = new CompressionStream("gzip"), blob = new Response(cs.readable).blob(), w = cs.writable.getWriter(), enc = new TextEncoder();
    await w.write(enc.encode(JSON.stringify(await App.store.exportSettings()) + "\n"));
    for (const d of await daysWithData()) await w.write(enc.encode(JSON.stringify(await App.store.exportRange(d.from, d.to)) + "\n"));
    await w.close();
    return blob;
  }
  /** Restaura una o varias copias (.json antiguas o .json.gz nuevas) sin abrirlas enteras. */
  async function restoreFiles(files) {
    const sum = { readings: 0, events: 0 };
    const eat = async (o) => { const r = await App.store.importBackup(o); sum.readings += r.readings; sum.events += r.events; };
    for (const f of Array.from(files)) {
      let s = f.stream();
      if (/\.gz$/i.test(f.name)) s = s.pipeThrough(new DecompressionStream("gzip"));
      const rd = s.pipeThrough(new TextDecoderStream()).getReader();
      let parts = [], first = true, whole = false;
      for (;;) {
        const { value, done } = await rd.read();
        if (done) break;
        let chunk = value, i;
        if (first) { first = false; chunk = chunk.replace(/^\uFEFF/, ""); }
        while (!whole && (i = chunk.indexOf("\n")) >= 0) {
          const line = parts.concat(chunk.slice(0, i)).join("");
          let o = null;
          try { o = line.trim() ? JSON.parse(line) : null; } catch (e) { whole = true; break; } // .json con sangría: se junta entero
          parts = []; chunk = chunk.slice(i + 1);
          if (o) await eat(o);
        }
        parts.push(chunk);
      }
      const rest = parts.join("");
      if (rest.trim()) await eat(JSON.parse(rest));
    }
    App.hourCache = {};
    return sum;
  }
  /**
   * Copia de seguridad en una CARPETA DEL COMPUTADOR (la elegida y/o la del servicio local). Un archivo comprimido
   * por día (los días ya cerrados se guardan una sola vez), los ajustes, un Excel de 7 días y los reportes.
   * Se lee un día a la vez: juntar toda la historia en un solo archivo llenaba la memoria y cerraba la app.
   */
  function saveBackupToPc(reason) {
    if (!App.backupRun) App.backupRun = heavyTask("copia", () => runBackup(reason)).finally(() => { App.backupRun = null; });
    return App.backupRun;
  }
  async function runBackup(reason) {
    const now = Date.now(), targets = [], errs = [], saved = [];
    try {
      const name = await writeToSaveDir([]), have = {}, h = (await getSaveDir()).handle;
      for await (const [n, x] of h.entries()) if (x.kind === "file" && n.startsWith("bioteva-monitor_dia_")) have[n] = (await x.getFile()).lastModified;
      targets.push({ label: "carpeta «" + name + "»", have, daily: true, write: (f) => writeToSaveDir([f]) });
    } catch (e) { if (e.message !== "no hay carpeta elegida") errs.push(e.message); }
    const call = async (opt) => {
      const ctl = new AbortController(), to = setTimeout(() => ctl.abort(), 60000);
      try { const r = await fetch(BACKUP_URL, Object.assign({ signal: ctl.signal }, opt)), j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || "HTTP " + r.status); return j; }
      catch (e) { throw new Error(e.name === "AbortError" ? "el servicio local tardó demasiado" : /fetch/i.test(e.message) ? "no hay carpeta elegida ni servicio local (puerto 4479)" : e.message); } finally { clearTimeout(to); }
    };
    try {
      const j = await call({}), have = {};
      (j.files || []).forEach((f) => { have[f.name] = f.mtime; });
      targets.push({ label: j.dir || "el computador", have, daily: !!j.daily, write: (f) => call({ method: "POST", headers: { "content-type": "application/json", "x-bioteva": "1" }, body: JSON.stringify({ files: [f.bytes ? { name: f.name, base64: u8ToB64(f.bytes) } : f] }) }) });
      if (!j.daily) logProblem("guardado", "El servicio local es de una versión anterior y no guarda la copia por días: reinstala el paquete " + APP_VERSION + ".");
    } catch (e) { if (!targets.length) errs.push(e.message); }
    const live = () => targets.filter((t) => !t.dead);
    const put = async (f, list) => { for (const t of list || live()) { try { await t.write(f); saved.push(f.name); } catch (e) { t.dead = true; errs.push(t.label + ": " + e.message); } } };
    const total = await App.store.countReadings();
    if (live().some((t) => t.daily)) {
      for (const d of await daysWithData()) {
        const name = "bioteva-monitor_dia_" + d.k + ".json.gz", need = live().filter((t) => t.daily && !(t.have[name] > d.to));
        if (need.length) await put({ name, bytes: await gzip(JSON.stringify(await App.store.exportRange(d.from, d.to))) }, need);
      }
      const st = await App.store.exportSettings();
      st.appVersion = APP_VERSION; st.reason = reason;
      await put({ name: "bioteva-monitor_ajustes_" + stamp() + ".json", text: JSON.stringify(st) }, live().filter((t) => t.daily));
    }
    if (live().length) {
      const base = "bioteva-monitor_" + stamp() + "_" + String(reason).replace(/[^\w-]/g, ""), from = now - 7 * DAY;
      try { const y = L.dayKey(now - DAY); await put({ name: "bioteva-monitor_" + y + "_reporte.html", text: await buildDayReportHtml(y) }); } catch (e) { /* sin reporte */ }
      try {
        const rs = (await App.store.readingsRange(from, now)).sort((a, b) => a.ts - b.ts || (a.sensorId < b.sensorId ? -1 : 1)), es = (await App.store.eventsRange(from, now)).sort((a, b) => a.ts - b.ts);
        await put({ name: base + ".xlsx", bytes: new Uint8Array(await buildWorkbook(rs, es, App.sensors, App.settings, from, now)) });
      } catch (e) { /* sin Excel: quedan los datos por día */ }
      await put({ name: "bioteva-monitor_" + stamp() + "_problemas.html", text: await buildProblemsHtml(7) });
      try { await put({ name: "bioteva-monitor_" + stamp() + "_diagnostico.json", text: JSON.stringify(await buildDiagnostics()) }, live().filter((t) => t.daily)); } catch (e) { /* opcional */ }
    }
    const okT = live().filter((t) => t.daily);
    if (!okT.length) {
      const m = errs[0] || "el servicio local es de una versión anterior: reinstala el paquete " + APP_VERSION;
      logProblem("guardado", "No se guardó la copia diaria: " + m);
      throw new Error(m);
    }
    const info = { ts: now, reason, dir: okT[0].label, files: Array.from(new Set(saved)), readings: total };
    await App.store.setKV("lastPcBackup", info);
    App.backupError = null; App.backupDirOk = true;
    return info;
  }
  /**
   * Reporte de un día en HTML autónomo: hallazgos en lenguaje claro, tarjetas con cifras, gráficas
   * (OUT/IN y humedad), barra de estados (confiable / sin luz / no visible / dudosa), tabla por hora y
   * glosario. Se guarda solo cada día en Documentos › BioTeva-Monitor-Respaldos y se puede descargar.
   */
  async function buildDayReportHtml(dayKeyStr) {
    const S = App.settings, b = L.dayBounds(dayKeyStr);
    const rows = (await App.store.readingsRange(b.from, b.to)).filter((r) => r.source !== "simulation").sort((a, c) => a.ts - c.ts);
    const ana = L.analyzePeriod(rows, App.sensors, S, b.from, b.to);
    const f1 = (v, d) => (v == null || !isFinite(v) ? "–" : fmt(v, d == null ? 1 : d));
    const COLORS = { ok: "#2E7D32", SIN_LUZ: "#6B5B4C", SENSOR_NO_DETECTADO: "#C62828", LECTURA_INCIERTA: "#B26A00", other: "#D2C5A8" };
    const stateBar = (a) => {
      const parts = [["Confiable", a.reliable, COLORS.ok], ["Sin luz", a.byStatus.SIN_LUZ || 0, COLORS.SIN_LUZ], ["Sensor no visible", a.byStatus.SENSOR_NO_DETECTADO || 0, COLORS.SENSOR_NO_DETECTADO], ["Dudosa", a.byStatus.LECTURA_INCIERTA || 0, COLORS.LECTURA_INCIERTA]];
      const other = Math.max(0, a.total - parts.reduce((t, p) => t + p[1], 0));
      if (other) parts.push(["Otra", other, COLORS.other]);
      let x = 0;
      const W = 600, segs = parts.filter((p) => p[1]).map((p) => { const w = (W * p[1]) / Math.max(1, a.total); const r = '<rect x="' + x.toFixed(1) + '" y="0" width="' + w.toFixed(1) + '" height="22" fill="' + p[2] + '"><title>' + esc(p[0]) + ": " + p[1] + "</title></rect>"; x += w; return r; }).join("");
      return '<svg viewBox="0 0 600 22" width="100%" height="22" role="img" aria-label="Estado de las lecturas">' + segs + "</svg>" +
        '<div class="legend">' + parts.filter((p) => p[1]).map((p) => '<span><i style="background:' + p[2] + '"></i>' + esc(p[0]) + " " + Math.round((100 * p[1]) / Math.max(1, a.total)) + " % (" + p[1] + ")</span>").join("") + "</div>";
    };
    const hourBars = (a) => { // % confiable por hora: muestra de un vistazo las horas en que no se pudo leer
      const W = 600, H = 90, bw = W / 24;
      return '<svg viewBox="0 0 600 112" width="100%" role="img" aria-label="Porcentaje de lecturas confiables por hora">' +
        a.hours.map((x) => { const p = x.n ? x.reliable / x.n : 0, h = Math.max(x.n ? 2 : 0, p * H); return '<rect x="' + (x.h * bw + 2).toFixed(1) + '" y="' + (H - h).toFixed(1) + '" width="' + (bw - 4).toFixed(1) + '" height="' + h.toFixed(1) + '" fill="' + (p >= 0.8 ? COLORS.ok : p >= 0.4 ? COLORS.LECTURA_INCIERTA : COLORS.SENSOR_NO_DETECTADO) + '"><title>' + pad2(x.h) + ":00 · " + Math.round(p * 100) + " % confiables de " + x.n + "</title></rect>"; }).join("") +
        [0, 6, 12, 18].map((h) => '<text x="' + (h * bw + 2) + '" y="106" font-size="11" fill="#6B5B4C">' + pad2(h) + ":00</text>").join("") +
        '<line x1="0" x2="600" y1="' + H + '" y2="' + H + '" stroke="#D2C5A8"/></svg>';
    };
    const card = (lbl, v, sub) => '<div class="card"><span>' + esc(lbl) + "</span><b>" + v + "</b>" + (sub ? "<small>" + esc(sub) + "</small>" : "") + "</div>";
    const ser = (sid, k) => L.series(rows, sid, k, b.from, b.to, 300).map((p) => ({ t: p.t, v: p.v }));
    const gGap = Math.max(3 * L.maxIntervalSec(S) * 1000, 30 * 60000);
    const sections = ana.map((a) => {
      const s = sensorById(a.sensorId), ck = a.controlKey, oth = ck === "tempOut" ? "tempIn" : "tempOut";
      return '<section><h2>' + esc(a.sensorName) + "</h2>" +
        '<div class="cards">' +
          card("Lecturas", String(a.total), "confiables: " + a.reliable + " (" + (a.reliablePct == null ? "–" : Math.round(a.reliablePct)) + " %)") +
          card("OUT · sonda", f1(a.stats.tempOut.mean) + " °C", "mín " + f1(a.stats.tempOut.min) + " · máx " + f1(a.stats.tempOut.max)) +
          card("IN · aparato", f1(a.stats.tempIn.mean) + " °C", "mín " + f1(a.stats.tempIn.min) + " · máx " + f1(a.stats.tempIn.max)) +
          card("Humedad", f1(a.stats.humidity.mean, 0) + " %", "mín " + f1(a.stats.humidity.min, 0) + " · máx " + f1(a.stats.humidity.max, 0)) +
          card("Tus límites", s.tempMin == null && s.tempMax == null ? "sin configurar" : f1(s.tempMin) + "–" + f1(s.tempMax) + " °C", a.outOfRange ? a.outOfRange + " lecturas fuera" : "") +
        "</div>" +
        "<h3>Lo que muestran los datos</h3><ul class=\"findings\">" + a.findings.map((f) => '<li class="' + f.level + '">' + esc(f.text) + "</li>").join("") + "</ul>" +
        "<h3>¿Se pudo leer? Estado de cada lectura</h3>" + stateBar(a) +
        "<h3>Temperatura del día · OUT (línea) e IN (punteada)</h3>" +
        boxChartSvg({ id: "r" + a.sensorId, pts: ser(a.sensorId, ck), cmp: ser(a.sensorId, oth), from: b.from, to: b.to, mn: s.tempMin, mx: s.tempMax, unit: "°C", dec: 1, gapMs: gGap, minSpan: 2, h: 240, noNow: true, label: "Temperatura de " + a.sensorName }) +
        "<h3>Humedad del día</h3>" +
        boxChartSvg({ id: "rh" + a.sensorId, pts: ser(a.sensorId, "humidity"), cmp: null, from: b.from, to: b.to, mn: s.humMin, mx: s.humMax, unit: "%", dec: 0, gapMs: gGap, minSpan: 10, h: 150, noNow: true, label: "Humedad de " + a.sensorName }) +
        "<h3>% de lecturas confiables por hora</h3>" + hourBars(a) +
        "<h3>Tabla por hora</h3><table><thead><tr><th>Hora</th><th>Lecturas</th><th>% confiables</th><th>Sin luz</th><th>No visible</th><th>OUT prom</th><th>IN prom</th><th>HR prom</th></tr></thead><tbody>" +
          a.hours.map((x) => "<tr><td>" + pad2(x.h) + ":00</td><td>" + x.n + "</td><td>" + (x.n ? Math.round((100 * x.reliable) / x.n) + " %" : "–") + "</td><td>" + x.dark + "</td><td>" + x.notSeen + "</td><td>" + f1(x.tempOut) + "</td><td>" + f1(x.tempIn) + "</td><td>" + f1(x.humidity, 0) + "</td></tr>").join("") +
        "</tbody></table></section>";
    }).join("");
    return '<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>BioTeva · Reporte ' + esc(dayKeyStr) + "</title><style>" +
      ":root{--bg:#FAF6EE;--surface:#fff;--line:#E2D8C3;--text:#4A3728;--muted:#6B5B4C;--brand:#1A4D2E;--ok:#2E7D32;--ok-bg:#E6F2E3;--warn:#B26A00;--crit:#C62828}" +
      "body{margin:0;background:var(--bg);color:var(--text);font:15px/1.5 system-ui,Segoe UI,sans-serif}main{max-width:980px;margin:0 auto;padding:24px 16px}" +
      "h1{color:var(--brand);margin:0 0 4px}h2{color:var(--brand);border-bottom:2px solid var(--line);padding-bottom:4px;margin-top:36px}h3{margin:22px 0 8px;font-size:15px}" +
      ".cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px}.card{background:var(--surface);border:1px solid var(--line);border-radius:10px;padding:10px 12px;display:flex;flex-direction:column}.card span{font-size:12px;color:var(--muted)}.card b{font-size:22px}.card small{color:var(--muted)}" +
      ".findings{padding-left:0;list-style:none}.findings li{margin:6px 0;padding:8px 12px;border-radius:8px;background:var(--surface);border-left:5px solid var(--line)}.findings .ok{border-color:var(--ok)}.findings .warn{border-color:var(--warn)}.findings .crit{border-color:var(--crit)}" +
      ".legend{display:flex;flex-wrap:wrap;gap:12px;font-size:13px;margin:6px 0}.legend i{display:inline-block;width:12px;height:12px;border-radius:3px;margin-right:5px;vertical-align:-1px}" +
      "table{border-collapse:collapse;width:100%;font-size:13px;background:var(--surface)}th,td{border:1px solid var(--line);padding:4px 8px;text-align:right}th:first-child,td:first-child{text-align:left}" +
      "svg{max-width:100%;height:auto}.gloss dt{font-weight:700;margin-top:8px}.gloss dd{margin:0 0 0 14px;color:var(--muted)}footer{margin-top:40px;color:var(--muted);font-size:12px}" +
      "</style></head><body><main><h1>Reporte ambiental · " + esc(dayKeyStr) + "</h1><p>BioTeva Monitor " + APP_VERSION + " · generado " + esc(L.fmtDateTime(Date.now())) + " · " + rows.length + " lecturas reales (sin simulación).</p>" +
      (sections || "<p>No hay lecturas este día.</p>") +
      '<h2>Cómo leer este reporte</h2><dl class="gloss">' +
        "<dt>OUT · sonda</dt><dd>Temperatura en la punta del cable (dentro de la caja). Es la temperatura de control.</dd>" +
        "<dt>IN · aparato</dt><dd>Temperatura del aire donde está la pantalla del termohigrómetro (el cuarto).</dd>" +
        "<dt>Lectura confiable</dt><dd>Dígitos leídos con confianza y coherentes con las lecturas anteriores. Solo estas cuentan en promedios y gráficas.</dd>" +
        "<dt>Sin luz</dt><dd>La pantalla estaba demasiado oscura para leerla. Se resuelve con una luz cerca de los sensores en las lecturas de noche.</dd>" +
        "<dt>Sensor no visible</dt><dd>La imagen no se parece a la de la calibración (sensor o cámara movidos, algo tapando, oscuridad).</dd>" +
        "<dt>Promedio, mínimo, máximo, desviación</dt><dd>Calculados solo con lecturas confiables. La desviación indica cuánto varió la temperatura alrededor del promedio.</dd>" +
      "</dl><footer>La app no inventa límites para los grillos ni afirma causas: los límites los define la persona y los hallazgos describen lo medido.</footer></main></body></html>";
  }

  /**
   * Paquete de diagnóstico (.json) para analizar fallas en otro computador: versión, configuración,
   * calibración, bitácora de cierres/pausas con la causa de Windows, problemas, análisis de 3 días,
   * eventos, lecturas recientes, aprendizaje y recortes de la pantalla del sensor (dudosos y buenos).
   * No incluye contraseñas ni tokens.
   */
  async function buildDiagnostics() {
    const now = Date.now(), S = App.settings;
    let power = null;
    try { power = window.MonThermalUI && window.MonThermalUI.api ? await window.MonThermalUI.api("GET", "/api/power") : null; } catch (e) { power = { error: e.message }; }
    const days = [2, 1, 0].map((d) => L.dayKey(now - d * DAY));
    const analysis = {};
    for (const k of days) { const b = L.dayBounds(k); const rs = (await App.store.readingsRange(b.from, b.to)).filter((r) => r.source !== "simulation"); analysis[k] = L.analyzePeriod(rs, App.sensors, S, b.from, b.to).map((a) => ({ sensor: a.sensorName, total: a.total, reliablePct: a.reliablePct, byStatus: a.byStatus, gaps: a.gaps, findings: a.findings.map((f) => f.text), hours: a.hours.map((h) => [h.h, h.n, h.reliable, h.dark, h.notSeen, h.uncertain]) })); }
    const evs = await App.store.eventsRange(now - 7 * DAY, now), evCount = {};
    evs.forEach((e) => { const k = e.type + "|" + (e.sensorId || ""); evCount[k] = (evCount[k] || 0) + 1; });
    const recent = (await App.store.readingsRange(now - 6 * HOUR, now)).slice(-400).map((r) => ({ ts: r.ts, s: r.sensorId, st: r.status, raw: r.rawText, conf: r.confidence, in: r.tempIn, out: r.tempOut, hr: r.humidity, cond: r.condition }));
    const sensors = App.sensors.map((s) => ({ id: s.id, name: s.name, enabled: s.enabled, controlTemp: s.controlTemp, tempMin: s.tempMin, tempMax: s.tempMax, humMin: s.humMin, humMax: s.humMax, limitsDefault: s.limitsDefault,
      calibration: { quad: s.calibration.quad, fields: s.calibration.fields, slantDeg: s.calibration.slantDeg, lightSegments: s.calibration.lightSegments, fixedLayout: s.calibration.fixedLayout, layoutAdj: s.calibration.layoutAdj, anchor: s.calibration.anchor, tracking: !!(s.calibration.track && s.calibration.track.tpl) } }));
    const learnStats = App.sensors.map((s) => { const m = App.learn.samples.filter((x) => x.s === s.id); return { sensor: s.name, samples: m.length, typed: m.filter((x) => x.w >= 3).length, accuracy: m.length >= 20 ? Seg.learnAccuracy(m, 300) : null }; });
    const cam = App.cam.streams[0], track = cam && cam.stream.getVideoTracks()[0];
    return { kind: "bioteva-diagnostico", version: APP_VERSION, generatedAt: now, generatedLocal: L.fmtDateTime(now), userAgent: navigator.userAgent, extension: !!App.isExtension, running: !!App.running,
      camera: { status: App.cam.status, error: App.cam.error, label: cam ? cam.label : null, settings: track && track.getSettings ? track.getSettings() : null, capabilities: track && track.getCapabilities ? Object.keys(track.getCapabilities()) : null, permission: await camPermission() },
      settings: S, sensors, lifecycle: (App.lifecycle || []).slice(-120), memory: (App.memLog || []).slice(-72), problems: (App.problems || []).slice(-150), power, analysis, events7d: evCount, recentReadings: recent, learning: { stats: learnStats, net: !!Seg.digitNet(), samples: App.learn.samples.filter((x) => x.g).concat(App.learn.samples.filter((x) => !x.g).slice(-1500)) }, lcdSamples: App.lcdSamples };
  }
  async function diagnosticsText(d) {
    const lines = ["BioTeva Monitor " + d.version + " · diagnóstico " + d.generatedLocal, "Cámara: " + d.camera.status + (d.camera.error ? " (" + d.camera.error + ")" : "") + " · permiso " + d.camera.permission];
    (d.power && d.power.warnings || []).forEach((w) => lines.push("⚠ " + w));
    (d.lifecycle || []).filter((x) => x.kind !== "inicio").slice(-8).forEach((x) => lines.push("• " + x.text));
    if (d.power && d.power.events) d.power.events.slice(0, 10).forEach((e) => lines.push("  Windows " + L.fmtDateTime(e.ts) + ": " + e.what));
    Object.keys(d.analysis).forEach((k) => d.analysis[k].forEach((a) => lines.push(k + " " + a.sensor + ": " + a.total + " lecturas, " + (a.reliablePct == null ? 0 : Math.round(a.reliablePct)) + " % confiables")));
    return lines.join("\n");
  }

  const PROBLEM_ACTIONS = {
    CAMERA_FAILURE: "Revisa que la cámara esté conectada y con permiso («Permitir», no «Permitir esta vez»). Toca «Activar cámara».",
    SENSOR_NOT_DETECTED: "La imagen no se parece a la calibración: revisa que nada tape el sensor, que la cámara no se haya movido y que haya luz. Si se movió, recalibra.",
    TOO_DARK: "Pon una luz cerca de los sensores para las lecturas de noche.",
    POSSIBLE_DISCONNECTION: "La pantalla del sensor no muestra dígitos: revisa la pila del HTC-2 o que no esté tapado.",
    OCR_UNCERTAIN: "Dígitos poco claros: acerca la cámara, mejora el enfoque (Ajustes → Cámara) o recalibra escribiendo los valores reales.",
    OCR_FAILURE: "No se pudo leer: recalibra ese sensor.",
    LOW_CONFIDENCE: "Lecturas dudosas seguidas: recalibra o mejora la luz/enfoque.",
    DATA_GAP: "Hubo minutos sin lecturas: deja la app abierta, el computador sin suspender y la cámara con permiso.",
    POSSIBLE_STALE_READING: "El valor no cambia: revisa que la pantalla del sensor esté encendida y la imagen no esté congelada.",
    TEMPERATURE_ABOVE_LIMIT: "Temperatura sobre tu límite: revisa la caja.",
    TEMPERATURE_BELOW_LIMIT: "Temperatura bajo tu límite: revisa la caja y la lámpara de calor.",
  };
  /** Resumen de problemas de los últimos días: eventos agrupados + fallas de la app, con qué hacer. */
  async function buildProblemsHtml(days) {
    const now = Date.now(), from = now - days * DAY;
    const evs = (await App.store.eventsRange(from, now)).filter((e) => e.source !== "simulation" && (e.severity !== "INFO" || ["DATA_GAP", "OCR_UNCERTAIN"].indexOf(e.type) >= 0));
    const groups = {};
    evs.forEach((e) => { const k = e.type + "|" + (e.sensorId || ""); const g = (groups[k] = groups[k] || { type: e.type, sensorId: e.sensorId, n: 0, first: e.ts, last: e.ts, sample: e.description, sev: e.severity }); g.n++; g.first = Math.min(g.first, e.ts); g.last = Math.max(g.last, e.ts); if (e.severity === "CRITICAL") g.sev = "CRITICAL"; });
    const rows = Object.values(groups).sort((a, b) => (a.sev === "CRITICAL" ? -1 : 0) - (b.sev === "CRITICAL" ? -1 : 0) || b.n - a.n);
    const probs = (App.problems || []).filter((p) => p.lastTs >= from).slice().reverse();
    const e = (s) => esc(String(s == null ? "" : s));
    return '<!doctype html><html lang="es"><head><meta charset="utf-8"><title>BioTeva · Resumen de problemas</title><style>body{font:14px/1.5 system-ui,sans-serif;margin:24px;color:#4A3728;background:#FAF6EE}h1{color:#1A4D2E}table{border-collapse:collapse;width:100%;background:#fff;margin:10px 0 24px}th,td{border:1px solid #E2D8C3;padding:6px 8px;vertical-align:top;text-align:left}th{background:#F5EED9}.CRITICAL{color:#C62828;font-weight:700}.WARNING{color:#B26A00}</style></head><body>' +
      "<h1>Resumen de problemas · últimos " + days + " días</h1><p>BioTeva Monitor " + APP_VERSION + " · generado " + e(L.fmtDateTime(now)) + ". Cada fila agrupa un mismo problema: cuántas veces, desde y hasta cuándo, un ejemplo y qué hacer.</p>" +
      "<h2>Problemas detectados en las lecturas</h2>" + (rows.length ? "<table><thead><tr><th>Problema</th><th>Sensor</th><th>Veces</th><th>Primera vez</th><th>Última vez</th><th>Qué hacer</th><th>Ejemplo</th></tr></thead><tbody>" +
        rows.map((g) => '<tr><td class="' + g.sev + '">' + e(L.EVENT_LABELS[g.type] || g.type) + "</td><td>" + e(g.sensorId ? (sensorById(g.sensorId) || {}).name : "") + "</td><td>" + g.n + "</td><td>" + e(L.fmtDateTime(g.first)) + "</td><td>" + e(L.fmtDateTime(g.last)) + "</td><td>" + e(PROBLEM_ACTIONS[g.type] || "") + "</td><td>" + e(g.sample) + "</td></tr>").join("") + "</tbody></table>" : "<p>Sin problemas en las lecturas.</p>") +
      "<h2>Fallas de la app (cámara, guardado, programa)</h2>" + (probs.length ? "<table><thead><tr><th>Tipo</th><th>Mensaje</th><th>Veces</th><th>Desde</th><th>Hasta</th></tr></thead><tbody>" +
        probs.map((p) => "<tr><td>" + e(p.kind) + "</td><td>" + e(p.message) + "</td><td>" + p.count + "</td><td>" + e(L.fmtDateTime(p.ts)) + "</td><td>" + e(L.fmtDateTime(p.lastTs)) + "</td></tr>").join("") + "</tbody></table>" : "<p>Sin fallas registradas.</p>") +
      "</body></html>";
  }

  /** Resumen de un día en texto corto (para Telegram / correo): cifras por caja y hallazgos principales. */
  async function dailySummaryText(dayKeyStr) {
    const b = L.dayBounds(dayKeyStr), S = App.settings;
    const rows = (await App.store.readingsRange(b.from, b.to)).filter((r) => r.source !== "simulation");
    const ana = L.analyzePeriod(rows, App.sensors, S, b.from, b.to);
    const f = (v, d) => (v == null || !isFinite(v) ? "–" : fmt(v, d == null ? 1 : d));
    const lines = ["Día " + dayKeyStr + " · " + rows.length + " lecturas guardadas"];
    ana.forEach((a) => {
      lines.push("", "🧺 " + a.sensorName + ": " + (a.reliablePct == null ? 0 : Math.round(a.reliablePct)) + " % de lecturas confiables",
        "   OUT " + f(a.stats.tempOut.min) + "–" + f(a.stats.tempOut.max) + " °C (prom. " + f(a.stats.tempOut.mean) + ")" + " · IN prom. " + f(a.stats.tempIn.mean) + " °C · HR " + f(a.stats.humidity.min, 0) + "–" + f(a.stats.humidity.max, 0) + " %",
        "   " + (a.outOfRange ? "⚠️ " + a.outOfRange + " lecturas fuera de tus límites" : "Dentro de tus límites") + (a.tempMin != null ? " (" + f(a.tempMin) + "–" + f(a.tempMax) + " °C)" : ""));
      a.findings.filter((x) => x.level === "crit" || x.level === "warn").slice(0, 3).forEach((x) => lines.push("   • " + x.text));
    });
    const pend = await pendingInputs();
    if (pend.length) lines.push("", "📝 Requiere tu atención:", ...pend.map((p) => "• " + p.title));
    lines.push("", "Reporte completo con gráficas: carpeta de reportes del computador.");
    return lines.join("\n");
  }
  /** Envía al servicio local (que lo reenvía por Telegram/correo). Silencioso si el servicio no está. */
  function sendSummary(kind, key, text) {
    const api = window.MonThermalUI && window.MonThermalUI.api;
    if (!api) return Promise.resolve(null);
    return api("POST", "/api/summary", { kind, key, text }).catch(() => null);
  }
  /** Una vez al día manda el resumen de AYER; cada 6 h (o si cambian) manda los pendientes. */
  async function summaryCheck() {
    try {
      const y = L.dayKey(Date.now() - DAY), sent = await App.store.getKV("summarySent");
      if (sent !== y && (await App.store.countReadings()) > 0) {
        const r = await sendSummary("daily", y, await dailySummaryText(y));
        if (r && (r.telegram === "enviado" || r.email === "enviado" || r.skipped)) await App.store.setKV("summarySent", y);
      }
      const pend = await pendingInputs();
      const ids = pend.map((p) => p.id).sort().join(","), half = Math.floor(Date.now() / (6 * HOUR));
      if (ids && (ids !== App.lastPendingIds || half !== App.lastPendingHalf)) {
        App.lastPendingIds = ids; App.lastPendingHalf = half;
        await sendSummary("pending", ids + "|" + half, pend.map((p) => "• " + p.title + "\n  " + p.text).join("\n"));
      }
    } catch (e) { logProblem("resumen", "No se pudo armar el resumen: " + e.message); }
  }

  /**
   * Informe semanal: analiza los 7 días, dibuja las gráficas y arma el correo, el informe completo (HTML con
   * todo adentro) y el Excel. Lee un día a la vez para no llenar la memoria con las lecturas de dos semanas.
   */
  async function buildWeekly(from, to) {
    const Wk = window.MonWeekly, S = App.settings, now = Date.now(), days = [], prev = [];
    const load = async (t, n, out) => { for (let i = 0; i < n; i++) { const d = new Date(t), k = L.dayKey(new Date(d.getFullYear(), d.getMonth(), d.getDate() + i).getTime()), b = L.dayBounds(k); out.push(Wk.day(await App.store.readingsRange(b.from, b.to), App.sensors, S, k)); } };
    const f = new Date(from);
    await load(from, 7, days);
    await load(new Date(f.getFullYear(), f.getMonth(), f.getDate() - 7).getTime(), 7, prev);
    let dv = null;
    try { dv = await window.MonThermalUI.api("GET", "/api/weekly/events?from=" + from + "&to=" + to); } catch (e) { /* sin servicio local: el informe sale sin equipos */ }
    const events = (await App.store.eventsRange(from, to)).filter((e) => e.source !== "simulation");
    const w = Wk.week(days, prev, App.sensors, S, { now, from, to, events, devices: dv ? dv.events.filter((e) => e.box_id !== "alertas" || e.reason === "ALERTA") : [], boxNames: dv ? dv.names : {}, devicesCut: !!(dv && dv.cut) });
    const png = (g) => { const c = document.createElement("canvas"); c.width = g.w * 2; c.height = g.h * 2; const x = c.getContext("2d"); x.scale(2, 2); g.draw(x); return c.toDataURL("image/png").split(",")[1]; };
    const images = Wk.charts(w).map((g) => ({ cid: g.id, base64: png(g) })), poster = png(Wk.poster(w));
    const full = Wk.html(w, { full: true, version: APP_VERSION, img: (id) => "data:image/png;base64," + images.find((i) => i.cid === id).base64 });
    const name = "bioteva-monitor_semana_" + L.dayKey(from), attachments = [{ name: name + ".html", base64: u8ToB64(new TextEncoder().encode(full)) }];
    let note = "Adjuntos: informe completo";
    if (w.total) {
      try {
        const rs = []; for (const d of days) rs.push(...(await App.store.readingsRange(d.from, d.to)).filter((r) => r.source !== "simulation"));
        const xl = u8ToB64(new Uint8Array(await buildWorkbook(rs.sort((a, b) => a.ts - b.ts), events.sort((a, b) => a.ts - b.ts), App.sensors, S, from, Math.min(to, now))));
        if (xl.length < 15e6) { attachments.push({ name: name + ".xlsx", base64: xl }); note += " y Excel con todas las lecturas."; } else note += ". El Excel de la semana pesa demasiado para el correo: descárgalo desde la app.";
      } catch (e) { note += ". No se pudo armar el Excel."; logProblem("informe", "Excel semanal: " + e.message); }
    }
    return { w, name, full, mail: { subject: Wk.subject(w), text: Wk.text(w), html: Wk.html(w, { version: APP_VERSION, note, img: (id) => "cid:" + id }), images, attachments, poster, caption: Wk.caption(w) } };
  }
  /** Revisa si toca el informe semanal. Si el envío falla (sin internet, clave mala) lo reintenta cada 30 min. */
  async function weeklyCheck() {
    if (App.weeklyBusy) return null;
    App.weeklyBusy = true;
    try {
      const api = window.MonThermalUI && window.MonThermalUI.api;
      let i = null;
      try { i = api ? await api("GET", "/api/weekly") : null; } catch (e) { return null; }
      if (!i || !i.enabled || !i.ready || i.sent || (await App.store.countReadings()) === 0) return null;
      if (taskBlocked("informe")) return null;
      const r = await heavyTask("informe", () => buildWeekly(i.due.from, i.due.to));
      // Sin lecturas puede ser otra ventana de la app con su propia base: se le da tiempo a la que sí tiene datos.
      if (!r.w.total && Date.now() - i.due.at < 6 * HOUR) return null;
      const s = await api("POST", "/api/weekly", Object.assign({ key: i.due.key }, r.mail));
      if (!s.ok && !s.busy) logProblem("informe", "No se envió el informe semanal: " + s.error);
      if (s.ok && !s.skipped) await saveWeekly(r);
      return s;
    } catch (e) { logProblem("informe", "No se pudo enviar el informe semanal: " + e.message); return { ok: false, error: e.message }; } finally { App.weeklyBusy = false; }
  }
  /** «Lo último que ha pasado»: valores de ahora, últimas 24 h y cierres recientes, en texto corto. */
  async function recentText() {
    const now = Date.now(), rs = (await App.store.readingsRange(now - DAY, now)).filter((r) => r.source !== "simulation").sort((a, b) => a.ts - b.ts);
    const o = ["🟢 BioTeva Monitor " + APP_VERSION + " quedó instalado y funcionando.", "", "Lo último que ha pasado (24 horas):"];
    for (const s of App.sensors.filter((x) => x.enabled)) {
      const ck = L.controlKey(s), mine = rs.filter((r) => r.sensorId === s.id), ok = mine.filter((r) => r[ck] != null), d = L.describe(ok.map((r) => r[ck])), last = ok[ok.length - 1];
      if (!mine.length) { const lr = await App.store.lastReading(s.id); o.push("• " + s.name + ": sin lecturas" + (lr ? " (la última fue " + L.fmtDateTime(lr.ts) + ")" : "") + "."); continue; }
      if (!last) { o.push("• " + s.name + ": " + mine.length + " lecturas, ninguna confiable. Revisa la luz y la cámara."); continue; }
      o.push("• " + s.name + ": " + fmt(last[ck]) + " °C" + (last.humidity != null ? " y " + fmt(last.humidity, 0) + " % de humedad" : "") + " (" + L.fmtDateTime(last.ts) + "). En 24 h: de " + fmt(d.min) + " a " + fmt(d.max) + " °C; " + Math.round((100 * ok.length) / mine.length) + " % de lecturas confiables.");
    }
    const lc = (App.lifecycle || []).filter((x) => x.kind !== "inicio" && x.ts > now - 3 * DAY).slice(-4);
    if (lc.length) { o.push("", "Cierres y pausas de los últimos 3 días:"); lc.forEach((x) => o.push("• " + x.text)); }
    o.push("", "Sigue el informe de los últimos 7 días: imagen, PDF y Excel.");
    return decTxt(o.join("\n")).slice(0, 3900);
  }
  /** Al instalar una versión nueva: un solo envío por Telegram con lo último y los últimos 7 días. Si falta la clave, espera a que se escriba. */
  async function installReport() {
    if (App.weeklyBusy) return null;
    const p = await App.store.getKV("installReport"), api = window.MonThermalUI && window.MonThermalUI.api;
    if (!p || p.done || !api || taskBlocked("informe")) return null;
    App.weeklyBusy = true;
    try {
      let i = null;
      try { i = await api("GET", "/api/weekly"); } catch (e) { return null; }
      if (!i || (i.channels || []).indexOf("telegram") < 0 || (await App.store.countReadings()) === 0) return null;
      const r = await heavyTask("informe", () => buildWeekly(...last7()));
      const s = await api("POST", "/api/weekly", Object.assign({ key: "instalacion-" + p.v, only: "telegram", intro: await recentText() }, r.mail));
      if (s.ok) { await App.store.setKV("installReport", { v: p.v, done: Date.now() }); if (!s.skipped) toast("Se envió por Telegram el resumen y el informe de los últimos 7 días."); }
      else if (!s.busy) logProblem("informe", "No se envió el informe de instalación: " + s.error);
      return s;
    } catch (e) { logProblem("informe", "No se pudo enviar el informe de instalación: " + e.message); return null; } finally { App.weeklyBusy = false; }
  }
  /** Deja copia del informe en la carpeta de reportes del computador. */
  async function saveWeekly(r) {
    const files = [{ name: r.name + ".html", text: r.full }];
    try { await writeToSaveDir(files); } catch (e) { try { await window.MonThermalUI.api("POST", "/api/backup", { files }); } catch (e2) { /* ya se envió por correo */ } }
  }
  const last7 = () => { const d = new Date(), a = new Date(d.getFullYear(), d.getMonth(), d.getDate() - 6).getTime(); return [a, L.dayBounds(L.dayKey(d.getTime())).to]; };

  /** Una copia al día (y al actualizar la versión). Si el servicio local no está, lo reintenta luego. */
  async function autoBackupCheck(reason) {
    try {
      const last = await App.store.getKV("lastPcBackup");
      if (!reason && last && L.dayKey(last.ts) === L.dayKey(Date.now())) return;
      if ((await App.store.countReadings()) === 0 || taskBlocked("copia")) return;
      await saveBackupToPc(reason || "diario");
    } catch (e) { App.backupError = e.message; }
    if (App.backupError) renderBanners();
  }
  /** Registra el cambio de versión y avisa que las lecturas siguen ahí. */
  async function checkVersion() {
    const prev = await App.store.getKV("appVersion");
    if (prev === APP_VERSION) return;
    const n = await App.store.countReadings();
    const hist = (await App.store.getKV("versionHistory")) || [];
    hist.push({ v: APP_VERSION, from: prev || null, ts: Date.now(), readings: n });
    await App.store.setKV("versionHistory", hist.slice(-50));
    await App.store.setKV("appVersion", APP_VERSION);
    await App.store.setKV("installReport", { v: APP_VERSION, done: 0 });
    if (n > 0) {
      toast("BioTeva Monitor se actualizó a la versión " + APP_VERSION + (prev ? " (antes " + prev + ")" : "") + ". Tus " + n.toLocaleString("es-CO") + " lecturas siguen guardadas.");
      setTimeout(async () => { await autoBackupCheck("actualizacion-" + APP_VERSION); if (App.backupError) toast("No se pudo guardar la copia automática en el computador (" + App.backupError + "). Puedes descargarla en Ajustes → Datos y conexiones → Crear copia.", "warn"); }, 8000);
    }
  }

  function stamp() { const d = new Date(); return L.dayKey(d.getTime()) + "_" + pad2(d.getHours()) + pad2(d.getMinutes()); }

  async function saveSettings(patch) {
    const res = L.validateSettings(Object.assign({}, App.settings, patch));
    if (!res.ok) throw new Error(res.errors.join(" · "));
    App.settings = res.value;
    await App.store.setKV("settings", App.settings);
    return App.settings;
  }
  async function saveSensors() { await App.store.setKV("sensors", App.sensors); }

  // ayudas que usa el módulo de control térmico (js/termico-ui.js, se carga después)
  App.helpers = { esc, toast, $, $$, download };
  App.renderView = () => renderView();

  // ─────────────────────────── cámara ───────────────────────────

  function setCamStatus(status, error) {
    App.cam.status = status;
    App.cam.error = error || "";
    renderHeader();
    const msg = $("#camMsg");
    if (msg) {
      msg.textContent = error || (status === "active" ? "Cámara activa." : status === "starting" ? "Solicitando la cámara…" : status === "standby" ? "Cámara en reposo para ahorrar energía: se enciende sola unos segundos antes de cada lectura." : "");
      msg.className = "msg " + (status === "error" ? "crit" : status === "active" ? "good" : "");
    }
  }

  function cameraErrorMessage(e) {
    const n = e && e.name;
    if (n === "NotAllowedError" || n === "SecurityError") return "Permiso de cámara denegado. Pulsa el ícono de la cámara en la barra de direcciones de Chrome, elige «Permitir» y vuelve a activar.";
    if (n === "NotFoundError" || n === "OverconstrainedError") return "No se encontró la cámara seleccionada. Conéctala, pulsa «Buscar cámaras» o elige otra.";
    if (n === "NotReadableError" || n === "AbortError") return "La cámara está en uso por otra aplicación (Zoom, Teams, Meet…) o no responde. Ciérrala e intenta de nuevo.";
    return "No se pudo abrir la cámara: " + (e && e.message ? e.message : String(e));
  }

  async function refreshDevices(ask) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
    try {
      let all = await navigator.mediaDevices.enumerateDevices();
      // Sin permiso, Chrome devuelve las cámaras sin nombre ni id: no se pueden elegir. Se pide permiso un instante.
      if (ask && all.some((d) => d.kind === "videoinput" && !d.deviceId) && navigator.mediaDevices.getUserMedia && ((await camPermission()) === "granted" || Date.now() - (App.gestureAt || 0) < 8000)) {
        try { const tmp = await navigator.mediaDevices.getUserMedia({ video: true, audio: false }); tmp.getTracks().forEach((t) => t.stop()); all = await navigator.mediaDevices.enumerateDevices(); }
        catch (e) { toast(cameraErrorMessage(e), "warn"); }
      }
      App.cam.devices = all.filter((d) => d.kind === "videoinput").map((d, i) => ({ deviceId: d.deviceId, label: d.label || "Camera " + (i + 1), named: !!d.label }));
    } catch (e) { App.cam.devices = []; }
    renderCameraForm();
    renderCamPicker();
  }

  // Integradas del portátil: se prefieren las EXTERNAS (USB) cuando nadie eligió todavía.
  const isBuiltIn = (label) => /integrat|integrad|built.?in|facetime|internal|interna|front|frontal|hd webcam$|truevision|hp (hd|wide)|lenovo easycamera|chicony|realtek|bison|azurewave|sunplus/i.test(label || "");
  /**
   * Resuelve qué cámara abrir: 1) el id guardado si existe en ESTE navegador; 2) si no, la que tiene el
   * mismo nombre (el id de una cámara cambia entre la extensión, la app instalada y la página); 3) sin
   * elección de la persona, una cámara externa antes que la integrada del portátil.
   */
  function resolveDevice(id, label) {
    const list = App.cam.devices.filter((d) => d.deviceId);
    if (!list.length) return id || null;
    if (id && list.some((d) => d.deviceId === id)) return id;
    if (label) { const byName = list.find((d) => d.label === label) || list.find((d) => d.label.replace(/\s*\(.*\)$/, "") === label.replace(/\s*\(.*\)$/, "")); if (byName) return byName.deviceId; }
    if (!App.settings.cameraChosen) { const ext = list.find((d) => d.named && !isBuiltIn(d.label)); if (ext) return ext.deviceId; }
    return id || null;
  }
  const labelOf = (id) => { const d = App.cam.devices.find((x) => x.deviceId === id); return d && d.named ? d.label : null; };

  function wantedDeviceIds() {
    const S = App.settings;
    if (S.cameraMode === "dual") {
      const ids = [sensorById("A"), sensorById("B")].filter((s) => s && s.enabled).map((s) => resolveDevice(s.cameraDeviceId, s.cameraLabel));
      return ids.filter((v, i) => ids.indexOf(v) === i);
    }
    return [resolveDevice(S.cameraDeviceId, S.cameraLabel)];
  }

  function stopCameras() {
    App.cam.streams.forEach((e) => e.stream.getTracks().forEach((t) => t.stop()));
    App.cam.streams = [];
    setCamStatus("off");
  }

  /** Estado del permiso de cámara: "granted" | "prompt" | "denied" | "unknown". */
  async function camPermission() {
    try { const p = await navigator.permissions.query({ name: "camera" }); return p.state; } catch (e) { return "unknown"; }
  }
  document.addEventListener("pointerdown", () => { App.gestureAt = Date.now(); }, true);
  document.addEventListener("keydown", () => { App.gestureAt = Date.now(); }, true);

  async function startCameras() {
    // Sin permiso concedido, abrir la cámara muestra el aviso de Chrome: solo se intenta si la persona
    // acaba de tocar algo (botón). Los reintentos automáticos NO vuelven a pedir permiso cada 30 s.
    const perm = await camPermission();
    if (perm !== "granted" && perm !== "unknown" && Date.now() - (App.gestureAt || 0) > 8000) {
      App.cam.lastTry = Date.now();
      App.cam.needsPermission = true;
      setCamStatus("error", perm === "denied" ? "Chrome tiene BLOQUEADA la cámara para esta app. Toca el candado o el ícono de cámara de la barra de direcciones → Cámara: Permitir, y luego «Activar cámara»." : "La cámara necesita tu permiso. Toca «Activar cámara» y en el aviso de Chrome elige «Permitir» (NO «Permitir esta vez»: ese permiso caduca y la lectura se detiene).");
      renderBanners();
      if (App.running) loudAlert("La cámara necesita permiso", "La lectura está detenida hasta que toques «Activar cámara» y permitas la cámara.", "camperm");
      logProblem("cámara", "Sin permiso de cámara (" + perm + "): lectura detenida hasta que la persona lo conceda");
      return;
    }
    App.cam.needsPermission = false;
    if (!window.isSecureContext) return setCamStatus("error", "La cámara solo funciona en un origen seguro: ábrela como extensión, en http://localhost o por https.");
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return setCamStatus("error", "Este navegador no permite usar la cámara (getUserMedia no disponible).");
    stopCameras();
    App.cam.lastTry = Date.now();
    setCamStatus("starting");
    if (!App.cam.devices.some((d) => d.named)) { try { await refreshDevices(true); } catch (e) { /* sin nombres: se usa el id guardado */ } }
    const [w, h] = App.settings.resolution.split("x").map(Number);
    try {
      for (const id of wantedDeviceIds()) {
        const constraints = (dev) => ({
          audio: false,
          video: { deviceId: dev ? { exact: dev } : undefined, width: { ideal: w }, height: { ideal: h }, frameRate: { ideal: App.settings.fps } },
        });
        let stream;
        try {
          stream = await navigator.mediaDevices.getUserMedia(constraints(id));
        } catch (e) {
          if (!id || (e.name !== "OverconstrainedError" && e.name !== "NotFoundError")) throw e;
          // La cámara elegida ya no está: seguir con la predeterminada en vez de quedar sin lecturas.
          stream = await navigator.mediaDevices.getUserMedia(constraints(null));
          toast("La cámara configurada no está disponible; se usa la predeterminada. Elige la cámara en Inicio → Cámara.", "warn");
        }
        const video = document.createElement("video");
        video.muted = true;
        video.playsInline = true;
        video.srcObject = stream;
        await video.play();
        const track = stream.getVideoTracks()[0];
        const real = (track.getSettings && track.getSettings().deviceId) || id;
        track.addEventListener("ended", () => setCamStatus("error", "La cámara se desconectó o dejó de enviar imagen (" + track.label + ")."));
        await applyTune(track);
        const st = (track.getSettings && track.getSettings()) || {};
        App.cam.streams.push({ requested: id, deviceId: real, label: (track.label || "Cámara") + (st.width ? " · " + st.width + "×" + st.height : ""), stream, video, canvas: document.createElement("canvas") });
        if (App.settings.cameraMode === "single" && real && real !== App.settings.cameraDeviceId) await saveSettings({ cameraDeviceId: real, cameraLabel: track.label || App.settings.cameraLabel || null });
        else if (App.settings.cameraMode === "single" && track.label && !App.settings.cameraLabel) await saveSettings({ cameraLabel: track.label });
      }
      setCamStatus("active");
      await refreshDevices();
      renderCamPicker();
      renderCamTune();
    } catch (e) {
      stopCameras();
      setCamStatus("error", cameraErrorMessage(e));
      logProblem("cámara", cameraErrorMessage(e));
    }
  }

  function streamFor(sensor) {
    const S = App.settings, list = App.cam.streams;
    if (!list.length) return null;
    const wanted = S.cameraMode === "dual" ? sensor.cameraDeviceId : S.cameraDeviceId;
    return list.find((e) => e.deviceId === wanted || e.requested === wanted) || (S.cameraMode === "single" || !wanted ? list[0] : null);
  }

  // ─────────────────────────── fotogramas ───────────────────────────

  function simAnomaliesFor(id) {
    const a = App.sim.anomalies, out = {};
    if (id === "A" && a.drop) out.drop = true;
    if (id === "B" && a.rise) out.rise = true;
    if (a.humidityJump) out.humidityJump = 15;
    if (id === "B" && a.freeze) out.freeze = true;
    return out;
  }

  /** Escena simulada: dos displays tipo HTC-2 en las posiciones de calibración por defecto. */
  function renderSimFrame(now) {
    const a = App.sim.anomalies;
    const layout = L.defaultCalibration("A").fields;
    const sensors = ["A", "B"].map((id) => {
      const v = App.sim.simulator.valuesAt(id, now, simAnomaliesFor(id));
      // Escena simulada: dos HTC-2 pequeños sobre una caja, como en el cuarto de cría.
      const k = id === "A" ? 0 : 1, t = now / 1000;
      let cx = (0.36 + k * 0.28) * SIM_W, cy = 0.56 * SIM_H, ang = ((k ? 3 : -6) * Math.PI) / 180;
      if (a.move) { cx += Math.sin(t / 9 + k) * SIM_W * 0.07; cy += Math.cos(t / 13 + k * 2) * SIM_H * 0.08; ang += Math.sin(t / 11 + k) * 0.12; }
      const w = SIM_W * 0.15, h = w * 0.76, c = Math.cos(ang), sn = Math.sin(ang);
      const quad = [[-w / 2, -h / 2], [w / 2, -h / 2], [w / 2, h / 2], [-w / 2, h / 2]].map(([x, y]) => ({ x: cx + x * c - y * sn, y: cy + x * sn + y * c }));
      return {
        quad,
        fields: layout,
        slantDeg: 6,
        hidden: id === "B" && a.hideB,
        blank: id === "A" && a.blankA,
        values: { tempIn: v.tempIn.toFixed(1), tempOut: v.tempOut.toFixed(1), humidity: String(v.humidity), time: v.time },
      };
    });
    const gray = Seg.makeSimFrame(SIM_W, SIM_H, sensors, { noise: a.noise ? 70 : 6, seed: (now / 1000) | 0 });
    const canvas = document.createElement("canvas");
    canvas.width = SIM_W; canvas.height = SIM_H;
    const ctx = canvas.getContext("2d");
    const img = ctx.createImageData(SIM_W, SIM_H);
    Seg.toRGBA(gray, img.data);
    ctx.putImageData(img, 0, 0);
    return { gray, canvas, label: "Simulación" };
  }

  /** fresh: lienzo propio (ciclo de lectura / imagen congelada) para que la vista previa no lo sobrescriba. */
  function grabFromVideo(entry, fresh) {
    const v = entry.video, track = entry.stream.getVideoTracks()[0];
    if (!track || track.readyState !== "live") return { error: "La cámara no está activa (" + entry.label + ")" };
    if (v.readyState < 2 || !v.videoWidth) return { error: "La cámara aún no entrega imagen (" + entry.label + ")" };
    const c = fresh ? document.createElement("canvas") : entry.canvas;
    c.width = v.videoWidth; c.height = v.videoHeight;
    if (fresh && App.cycleCanvases) App.cycleCanvases.push(c);
    const ctx = c.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(v, 0, 0);
    // La conversión a gris (~40 ms en HD) solo se hace si alguien la necesita: las vistas previas solo dibujan.
    let gray = null;
    return { canvas: c, label: entry.label, get gray() { return gray || (gray = Seg.fromRGBA(ctx.getImageData(0, 0, c.width, c.height).data, c.width, c.height)); } };
  }

  /** Fotograma para un sensor según la fuente configurada. cache: comparte el frame entre sensores. */
  function grabFrame(sensor, cache, now, fresh) {
    const src = App.settings.frameSource;
    if (src === "simulation") {
      if (App.sim.anomalies.cameraFail) return { error: "Simulación: cámara sin señal" };
      if (!cache.sim) cache.sim = renderSimFrame(now);
      return cache.sim;
    }
    if (src === "image") return App.still || { error: "No hay imagen cargada (Cámara → Imagen estática)" };
    const entry = streamFor(sensor);
    if (!entry) return { error: App.cam.status === "error" ? App.cam.error : "La cámara no está activada" };
    const key = "cam:" + entry.deviceId;
    if (!cache[key]) cache[key] = grabFromVideo(entry, fresh);
    return cache[key];
  }

  /** Fotograma para vistas previas (la simulación se regenera cada 2 s como máximo). */
  function previewFrame(sensor) {
    const src = App.settings.frameSource;
    if (src === "simulation") {
      const now = Date.now();
      if (!App.sim.frame || now - App.sim.frameAt > 2000) { App.sim.frame = App.sim.anomalies.cameraFail ? { error: "Simulación: cámara sin señal" } : renderSimFrame(now); App.sim.frameAt = now; }
      return App.sim.frame;
    }
    return grabFrame(sensor || sensorById("A"), {}, Date.now());
  }

  // ─────────────────────────── análisis de un sensor ───────────────────────────

  function quadPx(cal, w, h) { return cal.quad.map((p) => ({ x: p.x * w, y: p.y * h })); }

  /** Rectifica, preprocesa y lee los campos de un sensor en un fotograma. */
  function analyzeSensor(sensor, gray, cal, updateThumb, fast) {
    const learnFn = App.learn && learnerFor(sensor.id);
    cal = cal || sensor.calibration;
    const q = quadPx(cal, gray.w, gray.h);
    // Lectura tolerante a una pequeña inclinación del sensor: los campos dudosos se releen girando el cuadro.
    const enabledFields = {};
    L.FIELD_KEYS.forEach((key) => { const f = cal.fields[key]; if (f && f.enabled) enabledFields[key] = f; });
    const rd = Seg.readLcd(gray, q, enabledFields, { slantDeg: cal.slantDeg, lightSegments: cal.lightSegments, tilt: fast ? false : undefined, light: fast ? false : undefined, learnFor: learnFn ? (k) => (k === "time" ? null : learnFn()) : null });
    const lcd = rd.lcd;
    const size = lcd.size, raw = lcd.raw, clean = lcd.img;
    const fields = {}, details = {};
    const contrast = lcd.contrast; // contraste REAL del LCD (sirve para detectar pantalla apagada)
    Object.keys(rd.results).forEach((key) => {
      const r = rd.results[key];
      fields[key] = { text: r.text, confidence: r.confidence, alts: r.alts || [] };
      if (rd.angle[key]) fields[key].tiltDeg = rd.angle[key];
      if (r.net) fields[key].net = r.net; // segunda opinión de la red de cifras (para el diagnóstico)
      // origen de la imagen para poder guardar el recorte de cada cifra al aprender (no se guarda con la lectura)
      Object.defineProperty(r, "src", { value: { img: clean, f: cal.fields[key], slantDeg: cal.slantDeg, light: cal.lightSegments }, enumerable: false, configurable: true });
      details[key] = r;
    });
    const thumb = Seg.thumbnail(raw);
    const prev = App.prevThumbs[sensor.id];
    const ref = Seg.b64ToThumb(cal.reference);
    if (updateThumb) App.prevThumbs[sensor.id] = thumb;
    let bsum = 0;
    for (let i = 0; i < raw.d.length; i++) bsum += raw.d[i];
    return {
      capture: {
        captureStatus: "ok",
        fields,
        contrast,
        brightness: Math.round((bsum / Math.max(1, raw.d.length)) * 10) / 10,
        imageChangeScore: prev ? Seg.thumbDiff(prev, thumb, false) : undefined,
        referenceDiffScore: ref ? Seg.thumbDiff(ref, thumb, true) : undefined,
      },
      raw,
      clean,
      size,
      details,
      thumb,
    };
  }

  // ─────────────────────────── lo que ve la cámara ───────────────────────────
  App.lastLcd = {};
  App.lcdSamples = [];
  /** Guarda la última vista enderezada de cada pantalla y, para el diagnóstico, algunas de lecturas dudosas. */
  function rememberLcd(sensor, a) {
    const texts = {};
    Object.keys(a.details || {}).forEach((k) => (texts[k] = (a.details[k] || {}).text || ""));
    App.lastLcd[sensor.id] = { raw: a.raw, fields: sensor.calibration.fields, texts, ts: Date.now(), brightness: a.capture.brightness };
    const doubt = ["tempIn", "tempOut", "humidity"].some((k) => !(a.capture.fields[k] && a.capture.fields[k].confidence >= 70));
    const last = App.lcdSamples.filter((x) => x.sensorId === sensor.id && x.doubt === doubt).pop();
    if (!last || Date.now() - last.ts > (doubt ? 20 : 120) * 60000) {
      try {
        App.lcdSamples.push({ ts: Date.now(), sensorId: sensor.id, doubt, brightness: a.capture.brightness, texts, img: lcdDataUrl(a.raw, 240, sensor.calibration.fields) });
        if (App.lcdSamples.length > 24) App.lcdSamples.shift();
      } catch (e) { /* opcional */ }
    }
  }
  /** Dibuja una imagen gris en un canvas (con los cuadros de lectura encima). */
  function drawGray(canvas, img, fields) {
    const W = canvas.width, H = Math.round((img.h / img.w) * W);
    canvas.height = H;
    const ctx = canvas.getContext("2d"), id = ctx.createImageData(W, H);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const v = img.d[Math.floor((y * img.h) / H) * img.w + Math.floor((x * img.w) / W)], o = (y * W + x) * 4;
      id.data[o] = id.data[o + 1] = id.data[o + 2] = v; id.data[o + 3] = 255;
    }
    ctx.putImageData(id, 0, 0);
    if (fields) {
      ctx.lineWidth = 2; ctx.font = "11px system-ui";
      Object.keys(fields).forEach((k) => {
        const f = fields[k];
        if (!f || !f.enabled) return;
        ctx.strokeStyle = k === "tempOut" ? "#2E7D32" : k === "tempIn" ? "#1565C0" : k === "humidity" ? "#B26A00" : "#6B5B4C";
        ctx.strokeRect(f.x * W, f.y * H, f.w * W, f.h * H);
        ctx.fillStyle = ctx.strokeStyle;
        ctx.fillText(({ tempIn: "IN", tempOut: "OUT", humidity: "HR", time: "hora" })[k], f.x * W + 2, Math.max(10, f.y * H - 2));
      });
    }
  }
  function lcdDataUrl(img, width, fields) {
    const c = document.createElement("canvas"); c.width = width;
    drawGray(c, img, fields);
    return c.toDataURL("image/jpeg", 0.8);
  }
  function paintLcdViews(host) {
    $$("canvas[data-lcd]", host).forEach((cv) => { const l = App.lastLcd[cv.dataset.lcd]; if (l && l.raw) drawGray(cv, l.raw, l.fields); });
  }

  // ─────────────────────────── plantilla fija de cuadros ───────────────────────────
  // El HTC-2 siempre tiene IN, OUT, humedad y hora en el mismo lugar de su pantalla: con la plantilla
  // fija, la persona solo ubica la PANTALLA y los 4 cuadros se mueven juntos (un desplazamiento y una
  // escala comunes, cal.layoutAdj). «Ajuste fino por cuadro» queda como opción avanzada.
  /** Plantilla de un sensor: su propia distribución de cuadros (la que ya se calibró) o la estándar del HTC-2. */
  const layoutTemplate = (cal) => (cal && cal.layoutBase ? cal.layoutBase : L.HTC2_FIELDS());
  function applyLayout(cal) {
    if (!cal || !cal.fixedLayout) return cal;
    cal.fields = Seg.layoutApply(layoutTemplate(cal), cal.layoutAdj || { dx: 0, dy: 0, s: 1 }, cal.fields);
    return cal;
  }
  /** Ajuste común que mejor aproxima unos cuadros sueltos a la plantilla (para migrar calibraciones viejas). */
  function adjFromFields(fields) {
    const t = layoutTemplate(), keys = ["tempIn", "tempOut", "humidity"].filter((k) => fields[k] && t[k]);
    if (!keys.length) return { dx: 0, dy: 0, s: 1 };
    const s = keys.reduce((a, k) => a + fields[k].w / t[k].w, 0) / keys.length;
    const dx = keys.reduce((a, k) => a + (fields[k].x + fields[k].w / 2 - (0.5 + (t[k].x + t[k].w / 2 - 0.5) * s)), 0) / keys.length;
    const dy = keys.reduce((a, k) => a + (fields[k].y + fields[k].h / 2 - (0.5 + (t[k].y + t[k].h / 2 - 0.5) * s)), 0) / keys.length;
    const r = (x) => Math.round(x * 1000) / 1000;
    return { dx: r(Math.max(-0.2, Math.min(0.2, dx))), dy: r(Math.max(-0.2, Math.min(0.2, dy))), s: r(Math.max(0.7, Math.min(1.3, s))) };
  }

  // ─────────────────────────── aprendizaje de dígitos ───────────────────────────
  //
  // Base de datos local (IndexedDB, clave «digitLearn»): cada muestra es un dígito de un sensor con sus
  // rasgos (tinta de los 7 segmentos + barra superior) y su etiqueta. Fuentes: lo que la persona ESCRIBE
  // al calibrar (peso 3, la más confiable) y lecturas confiables del monitoreo (peso 0,5; 1 si fueron
  // corregidas por contexto). Cuando la regla fija duda, deciden los vecinos más parecidos de ESE sensor.
  const LEARN_MAX = 4000;
  App.learn = { samples: [], knn: {}, used: 0, lastAuto: {} };
  async function loadLearn() {
    const d = await App.store.getKV("digitLearn");
    App.learn.samples = d && Array.isArray(d.samples) ? d.samples : [];
    App.learn.knn = {};
  }
  function saveLearnSoon() {
    App.learn.knn = {};
    clearTimeout(App.learn.saveT);
    App.learn.saveT = setTimeout(() => App.store.setKV("digitLearn", { v: 1, samples: App.learn.samples }).catch(() => {}), 3000);
    clearTimeout(App.learn.diskT);
    App.learn.diskT = setTimeout(saveLearnToDisk, 60000); // copia en el computador (como mucho cada minuto)
  }
  /** Copia la base de aprendizaje a la carpeta elegida y al servicio local: es la «memoria» de la app. */
  async function saveLearnToDisk() {
    const text = JSON.stringify({ kind: "digitLearn", v: 1, savedAt: Date.now(), samples: App.learn.samples });
    try { const d = await getSaveDir(); if (d.handle && d.perm === "granted") { const fh = await d.handle.getFileHandle("bioteva-monitor_aprendizaje.json", { create: true }); const w = await fh.createWritable(); await w.write(text); await w.close(); } } catch (e) { logProblem("aprendizaje", "No se guardó el aprendizaje en la carpeta: " + e.message); }
    try { if (window.MonThermalUI && window.MonThermalUI.api) await window.MonThermalUI.api("PUT", "/api/learn", { samples: App.learn.samples }); } catch (e) { /* sin servicio local */ }
  }
  /** Al arrancar: si en este navegador hay poco aprendido, lo recupera del computador y lo une. */
  async function restoreLearnFromDisk() {
    let got = [];
    try { const d = await getSaveDir(); if (d.handle && d.perm === "granted") { const fh = await d.handle.getFileHandle("bioteva-monitor_aprendizaje.json"); const j = JSON.parse(await (await fh.getFile()).text()); if (Array.isArray(j.samples)) got = got.concat(j.samples); } } catch (e) { /* sin archivo */ }
    try { if (window.MonThermalUI && window.MonThermalUI.api) { const j = await window.MonThermalUI.api("GET", "/api/learn"); if (j && Array.isArray(j.samples)) got = got.concat(j.samples); } } catch (e) { /* sin servicio */ }
    if (!got.length) return;
    const seen = new Set(App.learn.samples.map((x) => x.s + "|" + x.ts + "|" + x.ch));
    const add = got.filter((x) => x && Array.isArray(x.x) && typeof x.ch === "string" && !seen.has(x.s + "|" + x.ts + "|" + x.ch));
    if (add.length) { App.learn.samples = App.learn.samples.concat(add).sort((a, b) => a.ts - b.ts).slice(-LEARN_MAX); App.learn.knn = {}; await App.store.setKV("digitLearn", { v: 1, samples: App.learn.samples }); toast("Se recuperaron " + add.length + " dígitos aprendidos guardados en el computador."); }
  }
  /** Clasificador del sensor (se reconstruye cuando cambian las muestras). */
  function learnerFor(sensorId) {
    if (!(sensorId in App.learn.knn)) App.learn.knn[sensorId] = Seg.makeKnn(App.learn.samples.filter((x) => x.s === sensorId));
    const fn = App.learn.knn[sensorId];
    return fn ? () => (x) => { const r = fn(x); return r; } : null;
  }
  /** Recorte de cada cifra (14×20, base64) tal como la ve la red: sirve para reentrenarla con ESTA cámara. */
  function digitCrops(src) {
    if (!src || !src.f || !Seg.digitNet()) return null;
    try {
      const im = src.img, f = src.f;
      return Seg.netCrops(im, { x: f.x * im.w, y: f.y * im.h, w: f.w * im.w, h: f.h * im.h }, f.digits, Math.tan(((src.slantDeg || 0) * Math.PI) / 180), !!src.light, 0, 0)
        .map((c) => btoa(String.fromCharCode.apply(null, Array.from(c, (v) => Math.round(v * 31) + 128))));
    } catch (e) { return null; }
  }
  /** Como mucho 900 recortes: se quitan primero los de lecturas corregidas y los más viejos (los rasgos se conservan). */
  function trimCrops() {
    const withG = App.learn.samples.filter((x) => x.g);
    if (withG.length <= 900) return;
    withG.sort((a, b) => a.w - b.w || a.ts - b.ts).slice(0, withG.length - 900).forEach((x) => { delete x.g; });
  }
  /** Agrega las muestras de un campo leído: label = texto correcto (p. ej. "21.9"). */
  function addLearnSamples(sensorId, key, detail, label, weight) {
    if (!detail || !detail.digits || !detail.digits.length || label == null) return 0;
    const n = detail.digits.length;
    let chars = String(label).replace(/[.,:]/g, "").split("");
    if (chars.length > n) return 0;
    while (chars.length < n) chars.unshift(" ");
    let added = 0;
    const crops = weight >= 1 ? digitCrops(detail.src) : null; // solo lo escrito por la persona o corregido
    detail.digits.forEach((d, i) => {
      if (!d.feat) return;
      const smp = { s: sensorId, f: key, ch: chars[i], x: d.feat, w: weight, ts: Date.now() };
      if (crops && crops[i]) smp.g = crops[i];
      App.learn.samples.push(smp);
      added++;
    });
    trimCrops();
    if (App.learn.samples.length > LEARN_MAX) {
      // se descartan primero las automáticas más viejas; lo que escribió la persona se conserva
      const extra = App.learn.samples.length - LEARN_MAX;
      let removed = 0;
      App.learn.samples = App.learn.samples.filter((x) => (removed < extra && x.w < 3 ? (removed++, false) : true));
      if (App.learn.samples.length > LEARN_MAX) App.learn.samples = App.learn.samples.slice(-LEARN_MAX);
    }
    if (added) saveLearnSoon();
    return added;
  }
  /** Tras cada ciclo: aprende de las lecturas confiables (como mucho una muestra cada 5 min por campo, salvo correcciones). */
  function learnFromReading(sensor, reading, details) {
    if (!details || reading.source !== "camera") return;
    ["tempIn", "tempOut", "humidity"].forEach((k) => {
      const f = reading.fields && reading.fields[k], d = details[k];
      if (!f || !d || f.value == null || !L.isReliable(f.level)) return;
      if ((f.flags || []).some((x) => x === "INCOHERENT" || x === "IMPROBABLE_JUMP")) return;
      const corrected = (f.flags || []).indexOf("OCR_CORRECTION") >= 0;
      if (!corrected && f.level !== "HIGH") return;
      const key = sensor.id + k;
      if (!corrected && Date.now() - (App.learn.lastAuto[key] || 0) < 5 * 60000) return;
      App.learn.lastAuto[key] = Date.now();
      const label = k === "humidity" ? String(Math.round(f.value)) : Number(f.value).toFixed(1);
      addLearnSamples(sensor.id, k, d, label, corrected ? 1 : 0.5);
    });
  }

  /** Al calibrar: los valores que la persona escribió etiquetan los dígitos que se ven ahora (peso 3). */
  function learnFromTyped(gray, cal) {
    const t = App.cal.typedForLearn, s = t && sensorById(t.sensorId);
    if (!t || !s || !gray) return;
    const a = analyzeSensor(s, gray, cal, false);
    let n = 0;
    Object.keys(t.vals).forEach((k) => { n += addLearnSamples(s.id, k, a.details[k], k === "humidity" ? String(Math.round(t.vals[k])) : Number(t.vals[k]).toFixed(1), 3); });
    if (n) toast("La app aprendió " + n + " dígitos de " + s.name + " con lo que escribiste.");
    App.cal.typedForLearn = null;
  }

  // ─────────────────────────── reajuste por vibración ───────────────────────────

  /** Cuántos valores de temperatura/humedad se leyeron con buena confianza y forma posible. */
  function readableCount(cap) {
    const f = (cap && cap.fields) || {};
    return ["tempIn", "tempOut", "humidity"].filter((k) => f[k] && f[k].confidence >= 70 && plausibleRead(k, f[k].text)).length;
  }
  /**
   * Si la cámara se movió un poco (vibración) y el sensor ya no se lee, busca la pantalla cerca de donde
   * estaba (con su «foto de referencia») y SOLO acepta la nueva posición si allí se lee mejor. Así se
   * reajusta sola sin saltar a otros objetos. Devuelve el análisis en la nueva posición o null.
   */
  function realign(sensor, gray, current) {
    const cal = sensor.calibration;
    if (readableCount(current) >= 2) {
      // posición buena: guardar / renovar su foto de referencia para poder reubicarla después
      if ((!cal.track || !cal.track.tpl) || Date.now() - (App.track.tplRefreshed[sensor.id] || 0) > 30 * 60000) {
        try { cal.track = Object.assign({}, cal.track || {}, { tpl: Seg.makeTemplate(gray, pxQuad(cal.quad, gray.w, gray.h)) || (cal.track && cal.track.tpl) }); App.track.tplRefreshed[sensor.id] = Date.now(); App.realignDirty = true; } catch (e) { /* opcional */ }
      }
      return null;
    }
    if (!cal.track || !cal.track.tpl || Date.now() - (App.track.lastRealign[sensor.id] || 0) < 15000) return null;
    App.track.lastRealign[sensor.id] = Date.now();
    let r = null;
    try { r = Seg.trackTemplate(gray, cal.track.tpl, pxQuad(cal.quad, gray.w, gray.h)); } catch (e) { r = null; }
    if (!r || !r.quad) return null;
    const q = normQuad(r.quad, gray.w, gray.h), old = cal.quad;
    const moved = Math.hypot(q[0].x - old[0].x, q[0].y - old[0].y);
    if (moved < 0.003 || moved > 0.25) return null; // no se movió, o «salto» demasiado grande para ser vibración
    const trial = Object.assign({}, cal, { quad: q });
    const a2 = analyzeSensor(sensor, gray, trial, false);
    if (readableCount(a2.capture) >= Math.max(2, readableCount(current) + 1)) {
      cal.quad = q;
      App.realignDirty = true;
      logProblem("reajuste", sensor.name + ": la cámara se movió (" + Math.round(moved * 1000) / 10 + " % de la imagen); se reubicó sola la pantalla");
      toast(sensor.name + ": la cámara se movió un poco y se reajustó sola.");
      return a2;
    }
    return null;
  }

  // ─────────────────────────── seguimiento de pantallas ───────────────────────────

  const normQuad = (q, w, h) => q.map((p) => ({ x: p.x / w, y: p.y / h }));
  const pxQuad = (q, w, h) => q.map((p) => ({ x: p.x * w, y: p.y * h }));
  const isTracking = (s) => !!(s.calibration.track && s.calibration.track.enabled === true);

  /** Fija un sensor sobre una pantalla (LCD, px): esquinas + plantilla para seguirla + referencia. */
  function lockSensorOn(sensor, gray, quadPxLcd, fields, slantDeg) {
    const cal = sensor.calibration;
    cal.quad = normQuad(quadPxLcd, gray.w, gray.h);
    if (fields) cal.fields = fields;
    if (slantDeg != null) cal.slantDeg = slantDeg;
    cal.track = { enabled: !!(cal.track && cal.track.enabled === true), tpl: Seg.makeTemplate(gray, quadPxLcd) };
    const a = analyzeSensor(sensor, gray, cal, false);
    cal.reference = Seg.thumbToB64(a.thumb);
    App.prevThumbs[sensor.id] = null;
    App.track.state[sensor.id] = { ok: true, score: 1, how: "ubicada", at: Date.now() };
    App.track.tplRefreshed[sensor.id] = Date.now();
  }

  /**
   * Pantallas HTC-2 en toda la imagen: primero por su patrón de dígitos (sirve aunque
   * el LCD no tenga marco oscuro) y, si faltan, por el marco; solo se aceptan
   * candidatos con dígitos (verificados), nunca camisas, cajas u otros objetos.
   */
  function findScreens(gray, need) {
    const base = App.sensors[0].calibration.fields, opts = { slantDeg: App.sensors[0].calibration.slantDeg, need, budgetMs: 5000 };
    return Seg.detectHtc2(gray, base, opts).slice(0, 6);
  }

  /** La misma búsqueda, en segundo plano para no congelar la app (sin Worker, p. ej. file://, en esta hebra). */
  function findScreensInBackground(gray, need) {
    const base = App.sensors[0].calibration.fields, opts = { slantDeg: App.sensors[0].calibration.slantDeg, need, fine: true, budgetMs: 15000 };
    return new Promise((resolve) => {
      let w;
      try { w = new Worker("js/detect-worker.js"); } catch (e) { resolve(Seg.detectHtc2(gray, base, opts)); return; }
      const done = (found) => { clearTimeout(timer); w.terminate(); resolve(found); };
      const timer = setTimeout(() => done([]), 90000);
      w.onmessage = (e) => done(e.data.ok ? e.data.found : []);
      w.onerror = (e) => { e.preventDefault(); done(Seg.detectHtc2(gray, base, opts)); };
      w.postMessage({ w: gray.w, h: gray.h, d: gray.d, base, opts });
    });
  }

  /** Detecta pantallas en toda la imagen y asigna las que falten (izquierda → A, derecha → B). */
  function autoAssign(gray, sensors, force, known) {
    const found = known || findScreens(gray, sensors.length);
    App.cal.candidates = { list: found, w: gray.w, h: gray.h };
    App.cal.candidatesAt = Date.now();
    const targets = sensors.filter((s) => force || !(s.calibration.track && s.calibration.track.tpl));
    const taken = sensors.filter((s) => !targets.includes(s)).map((s) => pxQuad(s.calibration.quad, gray.w, gray.h));
    const free = found.filter((f) => !taken.some((t) => Seg.pointInQuad(t, Seg.quadCenter(f.quad))));
    const pick = free.slice(0, targets.length).sort((a, b) => Seg.quadCenter(a.quad).x - Seg.quadCenter(b.quad).x);
    targets.sort((a, b) => (a.id < b.id ? -1 : 1)).forEach((s, i) => { if (pick[i]) lockSensorOn(s, gray, pick[i].quad, pick[i].fields, pick[i].slantDeg); });
    return { found: found.length, assigned: Math.min(pick.length, targets.length) };
  }

  /** Reubica (si se movieron) los sensores que usan este fotograma. */
  function trackOnFrame(gray, sensors) {
    const list = sensors.filter(isTracking);
    if (!list.length) return;
    // sensores que nunca se ubicaron → reconocimiento automático (como mucho cada 30 s: es costoso)
    if (list.some((s) => !s.calibration.track.tpl) && Date.now() - (App.track.lastAuto || 0) > 30000) {
      App.track.lastAuto = Date.now();
      autoAssign(gray, list, false);
    }
    const ready = list.filter((s) => s.calibration.track.tpl);
    if (!ready.length) return;
    const res = Seg.trackScreens(gray, ready.map((s) => ({ id: s.id, tpl: s.calibration.track.tpl, last: pxQuad(s.calibration.quad, gray.w, gray.h), fields: s.calibration.fields })), { slantDeg: ready[0].calibration.slantDeg });
    const now = Date.now();
    let changed = false;
    ready.forEach((s) => {
      const r = res[s.id];
      if (r && r.quad) {
        const q = normQuad(r.quad, gray.w, gray.h), old = s.calibration.quad;
        if (Math.hypot(q[0].x - old[0].x, q[0].y - old[0].y) > 0.004) changed = true;
        s.calibration.quad = q;
        App.track.state[s.id] = { ok: true, score: r.score, how: r.how, at: now };
        // renovar la plantilla cada tanto (la luz cambia durante el día) si la coincidencia es buena
        if (r.score > 0.8 && now - (App.track.tplRefreshed[s.id] || 0) > 10 * 60000) {
          s.calibration.track.tpl = Seg.makeTemplate(gray, r.quad) || s.calibration.track.tpl;
          App.track.tplRefreshed[s.id] = now;
          changed = true;
        }
      } else {
        App.track.state[s.id] = { ok: false, score: r ? r.score : 0, how: "no encontrada", at: now };
      }
    });
    if (changed && now - App.track.lastPersist > 30000) { App.track.lastPersist = now; saveSensors(); }
  }

  /** Agrupa sensores por fotograma y ejecuta el seguimiento una vez por fotograma. */
  function trackFrames(getFrame) {
    const byFrame = new Map();
    App.sensors.filter((s) => s.enabled).forEach((s) => {
      const fr = getFrame(s);
      if (fr && !fr.error) byFrame.set(fr, (byFrame.get(fr) || []).concat(s));
    });
    byFrame.forEach((list, fr) => { try { trackOnFrame(fr.gray, list); } catch (e) { console.warn("seguimiento", e); } });
  }

  // ─────────────────────────── ciclo de lectura ───────────────────────────

  function canvasToJpeg(canvas) {
    const max = 960, scale = Math.min(1, max / canvas.width);
    const c = document.createElement("canvas");
    c.width = Math.round(canvas.width * scale); c.height = Math.round(canvas.height * scale);
    c.getContext("2d").drawImage(canvas, 0, 0, c.width, c.height);
    return new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error("toBlob"))), "image/jpeg", 0.72));
  }

  // Votación entre varios fotogramas (como lector_display.py / AI-on-the-edge): con la cámara se
  // leen VOTE_FRAMES imágenes seguidas y cada valor es el que más se repite. Un reflejo, un
  // parpadeo o un fotograma borroso ya no cambian la lectura; si no hay mayoría clara, el valor
  // queda con confianza baja (no se usa como dato) en vez de registrar uno equivocado.
  const VOTE_FRAMES = 5, VOTE_GAP_MS = 250, VOTE_MIN = 0.6;
  const voteCaptures = (caps) => L.voteCaptures(caps, VOTE_MIN);

  async function runCycle(reason) {
    if (App.busy) return;
    App.busy = true;
    App.cycleCanvases = [];
    const now = Date.now(), S = App.settings, results = [];
    let cache = {};
    try {
      const active = App.sensors.filter((s) => s.enabled);
      if (S.frameSource === "camera" && App.cam.status !== "active") {
        await startCameras();
        await sleep(2500); // la cámara ajusta exposición y foco
      }
      // luz de lectura (enchufe TP-Link): se enciende, se espera a que la cámara ajuste la exposición, y se apaga al final
      if (S.frameSource === "camera" && window.MonThermalUI && window.MonThermalUI.readingLight) {
        const lead = await window.MonThermalUI.readingLight(true);
        if (lead) { App.lightOn = true; await sleep(Math.min(lead, 60000)); }
      }
      let frames = new Map(active.map((s) => [s.id, grabFrame(s, cache, now, true)]));
      // lámpara «solo si no se puede leer»: primero se intenta sin ella; si falta luz, se enciende, se repite la foto y se apaga
      let hold = 0;
      if (S.frameSource === "camera" && window.MonThermalUI && window.MonThermalUI.lightOnDemand && window.MonThermalUI.lightOnDemand()) {
        const unread = () => active.filter((s) => { const f = frames.get(s.id); return f && !f.error && !L.readableCapture(analyzeSensor(s, f.gray, null, false, true).capture, s, S); }).length;
        const before = unread();
        if (L.lightNeeded(App.lightMem, before, now)) {
          const lead = await window.MonThermalUI.readingLight(true, true);
          if (lead) {
            App.lightOn = true;
            await sleep(Math.min(lead, 60000));
            cache = {};
            frames = new Map(active.map((s) => [s.id, grabFrame(s, cache, now, true)]));
            App.lightMem = L.lightResult(App.lightMem, before, unread(), now);
            if (!App.lightMem.fails) hold = window.MonThermalUI.heatingActive() ? 120 : 240; // la calefacción necesita datos de menos de 3 min
            else if (App.lightMem.fails === 2) logProblem("luz", "Se encendió la lámpara y aun así no se pudo leer. Se vuelve a intentar en 30 min: revisa que la lámpara encienda y apunte a los sensores sin reflejo.");
          }
        }
      }
      S.lightHoldSec = hold;
      trackFrames((s) => frames.get(s.id));
      // fotogramas extra para votar (solo cámara: una imagen fija o la simulación no cambian)
      const extra = new Map(active.map((s) => [s.id, []]));
      if (S.frameSource === "camera") {
        for (let i = 1; i < VOTE_FRAMES; i++) {
          await sleep(VOTE_GAP_MS);
          const c2 = {};
          active.forEach((s) => { const f = grabFrame(s, c2, now, true); if (f && !f.error) extra.get(s.id).push(f); });
        }
      }
      if (App.lightOn) { App.lightOn = false; window.MonThermalUI.readingLight(false); } // ya están las fotos
      for (const sensor of active) {
        const fr = frames.get(sensor.id);
        let capture;
        if (!fr || fr.error) capture = { captureStatus: "camera_error", fields: {}, error: (fr && fr.error) || "Sin imagen" };
        else {
          const ex = extra.get(sensor.id);
          let a0 = analyzeSensor(sensor, fr.gray, null, true);
          autoExposure(a0.capture.brightness);
          rememberLcd(sensor, a0);
          const moved = realign(sensor, fr.gray, a0.capture);
          if (moved) a0 = moved;
          const more = ex.map((f) => analyzeSensor(sensor, f.gray, null, false, true).capture);
          capture = a0.capture;
          App.lastDetails = App.lastDetails || {};
          App.lastDetails[sensor.id] = a0.details;
          if (more.length) {
            const voted = voteCaptures(more.concat([capture]));
            // fotograma promedio: menos ruido de cámara → segmentos tenues más claros (medido: +30-60 % de valores leídos)
            const avg = Seg.meanFrames([fr.gray].concat(ex.map((f) => f.gray)));
            capture = avg ? L.mergeAveraged(analyzeSensor(sensor, avg, null, false).capture, voted) : voted;
          }
          capture.cameraLabel = fr.label;
          const tk = App.track.state[sensor.id];
          const readable = Object.keys(capture.fields).some((k) => capture.fields[k] && capture.fields[k].confidence >= 50);
          if (isTracking(sensor) && tk && !tk.ok && !readable) {
            capture.referenceDiffScore = 100; // pantalla no encontrada y nada legible → SENSOR NO DETECTADO
            capture.error = "La pantalla del sensor no se encontró en la imagen (seguimiento).";
          }
        }
        const lookback = Math.max(3 * HOUR, S.changeWindowMin * 60000 * 1.5, (S.staleCycles + 2) * S.intervalSec * 1000);
        const history = (await App.store.readingsRange(now - lookback, now, sensor.id)).sort((a, b) => a.ts - b.ts);
        if (!history.length) {
          const last = await App.store.lastReading(sensor.id);
          if (last) history.push(last); // permite detectar periodos largos sin datos
        }
        const recentEvents = await App.store.eventsRange(now - DAY, now, sensor.id);
        const res = L.processCycle({ now, settings: S, sensor, capture, source: S.frameSource, history, recentEvents });
        const important = res.events.some((e) => e.severity !== "INFO");
        if (fr && fr.canvas && (S.saveSnapshots === "all" || (S.saveSnapshots === "events" && important))) {
          try { res.reading.snapshotId = await App.store.addSnapshot(await canvasToJpeg(fr.canvas), { ts: now, sensorId: sensor.id, readingId: res.reading.id }); } catch (e) { /* la evidencia es opcional */ }
        }
        App.lastSaved = App.lastSaved || {};
        const prevSaved = App.lastSaved[sensor.id], rd = res.reading, ckey = L.controlKey(sensor);
        const keep = S.frameSource !== "camera" || !prevSaved || now - prevSaved.ts >= (S.storeEverySec || 60) * 1000 || rd.status !== prevSaved.status ||
          res.events.some((e) => e.severity !== "INFO") || (rd[ckey] == null) !== (prevSaved[ckey] == null) ||
          (rd[ckey] != null && Math.abs(rd[ckey] - prevSaved[ckey]) >= 0.3) || (rd.humidity != null && prevSaved.humidity != null && Math.abs(rd.humidity - prevSaved.humidity) >= 3);
        if (keep) { await App.store.saveCycle([res.reading], res.events); App.lastSaved[sensor.id] = res.reading; }
        App.latest[sensor.id] = res.reading;
        try { learnFromReading(sensor, res.reading, fr && !fr.error && App.lastDetails ? App.lastDetails[sensor.id] : null); } catch (e) { /* opcional */ }
        results.push(res);
      }
      if (App.realignDirty) { App.realignDirty = false; saveSensors(); }
      App.lastCycleAt = now;
      App.cycleTimes = (App.cycleTimes || []).concat(now).slice(-4000);
      await App.store.setKV("lastCycleAt", now);
      if (now - App.lastPurge > HOUR) {
        App.lastPurge = now;
        await App.store.purgeSnapshots(now - S.snapshotRetentionDays * DAY);
      }
      notifyEvents(results.flatMap((r) => r.events));
      if (window.MonThermalUI) window.MonThermalUI.onCycle(results); // temperatura de caja → gateway térmico
    } catch (e) {
      toast("Error en el ciclo de lectura: " + (e && e.message ? e.message : e), "crit");
      logProblem("ciclo", "Error en el ciclo de lectura: " + (e && e.message ? e.message : e));
    } finally {
      if (App.lightOn) { App.lightOn = false; window.MonThermalUI.readingLight(false); }
      App.busy = false;
      // cada foto HD ocupa ~8 MB: se liberan ya, sin esperar a que Chrome las recoja
      App.cycleCanvases.forEach((c) => { c.width = c.height = 0; });
      App.cycleCanvases = null;
      const dur = Date.now() - now;
      App.cycleMs = dur;
      if (App.running) App.nextAt = Math.max(now + L.intervalAt(S, now) * 1000, Date.now() + Math.min(dur, 60000));
      if (dur > 2 * L.intervalAt(S, now) * 1000 && Date.now() - (App.slowWarnAt || 0) > 6 * HOUR) {
        App.slowWarnAt = Date.now();
        logProblem("rendimiento", "Cada lectura tarda " + Math.round(dur / 1000) + " s y el intervalo es de " + L.intervalAt(S, now) + " s: el computador no alcanza; se lee cada ~" + Math.round(Math.max(dur, L.intervalAt(S, now) * 1000) * 2 / 1000) + " s. Sube el intervalo a 30–60 s en Ajustes.");
      }
      // Ahorro: con lecturas cada 5 min o más, la cámara se apaga hasta la próxima (no en Cámara/Calibrar).
      if (App.running && S.frameSource === "camera" && S.energySaver && !App.isExtension && L.intervalAt(S, now) >= 1800 && ["camara", "calibracion"].indexOf(App.view) < 0 && App.cam.status === "active") {
        stopCameras();
        setCamStatus("standby");
      }
      heartbeat(results, now);
      renderHeader();
      memoryWatch();
      // Con la ventana oculta (tapa cerrada, pantalla apagada) no se dibuja: se pone al día al volver.
      if (document.hidden) App.viewStale = true;
      else if (["dashboard", "historico", "alertas", "graficas"].indexOf(App.view) >= 0) renderView();
      else updateAlertCount();
    }
    return results;
  }

  /** Memoria usada por la app: un dato por hora para el diagnóstico; si se acerca al tope, se recarga antes de caerse. */
  function memoryWatch() {
    const m = performance.memory, now = Date.now();
    if (!m || !m.jsHeapSizeLimit) return;
    const mb = Math.round(m.usedJSHeapSize / 1048576), lim = Math.round(m.jsHeapSizeLimit / 1048576);
    App.memPeak = Math.max(App.memPeak || 0, mb);
    if (now - (App.memAt || 0) > HOUR) {
      App.memAt = now;
      App.memLog = (App.memLog || []).concat({ ts: now, mb, peak: App.memPeak, lim }).slice(-168);
      App.memPeak = mb;
      App.store.setKV("memLog", App.memLog).catch(() => {});
    }
    if (mb > lim * 0.7 && !App.backupRun && !App.weeklyBusy && now - Number(localStorage.getItem("bt-mem-reload") || 0) > 6 * HOUR) {
      logProblem("memoria", "La app usaba " + mb + " MB de " + lim + " MB: se recargó sola para no cerrarse. Las lecturas siguen guardadas.");
      try { localStorage.setItem("bt-mem-reload", String(now)); } catch (e) { return; }
      App.store.setKV("problems", App.problems).then(() => location.reload());
    }
  }

  /** Sonido de alerta (Web Audio): 3 pitidos. Chrome lo permite tras haber tocado la app una vez. */
  function alarmSound(times, key) {
    if (!App.settings.sound) return;
    if (times) {
      App.soundAt = App.soundAt || {};
      const k = key || "general", t = Date.now();
      if (App.soundAt[k] && t - App.soundAt[k] < 10 * 60000) return; // no pitar sin parar por el mismo problema
      App.soundAt[k] = t;
    }
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      App.audio = App.audio || new Ctx();
      const ctx = App.audio, t0 = ctx.currentTime + 0.05;
      for (let i = 0; i < (times || 3); i++) {
        const o = ctx.createOscillator(), g = ctx.createGain();
        o.frequency.value = 880; o.connect(g); g.connect(ctx.destination);
        g.gain.setValueAtTime(0.0001, t0 + i * 0.5); g.gain.exponentialRampToValueAtTime(0.4, t0 + i * 0.5 + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t0 + i * 0.5 + 0.35);
        o.start(t0 + i * 0.5); o.stop(t0 + i * 0.5 + 0.4);
      }
    } catch (e) { /* sin sonido */ }
  }
  /** Aviso fuerte en la app: sonido + notificación del sistema + mensaje. */
  function loudAlert(title, body, key) {
    toast(title + ": " + body, "crit");
    alarmSound(3, key || title);
    if ("Notification" in window && Notification.permission === "granted") {
      try { new Notification("BioTeva · " + title, { body, icon: "icons/icon-128.png", tag: key || title, requireInteraction: true }); } catch (e) { /* opcional */ }
    }
  }
  /**
   * Señal de vida tras cada lectura: al servicio local (vigila, reabre la app y manda alertas por correo /
   * Telegram) y, en la extensión, al service worker (reabre la pestaña si se cierra o se queda quieta).
   */
  function heartbeat(results, now) {
    const S = App.settings;
    App.lastReliable = App.lastReliable || {};
    results.forEach((r) => { const s = sensorById(r.reading.sensorId), ck = L.controlKey(s); if (r.reading[ck] != null) App.lastReliable[s.id] = now; });
    const sensors = App.sensors.filter((s) => s.enabled).map((s) => {
      const rd = App.latest[s.id] || {};
      if (!App.lastReliable[s.id]) App.lastReliable[s.id] = App.startedAt || now;
      return { id: s.id, name: s.name, status: rd.status || null, statusLabel: L.STATUS_LABELS[rd.status] || rd.status || "", tempIn: rd.tempIn, tempOut: rd.tempOut, humidity: rd.humidity, tempMin: s.tempMin, tempMax: s.tempMax, humMin: s.humMin, humMax: s.humMax, lastReliableTs: App.lastReliable[s.id] };
    });
    const events = results.flatMap((r) => r.events).filter((e) => e.severity !== "INFO").map((e) => ({ type: e.type, label: L.EVENT_LABELS[e.type] || e.type, description: e.description, sensorId: e.sensorId }));
    const body = { running: !!App.running, intervalSec: L.intervalAt(S, now), nextAt: App.nextAt || null, appUrl: location.href.split("#")[0], sensors, events };
    if (window.MonThermalUI && window.MonThermalUI.api) window.MonThermalUI.api("POST", "/api/heartbeat", body).catch(() => {});
    if (App.isExtension && typeof chrome !== "undefined" && chrome.storage) { try { chrome.storage.local.set({ running: !!App.running, lastCycleAt: now, nextAt: App.nextAt || 0, intervalSec: L.intervalAt(S, now) }); } catch (e) { /* opcional */ } }
    // En la app: aviso fuerte si un sensor lleva horas sin lectura confiable (luz, cámara o calibración).
    App.loudAt = App.loudAt || {};
    sensors.forEach((s) => {
      if (now - s.lastReliableTs > 3 * HOUR && (!App.loudAt[s.id] || now - App.loudAt[s.id] > 3 * HOUR)) {
        App.loudAt[s.id] = now;
        loudAlert("Sin lecturas confiables", s.name + " lleva " + Math.round((now - s.lastReliableTs) / HOUR) + " h sin una lectura confiable (" + (s.statusLabel || "sin estado") + "). Revisa la luz, la cámara o recalibra ese sensor.", "noread-" + s.id);
      }
    });
  }

  /** Espera que Chrome NO frena en segundo plano (la hace el Worker del reloj). */
  App.sleeps = {};
  let sleepSeq = 0;
  function sleep(ms) {
    if (!App.ticker) return new Promise((r) => setTimeout(r, ms));
    return new Promise((r) => { const id = ++sleepSeq; App.sleeps[id] = r; App.ticker.postMessage({ sleep: id, ms }); });
  }
  /**
   * Bitácora de funcionamiento: cuándo se abrió la app, cuándo se cerró bien, cierres inesperados y
   * pausas (el computador se suspendió o Chrome congeló la app). Con el servicio local se cruza con los
   * eventos de energía de Windows para decir la CAUSA.
   */
  async function lifecycleStart() {
    let prev = null;
    try { prev = JSON.parse(localStorage.getItem("bt-session") || "null"); } catch (e) { prev = null; }
    const now = Date.now();
    App.lifecycle = (await App.store.getKV("lifecycle")) || [];
    const task = taskGet("bt-task");
    taskSet("bt-task", null);
    if (task && prev && !prev.closed) {
      const f = taskGet("bt-task-fail"), what = task.name === "informe" ? "el informe semanal" : "la copia de las lecturas";
      taskSet("bt-task-fail", { name: task.name, n: f && f.name === task.name ? f.n + 1 : 1, ts: now });
      logProblem("memoria", "La app se cerró mientras preparaba " + what + " (probable falta de memoria). Si pasa dos veces, esa tarea espera 12 horas; la lectura sigue.");
    }
    App.memLog = (await App.store.getKV("memLog")) || [];
    if (prev && !prev.closed && prev.alive) {
      App.lifecycle.push({ ts: prev.alive, until: now, kind: "cierre inesperado", text: "La app se cerró sin aviso a las " + L.fmtDateTime(prev.alive) + " (se reabrió " + L.fmtDateTime(now) + "): apagado, corte de energía, suspensión larga, cierre forzado de Chrome o fallo." });
      logProblem("cierre", "Cierre inesperado de la app entre " + L.fmtDateTime(prev.alive) + " y " + L.fmtDateTime(now));
    } else if (prev && prev.closed) App.lifecycle.push({ ts: prev.closed, until: now, kind: "cerrada", text: "La app se cerró normalmente a las " + L.fmtDateTime(prev.closed) + " (alguien cerró la ventana o Chrome) y se reabrió " + L.fmtDateTime(now) + "." });
    App.lifecycle.push({ ts: now, kind: "inicio", text: "App abierta (" + APP_VERSION + ")" });
    App.lifecycle = App.lifecycle.slice(-300);
    App.store.setKV("lifecycle", App.lifecycle).catch(() => {});
    App.session = { start: now, alive: now, closed: null };
    const beat = () => { try { App.session.alive = Date.now(); localStorage.setItem("bt-session", JSON.stringify(App.session)); } catch (e) { /* sin localStorage */ } };
    beat(); setInterval(beat, 15000);
    window.addEventListener("pagehide", () => { try { App.session.closed = Date.now(); localStorage.setItem("bt-session", JSON.stringify(App.session)); } catch (e) { /* opcional */ } });
  }
  /** Pausas: si entre dos «tics» del reloj pasó más de 90 s, el equipo estuvo suspendido o la app congelada. */
  function lifecycleTick() {
    const now = Date.now(), last = App.lastTickAt || now;
    App.lastTickAt = now;
    if (now - last > 90000 && App.lifecycle) {
      const txt = "Pausa de " + Math.round((now - last) / 60000) + " min (" + L.fmtDateTime(last) + " → " + L.fmtDateTime(now) + "): el computador se suspendió, la pantalla en «espera moderna» congeló Chrome, o el equipo estuvo sin energía.";
      App.lifecycle.push({ ts: last, until: now, kind: "pausa", text: txt });
      App.lifecycle = App.lifecycle.slice(-300);
      App.store.setKV("lifecycle", App.lifecycle).catch(() => {});
      logProblem("pausa", txt);
    }
  }

  /** Problemas de la app (errores de programa, cámara, guardado): quedan para el «Resumen de problemas». */
  function logProblem(kind, message) {
    App.problems = App.problems || [];
    const last = App.problems[App.problems.length - 1];
    if (last && last.kind === kind && last.message === message) { last.count++; last.lastTs = Date.now(); }
    else App.problems.push({ ts: Date.now(), lastTs: Date.now(), kind, message: String(message).slice(0, 500), count: 1 });
    if (App.problems.length > 300) App.problems.shift();
    clearTimeout(App.problemsSave);
    App.problemsSave = setTimeout(() => App.store && App.store.setKV("problems", App.problems).catch(() => {}), 2000);
  }

  function notifyEvents(events) {
    events.filter((e) => e.severity === "CRITICAL").forEach((e) => alarmSound(3, e.type + (e.sensorId || "")));
    events.filter((e) => e.severity !== "INFO").forEach((e) => logProblem("evento", (L.EVENT_LABELS[e.type] || e.type) + (e.sensorId ? " · " + (sensorById(e.sensorId) || {}).name : "")));
    events.filter((e) => e.severity !== "INFO").forEach((e) => {
      toast(e.severity + " · " + (L.EVENT_LABELS[e.type] || e.type) + ": " + e.description, e.severity === "CRITICAL" ? "crit" : "warn");
      if (App.settings.notifications && "Notification" in window && Notification.permission === "granted") {
        try { new Notification("BioTeva · " + (L.EVENT_LABELS[e.type] || e.type), { body: e.description, icon: "icons/icon-128.png", tag: e.sensorId + e.type }); } catch (err) { /* opcional */ }
      }
    });
  }

  async function setRunning(on) {
    App.running = on;
    await App.store.setKV("running", on);
    extensionSync();
    if (on) {
      if (App.settings.frameSource === "camera" && App.cam.status !== "active") await startCameras();
      App.nextAt = Date.now();
      App.startedAt = App.startedAt || Date.now();
      // La pantalla PUEDE apagarse: no se pide «wake lock» de pantalla (ahorro de energía). Lo que no debe
      // pasar es que el computador se suspenda: ver «Configurar energía» en el paquete de instalación.
      try { alarmSound(0); } catch (e) { /* desbloquea el audio con el clic del usuario */ }
    } else {
      App.nextAt = 0;
      if (App.wakeLock) { App.wakeLock.release().catch(() => {}); App.wakeLock = null; }
    }
    renderHeader();
  }

  // Dentro de la extensión: la pestaña no se descarta por ahorro de memoria y el
  // service worker sabe si debe reabrir la app cuando Chrome se inicia.
  function extensionSync() {
    if (!App.isExtension || typeof chrome === "undefined") return;
    try { chrome.storage && chrome.storage.local.set({ running: !!App.running }); } catch (e) { /* opcional */ }
    try {
      chrome.tabs && chrome.tabs.getCurrent((tab) => {
        if (tab && tab.id != null) chrome.tabs.update(tab.id, { autoDiscardable: false }, () => void chrome.runtime.lastError);
      });
    } catch (e) { /* opcional */ }
  }

  function tick() {
    lifecycleTick();
    if (window.MonThermalUI) window.MonThermalUI.poll(false);
    // Si la cámara se desconectó o falló, reintentar sola cada 30 s mientras el monitoreo siga en curso.
    if (App.running && App.settings.frameSource === "camera" && (App.cam.status === "error" || App.cam.status === "off") &&
        Date.now() - (App.cam.lastTry || 0) > 30000) startCameras();
    // En reposo: se enciende si la persona abre Cámara o Calibrar.
    if (App.cam.status === "standby" && ["camara", "calibracion"].indexOf(App.view) >= 0) startCameras();
    if (App.cam.status === "active" && App.cam.streams.some((e) => { const t = e.stream.getVideoTracks()[0]; return !t || t.readyState !== "live"; }) && Date.now() - (App.cam.lastTry || 0) > 30000) {
      logProblem("cámara", "La imagen de la cámara se cortó; se reabre sola");
      startCameras();
    }
    if (App.running && !App.busy && Date.now() >= App.nextAt) runCycle("timer");
    renderHeader();
  }

  // ─────────────────────────── cabecera ───────────────────────────

  function nextIn() {
    if (!App.running || !App.nextAt) return "";
    // m:ss: siempre el mismo ancho, así la cabecera no se mueve cada segundo
    const s = Math.max(0, Math.round((App.nextAt - Date.now()) / 1000));
    return Math.floor(s / 60) + ":" + pad2(s % 60);
  }

  function renderHeader() {
    const S = App.settings, pill = $("#statusPill");
    let cls = "", text = "Detenido";
    const camBad = S.frameSource === "camera" && App.cam.status === "error";
    if (camBad) { cls = "crit"; text = "La cámara no responde"; }
    else if (App.running && App.busy) { cls = "info"; text = "Leyendo…"; }
    else if (App.running) { cls = "good"; text = "Monitoreando · próxima lectura en " + nextIn(); }
    if (S.frameSource === "simulation") text += " · simulación";
    pill.className = "status-pill " + cls;
    pill.title = camBad ? App.cam.error || "" : App.lastCycleAt ? "Última lectura: " + fmtWhen(App.lastCycleAt) : "";
    if ($("#statusText").textContent !== text) $("#statusText").textContent = text;
    const btn = $("#runBtn"), label = App.running ? "Pausar" : "▶ Iniciar monitoreo";
    if (btn.textContent !== label) btn.textContent = label;
    btn.classList.toggle("primary", !App.running);
    const dn = $("#dashNext");
    if (dn) dn.textContent = App.running ? nextIn() || "ahora" : "detenido";
  }

  /** Episodios de alerta de los últimos días (los «Activos» son los que cuenta el globo rojo). */
  async function loadEpisodes(days) {
    const now = Date.now();
    const [evs, rs] = await Promise.all([App.store.eventsRange(now - days * DAY, now), App.store.readingsRange(now - Math.min(days, 7) * DAY, now)]);
    return L.alertEpisodes(evs, rs, App.sensors, App.settings, now);
  }

  async function updateAlertCount() {
    const now = Date.now();
    const evs = await App.store.eventsRange(now - 7 * DAY, now);
    const n = L.alertEpisodes(evs, [], App.sensors, App.settings, now).filter((e) => e.status === "Activa").length;
    ["#alertCount", "#alertCount2"].forEach((sel) => { const el = $(sel); if (!el) return; el.textContent = n; el.classList.toggle("hot", n > 0); el.hidden = !n; });
  }

  async function renderBanners() {
    const out = [];
    if (App.settings.frameSource === "simulation") out.push('<div class="banner info">' + ico("info", 20) + '<span><b>Modo simulación.</b> Los valores son de prueba y quedan marcados como «simulación». Cámbialo en <b>Ajustes → Lecturas y cámara</b>.</span></div>');
    else if (await App.store.hasSimulated()) out.push('<div class="banner info">' + ico("info", 20) + '<span>Hay datos de prueba (simulación) guardados junto con los reales. Están marcados y puedes borrarlos en <b>Ajustes → Avanzado</b>.</span></div>');
    if (!window.isSecureContext) out.push('<div class="banner warn">Esta página no está en un origen seguro: Chrome no permitirá la cámara. Ábrela como extensión, en http://localhost o por https.</div>');
    if (App.settings.frameSource === "camera" && App.cam.needsPermission) out.push('<div class="banner crit">' + ico("crit", 20) + '<span><b>La lectura está detenida: falta el permiso de la cámara.</b> Toca el botón y en el aviso de Chrome elige <b>«Permitir»</b> (no «Permitir esta vez», que caduca).</span><button class="btn primary" type="button" data-banner="camperm">Activar cámara</button></div>');
    const dir = await getSaveDir();
    if (!dir.handle && !App.backupDirOk) out.push('<div class="banner warn">' + ico("warn", 20) + '<span><b>¿Dónde guardo los reportes diarios?</b> Elige una carpeta de este computador (p. ej. Documentos) y cada día se guardarán solos el Excel, el reporte y la copia de los datos.</span><button class="btn primary" type="button" data-banner="savedir">Elegir carpeta</button></div>');
    else if (dir.handle && dir.perm !== "granted") out.push('<div class="banner warn">' + ico("warn", 20) + '<span>Para seguir guardando los reportes en <b>' + esc(dir.handle.name) + '</b>, Chrome pide confirmar el permiso (elige «Permitir en cada visita»).</span><button class="btn primary" type="button" data-banner="saveperm">Permitir guardar</button></div>');
    if (App.running && App.settings.frameSource === "camera") out.push('<div class="banner muted">Mantén esta ventana abierta y el equipo encendido: si se cierra, se suspende o se apaga, las lecturas se detienen y se registrará un periodo sin datos.</div>');
    $("#banners").innerHTML = out.join("");
    $$("#banners [data-banner]").forEach((b) => b.addEventListener("click", async () => {
      const k = b.dataset.banner;
      if (k === "camperm") { await startCameras(); if (App.cam.status === "active") toast("Cámara activa: la lectura continúa."); }
      if (k === "savedir") await chooseSaveDir();
      if (k === "saveperm") { const d = await getSaveDir(); try { await d.handle.requestPermission({ mode: "readwrite" }); } catch (e) { /* cancelado */ } autoBackupCheck(); }
      renderBanners();
    }));
  }

  // ─────────────────────────── carpeta local (File System Access) ───────────────────────────

  /** Carpeta elegida por la persona para los reportes diarios (el permiso lo guarda Chrome). */
  async function getSaveDir() {
    const handle = App.store ? await App.store.getKV("saveDir") : null;
    if (!handle || !handle.queryPermission) return { handle: null, perm: null };
    let perm = "prompt";
    try { perm = await handle.queryPermission({ mode: "readwrite" }); } catch (e) { /* sin permiso */ }
    return { handle, perm };
  }
  async function chooseSaveDir() {
    if (!window.showDirectoryPicker) { toast("Este navegador no deja elegir carpetas: usa Chrome actualizado (o el servicio local).", "warn"); return null; }
    try {
      const h = await window.showDirectoryPicker({ id: "bioteva-reportes", mode: "readwrite", startIn: "documents" });
      await App.store.setKV("saveDir", h);
      toast("Listo: los reportes diarios se guardarán en «" + h.name + "». Se guarda una copia ahora.");
      autoBackupCheck("primera");
      return h;
    } catch (e) { if (e && e.name !== "AbortError") toast("No se pudo usar esa carpeta: " + e.message, "warn"); return null; }
  }
  /** Escribe archivos en la carpeta elegida y deja solo las copias más recientes de cada tipo. */
  async function writeToSaveDir(files) {
    const d = await getSaveDir();
    if (!d.handle) throw new Error("no hay carpeta elegida");
    if (d.perm !== "granted") {
      let p = "denied";
      if (Date.now() - (App.gestureAt || 0) < 8000) { try { p = await d.handle.requestPermission({ mode: "readwrite" }); } catch (e) { /* cancelado */ } }
      if (p !== "granted") throw new Error("Chrome pide confirmar el permiso de la carpeta (toca «Permitir guardar» en Inicio)");
    }
    for (const f of files) {
      const fh = await d.handle.getFileHandle(f.name, { create: true });
      const w = await fh.createWritable();
      if (f.text != null) await w.write(f.text);
      else if (f.bytes) await w.write(f.bytes);
      else { const bin = atob(f.base64), u8 = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i); await w.write(u8); }
      await w.close();
    }
    const keep = { json: 14, xlsx: 30, html: 60 }, names = [];
    for await (const [name, h] of d.handle.entries()) if (h.kind === "file" && name.startsWith("bioteva-monitor_")) names.push(name);
    for (const ext of Object.keys(keep)) names.filter((n) => n.endsWith("." + ext)).sort().reverse().slice(keep[ext]).forEach((n) => d.handle.removeEntry(n).catch(() => {}));
    return d.handle.name;
  }

  // ─────────────────────────── navegación ───────────────────────────

  // 4 secciones principales; todo lo demás vive dentro de «Ajustes» (menú lateral).
  const GROUP = (v) => (v === "dashboard" || v === "caja" || v === "alertas" ? v : "ajustes");

  function showView(name) {
    if (name === "ajustes") name = App.lastSettings || "sensores";
    if (!$('main > section[data-view="' + name + '"]')) name = "dashboard";
    if (name === "calibracion" && App.view !== "calibracion") App.cal.step = 1;
    App.view = name;
    const g = GROUP(name), inSettings = g === "ajustes" && name !== "calibracion";
    if (g === "ajustes" && name !== "calibracion") App.lastSettings = name;
    $$("#tabs .tab, #bottomNav button").forEach((t) => t.setAttribute("aria-selected", t.dataset.view === g ? "true" : "false"));
    $$("#sideNav button").forEach((b) => (b.dataset.view === name ? b.setAttribute("aria-current", "page") : b.removeAttribute("aria-current")));
    $("#sideNav").hidden = !inSettings;
    $("#main").classList.toggle("settings-mode", inSettings);
    $$("main > section").forEach((s) => (s.hidden = s.dataset.view !== name));
    if (location.hash !== "#" + name) history.replaceState(null, "", "#" + name);
    window.scrollTo(0, 0);
    renderView();
  }

  function renderView() {
    renderBanners();
    updateAlertCount();
    switch (App.view) {
      case "dashboard": return renderDashboard();
      case "caja": return renderCaja();
      case "datos": return renderDatos();
      case "camara": return renderCameraForm();
      case "calibracion": return openCalibration();
      case "termico": return window.MonThermalUI ? window.MonThermalUI.render() : null;
      case "sensores": return renderSensors();
      case "historico": return renderHistory();
      case "graficas": return renderCharts();
      case "alertas": return renderAlerts();
      case "reportes": return renderReports();
      case "configuracion": return renderSettings();
      case "ayuda": return null; // guía estática (index.html)
      case "plan": return null; // hoja de ruta estática (index.html); el botón se enlaza en init
    }
  }

  // ─────────────────────────── INICIO ───────────────────────────

  /** Valor de una lectura: el confiable, o el dudoso aparte (se muestra tachado y no se usa). */
  function shownValue(last, k) {
    if (!last) return { v: null, doubt: null };
    if (last[k] != null) return { v: last[k], doubt: null };
    const raw = last.fields && last.fields[k];
    return { v: null, doubt: raw && raw.value != null ? raw.value : null };
  }
  const outOf = (v, mn, mx) => v != null && ((mx != null && v > mx) || (mn != null && v < mn));

  /** Desde cuándo la serie está fuera de los límites (racha final), o null. */
  function outSince(rows, k, mn, mx) {
    let since = null;
    for (let i = rows.length - 1; i >= 0; i--) {
      const v = rows[i][k];
      if (v == null) continue;
      if (outOf(v, mn, mx)) since = rows[i].ts; else break;
    }
    return since;
  }

  function trendHtml(rows, k, unit) {
    const sl = L.slopePerMin(rows.map((r) => ({ ts: r.ts, v: r[k] })));
    if (sl == null) return "";
    const perH = sl * 60, dir = Math.abs(perH) < 0.2 ? "flat" : perH > 0 ? "up" : "down";
    return "<b>" + ico(dir, 18) + esc(dir === "flat" ? "Estable" : (dir === "up" ? "Subiendo " : "Bajando ") + fmt(Math.abs(perH)) + " " + unit + "/h") + "</b>";
  }

  function rangeHtml(v, mn, mx, unit, dec) {
    if (mn == null || mx == null) return "";
    const span = mx - mn || 1;
    let lo = mn - span * 0.6, hi = mx + span * 0.6;
    if (v != null) { lo = Math.min(lo, v - span * 0.15); hi = Math.max(hi, v + span * 0.15); }
    const pos = (x) => (((x - lo) / (hi - lo)) * 100).toFixed(1);
    return '<div class="range" aria-hidden="true"><div class="range-bar"><div class="range-ok" style="left:' + pos(mn) + "%;width:" + (pos(mx) - pos(mn)).toFixed(1) + '%"></div>' +
      (v != null ? '<div class="range-mark' + (outOf(v, mn, mx) ? " crit" : "") + '" style="left:' + pos(v) + '%"></div>' : "") + "</div>" +
      '<div class="range-labels"><span style="left:' + pos(mn) + '%">' + fmt(mn, dec) + '</span><span style="left:' + pos(mx) + '%">' + fmt(mx, dec) + " " + unit + "</span></div></div>";
  }

  function thermalStatus() { return window.MonThermalUI && window.MonThermalUI.getStatus ? window.MonThermalUI.getStatus() : null; }
  function thermalBoxFor(sensorId) {
    const st = thermalStatus();
    return st && st.boxes ? st.boxes.find((b) => b.enabled && b.sensorId === sensorId) || null : null;
  }
  const MODE_TXT = { AUTO: "Automático", MANUAL_ON: "Manual · encendida", MANUAL_OFF: "Manual · apagada" };
  function lampLine(bx) {
    if (!bx) return "";
    const stt = bx.state || {};
    if (stt.safety) return '<div class="lamp-line crit">' + ico("crit") + "<b>Lámpara apagada por seguridad</b><span>se calentó de más</span></div>";
    if (bx.device === "UNREACHABLE" || stt.heater === "UNREACHABLE") return '<div class="lamp-line crit">' + ico("crit") + "<b>Sin comunicación con el enchufe</b></div>";
    const on = stt.heater === "ON";
    return '<div class="lamp-line' + (on ? " on" : "") + '">' + ico("lamp") + "<b>Lámpara " + (on ? "encendida" : "apagada") + "</b><span>· " + esc(MODE_TXT[bx.mode] || bx.mode || "") + (on && stt.onSince ? " · desde " + esc(fmtHour(stt.onSince)) : "") + "</span></div>";
  }

  function boxCard(s, last, st, todayRows, hourRows) {
    const ui = STATUS_UI[st.code] || STATUS_UI.SIN_DATOS;
    const ck = L.controlKey(s), other = ck === "tempOut" ? "tempIn" : "tempOut";
    const noData = st.code === "SIN_DATOS";
    const t = shownValue(last, ck), h = shownValue(last, "humidity"), o = shownValue(last, other);
    const tOut = outOf(t.v, s.tempMin, s.tempMax);
    const bigNum = (x, crit) => noData || (x.v == null && x.doubt == null) ? '<span class="hero-num off" aria-label="sin dato">– –</span>'
      : x.v == null ? '<span class="hero-num struck" title="Lectura dudosa: no se usa">' + fmt(x.doubt) + "<small>°C</small></span>"
      : '<span class="hero-num' + (crit ? " crit" : "") + '">' + fmt(x.v) + "<small>°C</small></span>";
    const vIn = ck === "tempIn" ? t : o, vOut = ck === "tempOut" ? t : o;
    const cell = (key, x, label, what) => '<div class="hero-cell' + (key === ck ? " ctl" : "") + '"><span class="box-label">' + label + (key === ck ? ' <em class="ctl-tag">controla</em>' : "") + "</span>" + bigNum(x, key === ck && tOut) + '<span class="hero-what">' + what + "</span></div>";
    const hero = '<div class="hero-pair">' +
      cell("tempIn", vIn, "IN · interior del aparato", "Sensor dentro del termohigrómetro: mide el aire donde está la pantalla (el cuarto).") +
      cell("tempOut", vOut, "OUT · sonda del cable", "Punta del cable: mide donde esté puesta (dentro de la caja).") + "</div>";
    const clock = (ts) => new Date(ts).toLocaleTimeString("es-CO", { hour: "2-digit", minute: "2-digit", hour12: false });
    const when = last ? '<p class="read-when">🕒 Lectura de las <b>' + esc(clock(last.ts)) + "</b> · IN, OUT y humedad salen de la <b>misma foto</b>, a la misma hora" + (last.displayTime ? " · reloj del sensor: " + esc(last.displayTime) : "") + "</p>" : "";
    const diff = !noData && vIn.v != null && vOut.v != null ? vOut.v - vIn.v : null;
    let note = "";
    if (noData) note = '<p class="range-note off">' + esc(st.note || "Sin lecturas") + "</p>";
    else if (t.v == null && t.doubt != null) note = '<p class="range-note warn">La app no está segura de este número y no lo usa. Si pasa seguido, calibra de nuevo.</p>';
    else if (s.tempMin == null && s.tempMax == null) note = '<p class="range-note off">Sin límites configurados · <a href="#sensores" data-go="sensores">Poner límites</a></p>';
    else if (tOut) {
      const since = outSince(todayRows, ck, s.tempMin, s.tempMax);
      const d = s.tempMax != null && t.v > s.tempMax ? fmt(t.v - s.tempMax) + " °C sobre el máximo" : fmt(s.tempMin - t.v) + " °C bajo el mínimo";
      note = '<p class="range-note crit">' + esc(d) + (since ? " · fuera desde " + esc(fmtWhen(since)) : "") + "</p>";
    } else if (t.v != null) note = '<p class="range-note">Dentro de tus límites</p>';
    const kvv = (x, unit, dec, crit) =>
      x.v != null ? '<span class="v md' + (crit ? " crit" : "") + '">' + fmt(x.v, dec) + " " + unit + "</span>"
      : x.doubt != null ? '<span class="v md struck" title="Lectura dudosa">' + fmt(x.doubt, dec) + " " + unit + "</span>"
      : '<span class="v md">– –</span>';
    const humLim = s.humMin == null && s.humMax == null ? "sin límites" : "tus límites " + (s.humMin != null ? fmt(s.humMin, 0) : "–") + "–" + (s.humMax != null ? fmt(s.humMax, 0) : "–") + " %";
    return '<article class="box ' + ui.box + '">' +
      '<div class="box-head"><h2>' + esc(s.name) + (s.enabled ? "" : " (apagado)") + "</h2>" + statusChip(st.code) + "</div>" +
      '<div class="box-body">' +
        hero + when +
        '<div class="trend row">' + (noData ? "" : trendHtml(hourRows, ck, "°C")) + "<span>" + (last ? '<span data-ago="' + last.ts + '">' + esc(fmtAgo(last.ts)) + "</span>" : "aún sin lecturas") + (last && last.source === "simulation" ? ' · <span class="tag">simulación</span>' : "") + "</span></div>" +
        (noData ? "" : rangeHtml(t.v, s.tempMin, s.tempMax, "°C", 1)) + note +
        '<div class="duo"><div class="kv"><span>Humedad (la mide el aparato, lado IN)</span>' + kvv(noData ? {} : h, "%", 0, outOf(h.v, s.humMin, s.humMax)) + '<span class="s">' + esc(humLim) + "</span></div>" +
        '<div class="kv"><span>Diferencia OUT − IN</span>' + (diff == null ? '<span class="v md">– –</span>' : '<span class="v md">' + (diff > 0 ? "+" : diff < 0 ? "−" : "") + fmt(Math.abs(diff)) + " °C</span>") + '<span class="s">' + (diff == null ? "falta una lectura" : diff > 0.05 ? "OUT (sonda) más caliente que IN (aparato)" : diff < -0.05 ? "OUT (sonda) más fría que IN (aparato)" : "OUT e IN iguales") + "</span></div></div>" +
        lampLine(thermalBoxFor(s.id)) +
      '<figure class="lcd-view"><canvas data-lcd="' + esc(s.id) + '" width="300" height="120" aria-label="Lo que ve la cámara de ' + esc(s.name) + '"></canvas><figcaption>Lo que ve la cámara · ' + esc(s.name) + (App.lastLcd[s.id] ? " · lee IN " + esc(App.lastLcd[s.id].texts.tempIn || "–") + " · OUT " + esc(App.lastLcd[s.id].texts.tempOut || "–") + " · HR " + esc(App.lastLcd[s.id].texts.humidity || "–") : " · aún sin imagen") + "</figcaption></figure>" +
      "</div>" +
      '<button class="box-foot" type="button" data-caja="' + esc(s.id) + '">Ver gráfica de hoy <span aria-hidden="true">→</span></button>' +
    "</article>";
  }

  const ACT_LVL = { crit: "YA", warn: "PRONTO", info: "INFO", good: "OK" };
  const ACT_KIND = { manejo: "Manejo", accidente: "Riesgo", sistema: "Sistema" };
  /** Botón de la tarjeta «Qué hacer ahora»: [texto, acción, destino]. */
  function actButton(t) {
    if (t.level === "good") return null;
    if (/leyendo bien/.test(t.title)) return ["Ir a calibrar", "go", "calibracion"];
    if (/sin límites/.test(t.title)) return ["Poner límites", "go", "sensores"];
    if (/no llegan lecturas/.test(t.title)) return App.running ? ["Revisar la cámara", "go", "camara"] : ["▶ Iniciar monitoreo", "run", ""];
    if (t.kind === "accidente") return ["Ver lámparas", "go", "termico"];
    if (t.sensorId) return ["Ver gráfica", "caja", t.sensorId];
    return null;
  }

  /** «Últimos registros»: las lecturas guardadas más recientes (también tras apagar el equipo). */
  function lastRecordsHtml(rows) {
    const last = rows.slice().sort((a, b) => b.ts - a.ts).slice(0, 12);
    const cell = (r, k, dec) => {
      if (r[k] != null) return esc(fmt(r[k], dec));
      const f = r.fields && r.fields[k];
      return f && f.value != null ? '<span class="doubt" title="Lectura dudosa: no se usa">' + esc(fmt(f.value, dec)) + "?</span>" : "–";
    };
    return '<div class="panel" style="margin-top:20px"><header><h2>Últimos registros</h2><div class="spacer"></div><a class="btn ghost small" href="#historico" data-go="historico">Ver historial →</a></header>' +
      (last.length
        ? '<div class="table-scroll"><table><thead><tr><th>Cuándo</th><th>Caja</th><th>IN · aparato (°C)</th><th>OUT · sonda (°C)</th><th>Humedad</th><th>Estado</th></tr></thead><tbody>' +
          last.map((r) => { const s = sensorById(r.sensorId); return "<tr><td>" + esc(fmtWhen(r.ts)) + (r.source === "simulation" ? ' <span class="tag">simulación</span>' : "") + "</td><td>" + esc(s ? s.name : r.sensorId) + "</td><td>" + cell(r, "tempIn", 1) + " °C</td><td>" + cell(r, "tempOut", 1) + " °C</td><td>" + cell(r, "humidity", 0) + " %</td><td>" + statusChip(r.status) + "</td></tr>"; }).join("") +
          "</tbody></table></div>"
        : '<div class="panel-body"><p class="muted-text">Aún no hay registros en los últimos 7 días. Toca «▶ Iniciar monitoreo» para empezar a guardar lecturas.</p></div>') +
      "</div>";
  }

  async function renderDashboard() {
    const host = $('section[data-view="dashboard"]');
    const now = Date.now(), S = App.settings;
    const dayStart = L.dayBounds(L.dayKey(now)).from;
    const [today, recent3h, events24h] = await Promise.all([App.store.readingsRange(dayStart, now), App.store.readingsRange(now - 3 * HOUR, now), App.store.eventsRange(now - DAY, now)]);
    today.sort((a, b) => a.ts - b.ts);
    const thermal = thermalStatus();
    const todo = L.actionItems({ sensors: App.sensors, readings: recent3h, events: events24h, thermal, running: App.running, now, settings: S });

    const cards = [], resumen = [];
    for (const s of App.sensors) {
      const last = App.latest[s.id] || (await App.store.lastReading(s.id));
      if (last) App.latest[s.id] = last;
      const st = L.currentStatus(s, last, now, S);
      const mine = today.filter((r) => r.sensorId === s.id);
      const hour = recent3h.filter((r) => r.sensorId === s.id && r.ts >= now - HOUR);
      cards.push(boxCard(s, last, st, mine, hour));
      if (!s.enabled) continue;
      const ck = L.controlKey(s), d = L.describe(mine.map((r) => r[ck]));
      const o = L.minutesOutOfRange(mine, s, now, S), outMin = o.tempHigh + o.tempLow, outH = o.humHigh + o.humLow;
      const hasLim = s.tempMin != null || s.tempMax != null || s.humMin != null || s.humMax != null;
      resumen.push('<div class="kv"><span>' + esc(s.name) + "</span>" +
        (d.n ? '<span class="v sm">' + fmt(d.min) + " – " + fmt(d.max) + " °C</span>" : '<span class="v sm">– –</span>') +
        '<span class="s">' + (!d.n ? "sin lecturas hoy" : !hasLim ? "sin límites configurados" : outMin + outH ? "fuera de límites: " + esc(fmtDur(outMin * 60000)) + " temp. · " + esc(fmtDur(outH * 60000)) + " humedad" : "todo el día dentro de tus límites") + "</span></div>");
    }

    const pend = await pendingInputs();
    const todoHtml = '<aside class="todo-col col">' + (pend.length ? pendingHtml(pend) : "") + '<div class="todo-head"><h2>Qué hacer ahora</h2><span class="muted-text">' + esc(fmtHour(now)) + "</span></div>" +
      todo.map((t, i) => {
        const b = actButton(t);
        return '<div class="act ' + t.level + '"><div class="act-meta"><span class="lvl">' + ACT_LVL[t.level] + "</span>" + (t.level !== "good" ? '<span class="kind">' + esc(ACT_KIND[t.kind] || "") + "</span>" : "") + "</div>" +
          '<div class="act-title">' + esc(decTxt(t.title)) + "</div><p>" + esc(decTxt(t.action)) + "</p>" +
          (b ? '<div><button class="btn on-act" type="button" data-act="' + i + '">' + esc(b[0]) + "</button></div>" : "") + "</div>";
      }).join("") + "</aside>";

    // Gráficas de hoy: OUT (línea) e IN (punteada) en la misma gráfica para comparar, y la humedad
    const gFrom = Math.min(dayStart, now - 6 * HOUR);
    const gRows = gFrom < dayStart ? (await App.store.readingsRange(gFrom, now)).sort((a, b) => a.ts - b.ts) : today;
    const gGap = Math.max(3 * S.intervalSec * 1000, 5 * 60000);
    const stepMs = (S.chartStepMin || 5) * 60000;
    const ser = (sid, k) => L.series(gRows, sid, k, gFrom, now, Math.max(2, Math.ceil((now - gFrom) / stepMs))).map((p) => ({ t: p.t, v: p.v }));
    const chartsHtml = '<div class="panel home-charts"><header><h2>Gráficas · ' + (gFrom < dayStart ? "últimas 6 horas" : "hoy") + '</h2><div class="spacer"></div><label class="f inline step-sel"><span>Un punto cada</span><select id="chartStep">' + L.CHART_STEPS.map((m) => '<option value="' + m + '"' + (m === (S.chartStepMin || 5) ? " selected" : "") + ">" + (m >= 60 ? m / 60 + " h" : m + " min") + "</option>").join("") + '</select></label><a class="btn ghost small" href="#graficas" data-go="graficas">Más periodos →</a></header><div class="panel-body home-charts-grid">' +
      App.sensors.filter((s) => s.enabled).map((s) => {
        const ck = L.controlKey(s), oth = ck === "tempOut" ? "tempIn" : "tempOut", lab = (k) => (k === "tempOut" ? "OUT · sonda (caja)" : "IN · aparato (cuarto)");
        return '<div class="col"><h3 class="hc-title">' + esc(s.name) + "</h3>" +
          '<div class="legend"><span><i class="lg-line"></i>' + lab(ck) + '</span><span><i class="lg-dash"></i>' + lab(oth) + "</span>" + (s.tempMin != null && s.tempMax != null ? '<span><i class="lg-zone"></i>Tus límites</span>' : "") + "</div>" +
          boxChartSvg({ id: "g" + s.id, pts: ser(s.id, ck), cmp: ser(s.id, oth), from: gFrom, to: now, mn: s.tempMin, mx: s.tempMax, unit: "°C", dec: 1, gapMs: gGap, minSpan: 2, h: 240, label: "Temperatura IN y OUT de " + s.name }) +
          '<span class="muted-text">Humedad</span>' +
          boxChartSvg({ id: "gh" + s.id, pts: ser(s.id, "humidity"), cmp: null, from: gFrom, to: now, mn: s.humMin, mx: s.humMax, unit: "%", dec: 0, gapMs: gGap, minSpan: 10, h: 150, label: "Humedad de " + s.name }) +
          "</div>";
      }).join("") + "</div></div>";

    // Comportamiento por HORA DEL DÍA (promedio de los últimos 7 días, solo lecturas reales): sirve para
    // ver a qué horas sube o baja cada valor y decidir horarios de lámparas o ventilación.
    // Los días cerrados se suman una sola vez: antes se leía la semana entera en cada lectura.
    App.hourCache = App.hourCache || {};
    const wkDays = [], cacheKeep = {};
    for (let i = 6; i >= 1; i--) {
      const d = new Date(now), k = L.dayKey(new Date(d.getFullYear(), d.getMonth(), d.getDate() - i).getTime()), b = L.dayBounds(k);
      if (!App.hourCache[k]) { const rs = await App.store.readingsRange(b.from, b.to), o = {}; App.sensors.forEach((s) => { o[s.id] = L.hourSums(rs, s.id); }); App.hourCache[k] = o; }
      cacheKeep[k] = App.hourCache[k]; wkDays.push(App.hourCache[k]);
    }
    App.hourCache = cacheKeep;
    { const o = {}; App.sensors.forEach((s) => { o[s.id] = L.hourSums(today, s.id); }); wkDays.push(o); }
    const days = wkDays.filter((o) => Object.keys(o).some((id) => o[id].some((a) => a.n))).length;
    const prof = (sid) => L.hourMeans(wkDays.filter((o) => o[sid]).map((o) => o[sid]));
    const profHtml = '<div class="panel home-charts"><header><h2>Cómo se comporta en el día · promedio por hora</h2><div class="spacer"></div><span class="muted-text">' + (days ? "últimos " + Math.min(7, days) + " día" + (days > 1 ? "s" : "") + " · solo lecturas reales" : "") + '</span></header><div class="panel-body home-charts-grid">' +
      App.sensors.filter((s) => s.enabled).map((s) => {
        const p = prof(s.id);
        if (!p.some((x) => x.n)) return '<div class="col"><h3 class="hc-title">' + esc(s.name) + '</h3><p class="muted-text">Aún no hay lecturas reales para calcular el promedio por hora.</p></div>';
        const pts = (k) => p.filter((x) => x[k] != null).map((x) => ({ t: dayStart + x.h * HOUR + HOUR / 2, v: x[k] }));
        const c = (v, d) => (v == null ? "–" : esc(fmt(v, d)));
        const pick = (k, gt) => { const ok = p.filter((x) => x[k] != null); return ok.length ? ok.reduce((m, x) => ((gt ? x[k] > m[k] : x[k] < m[k]) ? x : m)) : null; };
        const hiO = pick("tempOut", true), loO = pick("tempOut", false);
        return '<div class="col"><h3 class="hc-title">' + esc(s.name) + "</h3>" +
          '<div class="legend"><span><i class="lg-line"></i>OUT · sonda (caja)</span><span><i class="lg-dash"></i>IN · aparato (cuarto)</span>' + (s.tempMin != null && s.tempMax != null ? '<span><i class="lg-zone"></i>Tus límites</span>' : "") + "</div>" +
          boxChartSvg({ id: "p" + s.id, pts: pts("tempOut"), cmp: pts("tempIn"), from: dayStart, to: dayStart + DAY - 1, mn: s.tempMin, mx: s.tempMax, unit: "°C", dec: 1, gapMs: 2.5 * HOUR, minSpan: 2, h: 220, noNow: true, label: "Promedio por hora del día de IN y OUT en " + s.name }) +
          '<span class="muted-text">Humedad promedio por hora</span>' +
          boxChartSvg({ id: "ph" + s.id, pts: pts("humidity"), cmp: null, from: dayStart, to: dayStart + DAY - 1, mn: s.humMin, mx: s.humMax, unit: "%", dec: 0, gapMs: 2.5 * HOUR, minSpan: 10, h: 140, noNow: true, label: "Humedad promedio por hora en " + s.name }) +
          (hiO && loO ? '<p class="hint">OUT más alta en promedio hacia las <b>' + pad2(hiO.h) + ":00</b> (" + c(hiO.tempOut, 1) + " °C) y más baja hacia las <b>" + pad2(loO.h) + ":00</b> (" + c(loO.tempOut, 1) + " °C). Es un promedio: sirve para ajustar horarios, no indica la causa.</p>" : "") +
          '<details class="hour-table"><summary>Ver tabla por hora</summary><div class="table-scroll"><table><thead><tr><th>Hora</th><th>IN · aparato</th><th>OUT · sonda</th><th>OUT − IN</th><th>Humedad</th><th>Lecturas</th></tr></thead><tbody>' +
            p.map((x) => "<tr><td>" + pad2(x.h) + ":00–" + pad2(x.h) + ":59</td><td>" + c(x.tempIn, 1) + " °C</td><td>" + c(x.tempOut, 1) + " °C</td><td>" + (x.tempIn != null && x.tempOut != null ? esc((x.tempOut - x.tempIn >= 0 ? "+" : "−") + fmt(Math.abs(x.tempOut - x.tempIn), 1)) + " °C" : "–") + "</td><td>" + c(x.humidity, 0) + " %</td><td>" + x.n + "</td></tr>").join("") +
          "</tbody></table></div></details></div>";
      }).join("") + "</div></div>";

    const boxes = thermal && thermal.boxes ? thermal.boxes.filter((b) => b.enabled) : [];
    const lampsHtml = '<div class="panel"><header><h2>Lámparas</h2><div class="spacer"></div><a class="btn ghost small" href="#termico" data-go="termico">Abrir →</a></header><div class="panel-body">' +
      (boxes.length
        ? boxes.map((b) => { const on = b.state && b.state.heater === "ON"; return '<div class="lamp-row"><b>' + esc(b.name) + '</b><span class="chip soft ' + (on ? "warn" : "") + '">' + ico("lamp", 16) + (on ? "Encendida" : "Apagada") + '</span><span class="muted-text">' + esc(MODE_TXT[b.mode] || b.mode || "") + "</span></div>"; }).join("")
        : '<p class="muted-text">' + (window.MonThermalUI && window.MonThermalUI.online === false ? "El control de lámparas no está conectado en este computador. La lectura de los sensores sigue funcionando." : "No hay lámparas configuradas.") + "</p>") +
      "</div></div>";
    const srcTxt = { camera: { active: "Cámara activa", starting: "Encendiendo la cámara…", error: "La cámara no responde", off: "Cámara apagada", standby: "Cámara en reposo (ahorro de energía)" }[App.cam.status] || "Cámara apagada", image: "Imagen de prueba", simulation: "Simulación (datos de prueba)" }[S.frameSource];
    const camHtml = '<div class="panel"><header><h2>Cámara</h2></header><div class="panel-body"><div class="cam-mini"><canvas id="dashPreview" width="1280" height="720" aria-label="Vista previa de la cámara"></canvas>' +
      '<div class="col" style="gap:6px"><b>' + esc(srcTxt) + '</b><span class="muted-text">Lee cada ' + esc(intervalLabel(L.intervalAt(S, now))) + (S.nightIntervalSec && S.nightIntervalSec !== S.intervalSec ? " (" + (L.inWindowHM(S.nightFrom, S.nightTo, now) ? "horario de noche" : "horario de día") + ")" : "") + (S.lightHoldSec ? " · con la lámpara, porque sin ella no se alcanza a leer" : "") + ' · próxima: <b id="dashNext">' + esc(App.running ? nextIn() || "ahora" : "detenido") + "</b></span>" +
      '<div class="row-actions"><button class="btn small" type="button" id="dashNow">Leer ahora</button><a class="btn ghost small" href="#calibracion" data-go="calibracion">Calibrar</a></div></div></div></div></div>';

    // redibujo sin saltos: se conserva la altura y el desplazamiento mientras se reemplaza el contenido
    const keepH = host.offsetHeight, keepY = window.scrollY;
    if (keepH) host.style.minHeight = keepH + "px";
    host.innerHTML =
      '<div id="camPicker" hidden></div>' +
      '<div class="home"><div class="boxes">' + cards.join("") + "</div>" + todoHtml + "</div>" +
      chartsHtml + profHtml +
      '<div class="trio">' +
        '<div class="panel"><header><h2>Hoy en resumen</h2></header><div class="panel-body col">' + (resumen.join("") || '<p class="muted-text">No hay sensores activos.</p>') +
          '<button class="btn small" id="askToday" type="button">¿Hubo cambios importantes hoy?</button><div id="todayAnswer" class="answer" hidden></div></div></div>' +
        lampsHtml + camHtml +
      "</div>" + lastRecordsHtml(recent3h.length >= 12 ? recent3h : today.length >= 12 ? today : await App.store.readingsRange(now - 2 * DAY, now));

    renderCamPicker();
    bindPending(host);
    paintLcdViews(host);
    const cs = $("#chartStep", host);
    if (cs) cs.addEventListener("change", async () => { await saveSettings({ chartStepMin: Number(cs.value) }); renderDashboard(); });
    requestAnimationFrame(() => { host.style.minHeight = ""; if (Math.abs(window.scrollY - keepY) > 2) window.scrollTo(0, keepY); });
    $$("[data-caja]", host).forEach((b) => b.addEventListener("click", () => { App.caja.sensor = b.dataset.caja; App.caja.period = "today"; showView("caja"); }));
    $$("[data-act]", host).forEach((btn) => btn.addEventListener("click", () => {
      const b = actButton(todo[Number(btn.dataset.act)]);
      if (!b) return;
      if (b[1] === "run") setRunning(true).then(renderDashboard);
      else if (b[1] === "caja") { App.caja.sensor = b[2]; App.caja.period = "today"; showView("caja"); }
      else { if (b[2] === "calibracion") App.cal.step = 1; showView(b[2]); }
    }));
    $("#askToday").addEventListener("click", async () => {
      const b = L.dayBounds(L.dayKey(Date.now()));
      const [rs, es] = await Promise.all([App.store.readingsRange(b.from, b.to), App.store.eventsRange(b.from, b.to)]);
      const el = $("#todayAnswer");
      el.hidden = false;
      el.textContent = decTxt(L.changesReport(rs, es, App.sensors, App.settings, b.from, b.to).text);
    });
    $("#dashNow").addEventListener("click", () => $("#nowBtn").click());
    bindGo(host);
    drawPreview();
  }

  function trackText(s) {
    if (!isTracking(s)) return "fija (calibración manual)";
    if (!s.calibration.track.tpl) return "se detectará sola en la próxima lectura";
    const tk = App.track.state[s.id];
    if (!tk) return "seguimiento activo";
    return tk.ok ? "seguimiento activo · coincidencia " + Math.round(tk.score * 100) + " %" : "no encontrada en la imagen — ¿se movió fuera del encuadre?";
  }

  function fmtMinutes(m) { return m < 60 ? m + " min" : Math.floor(m / 60) + " h " + (m % 60) + " min"; }

  function intervalLabel(sec) { return sec < 60 ? sec + " segundos" : sec >= 3600 ? sec / 3600 + (sec === 3600 ? " hora" : " horas") : sec / 60 + (sec === 60 ? " minuto" : " minutos"); }

  function eventItem(e) {
    const s = sensorById(e.sensorId);
    return '<li class="ev ' + sevClass(e.severity) + '">' + sevChip(e.severity) +
      '<div><b>' + esc(L.EVENT_LABELS[e.type] || e.type) + "</b> · " + esc(s ? s.name : "—") + ' · <span class="mono">' + esc(L.fmtDateTime(e.ts)) + "</span>" +
      (e.source === "simulation" ? ' <span class="tag">simulación</span>' : "") + "<p>" + esc(e.description) + "</p></div></li>";
  }

  function bindGo(host) {
    $$("[data-go]", host).forEach((a) => a.addEventListener("click", (ev) => { ev.preventDefault(); showView(a.dataset.go); }));
  }

  // ─────────────────────────── vista previa ───────────────────────────

  function drawOverlay(ctx, w, h, sensors, selectedId, draftQuad) {
    sensors.forEach((s) => {
      const quad = s.id === selectedId && draftQuad ? draftQuad : s.calibration.quad;
      const q = quad.map((p) => ({ x: p.x * w, y: p.y * h }));
      const sel = s.id === selectedId;
      ctx.lineWidth = Math.max(2, w / (sel ? 320 : 520));
      ctx.strokeStyle = s.id === "A" ? "#2a78d6" : "#eb6834";
      ctx.beginPath();
      q.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
      ctx.closePath();
      ctx.stroke();
      const fs = Math.max(14, Math.round(w / 55));
      ctx.font = "600 " + fs + "px system-ui, sans-serif";
      const tk = App.track.state[s.id], tracking = isTracking(s);
      const label = "SENSOR " + s.id + (tracking && tk ? (tk.ok ? " ↻" : " ✕ NO ENCONTRADA") : "");
      if (tracking && tk && !tk.ok) { ctx.setLineDash([10, 8]); ctx.strokeStyle = "#e34948"; ctx.stroke(); ctx.setLineDash([]); }
      const tw = ctx.measureText(label).width + 12;
      ctx.fillStyle = ctx.strokeStyle;
      ctx.fillRect(q[0].x, q[0].y - fs - 8, tw, fs + 8);
      ctx.fillStyle = "#fff";
      ctx.fillText(label, q[0].x + 6, q[0].y - 7);
      if (sel && draftQuad) {
        q.forEach((p) => { ctx.fillStyle = "#fff"; ctx.strokeStyle = "#1b4d2e"; ctx.lineWidth = 2; ctx.beginPath(); ctx.arc(p.x, p.y, Math.max(7, w / 150), 0, Math.PI * 2); ctx.fill(); ctx.stroke(); });
      }
    });
  }

  function paintFrame(canvas, fr, sensors, selectedId, draftQuad) {
    const ctx = canvas.getContext("2d");
    if (!fr || fr.error) {
      canvas.width = 1280; canvas.height = 720;
      ctx.fillStyle = "#222"; ctx.fillRect(0, 0, 1280, 720);
      ctx.fillStyle = "#ddd"; ctx.font = "28px system-ui, sans-serif"; ctx.textAlign = "center";
      ctx.fillText(fr && fr.error ? fr.error : "Sin imagen — activa la cámara, carga una imagen o usa la simulación", 640, 360);
      ctx.textAlign = "start";
      return;
    }
    if (canvas.width !== fr.canvas.width || canvas.height !== fr.canvas.height) { canvas.width = fr.canvas.width; canvas.height = fr.canvas.height; }
    ctx.drawImage(fr.canvas, 0, 0);
    drawOverlay(ctx, canvas.width, canvas.height, sensors, selectedId, draftQuad);
  }

  function drawPreview() {
    const c1 = $("#previewCanvas"), c2 = $("#dashPreview");
    const wantPreview = App.view === "camara" && c1, wantDash = App.view === "dashboard" && c2;
    if (!wantPreview && !wantDash) return;
    const fr = previewFrame();
    if (wantPreview) paintFrame(c1, fr, App.sensors.filter((s) => s.enabled));
    if (wantDash) paintFrame(c2, fr, App.sensors.filter((s) => s.enabled));
  }

  function previewLoop() {
    if (!document.hidden) {
      if ((App.view === "camara" || App.view === "dashboard") && !App.busy && Date.now() - App.track.lastPreview > 2500) {
        App.track.lastPreview = Date.now();
        trackFrames((s) => previewFrame(s));
      }
      if (App.view === "camara" || App.view === "dashboard") drawPreview();
      // Calibración en vivo: máximo 2 veces por segundo y solo si el fotograma cambió.
      if (App.view === "calibracion" && !App.cal.frozen && Date.now() - (App.cal.drawnAt || 0) >= 500) {
        const fr = previewFrame(sensorById(App.cal.sensorId));
        if (fr !== App.cal.lastFrame || fr.error) { App.cal.drawnAt = Date.now(); drawCalibration(true, fr); }
      }
      const dn = $("#dashNext");
      if (dn) dn.textContent = App.running && App.nextAt ? (() => { const s = Math.max(0, Math.round((App.nextAt - Date.now()) / 1000)); return pad2(Math.floor(s / 60)) + ":" + pad2(s % 60); })() : "detenido";
    }
    const fps = App.settings.frameSource === "camera" ? Math.min(App.settings.fps, 8) : 1;
    setTimeout(previewLoop, 1000 / fps);
  }

  // ─────────────────────────── CÁMARA (vista) ───────────────────────────

  // ─────── enfoque y zoom de la cámara (si la cámara lo permite; muchas webcams USB sí) ───────
  const tuneKey = (track) => (track && track.label ? track.label : "default");
  async function applyTune(track) {
    const t = (App.settings.camTune || {})[tuneKey(track)];
    if (!t || !track.getCapabilities) return;
    const caps = track.getCapabilities(), adv = {};
    if (t.focusMode && caps.focusMode && caps.focusMode.indexOf(t.focusMode) >= 0) adv.focusMode = t.focusMode;
    if (t.focusMode === "manual" && t.focusDistance != null && caps.focusDistance) adv.focusDistance = t.focusDistance;
    if (t.zoom != null && caps.zoom) adv.zoom = t.zoom;
    if (t.sharpness != null && caps.sharpness) adv.sharpness = t.sharpness;
    if (Object.keys(adv).length) { try { await track.applyConstraints({ advanced: [adv] }); } catch (e) { logProblem("cámara", "No se pudo aplicar enfoque/zoom: " + e.message); } }
  }
  /**
   * Exposición automática: si la pantalla del sensor se ve muy oscura (noche) o quemada (mucha luz),
   * sube o baja la compensación de exposición / brillo de la cámara, de a un paso por ciclo (solo si la
   * cámara lo permite). Así la imagen se acerca sola al rango donde se leen bien los dígitos.
   */
  async function autoExposure(brightness) {
    if (!App.settings.autoExposure || brightness == null) return;
    const e = App.cam.streams[0], track = e && e.stream.getVideoTracks()[0];
    if (!track || !track.getCapabilities || Date.now() - (App.lastExpAt || 0) < 20000) return;
    const caps = track.getCapabilities(), cur = track.getSettings();
    const dir = brightness < 70 ? 1 : brightness > 205 ? -1 : 0;
    if (!dir) return;
    const key = caps.exposureCompensation ? "exposureCompensation" : caps.brightness ? "brightness" : null;
    if (!key) return;
    const c = caps[key], step = c.step || (c.max - c.min) / 20, v = Math.max(c.min, Math.min(c.max, (cur[key] != null ? cur[key] : (c.min + c.max) / 2) + dir * step * 2));
    if (v === cur[key]) return;
    App.lastExpAt = Date.now();
    try { await track.applyConstraints({ advanced: [{ [key]: v }] }); logProblem("luz", "Imagen " + (dir > 0 ? "oscura" : "quemada") + " (brillo " + Math.round(brightness) + "/255): se ajustó la cámara (" + key + " → " + Math.round(v * 100) / 100 + ")"); } catch (err) { /* la cámara no lo admite */ }
  }

  /** Nitidez de la imagen actual (varianza del laplaciano en el centro): sube cuando está bien enfocada. */
  function sharpnessNow() {
    const fr = grabFrame(App.sensors.find((s) => s.enabled) || App.sensors[0], {}, Date.now(), false);
    if (!fr || !fr.gray) return null;
    const g = fr.gray, W = g.w, H = g.h, x0 = Math.floor(W * 0.2), x1 = Math.floor(W * 0.8), y0 = Math.floor(H * 0.2), y1 = Math.floor(H * 0.8);
    let s = 0, s2 = 0, n = 0;
    for (let y = y0; y < y1; y += 2) for (let x = x0; x < x1; x += 2) {
      const i = y * W + x, l = 4 * g.d[i] - g.d[i - 1] - g.d[i + 1] - g.d[i - W] - g.d[i + W];
      s += l; s2 += l * l; n++;
    }
    return n ? Math.round(s2 / n - (s / n) * (s / n)) : null;
  }
  /** Controles de enfoque/zoom en Ajustes → Cámara (solo los que la cámara ofrece). */
  function renderCamTune() {
    const host = document.getElementById("camTune");
    const e = App.cam.streams[0];
    if (!host) return;
    const track = e && e.stream.getVideoTracks()[0];
    const caps = track && track.getCapabilities ? track.getCapabilities() : {};
    if (!track || (!caps.focusMode && !caps.focusDistance && !caps.zoom)) {
      host.hidden = !track;
      host.innerHTML = track ? '<p class="hint">Esta cámara no permite controlar enfoque ni zoom desde Chrome. Para leer mejor: acércala a los sensores (deben ocupar al menos la mitad del ancho de la imagen) y usa la resolución más alta.</p>' : "";
      return;
    }
    const cur = track.getSettings(), t = Object.assign({}, (App.settings.camTune || {})[tuneKey(track)] || {});
    const rng = (id, c, v, label) => '<label class="f"><span>' + label + ' <b id="' + id + 'V">' + (v == null ? "" : Math.round(v * 100) / 100) + '</b></span><input type="range" id="' + id + '" min="' + c.min + '" max="' + c.max + '" step="' + (c.step || (c.max - c.min) / 100) + '" value="' + (v == null ? c.min : v) + '"></label>';
    host.hidden = false;
    host.innerHTML = "<h3 class=\"sub-h\">Enfoque y zoom</h3>" +
      (caps.focusMode ? '<div class="segbtn" role="group" aria-label="Enfoque">' + caps.focusMode.filter((m) => m === "continuous" || m === "manual" || m === "single-shot").map((m) => '<button type="button" data-fm="' + m + '" aria-pressed="' + ((t.focusMode || cur.focusMode) === m) + '">' + ({ continuous: "Automático", manual: "Manual (fijo)", "single-shot": "Enfocar una vez" })[m] + "</button>").join("") + "</div>" : "") +
      (caps.focusDistance ? rng("tuFocus", caps.focusDistance, t.focusDistance != null ? t.focusDistance : cur.focusDistance, "Distancia de enfoque") : "") +
      (caps.zoom ? rng("tuZoom", caps.zoom, t.zoom != null ? t.zoom : cur.zoom, "Zoom de la cámara") : "") +
      '<p class="hint">Si la imagen sale desenfocada a ratos, elige <b>Manual (fijo)</b> y mueve la distancia hasta que la <b>nitidez</b> sea la más alta: así la cámara no vuelve a desenfocarse sola. El zoom de la cámara acerca sin perder resolución; después recalibra los sensores. Nitidez ahora: <b id="tuSharp">–</b></p>';
    const save = async (patch) => {
      const all = Object.assign({}, App.settings.camTune || {});
      all[tuneKey(track)] = Object.assign({}, all[tuneKey(track)] || {}, patch);
      await saveSettings({ camTune: all });
      await applyTune(track);
      setTimeout(() => { const v = sharpnessNow(); const el = $("#tuSharp"); if (el) el.textContent = v == null ? "–" : v; }, 700);
    };
    $$("[data-fm]", host).forEach((b) => b.addEventListener("click", async () => { await save({ focusMode: b.dataset.fm }); renderCamTune(); }));
    [["tuFocus", "focusDistance"], ["tuZoom", "zoom"]].forEach(([id, key]) => {
      const el = $("#" + id);
      if (!el) return;
      el.addEventListener("input", () => { $("#" + id + "V").textContent = Math.round(Number(el.value) * 100) / 100; });
      el.addEventListener("change", () => save(key === "focusDistance" ? { focusMode: "manual", focusDistance: Number(el.value) } : { zoom: Number(el.value) }));
    });
    const v = sharpnessNow(); $("#tuSharp").textContent = v == null ? "–" : v;
  }

  /** La persona elige la cámara (Ajustes o la barra de Inicio): se guarda id + nombre y se abre ya. */
  async function chooseCamera(id) {
    await saveSettings({ cameraDeviceId: id || null, cameraLabel: labelOf(id), cameraChosen: true });
    if (App.settings.frameSource === "camera") await startCameras();
    renderCameraForm();
    renderCamPicker();
  }
  /** Barra «Cámara de monitoreo» en Inicio: muestra cuál se usa y deja cambiarla en un clic. */
  function renderCamPicker() {
    const host = document.getElementById("camPicker");
    if (!host) return;
    const S = App.settings;
    if (S.frameSource !== "camera" || S.cameraMode !== "single") { host.hidden = true; return; }
    const devs = App.cam.devices.filter((d) => d.deviceId);
    const cur = (App.cam.streams[0] && App.cam.streams[0].deviceId) || resolveDevice(S.cameraDeviceId, S.cameraLabel);
    const many = devs.length > 1, unsure = many && !S.cameraChosen;
    host.hidden = false;
    host.className = "banner cam-picker" + (unsure ? " warn" : "");
    host.innerHTML = "<b>📷 Cámara de monitoreo:</b> " +
      (devs.length
        ? '<select id="camPick" aria-label="Cámara de monitoreo">' + devs.map((d) => '<option value="' + esc(d.deviceId) + '"' + (d.deviceId === cur ? " selected" : "") + ">" + esc(d.label) + (isBuiltIn(d.label) ? " (integrada)" : "") + "</option>").join("") + "</select>"
        : '<span class="muted-text">aún no hay permiso para ver las cámaras</span>') +
      ' <button class="btn small" type="button" id="camPickFind">Buscar cámaras</button>' +
      (unsure ? ' <span>Hay ' + devs.length + " cámaras: elige la que ve los sensores.</span>" : "");
    const sel = host.querySelector("#camPick");
    if (sel) sel.addEventListener("change", (e) => chooseCamera(e.target.value));
    host.querySelector("#camPickFind").addEventListener("click", async () => { await refreshDevices(true); toast(App.cam.devices.filter((d) => d.deviceId).length + " cámara(s) encontradas."); });
  }

  function renderCameraForm() {
    const S = App.settings;
    $$('input[name="frameSource"]').forEach((r) => (r.checked = r.value === S.frameSource));
    $("#srcCamera").hidden = S.frameSource !== "camera";
    $("#srcImage").hidden = S.frameSource !== "image";
    $("#srcSim").hidden = S.frameSource !== "simulation";
    $("#camMode").value = S.cameraMode;
    $$(".single-only").forEach((e) => (e.hidden = S.cameraMode !== "single"));
    $$(".dual-only").forEach((e) => (e.hidden = S.cameraMode !== "dual"));
    const opts = (cur) =>
      (App.cam.devices.length ? "" : '<option value="">(activa la cámara para ver la lista)</option>') +
      App.cam.devices.map((d) => '<option value="' + esc(d.deviceId) + '"' + (d.deviceId === cur ? " selected" : "") + ">" + esc(d.label) + "</option>").join("");
    $("#camSelect").innerHTML = opts(S.cameraDeviceId);
    $("#camSelA").innerHTML = opts(sensorById("A").cameraDeviceId);
    $("#camSelB").innerHTML = opts(sensorById("B").cameraDeviceId);
    $("#camRes").value = S.resolution;
    $("#camFps").value = S.fps;
    $("#secureHint").textContent = window.isSecureContext ? "" : "⚠ Origen no seguro: Chrome bloqueará la cámara aquí.";
    $$("#simAnoms input").forEach((i) => (i.checked = !!App.sim.anomalies[i.dataset.anom]));
    setCamStatus(App.cam.status, App.cam.error);
    drawPreview();
  }

  function bindCameraView() {
    $$('input[name="frameSource"]').forEach((r) =>
      r.addEventListener("change", async () => {
        await saveSettings({ frameSource: r.value });
        if (r.value !== "camera") stopCameras();
        App.prevThumbs = {};
        renderCameraForm();
        renderHeader();
        renderBanners();
      }),
    );
    $("#camMode").addEventListener("change", async (e) => { await saveSettings({ cameraMode: e.target.value }); renderCameraForm(); if (App.cam.status === "active") startCameras(); });
    $("#camSelect").addEventListener("change", (e) => chooseCamera(e.target.value));
    ["A", "B"].forEach((id) =>
      $("#camSel" + id).addEventListener("change", async (e) => { const s = sensorById(id); s.cameraDeviceId = e.target.value || null; s.cameraLabel = labelOf(s.cameraDeviceId); await saveSensors(); await saveSettings({ cameraChosen: true }); if (App.cam.status === "active") startCameras(); }),
    );
    $("#camRes").addEventListener("change", async (e) => { await saveSettings({ resolution: e.target.value }); if (App.cam.status === "active") startCameras(); });
    $("#camFps").addEventListener("change", async (e) => {
      try { await saveSettings({ fps: Number(e.target.value) }); if (App.cam.status === "active") startCameras(); } catch (err) { toast(err.message, "warn"); renderCameraForm(); }
    });
    $("#camStart").addEventListener("click", startCameras);
    $("#camStop").addEventListener("click", async () => { if (App.running) await setRunning(false); stopCameras(); });
    $("#camRefresh").addEventListener("click", async () => { await refreshDevices(true); toast(App.cam.devices.length + (App.cam.devices.length === 1 ? " cámara encontrada" : " cámaras encontradas") + ". Elige en «Cámara» la que leerá los sensores.", "info"); });
    $("#imgFile").addEventListener("change", (e) => {
      const f = e.target.files && e.target.files[0];
      if (!f) return;
      const img = new Image();
      img.onload = () => {
        const c = document.createElement("canvas");
        c.width = img.naturalWidth; c.height = img.naturalHeight;
        const ctx = c.getContext("2d", { willReadFrequently: true });
        ctx.drawImage(img, 0, 0);
        App.still = { gray: Seg.fromRGBA(ctx.getImageData(0, 0, c.width, c.height).data, c.width, c.height), canvas: c, label: "Imagen: " + f.name };
        URL.revokeObjectURL(img.src);
        App.prevThumbs = {};
        toast("Imagen cargada (" + c.width + " × " + c.height + "). Calibra las regiones en «Calibración».");
        renderHeader();
        drawPreview();
      };
      img.onerror = () => toast("No se pudo abrir la imagen.", "warn");
      img.src = URL.createObjectURL(f);
    });
    $$("#simAnoms input").forEach((i) => i.addEventListener("change", () => { App.sim.anomalies[i.dataset.anom] = i.checked; App.sim.frameAt = 0; drawPreview(); }));
    $("#testCapture").addEventListener("click", testCapture);
  }

  /** Captura de prueba: lee los sensores SIN guardar nada. */
  function testCapture() {
    const out = [], cache = {}, now = Date.now();
    App.sensors.filter((s) => s.enabled).forEach((s) => {
      const fr = grabFrame(s, cache, now);
      if (!fr || fr.error) { out.push("<tr><th>" + esc(s.name) + '</th><td colspan="5" class="crit-text">' + esc((fr && fr.error) || "Sin imagen") + "</td></tr>"); return; }
      const a = analyzeSensor(s, fr.gray, null, false);
      const cells = ["tempIn", "tempOut", "humidity", "time"].map((k) => {
        const f = a.capture.fields[k];
        if (!f) return "<td>—</td>";
        const v = L.validateField(k, f, { settings: App.settings, roi: s.calibration.fields[k] });
        return '<td><b class="mono">' + esc(f.text || "∅") + '</b><br><span class="small-text">' + esc(L.num(f.confidence, 0)) + " % · " + esc(L.LEVEL_LABELS[v.level]) + "</span>" + (v.note ? '<br><span class="small-text warn-text">' + esc(v.note) + "</span>" : "") + "</td>";
      });
      out.push("<tr><th>" + esc(s.name) + "</th>" + cells.join("") + '<td class="mono small-text">contraste ' + esc(L.num(a.capture.contrast, 0)) + (a.capture.referenceDiffScore != null ? "<br>dif. calibración " + esc(L.num(a.capture.referenceDiffScore, 0)) : "") + "</td></tr>");
    });
    $("#testResult").innerHTML = '<div class="table-scroll"><table class="compact"><thead><tr><th>Sensor</th><th>Temp. IN</th><th>Temp. OUT</th><th>Humedad</th><th>Hora</th><th>Imagen</th></tr></thead><tbody>' + out.join("") + "</tbody></table></div><p class=\"hint\">Captura de prueba: no se guarda en el histórico.</p>";
  }

  // ─────────────────────────── CALIBRACIÓN ───────────────────────────

  const clone = (o) => JSON.parse(JSON.stringify(o));

  function openCalibration() {
    const s = sensorById(App.cal.sensorId);
    if (!App.cal.draft || App.cal.draftFor !== s.id) { App.cal.draft = clone(s.calibration); App.cal.draftFor = s.id; App.cal.snapped = false; }
    $$('input[name="calField"]').forEach((r) => (r.checked = r.value === App.cal.field));
    $("#calSlant").value = App.cal.draft.slantDeg;
    $("#calSlantOut").textContent = App.cal.draft.slantDeg + "°";
    $("#calLight").checked = !!App.cal.draft.lightSegments;
    $("#calTrack").checked = !!(App.cal.draft.track && App.cal.draft.track.enabled);
    $("#calMsg").textContent = "";
    buildCalTable();
    setCalStep(App.cal.step || 1);
    // Si ningún sensor está ubicado todavía, la app busca sola las pantallas al abrir la
    // calibración (una vez por sesión; tarda unos segundos), sin esperar a que la persona lo pida.
    if (!App.cal.autoTried && App.sensors.filter((x) => x.enabled).some((x) => !x.calibration.accepted)) {
      App.cal.autoTried = true;
      calMsg("Buscando las pantallas de los sensores en la imagen…");
      setTimeout(() => { const b = $("#calDetect"); if (App.view === "calibracion" && b && App.cal.lastFrame && !App.cal.lastFrame.error) b.click(); }, 1500);
    }
    drawCalibration(true);
  }

  // Asistente de calibración por sensor: 1 Encuadra → 2 Compara → 3 Acepta → (siguiente sensor) → listo.
  const CAL_STEPS = ["Encuadra", "Compara", "Acepta"];
  // mismo orden que la pantalla del HTC-2: IN arriba, OUT abajo, luego humedad y hora
  const CMP_KEYS = [["tempIn", "#exIn", 1], ["tempOut", "#exOut", 1], ["humidity", "#exHum", 0], ["time", "#exTime", null]];
  /** ¿El texto leído tiene forma de valor del HTC-2? (no se aceptan «2.8», «L1.9», «7H»…) */
  function plausibleRead(k, t) {
    t = String(t || "").trim();
    if (k === "time") return /^([01]?\d|2[0-3]):[0-5]\d$/.test(t);
    if (k === "humidity") return /^\d{2}$/.test(t) && +t >= 5 && +t <= 99;
    return /^-?\d{1,2}\.\d$/.test(t) && +t >= -10 && +t <= 60 && !/^-?0\d/.test(t) && Math.abs(+t) >= 5;
  }

  // Autoguardado: todo ajuste de la calibración (pantalla, zonas, inclinación) queda guardado en
  // el sensor al instante; antes solo se guardaba al terminar los 3 pasos y se perdía al cambiar
  // de sensor (2026-10-28).
  let persistTimer = null;
  function persistDraft() {
    const s = sensorById(App.cal.sensorId), d = App.cal.draft;
    if (!s || !d) return;
    const prev = s.calibration;
    s.calibration = Object.assign(clone(d), { accepted: prev.accepted || null, reference: d.reference || prev.reference || null });
    App.prevThumbs[s.id] = null;
    clearTimeout(persistTimer);
    persistTimer = setTimeout(async () => {
      await saveSensors();
      $$(".cal-saved").forEach((el) => (el.textContent = "✓ Ubicación de " + s.name + " guardada (" + fmtHour(Date.now()) + ")"));
    }, 300);
  }

  function nextUncalibrated(exceptId) { return App.sensors.find((x) => x.enabled && x.id !== exceptId && !x.calibration.accepted); }

  function renderCalProgress() {
    const host = $("#calProgress"), step = App.cal.step;
    const list = App.sensors.filter((x) => x.enabled);
    let html = "";
    list.forEach((x, i) => {
      if (i) html += '<li class="sep" aria-hidden="true">›</li>';
      if (x.id === App.cal.sensorId && step !== "done") {
        html += '<li class="cur"><span class="d">' + esc(x.id) + "</span>" + esc(x.name) + "</li>";
        CAL_STEPS.forEach((w, k) => { html += '<li data-calstep="' + (k + 1) + '" class="' + (k + 1 < step ? "done" : k + 1 === step ? "cur" : "") + '"' + (k + 1 === step ? ' aria-current="step"' : "") + '><span class="d">' + (k + 1 < step ? "✓" : k + 1) + "</span>" + w + "</li>"; });
      } else {
        const ok = !!x.calibration.accepted;
        html += '<li data-calsensor="' + esc(x.id) + '" style="cursor:pointer" class="' + (ok ? "done" : "") + '"><span class="d">' + (ok ? "✓" : esc(x.id)) + "</span>" + esc(x.name) + (ok ? " · lista" : " · pendiente") + "</li>";
      }
    });
    host.innerHTML = html;
  }

  function setCalStep(step) {
    App.cal.step = step;
    const s = sensorById(App.cal.sensorId);
    $("#calStep1").hidden = step !== 1;
    $("#calStep2").hidden = step !== 2;
    $("#calStep3").hidden = step !== 3;
    $("#calDone").hidden = step !== "done";
    $$("[data-step-n]").forEach((el) => (el.textContent = "Paso " + step + " de 3 · " + s.name));
    $$("[data-sensor-letter]").forEach((el) => (el.textContent = s.id));
    if (step === 2) {
      CMP_KEYS.forEach(([, sel]) => { const i = $(sel); i.value = ""; delete i.dataset.touched; i.classList.remove("bad"); });
      $("#calMismatch").hidden = true;
      $("#exMsg").textContent = "";
    }
    if (step === 3) {
      const a = App.cal.lastRect;
      $("#calSummary").innerHTML = CMP_KEYS.map(([k, , dec]) => {
        const d = a && a.details[k];
        return '<div class="kv"><span>' + esc(L.FIELD_LABELS[k]) + '</span><span class="v md">' + esc(d && plausibleRead(k, d.text) ? showRead(d.text, dec) : k === "time" ? "no se lee" : "– –") + "</span></div>";
      }).join("");
      const next = nextUncalibrated(s.id);
      $("#calSave").textContent = next ? "Aceptar y seguir con " + next.name : "Aceptar y terminar";
    }
    renderCalProgress();
    if (step === 1 || step === 2) drawCalibration(false);
  }

  /** Texto leído por la app con el separador decimal elegido. */
  const showRead = (text, dec) => (dec && App.ui.decimal === "," ? String(text).replace(".", ",") : String(text));
  /** ¿Lo que la persona escribió coincide con lo que la app lee? */
  function sameRead(k, typed, read) {
    if (k === "time") return String(typed).trim().replace(/^0(\d:)/, "$1") === String(read || "").trim().replace(/^0(\d:)/, "$1");
    const a = parseNum(typed), b = parseNum(read);
    return a != null && b != null && Math.abs(a - b) < 0.05;
  }

  /** Encaja el cuadrilátero (px del frame) a la pantalla del HTC-2 y ubica los campos sobre sus números. */
  function snapDraft(quadPx) {
    const fr = App.cal.lastFrame;
    if (!fr || fr.error) return false;
    const d = App.cal.draft, s = sensorById(App.cal.sensorId);
    let sn = Seg.snapHtc2(fr.gray, quadPx, d.fields, { slantDeg: d.slantDeg, lightSegments: d.lightSegments });
    // solo vale si lo que lee tiene forma de temperatura y humedad (no se inventan lecturas)
    if (sn && Seg.plausibleHtc2(fr.gray, sn) < 2) sn = null;
    if (!sn) {
      d.quad = normQuad(quadPx, fr.gray.w, fr.gray.h);
      drawCalibration(false);
      calMsg("No se reconocieron los números de un HTC-2 en esa zona: quedó el recuadro que dibujaste (guardado). Puedes afinar las esquinas a mano, acercar la cámara o mejorar la luz.", "crit");
      persistDraft();
      return false;
    }
    d.quad = normQuad(sn.quad, fr.gray.w, fr.gray.h);
    d.fields = sn.fields;
    App.cal.snapped = true;
    if (sn.slantDeg != null) { d.slantDeg = sn.slantDeg; $("#calSlant").value = sn.slantDeg; $("#calSlantOut").textContent = sn.slantDeg + "°"; }
    drawCalibration(false);
    const r = App.cal.lastRect, txt = r ? ["tempIn", "tempOut", "humidity"].map((k) => r.details[k] ? L.FIELD_LABELS[k] + " " + (r.details[k].text || "∅") : null).filter(Boolean).join(" · ") : "";
    calMsg("Pantalla de " + s.name + " ajustada: " + txt + ". Si se ve bien, toca «Listo, se ve bien».", "good");
    persistDraft();
    return true;
  }

  /** Interruptor «Cuadros fijos (plantilla HTC-2)» en la calibración. */
  function ensureLayoutToggle() {
    const anchor = $("#calCmp");
    if (!anchor || $("#calFixed")) return;
    const box = document.createElement("label");
    box.className = "f inline fixed-toggle";
    box.innerHTML = '<input type="checkbox" id="calFixed"> <span><b>Cuadros fijos (plantilla HTC-2):</b> ubica solo la pantalla; IN, OUT, humedad y hora se mueven juntos. Desactívalo solo para ajustar cada cuadro por separado.</span>';
    anchor.parentNode.insertBefore(box, anchor);
    $("#calFixed").addEventListener("change", (e) => {
      const d = App.cal.draft;
      if (!d) return;
      d.fixedLayout = e.target.checked;
      if (d.fixedLayout) { d.layoutBase = clone(d.fields); d.layoutAdj = { dx: 0, dy: 0, s: 1 }; }
      persistDraft(); drawCalibration(false);
    });
  }

  function drawCalibration(grab, given) {
    ensureLayoutToggle();
    if ($("#calFixed") && App.cal.draft) $("#calFixed").checked = !!App.cal.draft.fixedLayout;
    const canvas = $("#calCanvas");
    if (!canvas || App.view !== "calibracion") return;
    let fr = App.cal.frozen;
    if (!fr && grab) fr = given || previewFrame(sensorById(App.cal.sensorId));
    if (!fr) fr = App.cal.lastFrame;
    App.cal.lastFrame = fr;
    paintFrame(canvas, fr, App.sensors, App.cal.sensorId, App.cal.draft.quad);
    const cands = App.cal.candidates;
    if (cands && Date.now() - App.cal.candidatesAt < 8000 && fr && !fr.error) {
      const ctx = canvas.getContext("2d"), kx = canvas.width / cands.w, ky = canvas.height / cands.h;
      ctx.save();
      ctx.setLineDash([8, 6]); ctx.lineWidth = Math.max(2, canvas.width / 500); ctx.strokeStyle = "#eda100";
      ctx.font = "700 " + Math.max(14, Math.round(canvas.width / 60)) + "px system-ui, sans-serif"; ctx.fillStyle = "#eda100";
      cands.list.forEach((c, i) => {
        ctx.beginPath();
        c.quad.forEach((p, j) => (j ? ctx.lineTo(p.x * kx, p.y * ky) : ctx.moveTo(p.x * kx, p.y * ky)));
        ctx.closePath(); ctx.stroke();
        ctx.fillText("#" + (i + 1), c.quad[3].x * kx, c.quad[3].y * ky + 18);
      });
      ctx.restore();
    }
    const rc = $("#rectCanvas");
    const tbody = $("#calFields");
    if (!fr || fr.error) {
      rc.getContext("2d").clearRect(0, 0, rc.width, rc.height);
      tbody.innerHTML = "<tr><td>Sin imagen para calibrar.</td></tr>";
      return;
    }
    const s = sensorById(App.cal.sensorId);
    const a = analyzeSensor(s, fr.gray, App.cal.draft, false);
    App.cal.lastRect = a;
    const disp = Seg.normalize(a.clean);
    rc.width = a.size.w; rc.height = a.size.h;
    const ctx = rc.getContext("2d");
    const id = ctx.createImageData(a.size.w, a.size.h);
    Seg.toRGBA(disp, id.data);
    ctx.putImageData(id, 0, 0);
    const tan = Math.tan((App.cal.draft.slantDeg * Math.PI) / 180);
    L.FIELD_KEYS.forEach((k) => {
      const f = App.cal.draft.fields[k];
      const x = f.x * a.size.w, y = f.y * a.size.h, w = f.w * a.size.w, h = f.h * a.size.h;
      const sel = k === App.cal.field;
      ctx.setLineDash(f.enabled ? [] : [5, 4]);
      ctx.lineWidth = sel ? 3 : 1.5;
      ctx.strokeStyle = sel ? "#e34948" : "#1baf7a";
      ctx.strokeRect(x, y, w, h);
      ctx.setLineDash([]);
      // guías de celdas de dígitos (con la inclinación)
      ctx.lineWidth = 1;
      ctx.strokeStyle = sel ? "rgba(227,73,72,.55)" : "rgba(27,175,122,.45)";
      for (let i = 1; i < f.digits; i++) {
        const cx = x + (w / f.digits) * i;
        ctx.beginPath(); ctx.moveTo(cx + 0.5 * h * tan, y); ctx.lineTo(cx - 0.5 * h * tan, y + h); ctx.stroke();
      }
      ctx.font = "600 12px system-ui, sans-serif";
      ctx.fillStyle = sel ? "#e34948" : "#138a60";
      ctx.fillText(L.FIELD_LABELS[k] + (f.enabled ? "" : " (off)"), x + 2, Math.max(12, y - 3));
    });
    // lectura en grande: lo que la app está leyendo ahora con esta ubicación
    // paso 2: «La app lee» junto a «Tú ves» (lo que escribe la persona; vacío = coincide)
    if (App.cal.step === 2) {
      const bad = [];
      CMP_KEYS.forEach(([k, sel, dec]) => {
        const d = a.details[k], raw = d && d.text ? d.text : "", ok = plausibleRead(k, raw);
        const read = ok ? raw : "", inp = $(sel);
        const shown = ok ? showRead(read, dec) : raw ? "no se lee" : "– –";
        const cell = $("#calApp_" + k);
        if (cell.textContent !== shown) cell.textContent = shown;
        cell.classList.toggle("doubt", !ok);
        inp.placeholder = ok ? "¿" + showRead(read, dec) + "?" : "escribe";
        const typed = inp.value.trim(), off = typed !== "" && !sameRead(k, typed, read);
        inp.classList.toggle("bad", off);
        if (off) bad.push(L.FIELD_LABELS[k] + ": la app lee «" + (read ? showRead(read, dec) : "nada") + "» y tú ves «" + typed + "»");
      });
      const mm = $("#calMismatch");
      mm.hidden = !bad.length;
      if (bad.length) mm.textContent = bad.join(" · ") + ". Toca «Ajustar y seguir» y la app se corrige sola.";
    }
    if (!tbody.querySelector("[data-read]")) buildCalTable();
    L.FIELD_KEYS.forEach((k) => {
      const d = a.details[k];
      tbody.querySelector('[data-read="' + k + '"]').textContent = d ? d.text || "∅" : "—";
      tbody.querySelector('[data-conf="' + k + '"]').textContent = d ? L.num(d.confidence, 0) + " %" : "—";
    });
  }

  /** Tabla de campos: se construye una vez (la vista en vivo solo actualiza lectura y confianza). */
  function buildCalTable() {
    const tbody = $("#calFields");
    tbody.innerHTML =
      "<thead><tr><th>Valor</th><th>Leer</th><th>Dígitos</th><th>Decimales</th><th>Lectura</th><th>Confianza</th></tr></thead><tbody>" +
      L.FIELD_KEYS.map((k) => {
        const f = App.cal.draft.fields[k];
        return "<tr><td>" + esc(L.FIELD_LABELS[k]) + '</td><td><input type="checkbox" data-fe="' + k + '" ' + (f.enabled ? "checked" : "") + ' aria-label="Leer ' + esc(L.FIELD_LABELS[k]) + '"></td>' +
          '<td><input type="number" min="1" max="6" data-fd="' + k + '" value="' + f.digits + '" class="tiny" aria-label="Dígitos de ' + esc(L.FIELD_LABELS[k]) + '"></td>' +
          '<td><input type="number" min="0" max="3" data-fdec="' + k + '" value="' + f.decimals + '" class="tiny" aria-label="Decimales de ' + esc(L.FIELD_LABELS[k]) + '" ' + (k === "time" ? "disabled" : "") + "></td>" +
          '<td class="mono"><b data-read="' + k + '">—</b></td><td data-conf="' + k + '">—</td></tr>';
      }).join("") + "</tbody>";
    $$("[data-fe]", tbody).forEach((i) => i.addEventListener("change", () => { App.cal.draft.fields[i.dataset.fe].enabled = i.checked; drawCalibration(false); }));
    $$("[data-fd]", tbody).forEach((i) => i.addEventListener("change", () => { App.cal.draft.fields[i.dataset.fd].digits = Math.max(1, Math.min(6, Number(i.value) || 1)); drawCalibration(false); }));
    $$("[data-fdec]", tbody).forEach((i) => i.addEventListener("change", () => { App.cal.draft.fields[i.dataset.fdec].decimals = Math.max(0, Math.min(3, Number(i.value) || 0)); drawCalibration(false); }));
  }

  function calMsg(text, kind) {
    const el = $("#calMsg");
    el.textContent = text;
    el.className = "msg " + (kind || "");
  }

  /** Clic sobre la pantalla del sensor: se busca el bisel alrededor del clic y se ajusta el LCD. */
  function fitAtClick(x, y) {
    const fr = App.cal.lastFrame;
    if (!fr || fr.error) return;
    const W = fr.gray.w, H = fr.gray.h;
    // tamaño esperado: el del otro sensor ya ubicado (son iguales) o ~1/5 del ancho
    const other = App.sensors.find((o) => o.id !== App.cal.sensorId && o.calibration.accepted);
    const oq = other ? pxQuad(other.calibration.quad, W, H) : null;
    const lw = oq ? Math.hypot(oq[1].x - oq[0].x, oq[1].y - oq[0].y) : W * 0.16;
    // varias ventanas alrededor del clic: gana la que lee más valores plausibles (y con más confianza)
    let best = null;
    // (también corridas arriba/abajo: el clic rara vez cae justo en el centro del LCD); para
    // en cuanto una lee los tres valores
    const tries = [];
    [0, -0.15, 0.15].forEach((dy) => [1.3, 1.6, 2.0].forEach((k) => tries.push([k, dy])));
    for (const [k, dy] of tries) {
      if (best && best.sc >= 3000) break;
      const hw = (lw * k) / 2, hh = (lw * k * 0.85) / 2, cy = y + dy * 2 * hh;
      const q = [{ x: x - hw, y: cy - hh }, { x: x + hw, y: cy - hh }, { x: x + hw, y: cy + hh }, { x: x - hw, y: cy + hh }];
      const sn = Seg.snapHtc2(fr.gray, q, App.cal.draft.fields, { slantDeg: App.cal.draft.slantDeg, lightSegments: App.cal.draft.lightSegments });
      if (!sn || !Seg.pointInQuad(sn.quad, { x, y })) continue;
      const ok = Seg.plausibleHtc2(fr.gray, sn), sc = ok * 1000 + sn.meanConf;
      if (ok >= 2 && (!best || sc > best.sc)) best = { sc, q };
    }
    if (best) return snapDraft(best.q);
    const inner = Seg.fitLcdAt(fr.gray, { x, y });
    if (inner) return snapDraft(inner.map((p, i, qq) => { const c = Seg.quadCenter(qq); return { x: c.x + (p.x - c.x) * 1.2, y: c.y + (p.y - c.y) * 1.3 }; }));
    calMsg("No se reconoció una pantalla en ese punto. Haz clic en el centro de la pantalla del sensor, o arrastra un rectángulo alrededor de ella.", "crit");
  }

  function canvasPoint(canvas, ev) {
    const r = canvas.getBoundingClientRect();
    return { x: ((ev.clientX - r.left) / r.width) * canvas.width, y: ((ev.clientY - r.top) / r.height) * canvas.height, scale: canvas.width / r.width };
  }

  function transformQuad(quad, fn) {
    const cx = quad.reduce((a, p) => a + p.x, 0) / 4, cy = quad.reduce((a, p) => a + p.y, 0) / 4;
    return quad.map((p) => fn(p, cx, cy));
  }

  function bindCalibration() {
    const canvas = $("#calCanvas"), rc = $("#rectCanvas");
    $$('input[name="calField"]').forEach((r) => r.addEventListener("change", () => { App.cal.field = r.value; drawCalibration(false); }));
    $("#calSlant").addEventListener("input", (e) => { App.cal.draft.slantDeg = Number(e.target.value); $("#calSlantOut").textContent = e.target.value + "°"; drawCalibration(false); persistDraft(); });
    $("#calLight").addEventListener("change", (e) => { App.cal.draft.lightSegments = e.target.checked; drawCalibration(false); persistDraft(); });
    // inclinación de los dígitos con botones (más fácil que el deslizador)
    $$("[data-slant]").forEach((b) => b.addEventListener("click", () => {
      const v = Math.max(-20, Math.min(20, (App.cal.draft.slantDeg || 0) + Number(b.dataset.slant)));
      App.cal.draft.slantDeg = v; $("#calSlant").value = v; $("#calSlantOut").textContent = v + "°";
      drawCalibration(false); persistDraft();
      calMsg("Inclinación de los dígitos: " + v + "°", "good");
    }));
    $("#calForce").addEventListener("click", () => { persistDraft(); $("#calForce").hidden = true; setCalStep(3); });
    $("#calFreeze").addEventListener("click", (e) => {
      const lf = App.cal.lastFrame;
      if (App.cal.frozen || !lf || lf.error) App.cal.frozen = null;
      else {
        // copia fija: el lienzo de la cámara se reutiliza en cada fotograma
        const c = document.createElement("canvas");
        c.width = lf.canvas.width; c.height = lf.canvas.height;
        c.getContext("2d").drawImage(lf.canvas, 0, 0);
        App.cal.frozen = { canvas: c, gray: lf.gray, label: lf.label };
      }
      e.target.setAttribute("aria-pressed", App.cal.frozen ? "true" : "false");
      e.target.textContent = App.cal.frozen ? "Reanudar imagen en vivo" : "Congelar imagen";
      drawCalibration(true);
    });
    $$("[data-cal]").forEach((b) =>
      b.addEventListener("click", () => {
        const d = App.cal.draft, fr = App.cal.lastFrame, act = b.dataset.cal;
        const aspect = fr && fr.gray ? fr.gray.w / fr.gray.h : 16 / 9;
        if (act === "reset") { App.cal.draft = Object.assign(clone(L.defaultCalibration(App.cal.sensorId)), { fixedLayout: true, layoutBase: null, layoutAdj: { dx: 0, dy: 0, s: 1 } }); applyLayout(App.cal.draft); openCalibration(); return; }
        if (act === "snap") {
          if (!fr || !fr.gray) return calMsg("No hay imagen: activa la cámara.", "crit");
          // un poco más grande que el cuadro actual, por si quedó corto
          return snapDraft(transformQuad(pxQuad(d.quad, fr.gray.w, fr.gray.h), (p, cx, cy) => ({ x: cx + (p.x - cx) * 1.15, y: cy + (p.y - cy) * 1.2 })));
        }
        if (act === "rot-" || act === "rot+") {
          const ang = ((act === "rot+" ? 1 : -1) * Math.PI) / 180, c = Math.cos(ang), s = Math.sin(ang);
          d.quad = transformQuad(d.quad, (p, cx, cy) => { const dx = (p.x - cx) * aspect, dy = p.y - cy; return { x: cx + (dx * c - dy * s) / aspect, y: cy + dx * s + dy * c }; });
        } else {
          const k = act === "scale+" ? 1.03 : 1 / 1.03;
          d.quad = transformQuad(d.quad, (p, cx, cy) => ({ x: cx + (p.x - cx) * k, y: cy + (p.y - cy) * k }));
        }
        drawCalibration(false);
        persistDraft();
      }),
    );

    // Cuadrilátero del sensor: arrastrar esquina o dibujar rectángulo nuevo.
    canvas.addEventListener("pointerdown", (ev) => {
      const fr = App.cal.lastFrame;
      if (!fr || fr.error) return;
      const p = canvasPoint(canvas, ev), W = canvas.width, H = canvas.height;
      const q = App.cal.draft.quad.map((o) => ({ x: o.x * W, y: o.y * H }));
      const hitR = 16 * p.scale;
      const corner = q.findIndex((c) => Math.hypot(c.x - p.x, c.y - p.y) < hitR);
      // mover el recuadro solo si ya está ubicado; si no, arrastrar dibuja uno nuevo
      const placed = App.cal.snapped || sensorById(App.cal.sensorId).calibration.accepted;
      const inside = placed && corner < 0 && Seg.pointInQuad(q, p);
      App.cal.drag = corner >= 0 ? { mode: "corner", i: corner } : inside ? { mode: "move", x0: p.x, y0: p.y, q0: App.cal.draft.quad.map((o) => ({ x: o.x, y: o.y })) } : { mode: "rect", x0: p.x, y0: p.y };
      canvas.setPointerCapture(ev.pointerId);
    });
    canvas.addEventListener("pointermove", (ev) => {
      const dr = App.cal.drag;
      if (!dr) return;
      const p = canvasPoint(canvas, ev), W = canvas.width, H = canvas.height;
      const nx = Math.max(0, Math.min(1, p.x / W)), ny = Math.max(0, Math.min(1, p.y / H));
      if (dr.mode === "corner") App.cal.draft.quad[dr.i] = { x: nx, y: ny };
      else if (dr.mode === "move") {
        const dx = (p.x - dr.x0) / W, dy = (p.y - dr.y0) / H;
        if (Math.abs(dx) * W > 3 || Math.abs(dy) * H > 3) dr.moved = true;
        App.cal.draft.quad = dr.q0.map((o) => ({ x: o.x + dx, y: o.y + dy }));
      } else {
        const x0 = dr.x0 / W, y0 = dr.y0 / H;
        if (Math.abs(nx - x0) * W < 10 || Math.abs(ny - y0) * H < 10) return;
        dr.moved = true;
        const l = Math.min(x0, nx), r = Math.max(x0, nx), t = Math.min(y0, ny), b = Math.max(y0, ny);
        App.cal.draft.quad = [{ x: l, y: t }, { x: r, y: t }, { x: r, y: b }, { x: l, y: b }];
      }
      drawCalibration(false);
    });
    const end = () => { App.cal.drag = null; };
    canvas.addEventListener("pointerup", () => {
      const dr = App.cal.drag;
      App.cal.drag = null;
      if (dr && dr.mode === "rect" && !dr.moved) fitAtClick(dr.x0, dr.y0);
      else if (dr && dr.mode === "move" && !dr.moved) fitAtClick(dr.x0, dr.y0);
      else if (dr && dr.mode === "rect" && dr.moved) { const fr = App.cal.lastFrame; if (fr && fr.gray) snapDraft(pxQuad(App.cal.draft.quad, fr.gray.w, fr.gray.h)); }
      // lo que la persona ubicó a mano (esquinas o mover) se respeta y queda guardado
      if (dr && dr.moved && (dr.mode === "corner" || dr.mode === "move")) { App.cal.snapped = true; persistDraft(); }
      else if (dr && dr.mode === "corner") persistDraft();
    });
    canvas.addEventListener("pointercancel", end);

    // Zonas de lectura en la vista rectificada: arrastrar un cuadro lo MUEVE, su esquina inferior
    // derecha lo AGRANDA o achica, y arrastrar en un espacio vacío dibuja de nuevo la zona elegida.
    // Todo cambio queda guardado en el sensor al soltar.
    let fdrag = null;
    const fieldAt = (p, W, H) => {
      const order = [App.cal.field].concat(L.FIELD_KEYS.filter((k) => k !== App.cal.field)); // la elegida primero
      for (const k of order) {
        const f = App.cal.draft.fields[k], x = f.x * W, y = f.y * H, w = f.w * W, h = f.h * H, grip = 14 * p.scale;
        if (Math.abs(p.x - (x + w)) < grip && Math.abs(p.y - (y + h)) < grip) return { k, mode: "resize" };
        if (p.x >= x && p.x <= x + w && p.y >= y && p.y <= y + h) return { k, mode: "move" };
      }
      return null;
    };
    rc.addEventListener("pointerdown", (ev) => {
      const p = canvasPoint(rc, ev), hit = fieldAt(p, rc.width, rc.height);
      if (hit) { App.cal.field = hit.k; $$('input[name="calField"]').forEach((r) => (r.checked = r.value === hit.k)); }
      const f = App.cal.draft.fields[App.cal.field];
      fdrag = { x0: p.x, y0: p.y, mode: hit ? hit.mode : "draw", f0: { x: f.x, y: f.y, w: f.w, h: f.h }, adj0: Object.assign({ dx: 0, dy: 0, s: 1 }, App.cal.draft.layoutAdj || {}) };
      if (App.cal.draft.fixedLayout && !hit) fdrag.mode = "none"; // con plantilla fija no se dibujan cuadros sueltos
      rc.setPointerCapture(ev.pointerId);
      drawCalibration(false);
    });
    rc.addEventListener("pointermove", (ev) => {
      if (!fdrag) return;
      const p = canvasPoint(rc, ev), W = rc.width, H = rc.height, f = App.cal.draft.fields[App.cal.field], f0 = fdrag.f0;
      const dx = (p.x - fdrag.x0) / W, dy = (p.y - fdrag.y0) / H;
      if (Math.abs(p.x - fdrag.x0) < 3 && Math.abs(p.y - fdrag.y0) < 3) return;
      fdrag.moved = true;
      if (App.cal.draft.fixedLayout) {
        if (fdrag.mode === "none") return;
        const a0 = fdrag.adj0;
        App.cal.draft.layoutAdj = fdrag.mode === "resize" ? Object.assign({}, a0, { s: Math.max(0.6, Math.min(1.5, a0.s * (f0.w + dx) / f0.w)) }) : Object.assign({}, a0, { dx: a0.dx + dx, dy: a0.dy + dy });
        applyLayout(App.cal.draft);
        drawCalibration(false);
        return;
      }
      if (fdrag.mode === "move") {
        f.x = Math.max(0, Math.min(1 - f0.w, f0.x + dx));
        f.y = Math.max(0, Math.min(1 - f0.h, f0.y + dy));
      } else if (fdrag.mode === "resize") {
        f.w = Math.max(0.05, Math.min(1 - f0.x, f0.w + dx));
        f.h = Math.max(0.05, Math.min(1 - f0.y, f0.h + dy));
      } else {
        if (Math.abs(p.x - fdrag.x0) < 6 || Math.abs(p.y - fdrag.y0) < 6) return;
        f.x = Math.max(0, Math.min(fdrag.x0, p.x) / W);
        f.y = Math.max(0, Math.min(fdrag.y0, p.y) / H);
        f.w = Math.min(1 - f.x, Math.abs(p.x - fdrag.x0) / W);
        f.h = Math.min(1 - f.y, Math.abs(p.y - fdrag.y0) / H);
      }
      f.enabled = true;
      drawCalibration(false);
    });
    rc.addEventListener("pointerup", () => { const moved = fdrag && fdrag.moved; fdrag = null; if (moved) { persistDraft(); $("#exMsg").textContent = ""; } });
    rc.addEventListener("pointercancel", () => (fdrag = null));

    $("#calTrack").addEventListener("change", (e) => {
      App.cal.draft.track = Object.assign({ enabled: true, tpl: null }, App.cal.draft.track || {}, { enabled: e.target.checked });
    });
    $("#calDetect").addEventListener("click", async () => {
      const fr = App.cal.lastFrame;
      if (!fr || fr.error) return calMsg("No hay imagen: activa la cámara o elige una fuente en «Cámara».", "crit");
      const btn = $("#calDetect"), enabled = App.sensors.filter((x) => x.enabled);
      btn.disabled = true;
      $("#calConfirmAll").hidden = true;
      calMsg("Buscando las pantallas… puedes seguir usando la app.");
      const gray = fr.gray, found = await findScreensInBackground(gray, enabled.length);
      btn.disabled = false;
      if (App.view !== "calibracion") return;
      // con todas encontradas: izquierda → A, derecha → B. Si falta alguna, solo se mueve el sensor
      // que se está calibrando: no se asume cuál es cuál ni se desubica el otro.
      const targets = found.length >= enabled.length ? enabled : enabled.filter((x) => x.id === App.cal.sensorId);
      const res = autoAssign(gray, targets, true, found.slice(0, targets.length));
      await saveSensors();
      App.cal.draft = null;
      openCalibration();
      if (!found.length) return calMsg("No encontré pantallas en esta imagen. Revisa que se vean los sensores y que no haya reflejos, o toca el centro de cada pantalla.", "crit");
      if (found.length < enabled.length) return calMsg("Encontré solo " + found.length + " pantalla(s). Quedó en " + sensorById(App.cal.sensorId).name + "; para el otro sensor, toca el centro de su pantalla.", "warn");
      const summary = enabled.map((s) => { const a = analyzeSensor(s, gray, null, false), v = (k) => (a.details[k] && plausibleRead(k, a.details[k].text) ? showRead(a.details[k].text, k !== "humidity") : "– –"); return s.name + ": IN " + v("tempIn") + " · OUT " + v("tempOut") + " · " + v("humidity") + " %"; });
      calMsg("Encontré las " + res.assigned + " pantallas. " + summary.join(" | ") + ". Si los recuadros están bien, confirma.", "good");
      $("#calConfirmAll").hidden = false;
    });
    $("#calConfirmAll").addEventListener("click", async () => {
      App.sensors.filter((x) => x.enabled).forEach((s) => { s.calibration.accepted = Date.now(); });
      await saveSensors();
      App.cal.draft = null;
      $("#calConfirmAll").hidden = true;
      setCalStep("done");
    });
    $("#calSwap").addEventListener("click", async () => {
      const a = sensorById("A").calibration, b = sensorById("B").calibration;
      ["quad", "track", "reference", "fields", "accepted"].forEach((k) => { const t = a[k]; a[k] = b[k]; b[k] = t; });
      await saveSensors();
      App.cal.draft = null;
      openCalibration();
      calMsg("Sensor A y Sensor B intercambiados.", "good");
    });
    $("#calCopy").addEventListener("click", async () => {
      const other = App.sensors.find((x) => x.id !== App.cal.sensorId);
      other.calibration.fields = clone(App.cal.draft.fields);
      other.calibration.slantDeg = App.cal.draft.slantDeg;
      other.calibration.lightSegments = App.cal.draft.lightSegments;
      await saveSensors();
      calMsg("Regiones de valores, inclinación y tipo de segmentos copiados a " + other.name + ".", "good");
    });

    $("#calSave").addEventListener("click", async () => {
      const a = App.cal.lastRect;
      const s = sensorById(App.cal.sensorId);
      if (!a) return toast("No hay imagen para guardar la calibración.", "warn");
      const draft = clone(App.cal.draft);
      draft.reference = Seg.thumbToB64(a.thumb); // referencia para detectar sensor movido / fuera de encuadre
      s.calibration = draft;
      const fr = App.cal.lastFrame;
      if (isTracking(s) && fr && fr.gray) lockSensorOn(s, fr.gray, pxQuad(draft.quad, fr.gray.w, fr.gray.h));
      s.calibration.accepted = Date.now();
      App.cal.draft = clone(s.calibration);
      App.prevThumbs[s.id] = null;
      await saveSensors();
      const next = nextUncalibrated(s.id);
      if (next) {
        App.cal.sensorId = next.id;
        App.cal.draft = null;
        App.cal.step = 1;
        openCalibration();
        calMsg("✓ " + s.name + " listo. Ahora encuadra la pantalla de " + next.name + ".", "good");
      } else setCalStep("done");
    });
    // Paso 2: compara lo que lee la app con lo que ve la persona; si algo no coincide, se ajusta sola.
    $("#exFit").addEventListener("click", async () => {
      const fr = App.cal.lastFrame, d = App.cal.draft, msg = $("#exMsg"), a = App.cal.lastRect;
      if (!fr || !fr.gray) { msg.textContent = "No hay imagen de la cámara."; msg.className = "msg crit"; return; }
      const want = {}, typedAny = [];
      CMP_KEYS.forEach(([k, sel]) => {
        const typed = $(sel).value.trim(), raw = a && a.details[k] ? a.details[k].text : "", read = plausibleRead(k, raw) ? raw : "";
        if (typed && !sameRead(k, typed, read)) typedAny.push(k);
        // solo se usa como ejemplo lo que la persona escribió o una lectura con forma válida
        const v = typed || read;
        if (v) want[k] = k === "time" ? v.replace(/^0(\d:)/, "$1") : k === "humidity" ? String(parseNum(v) == null ? v : Math.round(parseNum(v))) : String(v).replace(",", ".");
      });
      // sin nada escrito, solo se acepta si la app lee temperaturas y humedad con forma válida (la hora es opcional)
      const unread = CMP_KEYS.filter(([k, sel]) => k !== "time" && !$(sel).value.trim() && !(a && a.details[k] && plausibleRead(k, a.details[k].text))).map(([k]) => L.FIELD_LABELS[k]);
      if (!a || unread.length) {
        msg.textContent = "La app no logra leer: " + (unread.join(", ") || "la pantalla") + ". Escribe esos valores tal como los ves en el sensor y toca de nuevo «Ajustar y seguir»: la app mueve sola sus cuadros hasta leerlos.";
        msg.className = "msg warn";
        if (!typedAny.length) return;
      }
      // Valores escritos por la persona = referencia para las próximas lecturas (cambios graduales desde ahí).
      const typedVals = {};
      CMP_KEYS.forEach(([k, sel]) => { if (k === "time") return; const v = parseNum($(sel).value.trim()); if (v != null) typedVals[k] = k === "humidity" ? Math.round(v) : Math.round(v * 10) / 10; });
      if (Object.keys(typedVals).length) d.anchor = { ts: Date.now(), values: typedVals };
      App.cal.typedForLearn = Object.keys(typedVals).length ? { sensorId: App.cal.sensorId, vals: typedVals } : null;
      if (!typedAny.length) { learnFromTyped(fr.gray, d); persistDraft(); return setCalStep(3); }
      msg.textContent = "Ajustando (unos segundos)…"; msg.className = "msg";
      $("#exFit").disabled = true;
      await new Promise((r) => setTimeout(r, 30));
      try {
        const res = d.fixedLayout
          ? Seg.fitLayout(fr.gray, pxQuad(d.quad, fr.gray.w, fr.gray.h), layoutTemplate(d), want, { lightSegments: d.lightSegments })
          : Seg.fitToExample(fr.gray, pxQuad(d.quad, fr.gray.w, fr.gray.h), d.fields, want, { lightSegments: d.lightSegments });
        if (d.fixedLayout) { d.layoutAdj = res.adj; applyLayout(d); } else d.fields = res.fields;
        d.slantDeg = res.slantDeg;
        $("#calSlant").value = res.slantDeg; $("#calSlantOut").textContent = res.slantDeg + "°";
        drawCalibration(false);
        persistDraft();
        // la hora es opcional: si solo falla la hora, se sigue igual
        const bad = Object.keys(res.result).filter((k) => !res.result[k].ok && k !== "time");
        learnFromTyped(fr.gray, d);
        if (!bad.length) { $("#calForce").hidden = true; toast("Listo: la app ya lee lo mismo que tú."); setCalStep(3); }
        else {
          msg.textContent = "Casi: todavía no lee bien " + bad.map((k) => L.FIELD_LABELS[k] + " (lee «" + (res.result[k].text || "nada") + "»)").join(", ") + ". Arrastra ese cuadro encima de su número, gira la pantalla o acerca la cámara, y vuelve a tocar «Ajustar y seguir».";
          msg.className = "msg warn";
          $("#calForce").hidden = false;
        }
      } finally { $("#exFit").disabled = false; }
    });
    $$("#calCmp input").forEach((i) => i.addEventListener("input", () => { i.dataset.touched = "1"; drawCalibration(false); }));
    $("#calNext1").addEventListener("click", () => {
      const fr = App.cal.lastFrame;
      if (!fr || fr.error) return calMsg("No hay imagen de la cámara. Actívala en Ajustes → Lecturas y cámara.", "crit");
      persistDraft(); // la ubicación de la pantalla queda guardada desde ya
      setCalStep(2);
    });
    $("#calBack2").addEventListener("click", () => setCalStep(1));
    $("#calBack3").addEventListener("click", () => setCalStep(2));
    $("#calStartMon").addEventListener("click", async () => { if (!App.running) await setRunning(true); showView("dashboard"); });
    $("#calRestart").addEventListener("click", () => { const f = App.sensors.find((x) => x.enabled) || App.sensors[0]; App.cal.sensorId = f.id; App.cal.draft = null; App.cal.step = 1; openCalibration(); });
    $("#calExit").addEventListener("click", () => showView(App.lastSettings || "sensores"));
    $("#calProgress").addEventListener("click", (ev) => {
      const li = ev.target.closest("li");
      if (!li) return;
      if (li.dataset.calstep && Number(li.dataset.calstep) < App.cal.step) setCalStep(Number(li.dataset.calstep)); // volver a un paso ya hecho
      else if (li.dataset.calsensor) { App.cal.sensorId = li.dataset.calsensor; App.cal.draft = null; App.cal.step = 1; openCalibration(); }
    });
    $("#calShot").addEventListener("click", () => {
      const fr = App.cal.lastFrame;
      if (!fr || fr.error || !fr.canvas) return calMsg("No hay imagen de la cámara para descargar.", "crit");
      fr.canvas.toBlob((b) => b && download(b, "bioteva-camara-" + new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-") + ".png"), "image/png");
    });
  }

  // ─────────────────────────── SENSORES (límites) ───────────────────────────

  function renderSensors() {
    const host = $('section[data-view="sensores"]');
    const inp = (s, k, step, min, max) => '<input name="' + s.id + "_" + k + '" type="text" inputmode="decimal" class="tiny" aria-label="' + esc(s.name + " " + k) + '" placeholder="–" value="' + (s[k] == null ? "" : esc(fmt(s[k], k.indexOf("hum") === 0 ? 0 : 1))) + '">';
    host.innerHTML =
      '<div class="page-head"><h1>Sensores y límites</h1></div>' +
      '<form class="panel" id="sensForm"><header><h2>Tus límites por caja</h2><div class="spacer"></div><button class="btn primary" type="submit">Guardar</button></header><div class="panel-body col">' +
        '<p class="muted-text">La app <b>no propone</b> rangos para los grillos: escribe los de tu protocolo. Un campo vacío = sin límite (no genera alertas de rango).</p>' +
        '<div class="table-scroll"><table class="limits"><thead><tr><th>Caja</th><th>Activa</th><th>Temperatura que manda</th><th>Temp. mín (°C)</th><th>Temp. máx (°C)</th><th>Humedad mín (%)</th><th>Humedad máx (%)</th><th>Calibración</th></tr></thead><tbody>' +
        App.sensors.map((s) =>
          "<tr><td><input name=\"" + s.id + '_name" required maxlength="60" value="' + esc(s.name) + '" aria-label="Nombre de la caja ' + s.id + '"></td>' +
          '<td><input type="checkbox" name="' + s.id + '_enabled"' + (s.enabled ? " checked" : "") + ' aria-label="' + esc(s.name) + ' activa"></td>' +
          '<td><select name="' + s.id + '_controlTemp" aria-label="Temperatura que manda en ' + esc(s.name) + '"><option value="out"' + (s.controlTemp === "out" ? " selected" : "") + '>OUT · caja</option><option value="in"' + (s.controlTemp === "in" ? " selected" : "") + ">IN · cuarto</option></select></td>" +
          "<td>" + inp(s, "tempMin") + "</td><td>" + inp(s, "tempMax") + "</td><td>" + inp(s, "humMin") + "</td><td>" + inp(s, "humMax") + "</td>" +
          '<td class="cal">' + (s.calibration.accepted ? '<span class="chip soft good">' + ico("ok", 14) + "Lista</span> " : '<span class="chip soft warn">' + ico("warn", 14) + "Falta</span> ") + '<a class="btn ghost small" href="#calibracion" data-cal-go="' + esc(s.id) + '">Calibrar</a></td></tr>',
        ).join("") +
        '</tbody></table></div>' +
      (App.sensors.some((s) => s.limitsDefault) ? '<p class="hint">Límites <b>iniciales</b> (predeterminados): temperatura ' + L.DEFAULT_LIMITS.tempMin + "–" + L.DEFAULT_LIMITS.tempMax + " °C (perfiles de ninfas y adultos de Acheta domesticus del control térmico) y humedad " + L.DEFAULT_LIMITS.humMin + "–" + L.DEFAULT_LIMITS.humMax + " % (HR óptima del simulador). Ajústalos a tu etapa de cría y toca «Guardar» para confirmarlos.</p>" : "") +
      '<p class="form-err" hidden></p>' +
      "</div></form>";
    $("#sensForm").addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const fd = new FormData(ev.target), errs = [], next = [];
      App.sensors.forEach((s) => {
        const g = (k) => { const v = String(fd.get(s.id + "_" + k) || "").trim(); return v === "" ? "" : String(parseNum(v) == null ? v : parseNum(v)); };
        const cand = { tempMin: g("tempMin"), tempMax: g("tempMax"), humMin: g("humMin"), humMax: g("humMax") };
        const e = L.validateSensorLimits(cand);
        if (e.length) errs.push(s.name + ": " + e.join(" · "));
        next.push([s, cand, String(fd.get(s.id + "_name") || s.name).trim() || s.name, fd.get(s.id + "_controlTemp") === "out" ? "out" : "in", fd.get(s.id + "_enabled") === "on"]);
      });
      const err = $(".form-err", ev.target);
      if (errs.length) { err.hidden = false; err.textContent = errs.join(" — "); return; }
      err.hidden = true;
      next.forEach(([s, cand, name, ct, en]) => Object.assign(s, cand, { name, controlTemp: ct, enabled: en, limitsDefault: false }));
      await saveSensors();
      toast("Límites guardados.");
      renderSensors();
    });
    $$("[data-cal-go]", host).forEach((a) => a.addEventListener("click", (ev) => { ev.preventDefault(); App.cal.sensorId = a.dataset.calGo; App.cal.draft = null; showView("calibracion"); }));
  }

  // ─────────────────────────── HISTÓRICO ───────────────────────────

  const PAGE = 100;

  async function renderHistory() {
    const host = $('section[data-view="historico"]');
    const F = App.histFilter, now = Date.now();
    if (!F.from) { F.from = toDateInput(now - 6 * DAY); F.to = toDateInput(now); }
    const from = L.dayBounds(F.from).from, to = L.dayBounds(F.to).to;
    let rows = (await App.store.readingsRange(from, to)).filter((r) => !F.sensor || r.sensorId === F.sensor).sort((a, b) => b.ts - a.ts);
    const evs = await App.store.eventsRange(from, to);
    const byReading = {};
    evs.forEach((e) => { if (e.readingId) (byReading[e.readingId] = byReading[e.readingId] || []).push(e); });
    const total = rows.length, pages = Math.max(1, Math.ceil(total / PAGE));
    F.page = Math.min(F.page, pages - 1);
    rows = rows.slice(F.page * PAGE, F.page * PAGE + PAGE);
    const cell = (r, k, dec) => {
      if (r[k] != null) return L.num(r[k], dec);
      const f = r.fields && r.fields[k];
      return f && f.value != null ? '<span class="doubt" title="' + esc(L.LEVEL_LABELS[f.level]) + '">' + esc(L.num(f.value, dec)) + "?</span>" : "—";
    };
    host.innerHTML =
      '<div class="panel"><header><h2>Histórico de lecturas</h2><div class="spacer"></div><button class="btn" id="histXlsx" type="button">⤓ Exportar Excel (este rango)</button></header>' +
      '<div class="panel-body"><form class="filters" id="histForm">' +
        '<label class="f"><span>Desde</span><input type="date" name="from" value="' + esc(F.from) + '"></label>' +
        '<label class="f"><span>Hasta</span><input type="date" name="to" value="' + esc(F.to) + '"></label>' +
        '<label class="f"><span>Sensor</span><select name="sensor"><option value="">Todos</option>' + App.sensors.map((s) => '<option value="' + s.id + '"' + (F.sensor === s.id ? " selected" : "") + ">" + esc(s.name) + "</option>").join("") + "</select></label>" +
        '<button class="btn" type="submit">Aplicar</button>' +
      '</form><p class="muted-text">' + total + " lecturas · página " + (F.page + 1) + " de " + pages + ". Los valores con «?» no son confiables y no se usan en gráficas ni estadísticas.</p></div>" +
      '<div class="table-scroll"><table><thead><tr><th>Fecha y hora</th><th>Sensor</th><th>Temp IN</th><th>Temp OUT</th><th>Humedad</th><th>Δ temp</th><th>Confianza</th><th>Estado</th><th>Eventos</th><th>Fuente</th><th>Evidencia</th></tr></thead><tbody>' +
      (rows.length
        ? rows.map((r) => {
            const s = sensorById(r.sensorId);
            const ev = (byReading[r.id] || []).filter((e) => e.type !== "READING_UNCHANGED");
            return '<tr><td class="mono">' + esc(L.fmtDateTime(r.ts)) + "</td><td>" + esc(s ? s.name : r.sensorId) + '</td><td class="mono">' + cell(r, "tempIn", 1) + '</td><td class="mono">' + cell(r, "tempOut", 1) + '</td><td class="mono">' + cell(r, "humidity", 0) + '</td><td class="mono">' + (r.deltaTemp == null ? "—" : esc(L.signed(r.deltaTemp))) +
              '</td><td class="mono">' + (r.confidence == null ? "—" : esc(L.num(r.confidence, 0)) + " %") + "</td><td>" + statusChip(r.status) + "</td><td>" +
              ev.map((e) => '<span class="chip ' + sevClass(e.severity) + '" title="' + esc(e.description) + '">' + esc(L.EVENT_LABELS[e.type] || e.type) + "</span>").join(" ") +
              "</td><td>" + (r.source === "simulation" ? '<span class="tag">simulación</span>' : r.source === "image" ? "imagen" : "cámara") + "</td><td>" +
              (r.snapshotId ? '<button class="btn ghost small" data-snap="' + esc(r.snapshotId) + '" data-title="' + esc((s ? s.name : "") + " · " + L.fmtDateTime(r.ts)) + '">Ver</button>' : "") + "</td></tr>";
          }).join("")
        : '<tr><td colspan="11" class="muted-text">Sin lecturas en este rango.</td></tr>') +
      "</tbody></table></div>" +
      '<div class="row-actions pager"><button class="btn" id="prevPage" ' + (F.page ? "" : "disabled") + '>← Más recientes</button><button class="btn" id="nextPage" ' + (F.page < pages - 1 ? "" : "disabled") + ">Más antiguas →</button></div></div>";
    $("#histForm").addEventListener("submit", (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      F.from = fd.get("from") || F.from; F.to = fd.get("to") || F.to; F.sensor = fd.get("sensor"); F.page = 0;
      if (F.from > F.to) { const t = F.from; F.from = F.to; F.to = t; }
      renderHistory();
    });
    $("#prevPage").addEventListener("click", () => { F.page--; renderHistory(); });
    $("#nextPage").addEventListener("click", () => { F.page++; renderHistory(); });
    $("#histXlsx").addEventListener("click", () => exportExcel(from, to));
    $$("[data-snap]", host).forEach((b) => b.addEventListener("click", () => showSnapshot(b.dataset.snap, b.dataset.title)));
  }

  async function showSnapshot(id, title) {
    const snap = await App.store.getSnapshot(id);
    if (!snap) return toast("La evidencia ya no está disponible (se eliminó por la retención configurada).", "warn");
    const img = $("#snapImg");
    if (img.src) URL.revokeObjectURL(img.src);
    img.src = URL.createObjectURL(snap.blob);
    $("#snapTitle").textContent = "Evidencia · " + (title || "");
    $("#snapDialog").showModal();
  }

  // ─────────────────────────── GRÁFICAS ───────────────────────────

  function chartBounds() {
    const R = App.chartRange, now = Date.now();
    if (R.preset === "24h") return { from: now - DAY, to: now };
    if (R.preset === "7d") return { from: now - 7 * DAY, to: now };
    if (R.preset === "30d") return { from: now - 30 * DAY, to: now };
    if (R.preset === "today") { const b = L.dayBounds(L.dayKey(now)); return { from: b.from, to: Math.min(b.to, now) }; }
    const f = R.from || toDateInput(now - 2 * DAY), t = R.to || toDateInput(now);
    return { from: L.dayBounds(f).from, to: Math.min(L.dayBounds(t).to, now) };
  }

  async function renderCharts() {
    const host = $('section[data-view="graficas"]');
    const R = App.chartRange, b = chartBounds();
    host.innerHTML =
      '<form class="filters panel-body panel" id="chartForm">' +
        '<div class="seg small" role="radiogroup" aria-label="Periodo">' +
          [["today", "Hoy"], ["24h", "Últimas 24 h"], ["7d", "7 días"], ["30d", "30 días"], ["custom", "Personalizado"]].map((p) => '<label><input type="radio" name="preset" value="' + p[0] + '"' + (R.preset === p[0] ? " checked" : "") + "> <span>" + p[1] + "</span></label>").join("") +
        "</div>" +
        '<label class="f custom-only"' + (R.preset === "custom" ? "" : " hidden") + '><span>Desde</span><input type="date" name="from" value="' + esc(R.from || toDateInput(Date.now() - 2 * DAY)) + '"></label>' +
        '<label class="f custom-only"' + (R.preset === "custom" ? "" : " hidden") + '><span>Hasta</span><input type="date" name="to" value="' + esc(R.to || toDateInput(Date.now())) + '"></label>' +
        '<label class="f"><span>Temperatura</span><select name="metric"><option value="control"' + (R.metric === "control" ? " selected" : "") + '>De control (según sensor)</option><option value="tempIn"' + (R.metric === "tempIn" ? " selected" : "") + '>IN</option><option value="tempOut"' + (R.metric === "tempOut" ? " selected" : "") + ">OUT</option></select></label>" +
        App.sensors.map((s) => '<label class="f inline"><input type="checkbox" name="s_' + s.id + '"' + (R.sensors[s.id] ? " checked" : "") + "> <span>" + esc(s.name) + "</span></label>").join("") +
        '<label class="f inline"><input type="checkbox" name="limits"' + (R.limits ? " checked" : "") + "> <span>Mostrar límites</span></label>" +
      "</form>" +
      '<div class="panel"><header><h2>Temperatura durante el periodo</h2></header><div class="panel-body"><div class="chart" id="chartTemp"></div></div></div>' +
      '<div class="panel"><header><h2>Humedad relativa</h2></header><div class="panel-body"><div class="chart" id="chartHum"></div></div></div>' +
      '<p class="muted-text">Solo se grafican lecturas confiables (confianza alta o media). La línea se interrumpe donde no hubo datos. Usa el cursor o las flechas del teclado sobre la gráfica para ver cada valor; la tabla completa está en <a href="#historico" data-go="historico">Histórico</a>.</p>';
    const form = $("#chartForm");
    form.addEventListener("change", () => {
      const fd = new FormData(form);
      R.preset = fd.get("preset");
      R.from = fd.get("from") || R.from; R.to = fd.get("to") || R.to;
      R.metric = fd.get("metric");
      App.sensors.forEach((s) => (R.sensors[s.id] = fd.get("s_" + s.id) === "on"));
      R.limits = fd.get("limits") === "on";
      renderCharts();
    });
    bindGo(host);
    const readings = await App.store.readingsRange(b.from, b.to);
    const vis = App.sensors.filter((s) => R.sensors[s.id]);
    const cssVar = (id) => (id === "A" ? "--series-a" : "--series-b");
    const tempKey = (s) => (R.metric === "control" ? L.controlKey(s) : R.metric);
    const tempSeries = vis.map((s) => ({ id: s.id, label: s.name + " · " + (tempKey(s) === "tempOut" ? "OUT" : "IN"), cssVar: cssVar(s.id), points: L.series(readings, s.id, tempKey(s), b.from, b.to, 700) }));
    const humSeries = vis.map((s) => ({ id: s.id, label: s.name, cssVar: cssVar(s.id), points: L.series(readings, s.id, "humidity", b.from, b.to, 700) }));
    const limits = (kind) => {
      if (!R.limits) return [];
      const out = [];
      vis.forEach((s) => {
        const mn = kind === "t" ? s.tempMin : s.humMin, mx = kind === "t" ? s.tempMax : s.humMax;
        if (mn != null) out.push({ value: mn, label: s.id + " mín " + mn });
        if (mx != null) out.push({ value: mx, label: s.id + " máx " + mx });
      });
      return out;
    };
    MonCharts.render($("#chartTemp"), { series: tempSeries, unit: "°C", decimals: 1, from: b.from, to: b.to, limits: limits("t"), ariaLabel: "Temperatura por sensor en el periodo" });
    MonCharts.render($("#chartHum"), { series: humSeries, unit: "%", decimals: 0, from: b.from, to: b.to, limits: limits("h"), ariaLabel: "Humedad relativa por sensor en el periodo" });
  }

  // ─────────────────────────── ALERTAS (por episodio) ───────────────────────────

  App.alertTab = "all";
  const EP_TITLE = {
    tempHigh: (ep) => "Temperatura sobre tu máximo" + (ep.limit != null ? " (" + fmt(ep.limit) + " °C)" : ""),
    tempLow: (ep) => "Temperatura bajo tu mínimo" + (ep.limit != null ? " (" + fmt(ep.limit) + " °C)" : ""),
    humHigh: (ep) => "Humedad sobre tu máximo" + (ep.limit != null ? " (" + fmt(ep.limit, 0) + " %)" : ""),
    humLow: (ep) => "Humedad bajo tu mínimo" + (ep.limit != null ? " (" + fmt(ep.limit, 0) + " %)" : ""),
    tempChange: () => "Cambio brusco de temperatura",
    humChange: () => "Cambio brusco de humedad",
    noData: () => "No llegaron lecturas",
    camera: () => "La cámara no vio el sensor",
    reading: () => "La app no pudo leer bien los números",
    stale: () => "La lectura no cambia",
  };

  function episodeCard(ep) {
    const s = sensorById(ep.sensorId), act = ep.status === "Activa", w = ep.severity !== "CRITICAL" ? " w" : "";
    const metric = /^(temp|hum)/.test(ep.family), hum = /^hum/.test(ep.family);
    const st = ep.status.toLowerCase();
    const third = ep.peak
      ? '<span class="k">' + (ep.peak.kind === "max" ? "Llegó a" : "Bajó a") + '</span><span class="v">' + fmt(ep.peak.v, hum ? 0 : 1) + (hum ? " %" : " °C") + "</span>"
      : '<span class="k">Avisos</span><span class="v">' + ep.count + "</span>";
    const fix = ep.family === "reading" ? ["calibracion", "Revisar calibración"] : ep.family === "noData" || ep.family === "stale" || ep.family === "camera" ? ["camara", "Revisar la cámara"] : null;
    return '<article class="ep' + (act ? " activa" + w : "") + '">' +
      '<div class="ep-top"><div class="ep-tags"><span class="ep-st ' + st + (act ? w : "") + '">' + (act ? ico(ep.severity === "CRITICAL" ? "crit" : "warn", 14) + " " : "") + esc(ep.status) + '</span><span class="chip line">' + esc(ep.kind) + '</span><span class="chip line">' + esc(s ? s.name : ep.sensorId) + "</span>" + (ep.source === "simulation" ? '<span class="tag">simulación</span>' : "") + "</div>" +
      '<span class="muted-text">' + esc(fmtHour(ep.start)) + "</span></div>" +
      '<div class="ep-title">' + esc((EP_TITLE[ep.family] || (() => ep.text))(ep)) + "</div>" +
      (ep.text ? '<p class="muted-text">' + esc(decTxt(ep.text)) + "</p>" : "") +
      '<div class="ep-stats"><div><span class="k">Desde</span><span class="v">' + esc(fmtHour(ep.start)) + '</span></div><div><span class="k">Duración</span><span class="v">' + esc(ep.count === 1 && ep.end - ep.start < 60000 ? "un momento" : fmtDur(ep.end - ep.start)) + (act ? " y sigue" : "") + "</span></div><div>" + third + "</div></div>" +
      '<div class="ep-actions">' +
        (ep.status !== "Reconocida" ? '<button class="btn" type="button" data-ack-ep="' + esc(ep.id) + '">' + ico("ok", 16) + "Reconocer</button>" : '<span class="muted-text" style="align-self:center">Ya la viste</span>') +
        (metric ? '<button class="btn" type="button" data-ep-chart="' + esc(ep.id) + '">Ver gráfica</button>' : fix ? '<a class="btn" href="#' + fix[0] + '" data-go="' + fix[0] + '">' + fix[1] + "</a>" : "") +
      "</div></article>";
  }

  /**
   * Lo que la app NO puede resolver sola y necesita a la persona: confirmar límites predeterminados,
   * permiso de cámara, carpeta de reportes, canales de alerta, luz nocturna, recalibrar un sensor.
   * Cada ítem: { id, level, title, text, btn: [texto, acción] }.
   */
  /** Cambia (o deshace) la configuración de energía de Windows, solo tras confirmarlo la persona. */
  async function applyLid(undo) {
    if (!confirm(undo ? "¿Volver a la configuración de energía que tenía este computador?" : "Se cambiará la configuración de energía de Windows en este computador:\n\n• Al cerrar la tapa: no se suspende (la pantalla sí se apaga).\n• No se suspende ni hiberna solo, ni con batería.\n• Con la tapa abierta, la pantalla se apaga a los 2 minutos.\n• La cámara USB no se duerme.\n\nSi lo vas a llevar en un bolso, apágalo antes: cerrado seguirá encendido y se calienta. ¿Continuar?")) return null;
    try {
      const r = await window.MonThermalUI.api("POST", "/api/power/lid", { undo: !!undo });
      if (undo) toast("Se restauró la configuración de energía anterior.");
      else toast(r.ready ? "Listo: ya puedes cerrar la tapa y la app sigue leyendo." : "Windows no aceptó el cambio. Cámbialo a mano: Panel de control → Opciones de energía → «Elegir la acción de cerrar la tapa» → No hacer nada.", r.ready ? "" : "crit");
      return r;
    } catch (e) { toast("No se pudo: el servicio local no responde (" + e.message + "). Usa «Configurar energia» del paquete de instalación.", "crit"); return null; }
  }
  async function renderLidPanel() {
    const p = $("#lidPanel .panel-body");
    if (!p) return;
    let r = null, err = "";
    try { r = await window.MonThermalUI.api("GET", "/api/power/lid"); } catch (e) { err = e.message; }
    if (!p.isConnected) return;
    const st = r && r.settings, t = App.lidTest;
    const row = (ok, txt) => '<div class="conn-row"><div><b>' + txt + '</b></div><span class="chip ' + (ok == null ? "" : ok ? "ok" : "crit") + '">' + (ok == null ? "No se pudo leer" : ok ? "Listo" : "Falta") + "</span></div>";
    p.innerHTML = '<p class="muted-text">Con la tapa cerrada la pantalla se apaga y gasta menos, pero el computador sigue encendido y la app sigue leyendo con la <b>cámara USB</b>. Déjalo conectado a la corriente, con Chrome abierto y sobre una superficie dura: sobre una manta se calienta.</p>' +
      (st ? row(st.lid && st.lid.ac === 0, "Al cerrar la tapa no se suspende") + row(st.standby && st.standby.ac === 0 && !(st.hibernate && st.hibernate.ac > 0), "No se suspende solo") +
        '<div class="row-actions"><button class="btn primary" type="button" id="lidOn">' + (r.ready ? "Volver a aplicar" : "Dejar listo para cerrar la tapa") + "</button>" + (r.canUndo ? '<button class="btn" type="button" id="lidUndo">Deshacer</button>' : "") + "</div>"
        : '<p class="note warn">El servicio local no responde, así que no puedo ver ni cambiar esto desde aquí. Usa el archivo <b>«Configurar energia»</b> del paquete de instalación y responde S.</p>') +
      '<div class="conn-row"><div><b>Prueba de tapa cerrada</b><span class="muted-text" id="lidOut">' + (t ? "En curso desde las " + esc(fmtHour(t.at)) + ". Cierra la tapa unos 10 minutos, ábrela y toca «Ver resultado»." : "Comprueba que de verdad siguió leyendo: inicia la prueba, cierra la tapa unos 10 minutos y vuelve a abrirla.") + "</span></div>" +
        '<button class="btn" type="button" id="lidTest">' + (t ? "Ver resultado" : "Iniciar prueba") + "</button></div>";
    const on = $("#lidOn"), un = $("#lidUndo");
    if (on) on.addEventListener("click", async () => { if (await applyLid(false)) renderLidPanel(); });
    if (un) un.addEventListener("click", async () => { if (await applyLid(true)) renderLidPanel(); });
    $("#lidTest").addEventListener("click", () => {
      if (!App.lidTest) {
        if (!App.running) return toast("Primero toca «Iniciar monitoreo».", "warn");
        App.lidTest = { at: Date.now() };
        return renderLidPanel();
      }
      const iv = L.intervalAt(App.settings, Date.now()), k = L.lidTestResult(App.cycleTimes || [], App.lidTest.at, Date.now(), iv), n1 = (x) => (Math.round(x * 10) / 10).toString().replace(".", ",");
      const base = k.readings + " lecturas en " + n1(k.minutes) + " min; la pausa más larga fue de " + n1(k.maxGapMin) + " min. ";
      if (k.enough) App.lidTest = null;
      $("#lidOut").textContent = !k.enough ? "Muy pronto para saber: " + base + "Déjala cerrada más tiempo." : k.ok ? "✓ Funcionó: " + base : "✗ Se detuvo: " + base + "Revisa que arriba todo diga «Listo» y que el computador esté conectado a la corriente.";
      if (k.enough) $("#lidTest").textContent = "Repetir prueba";
    });
  }
  /** Brillo medio de lo que ve la cámara (0–255), para comprobar si la lámpara ilumina. */
  App.sceneBrightness = () => {
    const f = App.settings.frameSource === "camera" && App.cam.status === "active" ? grabFrame(App.sensors.find((s) => s.enabled) || App.sensors[0], {}, Date.now(), true) : null;
    if (!f || f.error) return null;
    let s = 0; const d = f.gray.d;
    for (let i = 0; i < d.length; i += 7) s += d[i];
    return s / Math.ceil(d.length / 7);
  };
  async function pendingInputs() {
    const out = [], now = Date.now(), S = App.settings;
    const def = App.sensors.filter((s) => s.enabled && s.limitsDefault);
    if (def.length) out.push({ id: "limits", level: "warn", title: "Confirma los límites de " + def.map((s) => s.name).join(" y "), text: "Se usan los límites iniciales: temperatura " + L.DEFAULT_LIMITS.tempMin + "–" + L.DEFAULT_LIMITS.tempMax + " °C y humedad " + L.DEFAULT_LIMITS.humMin + "–" + L.DEFAULT_LIMITS.humMax + " %. Cámbialos si tu etapa de cría necesita otros y toca «Guardar».", btn: ["Revisar límites", "go:sensores"] });
    if (S.frameSource === "camera" && App.cam.needsPermission) out.push({ id: "cam", level: "crit", title: "Falta el permiso de la cámara", text: "La lectura está detenida. Toca el botón y elige «Permitir» (no «Permitir esta vez»).", btn: ["Activar cámara", "camperm"] });
    const dir = await getSaveDir();
    if (!dir.handle && !App.backupDirOk) out.push({ id: "dir", level: "warn", title: "Elige dónde guardar los reportes diarios", text: "Sin carpeta, el Excel, el reporte y la copia de cada día no se guardan en el computador.", btn: ["Elegir carpeta", "savedir"] });
    else if (dir.handle && dir.perm !== "granted") out.push({ id: "dirperm", level: "warn", title: "Confirma el permiso de la carpeta «" + dir.handle.name + "»", text: "Chrome pide confirmarlo para seguir guardando (elige «Permitir en cada visita»).", btn: ["Permitir guardar", "saveperm"] });
    let al = null;
    try { al = window.MonThermalUI && window.MonThermalUI.api ? await window.MonThermalUI.api("GET", "/api/alerts") : null; } catch (e) { al = null; }
    if (al && al.alerts && !(al.alerts.email.enabled && al.alerts.email.hasPass) && !(al.alerts.telegram.enabled && al.alerts.telegram.hasToken && al.alerts.telegram.chatId)) out.push({ id: "chan", level: "warn", title: "Activa las alertas por correo o Telegram", text: "Hoy solo suenan en este computador. Falta la contraseña de aplicación de Gmail o el token del bot Bioteva_bot.", btn: ["Configurar alertas", "go:datos"] });
    else if (!al) out.push({ id: "svc", level: "info", title: "El servicio local no está corriendo", text: "Sin él no hay correos, Telegram ni vigilante que reabra la app. Se instala con el paquete y necesita Node.js.", btn: null });
    if (al && al.alerts.weekly && al.alerts.weekly.enabled && !(al.alerts.email.user && al.alerts.email.hasPass) && !(al.alerts.telegram.hasToken && al.alerts.telegram.chatId)) out.push({ id: "weekly", level: "warn", title: "Falta un paso para recibir el informe semanal", text: "Escribe una sola vez la contraseña de aplicación de Gmail, o el token y el chat del bot de Telegram. Después el informe sale solo cada semana.", btn: ["Configurar envío", "go:datos"] });
    if (al) {
      try { const pw = await window.MonThermalUI.api("GET", "/api/power"); if (pw && pw.warnings && pw.warnings.length) out.unshift({ id: "power", level: "crit", title: "El computador se suspende y la app deja de leer", text: pw.warnings.join(" ") + " Se corrige con un toque.", btn: ["Dejar listo para cerrar la tapa", "lid"] }); } catch (e) { /* sin dato */ }
    }
    const day = await App.store.readingsRange(now - DAY, now);
    App.sensors.filter((s) => s.enabled).forEach((s) => {
      const rs = day.filter((r) => r.sensorId === s.id && r.source !== "simulation"), ck = L.controlKey(s);
      if (rs.length < 10) return;
      const ok = rs.filter((r) => r[ck] != null).length, dark = rs.filter((r) => r.status === "SIN_LUZ").length;
      if (dark / rs.length >= 0.2) out.push({ id: "light-" + s.id, level: "warn", title: "Hace falta luz para " + s.name, text: Math.round((100 * dark) / rs.length) + " % de las lecturas de las últimas 24 h estaban a oscuras. Pon una lámpara cerca de los sensores para la noche.", btn: null });
      else if (ok / rs.length < 0.5) out.push({ id: "cal-" + s.id, level: "warn", title: "Recalibra " + s.name, text: "Solo " + Math.round((100 * ok) / rs.length) + " % de sus lecturas de las últimas 24 h fueron confiables. En Calibrar, paso «Compara», escribe los valores reales del sensor.", btn: ["Ir a calibrar", "go:calibracion"] });
    });
    return out;
  }
  function pendingHtml(items) {
    if (!items.length) return '<div class="panel pending ok"><header><h2>Necesita tu decisión</h2></header><div class="panel-body"><p class="muted-text">' + ico("ok", 16) + " Nada pendiente de tu parte.</p></div></div>";
    return '<div class="panel pending"><header><h2>Necesita tu decisión (' + items.length + ')</h2></header><div class="panel-body col">' +
      items.map((p) => '<div class="act ' + (p.level === "crit" ? "crit" : p.level === "info" ? "info" : "warn") + '"><div class="act-title">' + esc(p.title) + "</div><p>" + esc(p.text) + "</p>" +
        (p.btn ? '<div><button class="btn on-act" type="button" data-pend="' + esc(p.btn[1]) + '">' + esc(p.btn[0]) + "</button></div>" : "") + "</div>").join("") + "</div></div>";
  }
  function bindPending(host) {
    $$("[data-pend]", host).forEach((b) => b.addEventListener("click", async () => {
      const a = b.dataset.pend;
      if (a.startsWith("go:")) return showView(a.slice(3));
      if (a === "camperm") await startCameras();
      if (a === "lid") await applyLid(false);
      if (a === "savedir") await chooseSaveDir();
      if (a === "saveperm") { const d = await getSaveDir(); try { await d.handle.requestPermission({ mode: "readwrite" }); } catch (e) { /* cancelado */ } autoBackupCheck(); }
      renderBanners(); renderView();
    }));
  }

  async function renderAlerts() {
    const host = $('section[data-view="alertas"]');
    const now = Date.now(), S = App.settings;
    const eps = await loadEpisodes(30);
    const nAct = eps.filter((e) => e.status === "Activa").length;
    const shown = eps.filter((e) => (App.alertTab === "active" ? e.status === "Activa" : App.alertTab === "closed" ? e.status !== "Activa" : true)).slice(0, 200);
    const live = App.running ? App.sensors.filter((s) => s.enabled).map((s) => ({ s, st: L.currentStatus(s, App.latest[s.id], now, S) })).filter((x) => x.st.code === "SIN_DATOS") : [];
    let list = "", day = "";
    shown.forEach((ep) => {
      const d = fmtDay(ep.start);
      if (d !== day) { day = d; list += '<h3 class="ep-day">' + esc(d) + "</h3>"; }
      list += episodeCard(ep);
    });
    host.innerHTML =
      '<div class="page-head"><h1>Alertas</h1><div class="row-actions">' +
        '<div class="segbtn" role="group" aria-label="Filtro">' + [["all", "Todas"], ["active", "Activas (" + nAct + ")"], ["closed", "Cerradas"]].map((f) => '<button type="button" data-atab="' + f[0] + '" aria-pressed="' + (App.alertTab === f[0]) + '">' + f[1] + "</button>").join("") + "</div>" +
        (eps.some((e) => e.status !== "Reconocida") ? '<button class="btn" id="ackAll" type="button">Reconocer todas</button>' : "") +
      "</div></div>" +
      (live.length ? '<div class="banner warn">' + ico("warn", 20) + "<span><b>Ahora mismo no llegan lecturas de " + esc(live.map((x) => x.s.name).join(" y ")) + ".</b> Revisa que la cámara esté activa y la ventana de la app abierta. La app no sabe la causa.</span></div>" : "") +
      pendingHtml(await pendingInputs()) +
      '<p class="muted-text">Varias alertas iguales seguidas se juntan en un solo episodio. «Activa» = sigue pasando; «Resuelta» = volvió a la normalidad; «Reconocida» = ya la viste.</p>' +
      (shown.length ? '<div class="ep-list">' + list + "</div>"
        : '<div class="empty">' + ico("ok", 28) + "<b>" + (App.alertTab === "active" ? "No hay alertas activas" : "No hay alertas") + '</b><span class="muted-text">En los últimos 30 días.</span></div>') +
      '<p class="hint">Cuándo avisa la app: cambio de ±' + esc(fmt(S.tempChangeThreshold)) + " °C o ±" + esc(fmt(S.humidityChangeThreshold, 1)) + " % en " + S.changeWindowMin + " min · " + S.confirmReadings + " lecturas seguidas para confirmar un valor fuera de tus límites · sin datos tras " + S.noDataCycles + ' lecturas perdidas. <a href="#configuracion" data-go="configuracion">Cambiar</a>.</p>';
    bindPending(host);
    const byId = {};
    eps.forEach((e) => (byId[e.id] = e));
    $$("[data-atab]", host).forEach((b) => b.addEventListener("click", () => { App.alertTab = b.dataset.atab; renderAlerts(); }));
    const ackAll = $("#ackAll");
    if (ackAll) ackAll.addEventListener("click", async () => { const n = await App.store.ackAll(); toast(n ? "Listo: todas las alertas quedaron reconocidas." : "No había alertas por reconocer."); renderAlerts(); });
    $$("[data-ack-ep]", host).forEach((b) => b.addEventListener("click", async () => {
      const ep = byId[b.dataset.ackEp];
      for (const id of ep.eventIds) await App.store.ackEvent(id);
      renderAlerts();
    }));
    $$("[data-ep-chart]", host).forEach((b) => b.addEventListener("click", () => {
      const ep = byId[b.dataset.epChart];
      App.caja.sensor = ep.sensorId;
      App.caja.period = L.dayKey(ep.start) === L.dayKey(Date.now()) ? "today" : Date.now() - ep.start < DAY ? "24h" : "7d";
      showView("caja");
    }));
    bindGo(host);
  }

  // ─────────────────────────── CAJA (detalle y gráfica) ───────────────────────────

  App.caja = { sensor: "A", period: "today", compare: false };

  function cajaBounds() {
    const now = Date.now(), P = App.caja.period;
    if (P === "7d") return { from: now - 7 * DAY, to: now };
    if (P === "24h") return { from: now - DAY, to: now };
    return { from: L.dayBounds(L.dayKey(now)).from, to: now };
  }

  function niceStep(raw) {
    const p = Math.pow(10, Math.floor(Math.log10(raw || 1))), m = raw / p;
    return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10) * p;
  }

  /**
   * Gráfica SVG de una variable: zona de tus límites, tramos fuera de límites en rojo grueso,
   * huecos sin datos rayados, máximo y mínimo marcados y la línea de «ahora».
   * o: { pts:[{t,v}], cmp:[{t,v}]|null, from, to, mn, mx, unit, dec, gapMs, label, minSpan }
   */
  function boxChartSvg(o) {
    if (!o.pts.length) return '<div class="empty">' + ico("off", 28) + "<b>Sin lecturas en este periodo</b><span class=\"muted-text\">Cuando la app lea el sensor, aquí aparece la gráfica.</span></div>";
    const W = 900, H = o.h || 300, pl = 56, pr = 18, pt = 22, pb = 36;
    const vals = o.pts.map((p) => p.v).concat(o.cmp ? o.cmp.map((p) => p.v) : []);
    if (o.mn != null) vals.push(o.mn);
    if (o.mx != null) vals.push(o.mx);
    let lo = Math.min.apply(null, vals), hi = Math.max.apply(null, vals);
    const minSpan = o.minSpan || 2;
    if (hi - lo < minSpan) { const c = (hi + lo) / 2; lo = c - minSpan / 2; hi = c + minSpan / 2; }
    const padv = (hi - lo) * 0.1; lo -= padv; hi += padv;
    const X = (t) => pl + ((t - o.from) / (o.to - o.from)) * (W - pl - pr);
    const Y = (v) => pt + (1 - (v - lo) / (hi - lo)) * (H - pt - pb);
    const f1 = (n) => n.toFixed(1);
    let s = '<defs><pattern id="hatch' + o.id + '" width="7" height="7" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="7" style="stroke:var(--muted);stroke-width:2;opacity:.45"/></pattern></defs>';
    // rejilla horizontal
    const step = niceStep((hi - lo) / 4);
    for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) {
      s += '<line x1="' + pl + '" x2="' + (W - pr) + '" y1="' + f1(Y(v)) + '" y2="' + f1(Y(v)) + '" style="stroke:var(--line);stroke-width:1"/>' +
        '<text x="' + (pl - 8) + '" y="' + f1(Y(v) + 5) + '" text-anchor="end" style="fill:var(--muted);font-size:14px">' + esc(fmt(v, step < 1 ? 1 : 0)) + "</text>";
    }
    // zona de tus límites
    if (o.mn != null && o.mx != null) s += '<rect x="' + pl + '" y="' + f1(Y(o.mx)) + '" width="' + (W - pl - pr) + '" height="' + f1(Y(o.mn) - Y(o.mx)) + '" style="fill:var(--ok-bg);stroke:var(--ok);stroke-dasharray:6 5;opacity:.9"/>';
    [o.mn, o.mx].forEach((v) => { if (v != null && (o.mn == null || o.mx == null)) s += '<line x1="' + pl + '" x2="' + (W - pr) + '" y1="' + f1(Y(v)) + '" y2="' + f1(Y(v)) + '" style="stroke:var(--ok);stroke-width:2;stroke-dasharray:6 5"/>'; });
    // marcas de tiempo
    const span = o.to - o.from, ticks = [];
    if (span > 2 * DAY) {
      const d = new Date(o.from); d.setHours(0, 0, 0, 0);
      for (let t = d.getTime() + DAY; t < o.to; t += DAY) ticks.push([t, new Date(t).toLocaleDateString("es-CO", { weekday: "short", day: "numeric" })]);
    } else {
      const d = new Date(o.from); d.setMinutes(0, 0, 0);
      const every = span > 12 * HOUR ? 3 : span > 6 * HOUR ? 2 : 1;
      for (let t = d.getTime() + HOUR; t < o.to; t += HOUR) if (new Date(t).getHours() % every === 0) ticks.push([t, new Date(t).toLocaleTimeString("es-CO", { hour: "numeric" })]);
    }
    ticks.forEach(([t, lab]) => {
      s += '<line x1="' + f1(X(t)) + '" x2="' + f1(X(t)) + '" y1="' + pt + '" y2="' + (H - pb) + '" style="stroke:var(--line);stroke-width:1;opacity:.6"/>' +
        '<text x="' + f1(X(t)) + '" y="' + (H - pb + 22) + '" text-anchor="middle" style="fill:var(--muted);font-size:14px">' + esc(lab) + "</text>";
    });
    // huecos sin datos (rayados)
    const gaps = [];
    if (o.pts[0].t - o.from > o.gapMs) gaps.push([o.from, o.pts[0].t]);
    for (let i = 1; i < o.pts.length; i++) if (o.pts[i].t - o.pts[i - 1].t > o.gapMs) gaps.push([o.pts[i - 1].t, o.pts[i].t]);
    if (o.to - o.pts[o.pts.length - 1].t > o.gapMs) gaps.push([o.pts[o.pts.length - 1].t, o.to]);
    gaps.forEach(([a, b]) => { s += '<rect x="' + f1(X(a)) + '" y="' + pt + '" width="' + f1(Math.max(1, X(b) - X(a))) + '" height="' + (H - pt - pb) + '" fill="url(#hatch' + o.id + ')"/>'; });
    const path = (pts) => {
      let d = "";
      pts.forEach((p, i) => { d += (i && p.t - pts[i - 1].t <= o.gapMs ? "L" : "M") + f1(X(p.t)) + " " + f1(Y(p.v)); });
      return d;
    };
    if (o.cmp && o.cmp.length) s += '<path d="' + path(o.cmp) + '" style="fill:none;stroke:var(--info);stroke-width:2.5;stroke-dasharray:7 6"/>';
    s += '<path d="' + path(o.pts) + '" style="fill:none;stroke:var(--strong);stroke-width:2.5;stroke-linejoin:round"/>';
    // tramos fuera de tus límites
    let od = "";
    for (let i = 1; i < o.pts.length; i++) {
      const a = o.pts[i - 1], b = o.pts[i];
      if (b.t - a.t > o.gapMs) continue;
      if (outOf(a.v, o.mn, o.mx) || outOf(b.v, o.mn, o.mx)) od += "M" + f1(X(a.t)) + " " + f1(Y(a.v)) + "L" + f1(X(b.t)) + " " + f1(Y(b.v));
    }
    if (od) s += '<path d="' + od + '" style="fill:none;stroke:var(--crit);stroke-width:6;stroke-linecap:round"/>';
    // máximo y mínimo
    let pMax = o.pts[0], pMin = o.pts[0];
    o.pts.forEach((p) => { if (p.v > pMax.v) pMax = p; if (p.v < pMin.v) pMin = p; });
    const mark = (p, word, up) => {
      const x = X(p.t), y = Y(p.v), anchor = x > W - 120 ? "end" : x < pl + 60 ? "start" : "middle";
      return '<circle cx="' + f1(x) + '" cy="' + f1(y) + '" r="5" style="fill:var(--surface);stroke:var(--strong);stroke-width:2.5"/>' +
        '<text x="' + f1(x) + '" y="' + f1(up ? y - 11 : y + 21) + '" text-anchor="' + anchor + '" style="fill:var(--strong);font-size:14px;font-weight:700">' + esc(word + " " + fmt(p.v, o.dec)) + "</text>";
    };
    if (pMax.v !== pMin.v) s += mark(pMax, "máx", true) + mark(pMin, "mín", false);
    // ahora
    const now = Date.now();
    if (!o.noNow && now >= o.from && now <= o.to + 1000) {
      const x = X(Math.min(now, o.to));
      s += '<line x1="' + f1(x) + '" x2="' + f1(x) + '" y1="' + (pt - 6) + '" y2="' + (H - pb) + '" style="stroke:var(--brand);stroke-width:2;stroke-dasharray:3 4"/>' +
        '<text x="' + f1(x - 4) + '" y="' + (pt - 8) + '" text-anchor="end" style="fill:var(--brand);font-size:13px;font-weight:700">ahora</text>';
    }
    return '<svg class="boxchart" viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="' + esc(o.label) + '">' + s + "</svg>";
  }

  async function renderCaja() {
    const host = $('section[data-view="caja"]');
    const C = App.caja, S = App.settings, now = Date.now();
    let s = sensorById(C.sensor);
    if (!s) { s = App.sensors[0]; C.sensor = s.id; }
    const other = App.sensors.find((x) => x.id !== s.id && x.enabled);
    const b = cajaBounds();
    const all = await App.store.readingsRange(b.from - HOUR, b.to);
    all.sort((x, y) => x.ts - y.ts);
    const mine = all.filter((r) => r.sensorId === s.id && r.ts >= b.from);
    const ck = L.controlKey(s), ok = ck === "tempOut" ? "OUT" : "IN";
    const dT = L.describe(mine.map((r) => r[ck])), dH = L.describe(mine.map((r) => r.humidity));
    const at = (v) => { const r = mine.find((x) => x[ck] === v); return r ? (C.period === "7d" ? fmtWhen(r.ts) : "a las " + fmtHour(r.ts)) : ""; };
    const o = L.minutesOutOfRange(mine, s, now, S), outT = o.tempHigh + o.tempLow, outH = o.humHigh + o.humLow;
    const hasLim = s.tempMin != null || s.tempMax != null || s.humMin != null || s.humMax != null;
    const bx = thermalBoxFor(s.id);
    const last = App.latest[s.id] || (await App.store.lastReading(s.id));
    const st = L.currentStatus(s, last, now, S);
    const t = shownValue(last, ck), h = shownValue(last, "humidity");
    const maxPts = 700, bucket = (b.to - b.from) / maxPts;
    const gapMs = Math.max(3 * S.intervalSec * 1000, 2.5 * bucket, 5 * 60000);
    const pts = L.series(mine, s.id, ck, b.from, b.to, maxPts).map((p) => ({ t: p.t, v: p.v }));
    const cmp = C.compare && other ? L.series(all, other.id, L.controlKey(other), b.from, b.to, maxPts).map((p) => ({ t: p.t, v: p.v })) : null;
    const hum = L.series(mine, s.id, "humidity", b.from, b.to, maxPts).map((p) => ({ t: p.t, v: p.v }));
    const periodTxt = { today: "hoy", "24h": "en las últimas 24 h", "7d": "en los últimos 7 días" }[C.period];
    const lim = (mn, mx, dec, unit) => (mn == null && mx == null ? "no configurado" : (mn != null ? fmt(mn, dec) : "–") + " a " + (mx != null ? fmt(mx, dec) : "–") + " " + unit);

    host.innerHTML =
      '<div class="page-head"><h1>' + esc(s.name) + "</h1>" +
        '<div class="row-actions">' +
          '<div class="segbtn" role="group" aria-label="Caja">' + App.sensors.map((x) => '<button type="button" data-csensor="' + x.id + '" aria-pressed="' + (x.id === s.id) + '">' + esc(x.name) + "</button>").join("") + "</div>" +
          '<div class="segbtn" role="group" aria-label="Periodo">' + [["today", "Hoy"], ["24h", "24 h"], ["7d", "7 días"]].map((p) => '<button type="button" data-cperiod="' + p[0] + '" aria-pressed="' + (C.period === p[0]) + '">' + p[1] + "</button>").join("") + "</div>" +
        "</div></div>" +
      '<div class="kpis">' +
        '<div class="kpi' + (outT ? " crit" : "") + '"><span>Fuera de límites</span><span class="v">' + (hasLim ? esc(fmtDur(outT * 60000)) : "–") + '</span><span class="s">' + (hasLim ? "temperatura " + periodTxt + (outH ? " · humedad " + esc(fmtDur(outH * 60000)) : "") : "sin límites configurados") + "</span></div>" +
        '<div class="kpi"><span>Máxima</span><span class="v">' + (dT.n ? fmt(dT.max) + " °C" : "–") + '</span><span class="s">' + esc(dT.n ? at(dT.max) : "sin datos") + "</span></div>" +
        '<div class="kpi"><span>Mínima</span><span class="v">' + (dT.n ? fmt(dT.min) + " °C" : "–") + '</span><span class="s">' + esc(dT.n ? at(dT.min) : "sin datos") + "</span></div>" +
        '<div class="kpi"><span>Promedio</span><span class="v">' + (dT.n ? fmt(dT.mean) + " °C" : "–") + '</span><span class="s">' + (dH.n ? "humedad " + fmt(dH.mean, 0) + " %" : "sin datos de humedad") + "</span></div>" +
        '<div class="kpi"><span>Lámpara encendida</span><span class="v">' + (bx && C.period === "today" ? esc(fmtDur((bx.onMinutesToday || 0) * 60000)) : "–") + '</span><span class="s">' + (bx ? (C.period === "today" ? "hoy" : "solo se cuenta el día de hoy") : "sin control de lámparas") + "</span></div>" +
      "</div>" +
      '<div class="caja-grid"><div class="caja-main col">' +
        '<div class="panel"><header><h2>Temperatura de la caja (' + ok + ")</h2><div class=\"spacer\"></div>" +
          (other ? '<label class="f inline"><input type="checkbox" id="cajaCmp"' + (C.compare ? " checked" : "") + "> <span>Comparar con " + esc(other.name) + "</span></label>" : "") + "</header>" +
          '<div class="panel-body col">' +
            '<div class="legend"><span><i class="lg-line"></i>' + esc(s.name) + "</span>" + (cmp ? '<span><i class="lg-dash"></i>' + esc(other.name) + "</span>" : "") + (s.tempMin != null && s.tempMax != null ? '<span><i class="lg-zone"></i>Tus límites</span><span><i class="lg-out"></i>Fuera de límites</span>' : "") + '<span><i class="lg-gap"></i>Sin datos</span></div>' +
            boxChartSvg({ id: "t", pts, cmp, from: b.from, to: b.to, mn: s.tempMin, mx: s.tempMax, unit: "°C", dec: 1, gapMs, minSpan: 2, label: "Temperatura de " + s.name + " " + periodTxt }) +
          "</div></div>" +
        '<div class="panel"><header><h2>Humedad</h2></header><div class="panel-body">' +
          boxChartSvg({ id: "h", pts: hum, cmp: null, from: b.from, to: b.to, mn: s.humMin, mx: s.humMax, unit: "%", dec: 0, gapMs, minSpan: 10, h: 220, label: "Humedad de " + s.name + " " + periodTxt }) +
        "</div></div>" +
        '<p class="muted-text">Solo se grafican lecturas confiables. Para otros periodos y la tabla completa: <a href="#graficas" data-go="graficas">gráficas por periodo</a> · <a href="#historico" data-go="historico">historial</a>.</p>' +
      "</div>" +
      '<aside class="caja-side">' +
        '<div class="panel"><header><h2>Ahora</h2><div class="spacer"></div>' + statusChip(st.code) + '</header><div class="panel-body quad">' +
          '<div class="kv"><span>Temperatura (' + ok + ")</span>" + (t.v != null ? '<span class="v' + (outOf(t.v, s.tempMin, s.tempMax) ? " crit" : "") + '">' + fmt(t.v) + " °C</span>" : '<span class="v">– –</span>') + "</div>" +
          '<div class="kv"><span>Humedad</span>' + (h.v != null ? '<span class="v' + (outOf(h.v, s.humMin, s.humMax) ? " crit" : "") + '">' + fmt(h.v, 0) + " %</span>" : '<span class="v">– –</span>') + "</div>" +
          '<span class="muted-text" style="grid-column:1/-1">' + (last ? "Última lectura " + esc(fmtAgo(last.ts)) : "Aún no hay lecturas") + "</span>" +
        "</div></div>" +
        '<div class="panel"><header><h2>Tus límites</h2></header><div class="panel-body col">' +
          '<div class="kv"><span>Temperatura</span><span class="v sm">' + esc(lim(s.tempMin, s.tempMax, 1, "°C")) + "</span></div>" +
          '<div class="kv"><span>Humedad</span><span class="v sm">' + esc(lim(s.humMin, s.humMax, 0, "%")) + "</span></div>" +
          '<p class="muted-text">Los pones tú según tu protocolo; la app no propone rangos.</p>' +
          '<a class="btn" href="#sensores" data-go="sensores">Cambiar límites</a>' +
        "</div></div>" +
        '<div class="panel"><header><h2>Lámpara</h2></header><div class="panel-body col">' +
          (bx
            ? lampLine(bx) + '<div class="segbtn full" role="group" aria-label="Modo de la lámpara">' + [["AUTO", "Automático"], ["MANUAL_ON", "Encender"], ["MANUAL_OFF", "Apagar"]].map((m) => '<button type="button" data-box="' + esc(bx.id) + '" data-mode="' + m[0] + '" aria-pressed="' + (bx.mode === m[0]) + '">' + m[1] + "</button>").join("") + "</div>" +
              '<p class="muted-text">En «Automático» la lámpara se enciende y apaga sola según tu perfil. En manual no se apaga por temperatura (sí por seguridad).</p>'
            : '<p class="muted-text">Esta caja no tiene control de lámpara conectado.</p><a class="btn" href="#termico" data-go="termico">Configurar lámparas</a>') +
        "</div></div>" +
        '<button class="btn" type="button" id="cajaXlsx">Descargar Excel de este periodo</button>' +
      "</aside></div>";

    $$("[data-csensor]", host).forEach((x) => x.addEventListener("click", () => { C.sensor = x.dataset.csensor; renderCaja(); }));
    $$("[data-cperiod]", host).forEach((x) => x.addEventListener("click", () => { C.period = x.dataset.cperiod; renderCaja(); }));
    const cc = $("#cajaCmp");
    if (cc) cc.addEventListener("change", () => { C.compare = cc.checked; renderCaja(); });
    $("#cajaXlsx").addEventListener("click", () => exportExcel(b.from, b.to));
    if (window.MonThermalUI) window.MonThermalUI.bindModeButtons(host);
    bindGo(host);
  }

  // ─────────────────────────── ALERTAS (servicio local) ───────────────────────────

  /** Configuración de alertas: vive en el servicio local (manda correos/Telegram aunque la app esté cerrada). */
  async function renderAlertsPanel() {
    const host = $("#alertsPanel .panel-body");
    if (!host) return;
    const api = window.MonThermalUI && window.MonThermalUI.api;
    let a = null, err = "";
    try { a = api ? await api("GET", "/api/alerts") : null; } catch (e) { err = e.message; }
    if (!a || !a.alerts) {
      host.innerHTML = '<div class="banner warn">El servicio local (puerto 4479) no responde' + (err ? " (" + esc(err) + ")" : "") + ". Las alertas por correo y Telegram, el aviso con sonido en el computador y el vigilante que reabre la app necesitan ese servicio: se instala con el paquete y requiere Node.js. La app igual avisa con sonido mientras esté abierta.</div>";
      return;
    }
    const al = a.alerts, em = al.email, tg = al.telegram, w = al.watchdog, wk = al.weekly;
    let wi = null;
    try { wi = wk ? await api("GET", "/api/weekly") : null; } catch (e) { /* servicio de una versión anterior */ }
    const when = (t) => new Date(t).toLocaleDateString("es-CO", { weekday: "long", day: "numeric", month: "long" }) + ", " + fmtHour(t);
    const chk = (id, on, txt) => '<label class="f inline"><input type="checkbox" id="' + id + '"' + (on ? " checked" : "") + "> <span>" + txt + "</span></label>";
    host.innerHTML =
      '<p class="hint">Se avisa cuando: la temperatura sale de <b>tus límites</b> (Ajustes → Sensores y límites), un sensor pasa varias horas sin lecturas confiables, la cámara falla o el monitoreo se detiene. Cada aviso se repite como máximo una vez por hora.</p>' +
      '<h3 class="sub-h">En este computador</h3>' +
      chk("alDesk", al.desktop, "Sonido y aviso de Windows") +
      chk("alWd", w.enabled, "Vigilante: si la app deja de leer (margen " + esc(String(w.graceMin)) + " min) avisa") + chk("alRel", w.relaunch, "…y la vuelve a abrir sola") +
      '<div class="grid-form"><label class="f"><span>Avisar si un sensor lleva sin lectura confiable (horas)</span><input id="alHours" type="number" min="1" max="48" value="' + esc(String(al.noReliableHours)) + '"></label></div>' +
      '<h3 class="sub-h">Correo</h3>' + chk("alEm", em.enabled, "Enviar alertas por correo") +
      '<div class="grid-form">' +
        '<label class="f"><span>Enviar a</span><input id="alTo" type="email" multiple value="' + esc(em.to) + '"></label>' +
        '<label class="f"><span>Cuenta Gmail que envía</span><input id="alUser" type="email" placeholder="cuenta@gmail.com" value="' + esc(em.user || (em.hasPass ? "" : "insectableproject@gmail.com")) + '"></label>' +
        '<label class="f"><span>Contraseña de aplicación de esa cuenta</span><input id="alPass" type="password" autocomplete="new-password" placeholder="' + (em.hasPass ? "•••• guardada (deja vacío para conservarla)" : "16 letras, la crea Google") + '"></label>' +
      "</div>" +
      '<p class="hint">Gmail no deja usar la contraseña normal: en la cuenta que envía, activa la verificación en 2 pasos y crea una <b>contraseña de aplicación</b> (myaccount.google.com → Seguridad → Contraseñas de aplicaciones). Se guarda solo en este computador.</p>' +
      '<h3 class="sub-h">Informe semanal</h3>' +
      (wk ? chk("wkOn", wk.enabled, "Enviar cada semana el informe con análisis, gráficas y Excel") +
        chk("wkMail", wk.email, "Por correo a <b>" + esc(em.to) + "</b>") + chk("wkTg", wk.telegram, "Por Telegram, al bot <b>" + esc(tg.bot || "Bioteva_bot") + "</b>: imagen resumen, PDF y Excel") +
        '<div class="grid-form"><label class="f"><span>Día</span><select id="wkDay">' + ["Domingo", "Lunes", "Martes", "Miércoles", "Jueves", "Viernes", "Sábado"].map((d, i) => '<option value="' + i + '"' + (i === wk.day ? " selected" : "") + ">" + d + "</option>").join("") + "</select></label>" +
        '<label class="f"><span>Hora</span><select id="wkHour">' + Array.from({ length: 24 }, (_, i) => '<option value="' + i + '"' + (i === wk.hour ? " selected" : "") + ">" + pad2(i) + ":00</option>").join("") + "</select></label></div>" +
        '<p class="hint" id="wkInfo">' + (!wi ? "" : !wi.ready ? "<b>Falta un paso:</b> escribe la contraseña de aplicación de Gmail (arriba) o el token y el chat de Telegram (abajo), y toca «Guardar»." : !wi.enabled ? "Desactivado." : "Próximo informe: <b>" + esc(when(wi.due.next)) + "</b> por " + (wi.channels || []).map((c) => (c === "email" ? "correo" : "Telegram")).join(" y ") + (wi.sent ? "" : ". El de la semana pasada sale en los próximos 30 minutos, si hay lecturas.")) + (wi && wi.lastSent ? " · Último enviado: " + esc(when(wi.lastSent.ts)) : "") + "</p>" +
        '<p class="hint">Sale aunque las alertas por correo o Telegram estén apagadas. Si el computador está apagado o sin internet a esa hora, sale cuando vuelva. La app debe estar abierta.</p>' +
        '<div class="row-actions"><button class="btn" type="button" id="wkSend">Enviar ahora (últimos 7 días)</button><button class="btn" type="button" id="wkView">Ver el informe sin enviarlo</button></div><span class="msg" id="wkMsg" role="status"></span>'
        : '<div class="banner warn">El programa instalado en este computador es de una versión anterior. Instala el paquete v31 o posterior para recibir el informe semanal; tus lecturas no se borran.</div>') +
      '<h3 class="sub-h">Telegram</h3>' + chk("alTg", tg.enabled, "Enviar alertas por Telegram al bot <b>" + esc(tg.bot || "Bioteva_bot") + "</b>") +
      chk("alListen", tg.listen, "Responder en Telegram a «estado», «resumen» y «pendientes». <b>Déjalo apagado si otro agente ya usa este bot</b>: se quitarían los mensajes") +
      '<div class="grid-form">' +
        '<label class="f"><span>Token del bot (de @BotFather)</span><input id="alTok" type="password" autocomplete="off" placeholder="' + (tg.hasToken ? "•••• guardado (deja vacío para conservarlo)" : "123456789:AA…") + '"></label>' +
        '<label class="f"><span>Chat (número)</span><input id="alChat" inputmode="numeric" value="' + esc(String(tg.chatId || "")) + '" placeholder="se busca solo"></label>' +
      "</div>" +
      '<p class="hint">1) En Telegram abre @BotFather → /mybots → ' + esc(tg.bot || "Bioteva_bot") + " → API Token y pégalo aquí. 2) Escribe el número del chat. Si el bot ya lo usa el asistente de BioTeva, el token y el chat son los mismos (NOTIFY_TELEGRAM_TOKEN y NOTIFY_TELEGRAM_CHAT_IDS de su archivo de claves). Si es un bot nuevo, escríbele un mensaje y toca «Buscar chat».</p>" +
      '<p class="hint">Además de las alertas, por Telegram/correo llega <b>cada día un resumen</b> (cifras por caja y hallazgos) y, cada 6 h, <b>lo que requiere tu atención</b>. Para esto, activa la casilla de alertas del canal.</p>' +
      '<div class="row-actions"><button class="btn primary" type="button" id="alSave">Guardar</button><button class="btn" type="button" id="alSum">Enviar resumen de hoy</button><button class="btn" type="button" id="alFind">Buscar chat</button><button class="btn" type="button" id="alTestTg">Probar Telegram</button><button class="btn" type="button" id="alTest">Probar correo y aviso</button></div>' +
      '<span class="msg" id="alMsg" role="status"></span>' +
      (a.log && a.log.length ? '<h3 class="sub-h">Últimas alertas</h3><ul class="plain">' + a.log.slice().reverse().slice(0, 8).map((x) => "<li>" + esc(fmtWhen(x.ts)) + " · <b>" + esc(x.title) + "</b>" + (x.email ? " · correo " + esc(x.email) : "") + (x.telegram ? " · Telegram " + esc(x.telegram) : "") + "</li>").join("") + "</ul>" : "") +
      (a.incident ? '<div class="banner crit">El vigilante detectó que el monitoreo se detuvo desde ' + esc(fmtWhen(a.incident.since)) + ".</div>" : "");
    const msg = (t, cls) => { const m = $("#alMsg"); m.textContent = t; m.className = "msg " + (cls || ""); };
    const save = async () => {
      const body = { desktop: $("#alDesk").checked, noReliableHours: Number($("#alHours").value), watchdog: { enabled: $("#alWd").checked, relaunch: $("#alRel").checked },
        email: { enabled: $("#alEm").checked, to: $("#alTo").value.trim(), user: $("#alUser").value.trim(), from: $("#alUser").value.trim() }, telegram: { enabled: $("#alTg").checked, chatId: $("#alChat").value.trim() } };
      body.telegram.listen = $("#alListen").checked;
      if (wk) body.weekly = { enabled: $("#wkOn").checked, email: $("#wkMail").checked, telegram: $("#wkTg").checked, day: Number($("#wkDay").value), hour: Number($("#wkHour").value) };
      if ($("#alPass").value.trim()) body.email.pass = $("#alPass").value.trim();
      if ($("#alTok").value.trim()) body.telegram.token = $("#alTok").value.trim();
      await api("PUT", "/api/alerts", body);
    };
    $("#alSave").addEventListener("click", async () => { try { await save(); msg("Guardado.", "good"); setTimeout(renderAlertsPanel, 800); setTimeout(() => installReport().then(() => weeklyCheck()), 5000); } catch (e) { msg(e.message, "crit"); } });
    if (wk) {
      const wm = (t, cls) => { const m = $("#wkMsg"); if (m) { m.textContent = t; m.className = "msg " + (cls || ""); } };
      const work = async (btn, fn) => { btn.disabled = true; wm("Preparando el informe…"); try { await fn(); } catch (e) { wm(e.message, "crit"); } finally { btn.disabled = false; } };
      $("#wkSend").addEventListener("click", (ev) => work(ev.currentTarget, async () => { await save(); const r = await buildWeekly(...last7()); wm("Enviando…"); const s = await api("POST", "/api/weekly", r.mail); if (s.ok) await saveWeekly(r); const ch = (s.sent || []).map((c) => (c === "email" ? "correo (" + s.to + "; mira también en spam)" : "Telegram")).join(" y "); wm((ch ? "Informe enviado por " + ch + ". " : "") + (s.error || ""), s.ok ? "good" : "crit"); }));
      $("#wkView").addEventListener("click", (ev) => work(ev.currentTarget, async () => { const r = await buildWeekly(...last7()); download(new Blob([r.full], { type: "text/html" }), r.name + ".html"); wm("Informe descargado: ábrelo desde Descargas.", "good"); }));
    }
    $("#alFind").addEventListener("click", async () => {
      try { await save(); const r = await api("POST", "/api/telegram/find-chat", {}); if (!r.ok) return msg(r.error, "crit");
        if (!r.chats.length) return msg("Aún no hay mensajes: escríbele al bot desde Telegram y vuelve a tocar «Buscar chat».", "warn");
        if (r.chats.length === 1) { $("#alChat").value = r.chats[0].id; await save(); return msg("Chat encontrado: " + r.chats[0].name + ". Toca «Probar Telegram».", "good"); }
        msg("Varios chats: " + r.chats.map((c) => c.name + " = " + c.id).join(" · ") + ". Escribe el número que quieres y Guarda.", "warn");
      } catch (e) { msg(e.message, "crit"); }
    });
    $("#alSum").addEventListener("click", async () => { try { await save(); const r = await sendSummary("daily", null, await dailySummaryText(L.dayKey(Date.now()))); msg(r ? "Resumen enviado (Telegram: " + (r.telegram || "no configurado") + " · correo: " + (r.email || "no configurado") + ")." : "El servicio local no responde.", r ? "good" : "crit"); } catch (e) { msg(e.message, "crit"); } });
    $("#alTestTg").addEventListener("click", async () => { try { await save(); const r = await api("POST", "/api/alerts/test", { channel: "telegram" }); msg(r.ok ? "Mensaje de prueba enviado por @" + (r.bot || "el bot") + "." : r.error, r.ok ? "good" : "crit"); } catch (e) { msg(e.message, "crit"); } });
    $("#alTest").addEventListener("click", async () => { try { await save(); const r = await api("POST", "/api/alerts/test", {}); msg(r.ok ? "Correo de prueba enviado a " + $("#alTo").value + " (y aviso en el computador)." : r.error, r.ok ? "good" : "crit"); } catch (e) { msg(e.message, "crit"); } });
  }

  // ─────────────────────────── APRENDIZAJE (panel) ───────────────────────────

  function renderLearnPanel() {
    const host = $("#learnPanel .panel-body");
    if (!host) return;
    const all = App.learn.samples;
    const rows = App.sensors.map((s) => {
      const mine = all.filter((x) => x.s === s.id), typed = mine.filter((x) => x.w >= 3).length;
      const acc = mine.length >= 20 ? Seg.learnAccuracy(mine, 400) : null;
      const per = "0123456789".split("").map((c) => c + ": " + mine.filter((x) => x.ch === c).length).join(" · ");
      return "<tr><td>" + esc(s.name) + "</td><td>" + mine.length + "</td><td>" + typed + "</td><td>" + (acc ? acc.rule + " %" : "–") + "</td><td>" + (acc ? "<b>" + acc.learned + " %</b>" : "faltan muestras") + '</td><td class="muted-text">' + esc(per) + "</td></tr>";
    }).join("");
    host.innerHTML =
      '<p class="hint">La app guarda en este computador una <b>base de datos de dígitos etiquetados</b> y la usa cuando la regla fija duda. Aprende sola de las lecturas confiables, pero lo que más le enseña es que <b>escribas los valores reales</b> en Calibrar → «Compara» (cada vez que veas una lectura dudosa: 3 o 4 veces al día los primeros días, a distintas horas y con distinta luz).</p>' +
      '<div class="table-scroll"><table><thead><tr><th>Sensor</th><th>Muestras</th><th>Escritas por ti</th><th>Acierto solo con la regla</th><th>Acierto con aprendizaje</th><th>Muestras por dígito</th></tr></thead><tbody>' + rows + "</tbody></table></div>" +
      '<p class="hint"><b>Red de cifras:</b> ' + (Seg.digitNet() ? "activa. Es una segunda opinión: si no coincide con la regla y no está muy segura, la lectura queda como dudosa en vez de guardarse mal." : "no cargada (se lee solo con la regla).") + " Recortes reales guardados para mejorarla: <b>" + all.filter((x) => x.g).length + '</b> (van en «Paquete de diagnóstico»).</p>' +
      '<p class="hint">El acierto se estima dejando cada muestra fuera y adivinándola con las demás (solo cuenta cuando hay al menos 20 muestras de ese sensor).</p>' +
      '<div class="row-actions"><button class="btn primary" type="button" id="lnCal">Enseñar ahora (Calibrar → Compara)</button><button class="btn" type="button" id="lnExp">Exportar base (JSON)</button><label class="btn">Importar base<input type="file" id="lnImp" accept="application/json,.json" hidden></label><button class="btn ghost" type="button" id="lnDel">Borrar lo aprendido</button></div>';
    $("#lnCal").addEventListener("click", () => showView("calibracion"));
    $("#lnExp").addEventListener("click", () => download(new Blob([JSON.stringify({ app: "bioteva-monitor", kind: "digitLearn", v: 1, exportedAt: Date.now(), samples: App.learn.samples })], { type: "application/json" }), "bioteva-aprendizaje-digitos_" + stamp() + ".json"));
    $("#lnImp").addEventListener("change", async (e) => {
      const f = e.target.files && e.target.files[0];
      if (!f) return;
      try {
        const d = JSON.parse(await f.text());
        if (!d || d.kind !== "digitLearn" || !Array.isArray(d.samples)) throw new Error("no es una base de aprendizaje de BioTeva Monitor");
        const ok = d.samples.filter((x) => x && typeof x.s === "string" && typeof x.ch === "string" && Array.isArray(x.x) && x.x.length >= 7 && x.x.every((v) => typeof v === "number"));
        App.learn.samples = App.learn.samples.concat(ok).slice(-LEARN_MAX);
        saveLearnSoon();
        toast("Se importaron " + ok.length + " muestras.");
        renderLearnPanel();
      } catch (err) { toast("No se pudo importar: " + err.message, "warn"); }
    });
    $("#lnDel").addEventListener("click", () => {
      if (!confirm("¿Borrar todas las muestras aprendidas? La lectura vuelve a usar solo la regla fija.")) return;
      App.learn.samples = []; saveLearnSoon(); renderLearnPanel();
    });
  }

  // ─────────────────────────── ENERGÍA (estimado) ───────────────────────────

  const ENERGY_DEFAULTS = { pcW: 12, screenW: 18, screenH: 1, camW: 1.5, camSec: 10, lampW: 3, lampSec: 15, lampAlwaysNight: false, tariff: "" };
  /** Consumo estimado del monitoreo con el horario actual. Valores típicos editables: mídelos con un medidor de enchufe. */
  async function renderEnergyPanel() {
    const host = $("#energyPanel .panel-body");
    if (!host) return;
    const E = Object.assign({}, ENERGY_DEFAULTS, (await App.store.getKV("energy")) || {}), S = App.settings;
    const night = (() => { let n = 0; for (let m = 0; m < 1440; m += 10) if (L.inWindowHM(S.nightFrom, S.nightTo, new Date(2026, 0, 1, 0, m).getTime())) n += 10; return S.nightIntervalSec ? n / 60 : 0; })();
    const dayH = 24 - night, nInt = S.nightIntervalSec || S.intervalSec;
    const readsDay = (dayH * 3600) / S.intervalSec, readsNight = (night * 3600) / nInt, reads = readsDay + readsNight;
    const camAlways = !(S.energySaver && Math.min(S.intervalSec, nInt) >= 300);
    const camH = camAlways ? 24 : (reads * E.camSec) / 3600;
    const lampH = E.lampAlwaysNight ? night : (readsNight * E.lampSec) / 3600;
    const items = [
      ["Computador encendido con la pantalla apagada", E.pcW, 24],
      ["Pantalla encendida (cuando la usas)", E.screenW, E.screenH],
      ["Cámara USB", E.camW, camH],
      ["Lámpara para leer de noche", E.lampW, lampH],
      ["Termohigrómetros HTC-2 (pila AAA)", 0.0005, 24],
    ];
    const wh = items.map((x) => x[1] * x[2]), tot = wh.reduce((t, v) => t + v, 0);
    const num = (id, v, step, lbl) => '<label class="f"><span>' + lbl + '</span><input type="number" step="' + step + '" min="0" data-e="' + id + '" value="' + esc(String(v)) + '"></label>';
    host.innerHTML =
      '<p class="hint">Con el horario actual: <b>' + Math.round(reads) + " lecturas al día</b> (" + Math.round(readsDay) + " de día cada " + esc(intervalLabel(S.intervalSec)) + ", " + Math.round(readsNight) + " de noche cada " + esc(intervalLabel(nInt)) + "). " + (camAlways ? "La cámara queda encendida todo el día (activa «Ahorro de energía» con lecturas de 5 min o más)." : "La cámara se enciende solo ~" + E.camSec + " s por lectura.") + "</p>" +
      '<div class="table-scroll"><table><thead><tr><th>Equipo</th><th>Potencia (W)</th><th>Horas al día</th><th>Wh por día</th></tr></thead><tbody>' +
        items.map((x, i) => "<tr><td>" + esc(x[0]) + "</td><td>" + fmt(x[1], x[1] < 0.01 ? 4 : 1) + "</td><td>" + fmt(x[2], 2) + "</td><td>" + fmt(wh[i], 1) + "</td></tr>").join("") +
        "<tr><th>Total</th><th></th><th></th><th>" + fmt(tot, 0) + " Wh = " + fmt(tot / 1000, 2) + " kWh/día · " + fmt((tot * 30) / 1000, 1) + " kWh/mes" + (Number(E.tariff) > 0 ? " · ≈ $" + Math.round((tot * 30 * Number(E.tariff)) / 1000).toLocaleString("es-CO") + "/mes" : "") + "</th></tr>" +
      "</tbody></table></div>" +
      '<p class="hint">Lo que más pesa es el <b>computador encendido</b> todo el día. Para gastar menos sin dejar de vigilar: deja que la pantalla se apague (la app sigue leyendo), usa un portátil (≈ 8–15 W) en vez de un computador de escritorio (≈ 40–80 W), y enciende la lámpara solo cuando no se pueda leer (Control térmico → «Lámpara para leer»). Son <b>estimaciones típicas</b>: cámbialas por lo que mida un medidor de enchufe.</p>' +
      '<div class="grid-form">' + num("pcW", E.pcW, 1, "Computador, pantalla apagada (W)") + num("screenW", E.screenW, 1, "Pantalla (W)") + num("screenH", E.screenH, 0.5, "Horas de pantalla al día") +
        num("camW", E.camW, 0.1, "Cámara USB (W)") + num("camSec", E.camSec, 1, "Segundos de cámara por lectura") + num("lampW", E.lampW, 0.5, "Lámpara (W)") + num("lampSec", E.lampSec, 1, "Segundos de lámpara por lectura") +
        num("tariff", E.tariff, 1, "Tarifa ($ por kWh, opcional)") + "</div>" +
      '<label class="f inline"><input type="checkbox" data-e="lampAlwaysNight"' + (E.lampAlwaysNight ? " checked" : "") + "> <span>La lámpara queda encendida toda la noche (sin control por enchufe)</span></label>";
    $$("[data-e]", host).forEach((el) => el.addEventListener("change", async () => {
      const nE = Object.assign({}, E);
      $$("[data-e]", host).forEach((i) => { nE[i.dataset.e] = i.type === "checkbox" ? i.checked : i.dataset.e === "tariff" ? i.value : Math.max(0, Number(i.value) || 0); });
      await App.store.setKV("energy", nE);
      renderEnergyPanel();
    }));
  }

  // ─────────────────────────── DATOS Y CONEXIONES ───────────────────────────

  async function renderDatos() {
    const host = $('section[data-view="datos"]');
    const [nRead, nSnap] = await Promise.all([App.store.countReadings(), App.store.countSnapshots()]);
    const th = window.MonThermalUI;
    const thOn = !!thermalStatus();
    const lastPc = await App.store.getKV("lastPcBackup");
    const vh = ((await App.store.getKV("versionHistory")) || []).slice(-5).reverse();
    host.innerHTML =
      '<div class="page-head"><h1>Datos y conexiones</h1></div>' +
      '<div class="panel"><header><h2>Tus lecturas están protegidas</h2><div class="spacer"></div><span class="chip ok">Versión ' + APP_VERSION + '</span></header><div class="panel-body">' +
        '<p class="hint">Actualizar la app <b>no borra</b> lecturas ni muestras: viven en este computador (navegador) y además se copian solas, una vez al día y en cada actualización, a la carpeta <b>Documentos › BioTeva-Monitor-Respaldos</b> : un archivo comprimido por día («dia»), tus ajustes y un Excel de los últimos 7 días. Para restaurar, elige juntos el archivo de ajustes y los de los días.</p>' +
        '<div class="conn-row"><div><b>Copia en el computador</b><span class="muted-text">' +
          (lastPc ? "Última: " + esc(fmtWhen(lastPc.ts)) + " · " + esc(String(lastPc.readings)) + " lecturas" + (lastPc.dir ? " · " + esc(lastPc.dir) : "") : "Aún no hay copias en el computador.") +
          (App.backupError ? ' · <span class="crit-text">Último intento falló: ' + esc(App.backupError) + ".</span>" : "") + "</span></div>" +
          '<button class="btn primary" type="button" id="dPcBk">Guardar copia ahora</button></div>' +
        '<div class="conn-row"><div><b>Carpeta de reportes en este computador</b><span class="muted-text" id="dDirTxt">…</span></div><button class="btn" type="button" id="dDir">Elegir carpeta</button></div>' +
        '<div class="conn-row"><div><b>Paquete de diagnóstico</b><span class="muted-text">Todo lo necesario para revisar y corregir la app en otro computador (con Claude Code): cierres y pausas con su causa de Windows, problemas, análisis, lecturas recientes, aprendizaje e imágenes de la pantalla del sensor. Sin contraseñas.</span></div>' +
          '<button class="btn" type="button" id="dDiagCopy">Copiar resumen</button><button class="btn primary" type="button" id="dDiag">Descargar paquete</button></div>' +
        '<div class="conn-row"><div><b>Resumen de problemas</b><span class="muted-text">Errores y fallas de los últimos días agrupados, con cuántas veces pasaron y qué hacer. Para revisar y corregir.</span></div>' +
          '<select id="dProbDays" aria-label="Días"><option value="1">1 día</option><option value="7" selected>7 días</option><option value="30">30 días</option></select><button class="btn" type="button" id="dProb">Descargar resumen</button></div>' +
        '<div class="conn-row"><div><b>Reporte del día (HTML)</b><span class="muted-text">Gráficas, tabla por hora, cifras explicadas y hallazgos. Se guarda solo cada día en la carpeta de respaldos; aquí lo descargas cuando quieras.</span></div>' +
          '<select id="dRepDay" aria-label="Día del reporte"><option value="0">Hoy</option><option value="1">Ayer</option><option value="2">Hace 2 días</option></select><button class="btn" type="button" id="dRep">Descargar reporte</button></div>' +
        (vh.length ? '<div class="conn-row"><div><b>Historial de versiones</b><span class="muted-text">' + vh.map((x) => esc(x.v) + " el " + esc(fmtWhen(x.ts)) + " (" + esc(String(x.readings)) + " lecturas guardadas)").join(" · ") + "</span></div></div>" : "") +
      "</div></div>" +
      '<div class="panel" id="lidPanel"><header><h2>Cerrar la tapa y seguir leyendo</h2></header><div class="panel-body col"><p class="muted-text">Consultando el computador…</p></div></div>' +
      '<div class="panel" id="alertsPanel"><header><h2>Alertas: correo, Telegram y aviso si se detiene</h2></header><div class="panel-body col"><p class="muted-text">Consultando el servicio local…</p></div></div>' +
      '<div class="panel" id="learnPanel"><header><h2>Aprendizaje de lectura de dígitos</h2></header><div class="panel-body col"></div></div>' +
      '<div class="panel" id="energyPanel"><header><h2>Consumo de energía (estimado)</h2></header><div class="panel-body col"></div></div>' +
      '<div class="panel"><header><h2>Llevar tus datos a otros sistemas</h2></header><div class="panel-body">' +
        '<div class="conn-row"><div><b>Excel</b><span class="muted-text">Lecturas, alertas y resumen por día, listo para abrir en Excel.</span></div>' +
          '<select id="dXlsxDays" aria-label="Periodo del Excel"><option value="1">Hoy</option><option value="7">7 días</option><option value="30" selected>30 días</option></select>' +
          '<button class="btn primary" type="button" id="dXlsx">Descargar Excel</button></div>' +
        '<div class="conn-row"><div><b>Resumen para el panel de seguimiento</b><span class="muted-text">Últimas 24 h: valores, promedios por hora y alertas (sin imágenes). Súbelo en el panel → <b>Monitoreo</b>. Nada se envía solo: tú decides cuándo.</span></div>' +
          '<button class="btn" type="button" id="dSumCopy">Copiar</button><button class="btn primary" type="button" id="dSumDl">Descargar</button></div>' +
        '<div class="conn-row"><div><b>Copia de respaldo</b><span class="muted-text">' + nRead + " lecturas · " + nSnap + " imágenes guardadas en este navegador. Úsala para pasar los datos a otro computador.</span></div>" +
          '<button class="btn" type="button" id="dBkExport">Crear copia</button><label class="btn">Restaurar<input type="file" id="dBkImport" accept="application/json,.json,.gz" multiple hidden></label></div>' +
        '<div class="conn-row"><div><b>Control de lámparas</b><span class="muted-text">' + (thOn ? "Conectado en este computador." : th && th.online === false ? "No conectado: el servicio local de las lámparas no responde." : "Comprobando…") + "</span></div>" +
          '<span class="chip ' + (thOn ? "ok" : "off") + '">' + ico(thOn ? "ok" : "off", 16) + (thOn ? "Conectado" : "Sin conexión") + '</span><a class="btn ghost" href="#termico" data-go="termico">Abrir lámparas</a></div>' +
      "</div></div>" +
      '<div class="panel"><header><h2>Formato de los números</h2></header><div class="panel-body">' +
        '<div class="conn-row"><div><b>Separador decimal</b><span class="muted-text">Cómo se muestran los decimales en la app (p. ej. 28,3 °C o 28.3 °C).</span></div>' +
          '<div class="segbtn" role="group" aria-label="Separador decimal">' + [[",", "Coma (28,3)"], [".", "Punto (28.3)"]].map((d) => '<button type="button" data-dec="' + d[0] + '" aria-pressed="' + (App.ui.decimal === d[0]) + '">' + d[1] + "</button>").join("") + "</div></div>" +
      "</div></div>";

    renderLidPanel();
    $("#dXlsx").addEventListener("click", () => { const d = Number($("#dXlsxDays").value); const now = Date.now(); exportExcel(d === 1 ? L.dayBounds(L.dayKey(now)).from : now - d * DAY, now); });
    const summary = async () => {
      const now = Date.now();
      const [rs, es] = await Promise.all([App.store.readingsRange(now - 2 * DAY, now), App.store.eventsRange(now - 7 * DAY, now)]);
      return L.buildSummary(rs, es, App.sensors, App.settings, now);
    };
    $("#dSumDl").addEventListener("click", async () => {
      download(new Blob([JSON.stringify(await summary(), null, 1)], { type: "application/json" }), "bioteva-resumen_" + stamp() + ".json");
      toast("Resumen descargado: súbelo en el panel → Monitoreo.");
    });
    $("#dSumCopy").addEventListener("click", async () => {
      try { await navigator.clipboard.writeText(JSON.stringify(await summary())); toast("Resumen copiado. Pégalo en el panel → Monitoreo."); }
      catch (e) { toast("No se pudo copiar; usa «Descargar».", "warn"); }
    });
    $("#dRep").addEventListener("click", async () => {
      const k = L.dayKey(Date.now() - Number($("#dRepDay").value) * DAY);
      download(new Blob([await buildDayReportHtml(k)], { type: "text/html" }), "bioteva-reporte_" + k + ".html");
    });
    renderAlertsPanel();
    renderEnergyPanel();
    renderLearnPanel();
    getSaveDir().then((d) => { const t = $("#dDirTxt"); if (t) t.textContent = d.handle ? "«" + d.handle.name + "»" + (d.perm === "granted" ? " · guardando cada día" : " · falta confirmar el permiso (toca «Elegir carpeta»)") : "Sin elegir: elige dónde guardar el Excel, el reporte y la copia de cada día."; });
    $("#dDir").addEventListener("click", async () => { await chooseSaveDir(); renderDatos(); renderBanners(); });
    $("#dDiag").addEventListener("click", async () => { download(new Blob([JSON.stringify(await buildDiagnostics())], { type: "application/json" }), "bioteva-diagnostico_" + stamp() + ".json"); toast("Paquete descargado: llévalo al computador con Claude Code y pídele que lo analice."); });
    $("#dDiagCopy").addEventListener("click", async () => { try { await navigator.clipboard.writeText(await diagnosticsText(await buildDiagnostics())); toast("Resumen copiado."); } catch (e) { toast("No se pudo copiar.", "warn"); } });
    $("#dProb").addEventListener("click", async () => { const n = Number($("#dProbDays").value); download(new Blob([await buildProblemsHtml(n)], { type: "text/html" }), "bioteva-problemas_" + stamp() + ".html"); });
    $("#dPcBk").addEventListener("click", async (ev) => {
      ev.target.disabled = true;
      try { const i = await saveBackupToPc("manual"); toast("Copia guardada en " + (i.dir || "el computador") + " (" + i.files.length + " archivos)."); }
      catch (e) { App.backupError = e.message; toast("No se pudo guardar en el computador: " + e.message + ". Usa «Crear copia» para descargarla.", "warn"); }
      renderDatos();
    });
    $("#dBkExport").addEventListener("click", async () => {
      try { download(await heavyTask("copia", fullBackupBlob), "bioteva-monitor-respaldo_" + stamp() + ".json.gz"); } catch (e) { toast("No se pudo crear la copia: " + e.message, "crit"); }
    });
    $("#dBkImport").addEventListener("change", async (e) => {
      const f = e.target.files;
      if (!f || !f.length) return;
      try {
        const res = await restoreFiles(f);
        await loadConfig();
        toast("Copia restaurada: " + res.readings + " lecturas, " + res.events + " eventos.");
        renderDatos();
      } catch (err) { toast("No se pudo restaurar: " + err.message, "crit"); }
    });
    $$("[data-dec]", host).forEach((b) => b.addEventListener("click", async () => {
      App.ui.decimal = b.dataset.dec;
      await App.store.setKV("ui", App.ui);
      toast("Listo: los decimales se muestran con " + (App.ui.decimal === "," ? "coma" : "punto") + ".");
      renderDatos();
    }));
    bindGo(host);
  }

  // ─────────────────────────── REPORTES ───────────────────────────

  let reportDate = null;

  async function renderReports() {
    const host = $('section[data-view="reportes"]');
    reportDate = reportDate || toDateInput(Date.now());
    const reports = await App.store.listReports();
    host.innerHTML =
      '<div class="panel"><header><h2>Reportes</h2></header><div class="panel-body col">' +
        '<div class="filters"><label class="f"><span>Fecha</span><input type="date" id="repDate" value="' + esc(reportDate) + '"></label>' +
        '<button class="btn" id="repChanges" type="button">¿Hubo cambios importantes este día?</button>' +
        '<button class="btn primary" id="repGen" type="button">Generar reporte diario</button>' +
        '<button class="btn" id="repXlsx" type="button">⤓ Excel de este día</button></div>' +
        '<div class="row-actions"><button class="btn" id="repPanel" type="button">⤓ Resumen para el panel de seguimiento</button>' +
        '<span class="hint">Últimas 24 h: valores, promedios por hora y alertas (sin imágenes). Súbelo en el panel → <b>Monitoreo</b>.</span></div>' +
        '<div id="repOut"></div>' +
      "</div></div>" +
      '<div class="panel"><header><h2>Reportes guardados</h2></header><div class="panel-body">' +
        (reports.length
          ? '<ul class="plain">' + reports.slice(0, 60).map((r) => '<li><span class="mono">' + esc(r.date) + '</span> · generado ' + esc(L.fmtDateTime(r.generatedAt)) + ' <button class="btn ghost small" data-rep="' + esc(r.id) + '">Abrir</button></li>').join("") + "</ul>"
          : '<p class="muted-text">Aún no hay reportes.</p>') +
      "</div></div>";
    $("#repDate").addEventListener("change", (e) => (reportDate = e.target.value || reportDate));
    $("#repPanel").addEventListener("click", async () => {
      const now = Date.now();
      const [rs, es] = await Promise.all([App.store.readingsRange(now - 2 * DAY, now), App.store.eventsRange(now - 7 * DAY, now)]);
      const doc = L.buildSummary(rs, es, App.sensors, App.settings, now);
      download(new Blob([JSON.stringify(doc, null, 1)], { type: "application/json" }), "bioteva-resumen_" + stamp() + ".json");
      toast("Resumen descargado: súbelo en el panel → Monitoreo.");
    });
    const dayData = async () => {
      const b = L.dayBounds(reportDate);
      const [rs, es] = await Promise.all([App.store.readingsRange(b.from, b.to), App.store.eventsRange(b.from, b.to)]);
      return { b, rs, es };
    };
    $("#repChanges").addEventListener("click", async () => {
      const { b, rs, es } = await dayData();
      $("#repOut").innerHTML = '<div class="answer"></div>';
      $("#repOut .answer").textContent = L.changesReport(rs, es, App.sensors, App.settings, b.from, b.to).text;
    });
    $("#repGen").addEventListener("click", async () => {
      const { rs, es } = await dayData();
      const md = L.dailyReport(reportDate, rs, es, App.sensors, App.settings);
      const rep = { id: L.uid(), date: reportDate, generatedAt: Date.now(), content: md };
      await App.store.addReport(rep);
      showReport(rep);
      renderReportsListOnly();
    });
    $("#repXlsx").addEventListener("click", async () => { const b = L.dayBounds(reportDate); exportExcel(b.from, b.to); });
    $$("[data-rep]", host).forEach((b) => b.addEventListener("click", async () => showReport(await App.store.getReport(b.dataset.rep))));
  }
  async function renderReportsListOnly() { const out = $("#repOut").innerHTML; await renderReports(); $("#repOut").innerHTML = out; bindReportButtons(); }
  function bindReportButtons() {
    const dl = $("#repDl");
    if (dl) dl.addEventListener("click", () => download(new Blob([dl.dataset.content || $("#repText").textContent], { type: "text/markdown;charset=utf-8" }), "reporte-ambiental_" + dl.dataset.date + ".md"));
    const cp = $("#repCopy");
    if (cp) cp.addEventListener("click", () => navigator.clipboard.writeText($("#repText").textContent).then(() => toast("Reporte copiado.")));
  }
  function showReport(rep) {
    if (!rep) return;
    $("#repOut").innerHTML = '<div class="row-actions"><button class="btn" id="repDl" type="button" data-date="' + esc(rep.date) + '">⤓ Descargar .md</button><button class="btn ghost" id="repCopy" type="button">Copiar</button></div><pre class="report" id="repText"></pre>';
    $("#repText").textContent = rep.content;
    bindReportButtons();
  }

  // ─────────────────────────── EXCEL ───────────────────────────

  async function exportExcel(from, to) {
    try {
      const [readings, events] = await Promise.all([App.store.readingsRange(from, to), App.store.eventsRange(from, to)]);
      readings.sort((a, b) => a.ts - b.ts || (a.sensorId < b.sensorId ? -1 : 1));
      events.sort((a, b) => a.ts - b.ts);
      const bytes = await buildWorkbook(readings, events, App.sensors, App.settings, from, to);
      download(new Blob([bytes], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }), "bioteva-monitoreo_" + stamp() + ".xlsx");
      toast("Excel generado: " + readings.length + " lecturas y " + events.length + " eventos (" + L.dayKey(from) + " a " + L.dayKey(to) + ").");
    } catch (e) {
      toast("No se pudo generar el Excel: " + e.message, "crit");
    }
  }

  const buildWorkbook = (...args) => MonWorkbook.build(...args);

  // ─────────────────────────── CONFIGURACIÓN ───────────────────────────

  async function renderSettings() {
    const host = $('section[data-view="configuracion"]');
    const S = App.settings;
    const n = (label, key, step, help) => '<label class="f"><span>' + esc(label) + '</span><input type="number" name="' + key + '" step="' + (step || 1) + '" value="' + esc(S[key]) + '">' + (help ? "<small>" + esc(help) + "</small>" : "") + "</label>";
    const counts = await Promise.all([App.store.countReadings(), App.store.countSnapshots()]);
    let quota = "";
    try { if (navigator.storage && navigator.storage.estimate) { const e = await navigator.storage.estimate(); quota = (e.usage / 1048576).toFixed(1) + " MB usados de " + (e.quota / 1073741824).toFixed(1) + " GB disponibles"; } } catch (e) { /* opcional */ }
    let persisted = null;
    try { persisted = navigator.storage && navigator.storage.persisted ? await navigator.storage.persisted() : null; } catch (e) { /* opcional */ }
    host.innerHTML =
      '<form class="panel" id="setForm"><header><h2>Lectura y alertas</h2><div class="spacer"></div><button class="btn primary" type="submit">Guardar</button></header><div class="panel-body col">' +
        "<h3 class=\"sub-h\">Frecuencia</h3><div class=\"grid-form\">" +
          '<label class="f"><span>De día, leer cada</span><select name="intervalSec">' + L.INTERVAL_OPTIONS.map((v) => '<option value="' + v + '"' + (v === S.intervalSec ? " selected" : "") + ">" + esc(intervalLabel(v)) + "</option>").join("") + "</select></label>" +
          '<label class="f"><span>De noche, leer cada</span><select name="nightIntervalSec"><option value="0"' + (!S.nightIntervalSec ? " selected" : "") + ">Igual que de día</option>" + L.INTERVAL_OPTIONS.map((v) => '<option value="' + v + '"' + (v === S.nightIntervalSec ? " selected" : "") + ">" + esc(intervalLabel(v)) + "</option>").join("") + "</select></label>" +
          '<label class="f"><span>Noche desde</span><input name="nightFrom" type="time" value="' + esc(S.nightFrom) + '"></label>' +
          '<label class="f"><span>Noche hasta</span><input name="nightTo" type="time" value="' + esc(S.nightTo) + '"></label>' +
        "</div>" +
        '<div class="grid-form"><label class="f"><span>Guardar una lectura cada (si nada cambia)</span><select name="storeEverySec">' + L.STORE_OPTIONS.map((v) => '<option value="' + v + '"' + (v === S.storeEverySec ? " selected" : "") + ">" + esc(intervalLabel(v)) + "</option>").join("") + "</select></label>" +
          '<label class="f"><span>Gráficas: un punto cada</span><select name="chartStepMin">' + L.CHART_STEPS.map((m) => '<option value="' + m + '"' + (m === S.chartStepMin ? " selected" : "") + ">" + (m >= 60 ? m / 60 + " hora" : m + " min") + "</option>").join("") + "</select></label></div>" +
        '<p class="hint">Lectura continua: la cámara lee cada pocos segundos y detecta cambios bruscos al instante; para no llenar el disco se guarda una lectura por intervalo cuando nada cambia, y SIEMPRE se guardan los cambios y las alertas.</p>' +
        '<label class="f inline"><input type="checkbox" name="energySaver"' + (S.energySaver ? " checked" : "") + '> <span><b>Ahorro de energía:</b> con lecturas cada 30 min o más, la cámara se apaga entre lecturas (no en la extensión: allí la cámara queda siempre encendida para no volver a pedir permiso).</span></label>' +
        '<label class="f inline"><input type="checkbox" name="sound"' + (S.sound ? " checked" : "") + '> <span><b>Sonido de alerta</b> en la app (alertas críticas y sensores sin lectura confiable).</span></label>' +
        '<p class="hint">La pantalla del computador puede apagarse: la app sigue leyendo. Lo que <b>no</b> debe pasar es que el computador se suspenda o se apague (ver «Configurar energía» en el paquete de instalación). Si la app se detiene, el servicio local lo detecta, la reabre y avisa (Datos y conexiones → Alertas).</p>' +
        '<h3 class="sub-h">Confianza del OCR</h3><div class="grid-form">' +
          n("Confianza mínima (%)", "minConfidence", 1, "Por debajo: LOW CONFIDENCE, no se usa como dato") +
          n("Confianza alta desde (%)", "highConfidence", 1) +
        "</div>" +
        '<h3 class="sub-h">Umbrales de alerta</h3><div class="grid-form">' +
          n("Cambio de temperatura (°C)", "tempChangeThreshold", 0.1) +
          n("Cambio de humedad (%HR)", "humidityChangeThreshold", 0.5) +
          n("Ventana de comparación (min)", "changeWindowMin", 1) +
          n("Lecturas para confirmar fuera de rango", "confirmReadings", 1) +
          n("Ciclos sin lectura → sin datos", "noDataCycles", 1) +
          n("Lecturas idénticas → sin cambios", "staleCycles", 1) +
          n("Silencio entre alertas repetidas (min)", "eventCooldownMin", 1) +
        "</div>" +
        '<h3 class="sub-h">Detección de imagen</h3><div class="grid-form">' +
          n("Imagen «idéntica» si cambia menos de (0–100)", "staleImageThreshold", 0.1) +
          n("Sensor movido si difiere de la calibración más de (0–100)", "notDetectedRefDiff", 1) +
          n("Contraste mínimo del display (0–100)", "minContrast", 1) +
        "</div>" +
        '<h3 class="sub-h">Validación física de la lectura (no son límites de producción)</h3><div class="grid-form">' +
          n("Temperatura plausible mínima (°C)", "plausibleTempMin", 1) +
          n("Temperatura plausible máxima (°C)", "plausibleTempMax", 1) +
          n("Salto máximo creíble de temperatura (°C)", "maxTempJump", 0.1) +
          n("Salto máximo creíble de humedad (%)", "maxHumidityJump", 1) +
        "</div>" +
        '<h3 class="sub-h">Evidencia (snapshots)</h3><div class="grid-form">' +
          '<label class="f"><span>Guardar snapshots</span><select name="saveSnapshots"><option value="off"' + (S.saveSnapshots === "off" ? " selected" : "") + '>OFF</option><option value="events"' + (S.saveSnapshots === "events" ? " selected" : "") + '>Solo lecturas con alerta</option><option value="all"' + (S.saveSnapshots === "all" ? " selected" : "") + ">Todas las lecturas</option></select></label>" +
          n("Conservar snapshots (días)", "snapshotRetentionDays", 1) +
        "</div>" +
        '<label class="f inline"><input type="checkbox" name="notifications"' + (S.notifications ? " checked" : "") + '> <span>Notificaciones del sistema para WARNING y CRITICAL (pide permiso a Chrome)</span></label>' +
        '<p class="form-err" hidden></p>' +
      "</div></form>" +

      '<div class="panel"><header><h2>Simulación</h2></header><div class="panel-body col">' +
        '<p class="hint">Genera un histórico ficticio (caída brusca de temperatura, periodo sin datos, errores de OCR, falla de cámara y valores congelados) procesado por la misma validación y detección de eventos, para probar gráficas, Excel, alertas y reportes. Queda marcado como <b>simulación</b>.</p>' +
        '<div class="filters"><label class="f"><span>Horas a generar</span><select id="simHours"><option value="6">6 h</option><option value="24" selected>24 h</option><option value="72">3 días</option><option value="168">7 días</option></select></label>' +
        '<button class="btn primary" id="simGen" type="button">Generar histórico simulado</button>' +
        '<button class="btn" id="simDel" type="button">Borrar datos simulados</button></div>' +
      "</div></div>" +

      '<div class="panel"><header><h2>Datos y respaldo</h2></header><div class="panel-body col">' +
        "<p>" + counts[0] + " lecturas guardadas · " + counts[1] + " snapshots" + (quota ? " · " + esc(quota) : "") + (persisted === true ? " · almacenamiento persistente ✓" : persisted === false ? " · el navegador podría liberar espacio si el disco se llena" : "") + "</p>" +
        '<p class="hint">Los datos viven en este navegador (IndexedDB) y funcionan sin internet. Cada forma de abrir la app (página local, app instalada o extensión) guarda su propia base: usa el respaldo para moverlos.</p>' +
        '<div class="row-actions"><button class="btn" id="bkExport" type="button">⤓ Descargar respaldo</button><label class="btn">⤒ Restaurar respaldo<input type="file" id="bkImport" accept="application/json,.json,.gz" multiple hidden></label></div>' +
      "</div></div>" +

      '<div class="panel"><header><h2>Instalación</h2></header><div class="panel-body col install">' + installHelp() + "</div></div>";

    $("#setForm").addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const fd = new FormData(ev.target), patch = {};
      fd.forEach((v, k) => { patch[k] = ["saveSnapshots", "nightFrom", "nightTo"].indexOf(k) >= 0 ? v : Number(v); });
      patch.notifications = fd.get("notifications") === "on";
      patch.energySaver = fd.get("energySaver") === "on";
      patch.sound = fd.get("sound") === "on";
      const err = $(".form-err", ev.target);
      if (patch.notifications && "Notification" in window && Notification.permission !== "granted") {
        const p = await Notification.requestPermission();
        if (p !== "granted") { patch.notifications = false; toast("Chrome no concedió permiso de notificaciones.", "warn"); }
      }
      try {
        await saveSettings(patch);
        err.hidden = true;
        if (App.running) App.nextAt = Math.min(App.nextAt, Date.now() + L.intervalAt(App.settings, Date.now()) * 1000);
        toast("Configuración guardada.");
        renderSettings();
      } catch (e) { err.hidden = false; err.textContent = e.message; }
    });
    $("#simGen").addEventListener("click", async (e) => {
      e.target.disabled = true;
      e.target.textContent = "Generando…";
      await new Promise((r) => setTimeout(r, 30));
      try {
        const res = L.simulateHistory({ settings: App.settings, sensors: App.sensors, hours: Number($("#simHours").value), now: Date.now() - 60000, seed: Date.now() % 9973 });
        await App.store.saveCycle(res.readings, res.events);
        toast("Histórico simulado: " + res.readings.length + " lecturas y " + res.events.length + " eventos (cada " + res.stepSec + " s).");
      } catch (err) { toast("Error al simular: " + err.message, "crit"); }
      renderSettings();
      renderBanners();
    });
    $("#simDel").addEventListener("click", async () => {
      if (!confirm("¿Borrar TODAS las lecturas y eventos marcados como simulación? Los datos reales no se tocan.")) return;
      const n = await App.store.deleteSimulated();
      App.latest = {}; App.hourCache = {};
      toast("Eliminados: " + n.readings + " lecturas y " + n.events + " eventos simulados.");
      renderSettings();
      renderBanners();
    });
    $("#bkExport").addEventListener("click", async () => {
      try { download(await heavyTask("copia", fullBackupBlob), "bioteva-monitor-respaldo_" + stamp() + ".json.gz"); } catch (e) { toast("No se pudo crear la copia: " + e.message, "crit"); }
    });
    $("#bkImport").addEventListener("change", async (e) => {
      const f = e.target.files;
      if (!f || !f.length) return;
      try {
        const res = await restoreFiles(f);
        await loadConfig();
        toast("Respaldo restaurado: " + res.readings + " lecturas, " + res.events + " eventos.");
        renderSettings();
      } catch (err) { toast("No se pudo restaurar: " + err.message, "crit"); }
    });
    const ib = $("#installBtn2");
    if (ib) ib.addEventListener("click", promptInstall);
  }

  function installHelp() {
    const origin = location.origin;
    const parts = [];
    if (App.isExtension) {
      parts.push("<p>✓ Estás usando la <b>extensión de Chrome</b>. Ábrela desde el ícono de BioTeva en la barra de extensiones (fíjala con el ícono de la pieza de rompecabezas).</p>");
    } else {
      parts.push('<p><b>Instalar en este computador (app de escritorio):</b> ' + (App.installPrompt ? '<button class="btn primary small" id="installBtn2" type="button">⊕ Instalar ahora</button>' : "en Chrome abre el menú ⋮ → <i>Transmitir, guardar y compartir</i> → <i>Instalar página como app</i> (o el ícono ⊕ de la barra de direcciones).") + " Se abre en su propia ventana, con ícono en el escritorio y el menú Inicio, y funciona sin internet.</p>");
      parts.push('<p><b>Extensión de Chrome:</b> <a href="download/bioteva-monitor-extension.zip" download>descargar la extensión (.zip)</a>. Chrome <b>no</b> la instala desde el .zip: primero «Extraer todo» en una carpeta que no vayas a borrar (p. ej. <span class="mono">Documentos\BioTeva\extension</span>), luego abre <span class="mono">chrome://extensions</span>, activa <i>Modo de desarrollador</i> y pulsa <i>Cargar descomprimida</i> sobre esa carpeta (la que contiene <span class="mono">manifest.json</span>). Si luego borras o mueves la carpeta, la extensión deja de funcionar. Instrucciones completas en <span class="mono">INSTALAR.txt</span> dentro del .zip.</p>');
      parts.push('<p class="hint">Dirección actual: <span class="mono">' + esc(origin + location.pathname) + "</span></p>");
    }
    return parts.join("");
  }

  async function promptInstall() {
    if (!App.installPrompt) return toast("Usa el menú ⋮ de Chrome → Instalar página como app.");
    App.installPrompt.prompt();
    await App.installPrompt.userChoice.catch(() => null);
    App.installPrompt = null;
    $("#installBtn").hidden = true;
  }

  // ─────────────────────────── arranque ───────────────────────────

  async function loadConfig() {
    let saved = await App.store.getKV("settings");
    if (saved && !saved.cfgV) {
      if (saved.minContrast === 12) saved.minContrast = 4; // umbral anterior, demasiado alto para LCD reales
      saved.cfgV = 2;
    }
    App.migrateOut = !!(saved && (saved.cfgV || 0) < 3);
    // v4: la cámara queda fija → el seguimiento automático pasa a estar apagado (se puede activar)
    App.migrateTrack = !!(saved && (saved.cfgV || 0) < 4);
    App.migrateSchedule = !saved || (saved.cfgV || 0) < 5;
    if (App.migrateSchedule) {
      saved = saved || {};
      Object.assign(saved, { intervalSec: 10, nightIntervalSec: 0, nightFrom: "18:00", nightTo: "06:00", energySaver: false, sound: true, storeEverySec: 60, chartStepMin: 5, snapshotRetentionDays: Math.min(saved.snapshotRetentionDays || 7, 7) });
    }
    App.migrateContinuous = !!saved && (saved.cfgV || 0) < 6;
    if (App.migrateContinuous) Object.assign(saved, { intervalSec: 10, nightIntervalSec: 0, energySaver: false, storeEverySec: 60, chartStepMin: 5 });
    App.migrateLimits = !!saved && (saved.cfgV || 0) < 7;
    App.migrateLayout = !saved || (saved.cfgV || 0) < 8;
    if (saved) saved.cfgV = 8;
    App.settings = L.validateSettings(saved || {}).value;
    App.settings.lightHoldSec = 0;
    if (App.migrateLayout) {
      // la distribución que la persona ya ajustó pasa a ser la plantilla del sensor: desde ahora se mueve en bloque
      App.sensors.forEach((s) => { if (s.calibration && s.calibration.fixedLayout == null) { s.calibration.fixedLayout = true; s.calibration.layoutBase = clone(s.calibration.fields); s.calibration.layoutAdj = { dx: 0, dy: 0, s: 1 }; } });
      await saveSensors();
    }
    if (App.migrateLimits) {
      let changed = false;
      App.sensors.forEach((s) => {
        if (s.tempMin == null && s.tempMax == null && s.humMin == null && s.humMax == null) { Object.assign(s, L.DEFAULT_LIMITS, { limitsDefault: true }); changed = true; }
      });
      if (changed) { await saveSensors(); setTimeout(() => toast("Se pusieron límites iniciales: temperatura 28–32 °C y humedad 50–70 %. Revísalos en Alertas → «Necesita tu decisión»."), 4000); }
    }
    if (App.migrateSchedule || App.migrateContinuous) { await App.store.setKV("settings", App.settings); setTimeout(() => toast("Lectura continua: la cámara lee cada 10 s y queda encendida; se guarda una lectura por minuto (y siempre los cambios y alertas); gráficas con un punto cada 5 min. Se cambia en Ajustes → Lectura y alertas."), 2500); }
    App.problems = (await App.store.getKV("problems")) || [];
    await loadLearn();
    await lifecycleStart();
    setTimeout(() => restoreLearnFromDisk().catch(() => {}), 5000);
    window.addEventListener("error", (e) => logProblem("programa", (e.message || "Error") + (e.filename ? " (" + e.filename.split("/").pop() + ":" + e.lineno + ")" : "")));
    window.addEventListener("unhandledrejection", (e) => logProblem("programa", "Promesa sin manejar: " + (e.reason && e.reason.message ? e.reason.message : e.reason)));
    const sensors = await App.store.getKV("sensors");
    if (Array.isArray(sensors) && sensors.length) {
      App.sensors = ["A", "B"].map((id) => {
        const s = sensors.find((x) => x.id === id);
        const base = L.defaultSensor(id);
        if (!s) return base;
        const merged = Object.assign(base, s);
        merged.calibration = Object.assign(L.defaultCalibration(id), s.calibration || {});
        merged.calibration.fields = Object.assign(L.defaultCalibration(id).fields, (s.calibration || {}).fields || {});
        merged.calibration.track = Object.assign({ enabled: false, tpl: null }, (s.calibration || {}).track || {});
        if (App.migrateTrack) merged.calibration.track.enabled = false;
        if (App.migrateOut && merged.controlTemp === "in") merged.controlTemp = "out"; // OUT = caja (sonda)
        // distribución antigua (genérica) → la real del HTC-2
        if (JSON.stringify(merged.calibration.fields) === L.OLD_FIELDS_JSON) {
          merged.calibration.fields = L.HTC2_FIELDS();
          if (!merged.calibration.slantDeg) merged.calibration.slantDeg = 6;
        }
        return merged;
      });
    }
    App.lastCycleAt = (await App.store.getKV("lastCycleAt")) || null;
    const ui = await App.store.getKV("ui");
    if (ui && (ui.decimal === "," || ui.decimal === ".")) App.ui.decimal = ui.decimal;
  }

  function bindTheme() {
    const order = ["system", "light", "dark"];
    const btn = $("#themeBtn");
    let cur = "system";
    try { cur = localStorage.getItem("mon-theme") || "system"; } catch (e) { /* opcional */ }
    const label = { system: "Tema: automático", light: "Tema: claro", dark: "Tema: oscuro" };
    const set = (m) => { if (m === "system") document.documentElement.removeAttribute("data-theme"); else document.documentElement.setAttribute("data-theme", m); btn.title = label[m] + " (toca para cambiar)"; btn.setAttribute("aria-label", label[m] + ". Toca para cambiar"); };
    set(cur);
    btn.addEventListener("click", () => { cur = order[(order.indexOf(cur) + 1) % 3]; try { localStorage.setItem("mon-theme", cur); } catch (e) { /* opcional */ } set(cur); });
  }

  function startTicker() {
    try {
      // Un Worker no sufre el estrangulamiento de temporizadores de las pestañas en segundo plano.
      const w = new Worker("js/ticker.js");
      App.ticker = w;
      w.onmessage = (e) => {
        const d = e.data;
        if (d && d.wake != null) { const r = App.sleeps[d.wake]; delete App.sleeps[d.wake]; if (r) r(); return; }
        tick();
      };
      w.onerror = () => setInterval(tick, 1000);
    } catch (e) {
      setInterval(tick, 1000);
    }
  }

  async function init() {
    bindTheme();
    App.renderView = renderView;
    try {
      App.store = await MonStore.open();
    } catch (e) {
      window.BioTevaMonitorReady = true;
      $("#bootMsg").hidden = true;
      $("main").innerHTML = '<div class="panel"><div class="panel-body"><b>No se pudo abrir el almacenamiento local.</b><p>' + esc(e.message) + "</p></div></div>";
      return;
    }
    await loadConfig();
    try { if (navigator.storage && navigator.storage.persist) await navigator.storage.persist(); } catch (e) { /* opcional */ }
    $$(".app-ver").forEach((el) => { el.textContent = APP_VERSION; el.title = "Versión " + APP_VERSION + " · " + APP_DATE; });
    await checkVersion();
    { const lp = await App.store.getKV("lastPcBackup"); App.backupDirOk = !!(lp && Date.now() - lp.ts < 2 * DAY); }
    setTimeout(() => autoBackupCheck(), 60000);
    setInterval(() => autoBackupCheck(), 30 * 60000);
    setTimeout(() => summaryCheck(), 90000);
    setInterval(() => summaryCheck(), 30 * 60000);
    setTimeout(() => installReport().then(() => weeklyCheck()), 150000);
    setInterval(() => installReport().then(() => weeklyCheck()), 30 * 60000);

    $$("#tabs .tab, #bottomNav button, #sideNav button").forEach((t) => t.addEventListener("click", () => showView(t.dataset.view)));
    $$("[data-nav]").forEach((a) => a.addEventListener("click", (ev) => { ev.preventDefault(); showView(a.dataset.nav); }));
    window.addEventListener("hashchange", () => { const v = location.hash.slice(1); if (v && v !== App.view && (v === "ajustes" || $('main > section[data-view="' + v + '"]'))) showView(v); });
    $("#runBtn").addEventListener("click", () => setRunning(!App.running));
    $("#nowBtn").addEventListener("click", async () => {
      if (App.settings.frameSource === "camera" && App.cam.status !== "active") await startCameras();
      const res = await runCycle("manual");
      if (res && res.length) toast("Lectura registrada: " + res.map((r) => sensorById(r.reading.sensorId).name + " " + (L.STATUS_LABELS[r.reading.status] || r.reading.status)).join(" · "));
    });
    $("#installBtn").addEventListener("click", promptInstall);
    // Plan tecnológico: copiar el prompt para Claude Code
    $("#planCopy").addEventListener("click", async () => {
      try { await navigator.clipboard.writeText($("#planPrompt").textContent); toast("Prompt copiado. Pégalo en Claude Code."); }
      catch (e) { toast("No se pudo copiar: abre «Ver el prompt» y cópialo a mano.", "warn"); }
    });
    bindGo($('section[data-view="plan"]'));
    window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); App.installPrompt = e; $("#installBtn").hidden = false; });
    window.addEventListener("appinstalled", () => { $("#installBtn").hidden = true; toast("BioTeva Monitor quedó instalado en este computador."); });
    document.addEventListener("visibilitychange", () => {
      if (document.hidden || !App.viewStale) return;
      App.viewStale = false;
      if (["dashboard", "historico", "alertas", "graficas"].indexOf(App.view) >= 0) renderView(); else updateAlertCount();
    });
    let rz;
    window.addEventListener("resize", () => { clearTimeout(rz); rz = setTimeout(() => { if (App.view === "graficas") renderCharts(); }, 250); });
    // cada minuto se refrescan los «hace X min» de Inicio (sin tocar formularios)
    setInterval(() => { if (document.hidden) return; $$("[data-ago]").forEach((el) => { const t = fmtAgo(Number(el.dataset.ago)); if (el.textContent !== t) el.textContent = t; }); }, 30000);

    bindCameraView();
    bindCalibration();
    if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
      navigator.mediaDevices.addEventListener("devicechange", async () => {
        await refreshDevices();
        if (App.cam.status === "active" && App.cam.streams.some((e) => e.stream.getVideoTracks()[0].readyState !== "live")) setCamStatus("error", "Una cámara se desconectó.");
      });
    }
    refreshDevices();

    // Manifiesto PWA solo por http(s): abierta desde el archivo (file://) Chrome no lo admite.
    if (/^https?:$/.test(location.protocol)) { const m = document.createElement("link"); m.rel = "manifest"; m.href = "manifest.webmanifest"; document.head.appendChild(m); }
    if (!App.isExtension && "serviceWorker" in navigator && /^https?:$/.test(location.protocol)) {
      navigator.serviceWorker.register("sw.js").catch(() => { /* sin modo offline */ });
    }
    $("#footMode").textContent = App.isExtension ? "· Extensión de Chrome" : window.matchMedia("(display-mode: standalone)").matches ? "· App instalada" : "";

    const v = location.hash.slice(1);
    showView(v && (v === "ajustes" || $('main > section[data-view="' + v + '"]')) ? v : "dashboard");
    window.BioTevaMonitorReady = true;
    $("#bootMsg").hidden = true;
    renderHeader();
    startTicker();
    previewLoop();

    extensionSync();
    // Reanudar tras un reinicio de la app si el monitoreo estaba en curso.
    if (await App.store.getKV("running")) {
      toast("Reanudando el monitoreo que estaba en curso…");
      await setRunning(true);
    }
  }

  init();
})();
