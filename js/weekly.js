/*
 * BioTeva Monitor — informe semanal: análisis día por día, texto claro y gráficas para correo.
 *
 * Reglas: solo describe lo medido (no afirma causas ni inventa límites); los periodos sin lecturas se
 * dicen, nunca se rellenan; las lecturas sueltas fuera de límite no cuentan (pueden ser error de lectura).
 * El correo no admite SVG: las gráficas se dibujan en canvas y viajan como PNG.
 *
 *   MonWeekly.day(rows, sensors, S, key)            → resumen de un día (puro)
 *   MonWeekly.week(days, prevDays, sensors, S, x)   → análisis de la semana (puro)
 *   MonWeekly.html(w, { img, full, version })       → informe en HTML; img(id) da la dirección de cada gráfica
 *   MonWeekly.text(w)                               → versión de solo texto
 *   MonWeekly.poster(w) / caption(w)                → imagen resumen de una página y su texto (Telegram)
 *   MonWeekly.charts(w)                             → [{ id, title, alt, w, h, draw(ctx) }]
 */
(function (root) {
  "use strict";
  const L = root.MonLogic;
  const HOUR = 3600000, DOW = ["dom", "lun", "mar", "mié", "jue", "vie", "sáb"], MON = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];
  const C = { ink: "#4A3728", muted: "#6B5B4C", line: "#E2D8C3", brand: "#1A4D2E", ok: "#2E7D32", band: "#E3F0DF", warn: "#B26A00", crit: "#C62828", in: "#B26A00", hum: "#1F6F8B", paper: "#FFFFFF", bg: "#FAF6EE" };
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const nil = (v) => v == null || !isFinite(v);
  const n1 = (v, d) => (nil(v) ? "–" : Number(v).toFixed(d == null ? 1 : d).replace(".", ","));
  const p2 = (n) => (n < 10 ? "0" : "") + n;
  const hhmm = (t) => { const d = new Date(t); return p2(d.getHours()) + ":" + p2(d.getMinutes()); };
  const dayName = (t) => { const d = new Date(t); return DOW[d.getDay()] + " " + d.getDate() + " " + MON[d.getMonth()]; };
  const dur = (ms) => { const m = Math.round(ms / 60000); return m < 60 ? m + " min" : Math.floor(m / 60) + " h" + (m % 60 ? " " + (m % 60) + " min" : ""); };
  const avg = (a) => { const v = a.filter((x) => !nil(x)); return v.length ? v.reduce((s, x) => s + x, 0) / v.length : null; };
  const pct = (a, b) => (b ? (100 * a) / b : null);
  const list = (a) => (a.length < 2 ? a.join("") : a.slice(0, -1).join(", ") + " y " + a[a.length - 1]);
  const gapOf = (S) => Math.max(3 * L.maxIntervalSec(S) * 1000, 30 * 60000);
  const side = (v, mn, mx) => (nil(v) ? null : mx != null && v > mx ? "above" : mn != null && v < mn ? "below" : "in");

  /** Tiempo medido, tiempo fuera de límite y episodios (dos o más lecturas seguidas fuera). */
  function outside(rows, key, mn, mx, gap) {
    const rs = rows.filter((r) => !nil(r[key])), eps = [];
    let measured = 0, cur = null;
    const close = (end) => { if (cur && cur.n >= 2) eps.push({ from: cur.from, to: Math.max(end, cur.last), dir: cur.dir, peak: cur.peak, n: cur.n }); cur = null; };
    rs.forEach((r, i) => {
      const prev = rs[i - 1], dt = prev ? r.ts - prev.ts : Infinity;
      if (dt <= gap) measured += dt; else if (cur) close(cur.last);
      const s = side(r[key], mn, mx);
      if (cur && s !== cur.dir) close(r.ts);
      if (s === "above" || s === "below") {
        if (!cur) cur = { from: r.ts, dir: s, peak: r[key], n: 0 };
        cur.n++; cur.last = r.ts;
        cur.peak = s === "above" ? Math.max(cur.peak, r[key]) : Math.min(cur.peak, r[key]);
      }
    });
    if (cur) close(cur.last);
    return { measured, eps };
  }

  function day(rows, sensors, S, key) {
    const b = L.dayBounds(key), gap = gapOf(S);
    const rs = rows.filter((r) => r.source !== "simulation" && r.ts >= b.from && r.ts <= b.to).sort((a, c) => a.ts - c.ts);
    const out = { key, from: b.from, to: b.to, first: rs.length ? rs[0].ts : null, last: rs.length ? rs[rs.length - 1].ts : null, gaps: [], total: rs.length, sensors: {} };
    for (let i = 1; i < rs.length; i++) if (rs[i].ts - rs[i - 1].ts > gap) out.gaps.push({ from: rs[i - 1].ts, to: rs[i].ts });
    sensors.filter((s) => s.enabled).forEach((s) => {
      const mine = rs.filter((r) => r.sensorId === s.id), ck = L.controlKey(s), oth = ck === "tempOut" ? "tempIn" : "tempOut";
      const st = {}, hours = [];
      mine.forEach((r) => { st[r.status] = (st[r.status] || 0) + 1; });
      for (let h = 0; h < 24; h++) hours.push({ temp: [0, 0], other: [0, 0], hum: [0, 0], n: 0, rel: 0 });
      mine.forEach((r) => {
        const x = hours[new Date(r.ts).getHours()]; x.n++;
        if (!nil(r[ck])) x.rel++;
        [["temp", ck], ["other", oth], ["hum", "humidity"]].forEach((k) => { if (!nil(r[k[1]])) { x[k[0]][0] += r[k[1]]; x[k[0]][1]++; } });
      });
      const T = outside(mine, ck, s.tempMin, s.tempMax, gap), H = outside(mine, "humidity", s.humMin, s.humMax, gap);
      const d = (k) => { const v = L.describe(mine.map((r) => r[k])); return { n: v.n, mean: v.mean, min: v.min, max: v.max }; };
      out.sensors[s.id] = { total: mine.length, reliable: mine.filter((r) => !nil(r[ck])).length, status: st, temp: d(ck), other: d(oth), hum: d("humidity"),
        hours: hours.map((x) => ({ n: x.n, rel: x.rel, temp: x.temp[1] ? x.temp[0] / x.temp[1] : null, other: x.other[1] ? x.other[0] / x.other[1] : null, hum: x.hum[1] ? x.hum[0] / x.hum[1] : null })),
        measured: T.measured, eps: T.eps, humMeasured: H.measured, humEps: H.eps,
        pts: L.series(mine, s.id, ck, b.from, b.to, 48), ptsOther: L.series(mine, s.id, oth, b.from, b.to, 48) };
    });
    return out;
  }

  /** Une episodios que siguen de un día al otro. */
  function joinEps(all, gap) {
    const out = [];
    all.forEach((e) => { const p = out[out.length - 1]; if (p && p.dir === e.dir && e.from - p.to <= gap && L.dayKey(e.from) !== L.dayKey(p.to)) { p.to = e.to; p.n += e.n; p.peak = e.dir === "above" ? Math.max(p.peak, e.peak) : Math.min(p.peak, e.peak); } else out.push(Object.assign({}, e)); });
    return out;
  }
  const sum = (a) => a.reduce((s, x) => s + x, 0);
  const span = (eps) => sum(eps.map((e) => e.to - e.from));

  function sensorWeek(s, days, gap) {
    const ds = days.map((d) => d.sensors[s.id]).filter(Boolean), withT = days.filter((d) => d.sensors[s.id] && d.sensors[s.id].temp.n);
    const st = {}; ds.forEach((d) => Object.keys(d.status).forEach((k) => { st[k] = (st[k] || 0) + d.status[k]; }));
    const mm = (k, f) => { const v = ds.map((d) => d[k][f]).filter((x) => !nil(x)); return v.length ? (f === "min" ? Math.min : Math.max).apply(null, v) : null; };
    const agg = (k) => ({ mean: avg(ds.map((d) => d[k].mean)), min: mm(k, "min"), max: mm(k, "max") });
    const hours = [];
    for (let h = 0; h < 24; h++) hours.push({ h, temp: avg(ds.map((d) => d.hours[h].temp)), other: avg(ds.map((d) => d.hours[h].other)), hum: avg(ds.map((d) => d.hours[h].hum)), n: sum(ds.map((d) => d.hours[h].n)), rel: sum(ds.map((d) => d.hours[h].rel)) });
    const eps = joinEps([].concat.apply([], ds.map((d) => d.eps)), gap), humEps = joinEps([].concat.apply([], ds.map((d) => d.humEps)), gap);
    const total = sum(ds.map((d) => d.total)), reliable = sum(ds.map((d) => d.reliable)), measured = sum(ds.map((d) => d.measured)), humMeasured = sum(ds.map((d) => d.humMeasured));
    const by = (f) => withT.slice().sort(f)[0] || null, t = (d) => d.sensors[s.id].temp;
    const ck = L.controlKey(s);
    return { id: s.id, name: s.name, ck, label: ck === "tempOut" ? "OUT (sonda)" : "IN (aparato)", otherLabel: ck === "tempOut" ? "IN (aparato)" : "OUT (sonda)",
      tempMin: s.tempMin, tempMax: s.tempMax, humMin: s.humMin, humMax: s.humMax, limitsDefault: !!s.limitsDefault, hasLimits: s.tempMin != null || s.tempMax != null, hasHumLimits: s.humMin != null || s.humMax != null,
      total, reliable, reliablePct: pct(reliable, total), status: st, daysWithTemp: withT.length, temp: agg("temp"), other: agg("other"), hum: agg("hum"), hours, measured, humMeasured, eps, humEps,
      above: span(eps.filter((e) => e.dir === "above")), below: span(eps.filter((e) => e.dir === "below")), humAbove: span(humEps.filter((e) => e.dir === "above")), humBelow: span(humEps.filter((e) => e.dir === "below")),
      hottest: by((a, b) => t(b).mean - t(a).mean), coldest: by((a, b) => t(a).mean - t(b).mean), widest: by((a, b) => (t(b).max - t(b).min) - (t(a).max - t(a).min)) };
  }
  const lim = (a, b, u) => (a != null && b != null ? n1(a, a % 1 ? 1 : 0) + "–" + n1(b, b % 1 ? 1 : 0) : a != null ? "mínimo " + n1(a) : "máximo " + n1(b)) + " " + u;

  /**
   * x: { now, from, to, events: eventos de la app, devices: eventos del servicio local, boxNames, devicesCut }
   */
  function week(days, prevDays, sensors, S, x) {
    const gap = gapOf(S), from = x.from, end = Math.min(x.to, x.now), en = sensors.filter((s) => s.enabled);
    const sens = en.map((s) => sensorWeek(s, days, gap)), prev = en.map((s) => sensorWeek(s, prevDays || [], gap));
    // Huecos sin lecturas de toda la semana, contando los que cruzan la medianoche, el inicio y el final.
    const gaps = []; let last = from;
    days.forEach((d) => { if (d.first == null) return; if (d.first - last > gap) gaps.push({ from: last, to: d.first }); d.gaps.forEach((g) => gaps.push(g)); last = d.last; });
    if (end - last > gap) gaps.push({ from: last, to: end });
    const spanMs = Math.max(1, end - from), missing = Math.min(spanMs, span(gaps)), covered = spanMs - missing;
    const dayCov = days.map((d) => { const a = d.from, b = Math.min(d.to + 1, end); if (b <= a) return null; return Math.max(0, b - a - sum(gaps.map((g) => Math.max(0, Math.min(g.to, b) - Math.max(g.from, a))))) / HOUR; });
    const w = { from, to: x.to, end, now: x.now, days, sens, gaps, spanMs, covered, coveredPct: pct(covered, spanMs), dayCov, total: sum(days.map((d) => d.total)), findings: [], actions: [], byDay: [], devices: [] };
    const F = (level, text) => w.findings.push({ level, text }), A = (text) => w.actions.push(text);

    if (!w.total) {
      F("crit", "No hay lecturas en toda la semana: no se puede decir nada de las cajas.");
      A("Abre BioTeva Monitor en el computador de vigilancia, revisa la cámara y toca «Iniciar monitoreo».");
    } else {
      F(w.coveredPct >= 90 ? "ok" : w.coveredPct >= 60 ? "warn" : "crit", "Hubo vigilancia " + Math.round(covered / HOUR) + " de " + Math.round(spanMs / HOUR) + " horas (" + Math.round(w.coveredPct) + " %)." + (gaps.length ? " Hubo " + gaps.length + (gaps.length === 1 ? " periodo" : " periodos") + " sin lecturas; el más largo duró " + dur(Math.max.apply(null, gaps.map((g) => g.to - g.from))) + "." : ""));
      if (w.coveredPct < 90) A("Faltaron " + Math.round(missing / HOUR) + " horas de datos: revisa que el computador siga conectado, sin suspenderse y con la app abierta.");
    }
    sens.forEach((a, i) => {
      const p = prev[i];
      if (!a.total) { if (w.total) { F("crit", a.name + ": sin lecturas en la semana."); A("Revisa que la cámara vea el sensor de " + a.name + " y que esté calibrado."); } return; }
      if (a.temp.mean == null) F("crit", a.name + ": ninguna lectura de temperatura fue confiable.");
      else {
        if (a.hasLimits && a.measured) {
          const out = a.above + a.below, op = pct(out, a.measured), parts = [a.below ? dur(a.below) + " por debajo" : "", a.above ? dur(a.above) + " por encima" : ""].filter(Boolean);
          F(op < 1 ? "ok" : op < 10 ? "warn" : "crit", a.name + ": temperatura dentro de " + lim(a.tempMin, a.tempMax, "°C") + " el " + Math.round(100 - op) + " % del tiempo medido" + (parts.length ? "; estuvo " + list(parts) + "." : "."));
          if (op >= 5 || a.eps.some((e) => e.to - e.from >= 2 * HOUR)) A(a.name + ": estuvo " + list(parts) + " del límite de temperatura. Revisa la caja, la lámpara de calor y la posición de la sonda.");
        }
        F("info", a.name + ": temperatura promedio " + n1(a.temp.mean) + " °C (de " + n1(a.temp.min) + " a " + n1(a.temp.max) + "). " + (a.daysWithTemp > 1 ? "Día más cálido: " + dayName(a.hottest.from) + " (" + n1(a.hottest.sensors[a.id].temp.mean) + "); más fresco: " + dayName(a.coldest.from) + " (" + n1(a.coldest.sensors[a.id].temp.mean) + ")." : "Solo un día tuvo datos."));
        const hs = a.hours.filter((h) => !nil(h.temp));
        if (hs.length >= 12) {
          const hi = hs.slice().sort((m, n) => n.temp - m.temp)[0], lo = hs.slice().sort((m, n) => m.temp - n.temp)[0];
          if (hi.temp - lo.temp >= 0.5) F("info", a.name + ": en un día típico, lo más fresco fue hacia las " + p2(lo.h) + ":00 (" + n1(lo.temp) + " °C) y lo más cálido hacia las " + p2(hi.h) + ":00 (" + n1(hi.temp) + " °C).");
          else F("info", a.name + ": temperatura pareja durante el día (cambia menos de 0,5 °C entre horas).");
        }
        a.prevDiff = p && p.daysWithTemp >= 3 && a.daysWithTemp >= 3 ? a.temp.mean - p.temp.mean : null;
        if (a.prevDiff != null) F(Math.abs(a.prevDiff) >= 2 ? "warn" : "info", a.name + ": " + (Math.abs(a.prevDiff) < 0.3 ? "promedio casi igual al de la semana anterior (" + n1(p.temp.mean) + " °C)." : n1(Math.abs(a.prevDiff)) + " °C " + (a.prevDiff > 0 ? "más" : "menos") + " que la semana anterior (" + n1(p.temp.mean) + " °C)."));
      }
      if (a.hum.mean != null && a.hasHumLimits && a.humMeasured) {
        const o = a.humAbove + a.humBelow, op = pct(o, a.humMeasured), parts = [a.humBelow ? dur(a.humBelow) + " por debajo" : "", a.humAbove ? dur(a.humAbove) + " por encima" : ""].filter(Boolean);
        F(op < 1 ? "ok" : op < 10 ? "warn" : "crit", a.name + ": humedad promedio " + n1(a.hum.mean, 0) + " %, dentro de " + lim(a.humMin, a.humMax, "%") + " el " + Math.round(100 - op) + " % del tiempo medido" + (parts.length ? "; estuvo " + list(parts) + "." : "."));
        if (op >= 10) A(a.name + ": humedad " + list(parts) + " del límite. Revisa el agua, el sustrato y la ventilación.");
      }
      if (a.reliablePct < 80) {
        F(a.reliablePct < 50 ? "crit" : "warn", a.name + ": solo el " + Math.round(a.reliablePct) + " % de las lecturas fue confiable; las demás no se usaron en las cifras.");
        const dark = a.status.SIN_LUZ || 0, no = a.status.SENSOR_NO_DETECTADO || 0, un = a.status.LECTURA_INCIERTA || 0, m = Math.max(dark, no, un);
        A(a.name + ": " + (!m ? "revisa la cámara y la calibración." : m === dark ? "muchas lecturas sin luz. Revisa la lámpara de los sensores." : m === no ? "muchas veces la cámara no vio el sensor. Revisa que nada lo tape y que no se haya movido." : "muchas cifras dudosas. Recalibra escribiendo los valores reales (Ajustes → Calibrar)."));
      }
    });
    const ok = sens.filter((a) => a.temp.mean != null);
    if (ok.length === 2) { const d = ok[0].temp.mean - ok[1].temp.mean; F("info", Math.abs(d) < 0.5 ? "Las dos cajas tuvieron casi la misma temperatura promedio." : "En promedio, " + (d > 0 ? ok[0] : ok[1]).name + " midió " + n1(Math.abs(d)) + " °C más que " + (d > 0 ? ok[1] : ok[0]).name + "."); }
    const def = sens.filter((a) => a.limitsDefault);
    if (def.length) A("Confirma los límites de " + list(def.map((a) => a.name)) + " (Ajustes → Sensores y límites): todavía son los iniciales de la app.");

    // Qué pasó cada día
    const evs = (x.events || []).filter((e) => e.source !== "simulation" && e.ts >= from && e.ts <= end), nm = (id) => (en.find((s) => s.id === id) || { name: "" }).name;
    const COUNT = ["CAMERA_FAILURE", "SENSOR_NOT_DETECTED", "TOO_DARK", "POSSIBLE_DISCONNECTION", "POSSIBLE_STALE_READING", "LOW_CONFIDENCE", "OCR_FAILURE"];
    days.forEach((d) => {
      if (d.from > end) return;
      const it = [];
      sens.forEach((a) => [["temperatura", a.eps, "°C", 1], ["humedad", a.humEps, "%", 0]].forEach((k) => ["below", "above"].forEach((dir) => {
        const e = k[1].filter((z) => z.dir === dir && z.from >= d.from && z.from <= d.to); if (!e.length) return;
        const big = e.slice().sort((m, n) => (n.to - n.from) - (m.to - m.from))[0], peak = (dir === "above" ? Math.max : Math.min).apply(null, e.map((z) => z.peak));
        it.push({ ts: e[0].from, level: k[3] ? "crit" : "warn", text: a.name + ": " + k[0] + (dir === "above" ? " sobre" : " bajo") + " el límite " + (e.length === 1 ? "de " + hhmm(big.from) + " a " + (L.dayKey(big.to) !== d.key ? dayName(big.to) + ", " : "") + hhmm(big.to) + " (" + dur(big.to - big.from) + ")" : e.length + " veces, " + dur(span(e)) + " en total") + "; " + (dir === "above" ? "máxima " : "mínima ") + n1(peak, k[3]) + " " + k[2] + "." });
      })));
      gaps.filter((g) => g.from >= d.from && g.from <= d.to).forEach((g) => it.push({ ts: g.from, level: "warn", text: "Sin lecturas de " + hhmm(g.from) + " a " + (L.dayKey(g.to) !== d.key ? dayName(g.to) + ", " : "") + hhmm(g.to) + " (" + dur(g.to - g.from) + ")." }));
      const de = evs.filter((e) => e.ts >= d.from && e.ts <= d.to), grp = {};
      de.forEach((e) => { if (L.CHANGE_TYPES.indexOf(e.type) >= 0 || COUNT.indexOf(e.type) >= 0) { const k = e.type + "|" + (e.sensorId || ""); (grp[k] = grp[k] || []).push(e); } });
      Object.keys(grp).forEach((k) => { const g = grp[k], e = g[0], change = L.CHANGE_TYPES.indexOf(e.type) >= 0; it.push({ ts: e.ts, level: change ? "info" : "warn", text: (e.sensorId ? nm(e.sensorId) + ": " : "") + (L.EVENT_LABELS[e.type] || e.type).toLowerCase() + (g.length > 1 ? ", " + g.length + " veces (la primera a las " : " (a las ") + hhmm(e.ts) + ")." }); });
      it.sort((m, n) => m.ts - n.ts);
      w.byDay.push({ key: d.key, from: d.from, cov: dayCov[days.indexOf(d)], items: it });
    });

    // Equipos (enchufes de las cajas) según el servicio local
    const dv = (x.devices || []).filter((e) => e.ts >= from && e.ts <= end), g = {};
    dv.forEach((e) => { if (e.box_id === "alertas") return; (g[e.box_id] = g[e.box_id] || []).push(e); });
    Object.keys(g).forEach((id) => {
      const e = g[id].sort((m, n) => m.ts - n.ts); let on = null, ms = 0, ons = 0;
      e.forEach((z) => { if (z.previous_heater_state === z.new_heater_state) return; if (z.new_heater_state === "ON") { ons++; on = z.ts; } else if (on) { if (z.new_heater_state === "OFF") ms += z.ts - on; on = null; } });
      const bad = e.filter((z) => z.level === "critical").length;
      if (ons || bad) w.devices.push({ name: (x.boxNames || {})[id] || id, ons, ms, bad, sim: e.some((z) => /^sim/.test(z.heater_id || "")) });
    });
    w.alerts = dv.filter((e) => e.box_id === "alertas").length;
    w.devicesCut = !!x.devicesCut;
    if (!w.actions.length) A("Nada pendiente: los datos de la semana no muestran nada por corregir.");
    return w;
  }

  // ─────────────────────────── gráficas (canvas, 640 de ancho) ───────────────────────────
  const W = 640, FONT = "Arial, Helvetica, sans-serif";
  function txt(c, s, x, y, o) { o = o || {}; c.font = (o.bold ? "bold " : "") + (o.size || 12) + "px " + FONT; c.fillStyle = o.color || C.muted; c.textAlign = o.align || "left"; c.fillText(s, x, y); }
  function base(c, h, title, sub) { c.fillStyle = C.paper; c.fillRect(0, 0, W, h); txt(c, title, 14, 24, { bold: true, size: 15, color: C.brand }); if (sub) txt(c, sub, 14, 42, { size: 12 }); }
  function scale(vals, minSpan, lo0, hi0) {
    let lo = Math.min.apply(null, vals), hi = Math.max.apply(null, vals);
    if (hi - lo < minSpan) { const m = (hi + lo) / 2; lo = m - minSpan / 2; hi = m + minSpan / 2; }
    const raw = (hi - lo) / 4, mag = Math.pow(10, Math.floor(Math.log10(raw))), step = [1, 2, 5, 10].map((k) => k * mag).find((k) => k >= raw);
    lo = Math.floor(lo / step) * step; hi = Math.ceil(hi / step) * step;
    if (lo0 != null) lo = Math.max(lo0, lo); if (hi0 != null) hi = Math.min(hi0, hi);
    return { lo, hi, step };
  }
  function grid(c, sc, y, x0, x1, unit) { for (let v = sc.lo; v <= sc.hi + 1e-9; v += sc.step) { c.strokeStyle = C.line; c.lineWidth = 1; c.beginPath(); c.moveTo(x0, y(v)); c.lineTo(x1, y(v)); c.stroke(); txt(c, n1(v, sc.step < 1 ? 1 : 0) + unit, x0 - 6, y(v) + 4, { align: "right", size: 11 }); } }
  function band(c, sc, y, x0, x1, mn, mx) { if (mn == null && mx == null) return; const a = Math.min(sc.hi, mx == null ? sc.hi : mx), b = Math.max(sc.lo, mn == null ? sc.lo : mn); if (a > b) { c.fillStyle = C.band; c.fillRect(x0, y(a), x1 - x0, y(b) - y(a)); } }
  const none = (c, h) => txt(c, "Sin lecturas confiables", W / 2, h / 2 + 14, { align: "center", size: 14 });

  /** Barra de mínimo a máximo de cada día, con el promedio marcado. */
  function rangeChart(c, h, w, a, k, unit, dec, mn, mx, title, color) {
    base(c, h, title, "Barra: del mínimo al máximo del día. Punto: promedio." + (mn != null || mx != null ? " Franja verde: tus límites." : ""));
    const v = w.days.map((d) => (d.sensors[a.id] || {})[k] || { n: 0 }), all = [].concat.apply([], v.filter((d) => d.n).map((d) => [d.min, d.max])).concat([mn, mx].filter((z) => z != null));
    if (!v.some((d) => d.n)) return none(c, h);
    const x0 = 58, x1 = W - 14, y0 = 66, y1 = h - 34, sc = scale(all, dec ? 2 : 10, null, dec ? null : 100), y = (q) => y1 - ((q - sc.lo) / (sc.hi - sc.lo)) * (y1 - y0), bw = (x1 - x0) / v.length;
    band(c, sc, y, x0, x1, mn, mx); grid(c, sc, y, x0, x1, dec ? "°" : " %");
    v.forEach((d, i) => {
      const cx = x0 + bw * (i + 0.5);
      txt(c, dayName(w.days[i].from).replace(/ \S+$/, ""), cx, h - 12, { align: "center", color: C.ink });
      if (!d.n) return txt(c, "sin datos", cx, (y0 + y1) / 2, { align: "center", size: 11 });
      c.globalAlpha = 0.35; c.fillStyle = color; c.fillRect(cx - 13, y(d.max), 26, Math.max(3, y(d.min) - y(d.max))); c.globalAlpha = 1;
      c.fillStyle = color; c.beginPath(); c.arc(cx, y(d.mean), 5, 0, 7); c.fill();
      txt(c, n1(d.max, dec), cx, y(d.max) - 5, { align: "center", size: 11 }); txt(c, n1(d.min, dec), cx, y(d.min) + 13, { align: "center", size: 11 });
      txt(c, n1(d.mean, dec), cx + 16, y(d.mean) + 4, { bold: true, size: 12, color: C.ink });
    });
  }
  function path(c, pts, x, y, gap, color, dash) {
    c.strokeStyle = color; c.lineWidth = 2; c.setLineDash(dash || []); c.beginPath(); let prev = null;
    pts.forEach((p) => { if (prev != null && p.t - prev <= gap) c.lineTo(x(p.t), y(p.v)); else { c.moveTo(x(p.t), y(p.v)); c.lineTo(x(p.t) + 1.5, y(p.v)); } prev = p.t; }); // la línea se corta donde no hubo datos
    c.stroke(); c.setLineDash([]);
  }
  function legend(c, items) { let x = 14; items.forEach((i) => { c.strokeStyle = i[1]; c.lineWidth = 3; c.setLineDash(i[2] || []); c.beginPath(); c.moveTo(x, 38); c.lineTo(x + 24, 38); c.stroke(); c.setLineDash([]); txt(c, i[0], x + 30, 42, { color: C.ink }); x += 44 + c.measureText(i[0]).width; }); }
  function lineChart(c, h, w, a) {
    base(c, h, a.name + " · temperatura hora a hora de la semana");
    legend(c, [[a.label, C.ok], [a.otherLabel, C.in, [6, 4]]]);
    const P = [].concat.apply([], w.days.map((d) => (d.sensors[a.id] || { pts: [] }).pts)), Q = [].concat.apply([], w.days.map((d) => (d.sensors[a.id] || { ptsOther: [] }).ptsOther));
    if (!P.length && !Q.length) return none(c, h);
    const x0 = 58, x1 = W - 14, y0 = 58, y1 = h - 34, t0 = w.days[0].from, t1 = w.days[w.days.length - 1].to;
    const sc = scale(P.concat(Q).map((p) => p.v).concat([a.tempMin, a.tempMax].filter((z) => z != null)), 2), y = (q) => y1 - ((q - sc.lo) / (sc.hi - sc.lo)) * (y1 - y0), x = (t) => x0 + ((t - t0) / (t1 - t0)) * (x1 - x0);
    band(c, sc, y, x0, x1, a.tempMin, a.tempMax); grid(c, sc, y, x0, x1, "°");
    w.days.forEach((d) => { c.strokeStyle = C.line; c.beginPath(); c.moveTo(x(d.from), y0); c.lineTo(x(d.from), y1); c.stroke(); txt(c, dayName(d.from).replace(/ \S+$/, ""), (x(d.from) + x(d.to)) / 2, h - 12, { align: "center", color: C.ink }); });
    path(c, Q, x, y, 100 * 60000, C.in, [6, 4]); path(c, P, x, y, 100 * 60000, C.ok);
  }
  function hourChart(c, h, w, a) {
    base(c, h, a.name + " · un día típico (promedio de la semana por hora)");
    legend(c, [[a.label, C.ok], [a.otherLabel, C.in, [6, 4]]]);
    const mk = (k) => a.hours.filter((q) => !nil(q[k])).map((q) => ({ t: q.h, v: q[k] })), P = mk("temp"), Q = mk("other");
    if (!P.length && !Q.length) return none(c, h);
    const x0 = 58, x1 = W - 24, y0 = 58, y1 = h - 34, sc = scale(P.concat(Q).map((p) => p.v), 2), y = (q) => y1 - ((q - sc.lo) / (sc.hi - sc.lo)) * (y1 - y0), x = (t) => x0 + (t / 23) * (x1 - x0);
    band(c, sc, y, x0, x1, a.tempMin, a.tempMax); grid(c, sc, y, x0, x1, "°");
    for (let q = 0; q < 24; q += 3) txt(c, p2(q) + ":00", x(q), h - 12, { align: "center", color: C.ink });
    path(c, Q, x, y, 1, C.in, [6, 4]); path(c, P, x, y, 1, C.ok);
  }
  function covChart(c, h, w) {
    base(c, h, "Horas con vigilancia cada día", "De 24 horas posibles. Lo que falta son horas sin ninguna lectura.");
    const x0 = 58, x1 = W - 14, y0 = 74, y1 = h - 34, y = (q) => y1 - (q / 24) * (y1 - y0), bw = (x1 - x0) / w.days.length;
    grid(c, { lo: 0, hi: 24, step: 6 }, y, x0, x1, " h");
    w.days.forEach((d, i) => { const v = w.dayCov[i], cx = x0 + bw * (i + 0.5); txt(c, dayName(d.from).replace(/ \S+$/, ""), cx, h - 12, { align: "center", color: C.ink }); if (v == null) return; c.fillStyle = v >= 21.6 ? C.ok : v >= 12 ? C.warn : C.crit; c.fillRect(cx - 18, y(v), 36, y1 - y(v)); txt(c, n1(v, 0) + " h", cx, y(v) - 5, { align: "center", bold: true, color: C.ink }); });
  }
  function charts(w) {
    const out = [];
    w.sens.forEach((a, i) => {
      const t = a.name + ": ";
      out.push({ id: "temp" + i, s: a.id, h: 270, title: t + "temperatura de cada día", alt: t + "temperatura mínima, promedio y máxima de cada día (las cifras están en la tabla).", draw: (c) => rangeChart(c, 270, w, a, "temp", "°C", 1, a.tempMin, a.tempMax, a.name + " · temperatura de cada día, " + a.label, C.ok) });
      out.push({ id: "linea" + i, s: a.id, h: 260, title: t + "temperatura de la semana", alt: t + "temperatura de toda la semana, OUT e IN.", draw: (c) => lineChart(c, 260, w, a) });
      out.push({ id: "hora" + i, s: a.id, h: 230, title: t + "un día típico", alt: t + "temperatura promedio por hora del día.", draw: (c) => hourChart(c, 230, w, a) });
      out.push({ id: "hum" + i, s: a.id, h: 250, title: t + "humedad de cada día", alt: t + "humedad mínima, promedio y máxima de cada día.", draw: (c) => rangeChart(c, 250, w, a, "hum", "%", 0, a.humMin, a.humMax, a.name + " · humedad de cada día", C.hum) });
    });
    out.push({ id: "horas", s: null, h: 230, title: "Horas con vigilancia cada día", alt: "Horas con lecturas de cada día.", draw: (c) => covChart(c, 230, w) });
    return out.map((g) => Object.assign({ w: W }, g));
  }

  /** Parte un texto en renglones que caben en el ancho dado. */
  function wrap(c, s, width, max) {
    const out = []; let line = "";
    s.split(" ").forEach((p) => { const t = line ? line + " " + p : p; if (line && c.measureText(t).width > width) { out.push(line); line = p; } else line = t; });
    out.push(line);
    if (out.length > max) { out.length = max; out[max - 1] = out[max - 1].replace(/[ ,;.]+$/, "") + "…"; }
    return out;
  }
  /** Imagen resumen: cifras de cada caja, temperatura por día y qué revisar. Pensada para verse en el celular. */
  function poster(w) {
    const acts = w.actions.slice(0, 4), top = 76, card = 92, chart = 250, h = top + 34 + w.sens.length * (card + chart + 14) + 40 + acts.length * 38 + 34;
    return { w: W, h, draw: (c) => {
      c.fillStyle = C.bg; c.fillRect(0, 0, W, h); c.fillStyle = C.brand; c.fillRect(0, 0, W, 64);
      txt(c, "Informe semanal · cajas de grillos", 16, 28, { bold: true, size: 20, color: "#fff" }); txt(c, period(w), 16, 50, { size: 14, color: "#DDEBD8" });
      txt(c, w.total ? "Vigilancia: " + Math.round(w.covered / HOUR) + " de " + Math.round(w.spanMs / HOUR) + " horas (" + Math.round(w.coveredPct) + " %)" : "Sin lecturas en toda la semana", 16, top + 18, { bold: true, size: 15, color: !w.total || w.coveredPct < 60 ? C.crit : w.coveredPct < 90 ? C.warn : C.ok });
      let y = top + 34;
      w.sens.forEach((a) => {
        const inside = (o, m) => (m ? Math.round(100 - pct(o, m)) + " %" : "–");
        c.fillStyle = "#fff"; c.fillRect(12, y, W - 24, card + chart); txt(c, a.name, 24, y + 24, { bold: true, size: 17, color: C.brand });
        [["Temperatura", n1(a.temp.mean) + " °C", "de " + n1(a.temp.min) + " a " + n1(a.temp.max)], ["Dentro del límite", a.hasLimits ? inside(a.above + a.below, a.measured) : "–", a.hasLimits ? lim(a.tempMin, a.tempMax, "°C") : "sin límites"], ["Humedad", n1(a.hum.mean, 0) + " %", "de " + n1(a.hum.min, 0) + " a " + n1(a.hum.max, 0)], ["Lecturas confiables", a.reliablePct == null ? "–" : Math.round(a.reliablePct) + " %", a.total.toLocaleString("es-CO") + " lecturas"]].forEach((k, i) => {
          const x = 24 + i * 150; txt(c, k[0], x, y + 44, { size: 12 }); txt(c, k[1], x, y + 67, { bold: true, size: 21, color: i === 1 && a.hasLimits && a.measured && pct(a.above + a.below, a.measured) >= 10 ? C.crit : C.ink }); txt(c, k[2], x, y + 84, { size: 12 });
        });
        c.save(); c.translate(20, y + card); c.scale(0.9375, 0.9375); rangeChart(c, 262, w, a, "temp", "°C", 1, a.tempMin, a.tempMax, "Temperatura de cada día, " + a.label, C.ok); c.restore();
        y += card + chart + 14;
      });
      txt(c, "Qué revisar", 16, y + 20, { bold: true, size: 17, color: C.brand }); y += 40;
      acts.forEach((s, i) => { txt(c, "", 0, 0, { size: 13.5 }); wrap(c, i + 1 + ". " + s, W - 36, 2).forEach((l, k) => txt(c, l, k ? 32 : 16, y + k * 17, { size: 13.5, color: C.ink })); y += 38; });
      txt(c, "Describe lo que midió la cámara; no afirma causas. El detalle va en el PDF.", 16, h - 12, { size: 11 });
    } };
  }
  function caption(w) {
    const f = w.findings.filter((x) => x.level === "crit" || x.level === "warn"), use = f.length ? f : w.findings.slice(0, 2);
    let o = "📋 Informe semanal · " + period(w);
    use.forEach((x) => { const l = "\n• " + x.text; if (o.length + l.length < 980) o += l; });
    return o;
  }

  // ─────────────────────────── texto y HTML ───────────────────────────
  const period = (w) => dayName(w.from) + " al " + dayName(w.to) + " de " + new Date(w.to).getFullYear();
  const outTxt = (d, a) => (a.hasLimits ? (d.eps.length ? dur(span(d.eps)) : d.measured ? "0" : "–") : "sin límites");
  const LV = { ok: C.ok, warn: C.warn, crit: C.crit, info: "#8FA68E" }, LT = { ok: "Bien", warn: "Atención", crit: "Importante", info: "Dato" };

  function html(w, o) {
    const img = o.img, T = 'style="border-collapse:collapse;width:100%;font-size:13px;background:#fff"', cell = "border:1px solid " + C.line + ";padding:5px 7px;", th = (s, l) => '<th style="' + cell + "background:#F5EED9;text-align:" + (l ? "left" : "right") + '">' + s + "</th>", td = (s, l, color) => '<td style="' + cell + "text-align:" + (l ? "left" : "right") + (color ? ";color:" + color + ";font-weight:bold" : "") + '">' + s + "</td>";
    const h2 = (s) => '<h2 style="color:' + C.brand + ";font-size:19px;margin:30px 0 8px;border-bottom:2px solid " + C.line + ';padding-bottom:4px">' + s + "</h2>", h3 = (s) => '<h3 style="font-size:15px;margin:20px 0 6px">' + s + "</h3>";
    const pic = (g) => '<img src="' + img(g.id) + '" alt="' + esc(g.alt) + '" width="640" style="display:block;width:100%;max-width:640px;height:auto;border:1px solid ' + C.line + ';border-radius:8px;margin:10px 0">';
    const li = (level, s) => '<div style="margin:6px 0;padding:8px 12px;background:#fff;border-left:5px solid ' + LV[level] + '"><b style="color:' + (level === "info" ? C.muted : LV[level]) + '">' + LT[level] + ":</b> " + esc(s) + "</div>";
    const G = charts(w);
    let b = '<h1 style="color:' + C.brand + ';font-size:24px;margin:0 0 4px">Informe semanal de las cajas de grillos</h1><p style="margin:0;color:' + C.muted + '">' + esc(period(w)) + " · " + w.total.toLocaleString("es-CO") + " lecturas de la cámara</p>";
    b += h2("En pocas palabras") + w.findings.map((f) => li(f.level, f.text)).join("");
    b += h2("Qué revisar") + '<ol style="padding-left:22px;margin:0">' + w.actions.map((a) => '<li style="margin:6px 0">' + esc(a) + "</li>").join("") + "</ol>";
    b += h2("Resumen por caja") + "<table " + T + "><tr>" + th("Caja", 1) + th("Temp. promedio") + th("Mín–máx") + th("Fuera de límite") + th("Humedad promedio") + th("Mín–máx") + th("Lecturas confiables") + "</tr>" +
      w.sens.map((a) => "<tr>" + td("<b>" + esc(a.name) + "</b>", 1) + td(n1(a.temp.mean) + " °C") + td(n1(a.temp.min) + "–" + n1(a.temp.max)) + td(a.hasLimits ? (a.measured ? dur(a.above + a.below) : "–") : "sin límites", 0, a.above + a.below > 0 ? C.crit : "") + td(n1(a.hum.mean, 0) + " %") + td(n1(a.hum.min, 0) + "–" + n1(a.hum.max, 0)) + td(a.reliablePct == null ? "–" : Math.round(a.reliablePct) + " %") + "</tr>").join("") + "</table>";
    w.sens.forEach((a) => {
      b += h2(esc(a.name)) + G.filter((g) => g.s === a.id).map(pic).join("") + h3("Cifras de cada día") + "<table " + T + "><tr>" + th("Día", 1) + th("Temp. promedio") + th("Mín–máx") + th("Fuera de límite") + th("Humedad") + th("Mín–máx") + th("Confiables") + "</tr>" +
        w.days.map((d) => { const x = d.sensors[a.id]; if (!x || !x.total) return "<tr>" + td(dayName(d.from), 1) + '<td colspan="6" style="' + cell + "color:" + C.muted + '">sin lecturas</td></tr>'; return "<tr>" + td(dayName(d.from), 1) + td(n1(x.temp.mean) + " °C") + td(n1(x.temp.min) + "–" + n1(x.temp.max)) + td(outTxt(x, a), 0, x.eps.length ? C.crit : "") + td(n1(x.hum.mean, 0) + " %") + td(n1(x.hum.min, 0) + "–" + n1(x.hum.max, 0)) + td(Math.round(pct(x.reliable, x.total)) + " %") + "</tr>"; }).join("") + "</table>";
    });
    b += h2("Qué pasó cada día") + pic(G[G.length - 1]);
    w.byDay.forEach((d) => { const max = o.full ? 1e9 : 12, its = d.items.slice(0, max); b += h3(dayName(d.from)) + (its.length ? '<ul style="margin:0;padding-left:20px">' + its.map((i) => '<li style="margin:4px 0' + (i.level === "crit" ? ";color:" + C.crit : "") + '">' + hhmm(i.ts) + " · " + esc(i.text) + "</li>").join("") + "</ul>" + (d.items.length > max ? "<p>… y " + (d.items.length - max) + " más en el informe adjunto.</p>" : "") : '<p style="margin:0">' + (d.cov ? "Sin novedades." : "Sin lecturas.") + "</p>"); });
    if (w.devices.length || w.alerts) b += h2("Equipos y alertas") + (w.devices.length ? "<table " + T + "><tr>" + th("Equipo", 1) + th("Encendidos") + th("Tiempo encendido") + th("Fallas") + "</tr>" + w.devices.map((d) => "<tr>" + td(esc(d.name) + (d.sim ? " (simulado)" : ""), 1) + td(d.ons) + td(dur(d.ms)) + td(d.bad, 0, d.bad ? C.crit : "") + "</tr>").join("") + "</table>" : "") + "<p>Alertas emitidas en la semana: " + w.alerts + "." + (w.devicesCut ? " El registro de equipos es muy largo y aquí solo están los movimientos más recientes." : "") + "</p>";
    if (o.full) w.sens.forEach((a) => { b += h2(esc(a.name) + " · promedio por hora del día") + "<table " + T + "><tr>" + th("Hora", 1) + th(a.label) + th(a.otherLabel) + th("Humedad") + th("Lecturas") + th("Confiables") + "</tr>" + a.hours.map((x) => "<tr>" + td(p2(x.h) + ":00", 1) + td(n1(x.temp)) + td(n1(x.other)) + td(n1(x.hum, 0)) + td(x.n) + td(x.n ? Math.round(pct(x.rel, x.n)) + " %" : "–") + "</tr>").join("") + "</table>"; });
    b += h2("Cómo leer este informe") + '<p style="margin:0"><b>OUT</b> es la punta del cable, dentro de la caja. <b>IN</b> es el aire donde está el aparato. <b>Lectura confiable</b>: las cifras se leyeron con claridad; solo esas cuentan. <b>Fuera de límite</b>: tiempo con dos o más lecturas seguidas por fuera; una lectura suelta no se cuenta. El promedio de la semana es el promedio de los días.</p>';
    b += '<p style="margin-top:24px;color:' + C.muted + ';font-size:12px">BioTeva Monitor ' + esc(o.version || "") + " · generado el " + esc(L.fmtDateTime(w.now)) + ". Describe lo que midió la cámara; no afirma causas ni efectos en los grillos." + (o.note ? " " + esc(o.note) : "") + "</p>";
    return '<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>BioTeva · Informe semanal ' + L.dayKey(w.from) + '</title><style>@page{size:A4;margin:12mm}@media print{*{-webkit-print-color-adjust:exact;print-color-adjust:exact}img,tr,li{break-inside:avoid}h2,h3{break-after:avoid}}</style></head><body style="margin:0;background:' + C.bg + '"><div style="max-width:680px;margin:0 auto;padding:20px 14px;color:' + C.ink + ';font:15px/1.5 Arial,Helvetica,sans-serif">' + b + "</div></body></html>";
  }
  function text(w) {
    const o = ["INFORME SEMANAL · " + period(w), "", "EN POCAS PALABRAS"].concat(w.findings.map((f) => "- " + f.text), ["", "QUÉ REVISAR"], w.actions.map((a, i) => i + 1 + ". " + a), ["", "QUÉ PASÓ CADA DÍA"]);
    w.byDay.forEach((d) => { o.push(dayName(d.from) + ":"); if (!d.items.length) o.push("  " + (d.cov ? "Sin novedades." : "Sin lecturas.")); d.items.slice(0, 12).forEach((i) => o.push("  " + hhmm(i.ts) + " " + i.text)); });
    return o.join("\n");
  }
  const subject = (w) => "Informe semanal de las cajas · " + period(w);

  root.MonWeekly = { day, week, html, text, charts, subject, poster, caption };
})(typeof self !== "undefined" ? self : globalThis);
