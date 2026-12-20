// kd.js (v0.7.0) — lapisan dashboard Knight DAC: tema, rotary knob, VU meter, konfigurasi OLED, ringkasan, info perangkat.
// Semua kontrol memakai logika yang SAMA dengan UI lama (event 'input' pada slider asli / perintah teks firmware); tidak ada kontrol palsu.
// Bagian murni (tanpa DOM) diekspor untuk tes Node: lihat module.exports di bawah.
(function (root) {
  'use strict';

  // =============== bagian murni ===============
  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const THEMES = ['dark', 'light', 'mono'];
  const THEME_COLOR = { dark: '#0a0f1e', light: '#edf0f7', mono: '#0c0c0c' };
  const cleanTheme = (t) => (THEMES.indexOf(t) >= 0 ? t : 'dark');

  // ---- knob: busur -135..+135 derajat (0 = atas, searah jarum jam); celah mati di bawah ----
  const KNOB_A0 = -135, KNOB_A1 = 135;
  const valueToAngle = (v, min, max) => KNOB_A0 + clamp((v - min) / (max - min), 0, 1) * (KNOB_A1 - KNOB_A0);
  function pointerAngle(cx, cy, x, y) {                 // derajat dari atas, searah jarum jam, -180..180
    return Math.atan2(x - cx, -(y - cy)) * 180 / Math.PI;
  }
  function angleToValue(a, min, max, step) {            // a dalam derajat; di luar busur -> ujung terdekat
    const t = clamp((a - KNOB_A0) / (KNOB_A1 - KNOB_A0), 0, 1);
    return snapValue(min + t * (max - min), min, max, step);
  }
  const angleToValueDead = angleToValue;                 // celah mati di bawah: nilai menempel ke ujung min/maks
  function snapValue(v, min, max, step) {
    const n = Math.round((v - min) / step);
    const dec = (String(step).split('.')[1] || '').length;
    return clamp(Number((min + n * step).toFixed(dec)), min, max);
  }
  function parseKnobInput(text, min, max, step) {        // nilai ketikan -> angka valid atau null
    const t = String(text).trim().replace(',', '.').replace(/[^0-9eE+\-.]/g, '');
    if (!/^[+-]?\d+(\.\d+)?$/.test(t)) return null;
    const v = Number(t);
    if (!isFinite(v) || v < min - 1e-9 || v > max + 1e-9) return null;
    return snapValue(v, min, max, step);
  }

  // ---- katalog fungsi knob: HANYA yang didukung firmware (diikat ke slider asli) ----
  const KNOB_FUNCS = [
    { id: 'pre',   label: 'Preamp Gain',       sld: 'sldPre',    unit: 'dB', dec: 1, get: (s) => s.pre / 10 },
    { id: 'bal',   label: 'Balance L/R',       sld: 'sldBal',    unit: 'dB', dec: 1, get: (s) => s.bal / 10 },
    { id: 'cf',    label: 'Crossfeed',         sld: 'sldCf',     unit: '%',  dec: 0, get: (s) => s.cf },
    { id: 'night', label: 'Night Mode',        sld: 'sldNight',  unit: '%',  dec: 0, get: (s) => s.ngt },
    { id: 'limth', label: 'Limiter Threshold', sld: 'sldLimTh',  unit: 'dB', dec: 1, get: (s) => s.limTh / 10 },
    { id: 'fade',  label: 'Soft Fade',         sld: 'sldFade',   unit: 'ms', dec: 0, get: (s) => s.fadeMs },
    { id: 'bri',   label: 'OLED Brightness',   sld: 'sldBri',    unit: '%',  dec: 0, get: (s) => s.bri },
    { id: 'vus',   label: 'OLED VU Sensitivity', sld: 'sldVuSens', unit: '%', dec: 0, get: (s) => s.vuSens }
  ];
  const KNOB_STYLES = ['arc', 'dial', 'flat'];
  const KNOB_MAX = 12;
  const defaultKnobs = () => ['pre', 'bal', 'cf', 'limth'].map((fn) => ({ fn, size: 96, style: 'arc' }));
  function sanitizeKnobs(list) {
    if (!Array.isArray(list)) return defaultKnobs();
    const ids = KNOB_FUNCS.map((f) => f.id), out = [];
    list.forEach((k) => {
      if (!k || ids.indexOf(k.fn) < 0 || out.length >= KNOB_MAX) return;
      out.push({ fn: k.fn, size: clamp(Math.round(Number(k.size) || 96), 64, 160), style: KNOB_STYLES.indexOf(k.style) >= 0 ? k.style : 'arc' });
    });
    return out;                                          // daftar kosong sah (pengguna menghapus semua knob)
  }

  // ---- VU: dB & balistik jarum ----
  const VU_MIN_DB = -30, VU_MAX_DB = 0;
  const ampToDb = (permil) => 20 * Math.log10(Math.max(permil, 0.01) / 1000);
  const dbToFrac = (db) => clamp((db - VU_MIN_DB) / (VU_MAX_DB - VU_MIN_DB), 0, 1);
  const RESP = { vu: { rise: 300, fall: 300 }, fast: { rise: 60, fall: 120 }, ppm: { rise: 12, fall: 1500 } };
  function needleStep(cur, target, dtMs, resp) {          // 0..1; konstanta waktu naik/turun
    const tau = target > cur ? resp.rise : resp.fall;
    return cur + (target - cur) * (1 - Math.exp(-dtMs / Math.max(1, tau)));
  }
  function stepPeakHold(p, v, nowMs, holdMs) {            // p = {v,t}
    if (v >= p.v) { p.v = v; p.t = nowMs; } else if (nowMs - p.t > holdMs) p.v = Math.max(v, p.v - 0.012);
    return p;
  }

  // ---- OLED: tabel pilihan (harus sama dengan oled_cfg.h) & pembangun perintah ----
  const OLED_LAYOUTS = [['CLASSIC', 'Classic'], ['VUPEAK', 'VU + Peak'], ['ANALYZER', 'Analyzer 3-pita'], ['INFO', 'Audio Information'], ['SYSTEM', 'System Monitoring'], ['COMPACT', 'Compact'], ['CUSTOM', 'Custom']];
  const OLED_INFO = [['Nama preset', 0x01], ['Format (bit / kHz)', 0x02], ['Laju PCM & USB', 0x04], ['Penanda peak hold', 0x08], ['Baris status bawah', 0x10], ['Penanda BYP / PRT', 0x20]];
  const OLED_ITEMS = ['(kosong)', 'Preset', 'Format', 'Laju PCM / USB', 'Status EQ / LIM / CF', 'CPU', 'Beban DSP & ring', 'Proteksi', 'Keluaran', 'Error buffer'];
  const OLED_CYCLES = [0, 3, 5, 8, 10, 15, 30, 60];
  const REFRESH_NAMES = ['NORMAL', 'ECO', 'FAST'];
  const MAXU = { dim: 120, sleep: 250 };
  // Validasi sisi web (firmware tetap memvalidasi ulang). Mengembalikan teks perintah atau null bila tidak valid.
  function oledCmd(kind, a, b, c, d) {
    switch (kind) {
      case 'layout': return OLED_LAYOUTS.some((l) => l[0] === a) ? 'OLED LAYOUT ' + a : null;
      case 'timeout': { const x = Number(a), y = Number(b); return Number.isInteger(x) && Number.isInteger(y) && x >= 3 && x <= MAXU.dim && y >= x + 2 && y <= MAXU.sleep ? `OLED TIMEOUT ${x} ${y}` : null; }
      case 'cycle': { const x = Number(a); return x === 0 || (Number.isInteger(x) && x >= 3 && x <= 60) ? 'OLED CYCLE ' + x : null; }
      case 'pages': { const x = Number(a); return Number.isInteger(x) && x >= 1 && x <= 127 ? 'OLED PAGES ' + x : null; }
      case 'info': { const x = Number(a); return Number.isInteger(x) && x >= 0 && x <= 63 ? 'OLED INFO ' + x : null; }
      case 'sens': { const x = Number(a); return Number.isInteger(x) && x >= 5 && x <= 40 ? 'OLED SENS ' + x : null; }
      case 'refresh': return REFRESH_NAMES.indexOf(a) >= 0 ? 'OLED REFRESH ' + a : null;
      case 'custom': { const v = [a, b, c, d].map(Number); return v.every((x) => Number.isInteger(x) && x >= 0 && x < OLED_ITEMS.length) ? 'OLED CUSTOM ' + v.join(' ') : null; }
      case 'default': return 'OLED DEFAULT';
      default: return null;
    }
  }
  // Pesan firmware {"t":"oled",...} -> objek ternormalisasi, atau null bila tidak valid
  function parseOled(m) {
    if (!m || m.t !== 'oled' || !Array.isArray(m.cus) || m.cus.length !== 4) return null;
    const ok = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
    if (!ok(m.lay, 0, OLED_LAYOUTS.length - 1) || !ok(m.dim, 3, 120) || !ok(m.slp, 5, 250) || !(m.cyc === 0 || ok(m.cyc, 3, 60)) || !ok(m.pg, 1, 127) || !ok(m.inf, 0, 63) || !ok(m.sens, 5, 40) || !ok(m.ref, 0, 2)) return null;
    if (!m.cus.every((x) => ok(x, 0, OLED_ITEMS.length - 1))) return null;
    return { layout: m.lay, dim: m.dim, sleep: m.slp, cycle: m.cyc, pages: m.pg, info: m.inf, sens: m.sens, refresh: m.ref, custom: m.cus.slice(), scr: m.scr, ok: !!m.ok, ana: !!m.ana, anaOff: !!m.anaOff };
  }
  const oledEqual = (a, b) => !!a && !!b && ['layout', 'dim', 'sleep', 'cycle', 'pages', 'info', 'sens', 'refresh'].every((k) => a[k] === b[k]) && a.custom.join() === b.custom.join();

  // ---- preset EQ web (gain dB per band 31..16k; hanya mengisi gain, DSP tidak berubah) ----
  const EQ_PRESETS = [
    ['Flat', [0, 0, 0, 0, 0, 0, 0, 0, 0, 0]], ['Bass Boost', [6, 5, 4, 2, 0, 0, 0, 0, 0, 0]], ['Treble Boost', [0, 0, 0, 0, 0, 0, 1, 3, 4, 5]],
    ['Vocal', [-2, -1, 0, 1, 2, 3, 3, 1, 0, -1]], ['V-Shape', [5, 4, 2, 0, -2, -2, 0, 2, 4, 5]], ['Loudness', [5, 4, 2, 0, -1, 0, 1, 3, 4, 3]],
    ['Warm', [3, 3, 2, 1, 0, 0, -1, -2, -3, -3]], ['Bright', [-2, -1, 0, 0, 0, 1, 2, 3, 4, 4]]
  ];
  const eqPresetTo01dB = (g) => g.map((x) => Math.round(clamp(x, -12, 12) * 10));

  const api = { clamp, cleanTheme, THEMES, valueToAngle, pointerAngle, angleToValue, angleToValueDead, snapValue, parseKnobInput, KNOB_FUNCS, KNOB_MAX, defaultKnobs, sanitizeKnobs,
    ampToDb, dbToFrac, needleStep, stepPeakHold, RESP, oledCmd, parseOled, oledEqual, OLED_LAYOUTS, OLED_INFO, OLED_ITEMS, EQ_PRESETS, eqPresetTo01dB };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (!root || !root.document) return;
  root.KnightKD = Object.assign({ mount }, api);

  // =============== bagian DOM ===============
  function mount(kd) {
    const doc = root.document, $ = kd.$;
    const store = { get(k) { try { return root.localStorage.getItem(k); } catch (e) { return null; } }, set(k, v) { try { root.localStorage.setItem(k, v); } catch (e) {} }, del(k) { try { root.localStorage.removeItem(k); } catch (e) {} } };
    const cv = (n) => root.getComputedStyle(doc.documentElement).getPropertyValue(n).trim() || '#888';
    const el = (tag, props, kids) => { const e = doc.createElement(tag); Object.assign(e, props || {}); (kids || []).forEach((k) => e.appendChild(typeof k === 'string' ? doc.createTextNode(k) : k)); return e; };
    const st = () => kd.getState();
    const dpr = () => Math.min(2, root.devicePixelRatio || 1);
    const sized = (c, w, h) => { const r = dpr(); c.width = Math.round(w * r); c.height = Math.round(h * r); c.style.width = w + 'px'; c.style.height = h + 'px'; const g = c.getContext('2d'); g.setTransform(r, 0, 0, r, 0, 0); return g; };

    // ---------- tema ----------
    function applyTheme(t) {
      t = cleanTheme(t);
      doc.documentElement.dataset.theme = t;
      store.set('kd.theme', t);
      const m = doc.querySelector('meta[name="theme-color"]'); if (m) m.setAttribute('content', THEME_COLOR[t]);
      doc.querySelectorAll('.kd-theme').forEach((b) => b.classList.toggle('active', b.dataset.theme === t));
      root.dispatchEvent(new root.Event('kd:theme'));
      redrawAll();
    }
    doc.querySelectorAll('.kd-theme').forEach((b) => { b.onclick = () => applyTheme(b.dataset.theme); });

    // ---------- rotary knob ----------
    let knobs = sanitizeKnobs((() => { try { return JSON.parse(store.get('kd.knobs') || 'null'); } catch (e) { return null; } })());
    let selKnob = -1, editing = false;
    const fnOf = (id) => KNOB_FUNCS.find((f) => f.id === id);
    const saveKnobs = () => store.set('kd.knobs', JSON.stringify(knobs));
    const sld = (f) => $(f.sld);
    const fmtVal = (f, v) => (f.unit === 'dB' && v > 0 ? '+' : '') + v.toFixed(f.dec) + ' ' + f.unit;
    function knobValue(f) { const s = st(); const v = s && s.pre !== undefined ? f.get(s) : Number(sld(f).value); return Number.isFinite(v) ? v : Number(sld(f).value); }
    function setKnob(f, v) {                               // memakai handler slider asli: state, throttle kirim, auto-save, enable otomatis
      const e = sld(f); e.value = String(v); e.dispatchEvent(new root.Event('input', { bubbles: true }));
    }
    function drawKnob(k, c, val, animV) {
      const f = fnOf(k.fn), e = sld(f), min = Number(e.min), max = Number(e.max);
      const S = k.size, g = sized(c, S, S), cx = S / 2, cy = S / 2, R = S * 0.42, lw = Math.max(4, S * 0.075);
      const a0 = (KNOB_A0 - 90) * Math.PI / 180, a1 = (KNOB_A1 - 90) * Math.PI / 180, av = (valueToAngle(animV, min, max) - 90) * Math.PI / 180;
      g.clearRect(0, 0, S, S);
      if (k.style === 'dial') { g.fillStyle = cv('--panel2'); g.beginPath(); g.arc(cx, cy, S * 0.46, 0, 7); g.fill(); g.strokeStyle = cv('--line'); g.lineWidth = 2; g.stroke(); }
      g.lineCap = 'round'; g.lineWidth = lw;
      g.strokeStyle = cv('--line'); g.beginPath(); g.arc(cx, cy, R, a0, a1); g.stroke();
      const zeroFrac = (min < 0 && max > 0) ? (0 - min) / (max - min) : 0;
      const az = (KNOB_A0 + zeroFrac * (KNOB_A1 - KNOB_A0) - 90) * Math.PI / 180;
      g.strokeStyle = cv('--accent'); g.beginPath(); g.arc(cx, cy, R, Math.min(az, av), Math.max(az, av)); g.stroke();
      if (k.style !== 'flat') {                            // tanda skala
        g.lineWidth = 1; g.strokeStyle = cv('--muted');
        for (let i = 0; i <= 10; i++) { const a = (KNOB_A0 + i * (KNOB_A1 - KNOB_A0) / 10 - 90) * Math.PI / 180; g.beginPath(); g.moveTo(cx + Math.cos(a) * (R + lw * 0.9), cy + Math.sin(a) * (R + lw * 0.9)); g.lineTo(cx + Math.cos(a) * (R + lw * 1.5), cy + Math.sin(a) * (R + lw * 1.5)); g.stroke(); }
      }
      g.lineWidth = Math.max(3, S * 0.04); g.strokeStyle = cv('--fg'); g.beginPath(); g.moveTo(cx + Math.cos(av) * R * 0.45, cy + Math.sin(av) * R * 0.45); g.lineTo(cx + Math.cos(av) * R * 0.92, cy + Math.sin(av) * R * 0.92); g.stroke();
      g.fillStyle = cv('--accent'); g.beginPath(); g.arc(cx, cy, Math.max(3, S * 0.05), 0, 7); g.fill();
    }
    const kn = [];                                          // {k, c, valEl, cur, tgt, raf}
    function renderKnobs() {
      const host = $('knobPanel'); host.innerHTML = ''; kn.length = 0;
      if (!knobs.length) host.appendChild(el('div', { className: 'note', textContent: 'Tidak ada knob. Tekan "ATUR KNOB" untuk menambah.' }));
      knobs.forEach((k, idx) => {
        const f = fnOf(k.fn), e = sld(f), min = Number(e.min), max = Number(e.max), step = Number(e.step) || 1, def = Number(e.defaultValue);
        const c = el('canvas', { tabIndex: 0 }); c.setAttribute('role', 'slider'); c.setAttribute('aria-label', f.label); c.setAttribute('aria-valuemin', min); c.setAttribute('aria-valuemax', max);
        const valEl = el('div', { className: 'kv2', title: 'Ketuk untuk mengetik nilai' });
        const wrap = el('div', { className: 'knob' + (idx === selKnob ? ' sel' : '') }, [c, el('div', { className: 'kl', textContent: f.label }), valEl]);
        const o = { k, c, valEl, cur: knobValue(f), tgt: knobValue(f), raf: 0, f, min, max, step, def };
        kn.push(o); host.appendChild(wrap);
        const paint = () => { drawKnob(k, c, o.cur, o.cur); valEl.textContent = fmtVal(f, o.tgt); c.setAttribute('aria-valuenow', o.tgt); };
        o.paint = paint; paint();
        const commit = (v) => { v = snapValue(v, min, max, step); if (v === o.tgt) return; o.tgt = v; tween(o); setKnob(f, v); };
        let drag = null;
        c.addEventListener('pointerdown', (ev) => { c.setPointerCapture(ev.pointerId); drag = { x: ev.clientX, y: ev.clientY, t: Date.now(), moved: false }; ev.preventDefault(); });
        c.addEventListener('pointermove', (ev) => {
          if (!drag) return;
          if (Math.hypot(ev.clientX - drag.x, ev.clientY - drag.y) > 4) drag.moved = true;
          if (!drag.moved) return;
          const r = c.getBoundingClientRect();
          commit(angleToValueDead(pointerAngle(r.left + r.width / 2, r.top + r.height / 2, ev.clientX, ev.clientY), min, max, step));
        });
        const end = (ev) => { if (drag && !drag.moved && Date.now() - drag.t < 400) { selKnob = idx; editing = true; renderKnobs(); renderEditor(); } drag = null; try { c.releasePointerCapture(ev.pointerId); } catch (e) {} };
        c.addEventListener('pointerup', end); c.addEventListener('pointercancel', () => { drag = null; });
        c.addEventListener('wheel', (ev) => { ev.preventDefault(); commit(o.tgt + (ev.deltaY < 0 ? 1 : -1) * step); }, { passive: false });
        c.addEventListener('keydown', (ev) => {
          const d = { ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1, PageUp: 5, PageDown: -5 }[ev.key];
          if (d) { ev.preventDefault(); commit(o.tgt + d * step); } else if (ev.key === 'Home') commit(min); else if (ev.key === 'End') commit(max);
        });
        c.addEventListener('dblclick', () => { commit(def); kd.showToast('RESET ' + f.label.toUpperCase()); });
        valEl.addEventListener('click', () => {
          const inp = el('input', { className: 'txt-input', value: String(o.tgt), size: 6 }); inp.style.cssText = 'text-align:center;text-transform:none;width:84px;padding:3px';
          valEl.replaceWith(inp); inp.focus(); inp.select();
          let done = false;
          const fin = (ok) => { if (done) return; done = true; if (ok) { const v = parseKnobInput(inp.value, min, max, step); if (v === null) kd.showToast(`NILAI ${min}..${max} ${f.unit}`); else commit(v); } inp.replaceWith(valEl); paint(); };
          inp.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') fin(true); else if (ev.key === 'Escape') fin(false); });
          inp.addEventListener('blur', () => fin(true));
        });
      });
    }
    function tween(o) {                                     // animasi halus hanya selama ada selisih
      if (o.raf) return;
      const stepf = () => {
        const d = o.tgt - o.cur;
        if (Math.abs(d) < (o.max - o.min) / 800) { o.cur = o.tgt; o.raf = 0; } else { o.cur += d * 0.35; o.raf = root.requestAnimationFrame(stepf); }
        o.paint();
      };
      o.raf = root.requestAnimationFrame(stepf);
    }
    function syncKnobs() { kn.forEach((o) => { const v = knobValue(o.f); if (v !== o.tgt) { o.tgt = v; tween(o); } else o.valEl.textContent = fmtVal(o.f, v); }); }
    function renderEditor() {
      const box = $('knobEdit'); box.classList.toggle('show', editing); box.innerHTML = '';
      if (!editing) return;
      const fsel = (cur) => { const s = el('select', { className: 'txt-input' }); KNOB_FUNCS.forEach((f) => s.appendChild(el('option', { value: f.id, textContent: f.label, selected: f.id === cur }))); return s; };
      const add = fsel(); const addUsed = () => { const used = knobs.map((k) => k.fn); const free = KNOB_FUNCS.find((f) => used.indexOf(f.id) < 0); if (free) add.value = free.id; };
      addUsed();
      box.appendChild(el('label', {}, ['Tambah knob', add]));
      const bAdd = el('button', { className: 'btn btn-sm', type: 'button', textContent: 'TAMBAH' });
      bAdd.onclick = () => { if (knobs.length >= KNOB_MAX) return kd.showToast('MAKSIMAL ' + KNOB_MAX + ' KNOB'); if (knobs.some((k) => k.fn === add.value)) return kd.showToast('FUNGSI SUDAH ADA'); knobs.push({ fn: add.value, size: 96, style: 'arc' }); selKnob = knobs.length - 1; saveKnobs(); renderKnobs(); renderEditor(); };
      box.appendChild(bAdd);
      if (selKnob >= 0 && knobs[selKnob]) {
        const k = knobs[selKnob];
        const fs = fsel(k.fn);
        fs.onchange = () => { if (knobs.some((x, i) => i !== selKnob && x.fn === fs.value)) { fs.value = k.fn; return kd.showToast('FUNGSI SUDAH ADA'); } k.fn = fs.value; saveKnobs(); renderKnobs(); };
        const sz = el('input', { type: 'range', min: 64, max: 160, step: 8, value: k.size }); sz.oninput = () => { k.size = Number(sz.value); saveKnobs(); renderKnobs(); };
        const sty = el('select', { className: 'txt-input' }); KNOB_STYLES.forEach((x) => sty.appendChild(el('option', { value: x, textContent: { arc: 'Busur', dial: 'Piringan', flat: 'Polos' }[x], selected: x === k.style }))); sty.onchange = () => { k.style = sty.value; saveKnobs(); renderKnobs(); };
        const mv = (d) => () => { const j = selKnob + d; if (j < 0 || j >= knobs.length) return; [knobs[selKnob], knobs[j]] = [knobs[j], knobs[selKnob]]; selKnob = j; saveKnobs(); renderKnobs(); renderEditor(); };
        const bL = el('button', { className: 'btn btn-sm', type: 'button', textContent: '◀ GESER' }), bR = el('button', { className: 'btn btn-sm', type: 'button', textContent: 'GESER ▶' });
        bL.onclick = mv(-1); bR.onclick = mv(1);
        const bDel = el('button', { className: 'btn btn-sm btn-danger', type: 'button', textContent: 'HAPUS KNOB' });
        bDel.onclick = () => { knobs.splice(selKnob, 1); selKnob = -1; saveKnobs(); renderKnobs(); renderEditor(); };
        const bReset = el('button', { className: 'btn btn-sm', type: 'button', textContent: 'RESET NILAI' });
        bReset.onclick = () => { const f = fnOf(k.fn); setKnob(f, Number(sld(f).defaultValue)); };
        [el('label', {}, ['Fungsi', fs]), el('label', {}, ['Ukuran', sz]), el('label', {}, ['Tampilan', sty]), bL, bR, bReset, bDel].forEach((n) => box.appendChild(n));
      } else box.appendChild(el('span', { className: 'note', textContent: 'Klik sebuah knob untuk mengatur fungsi, ukuran, tampilan, dan urutannya.' }));
    }
    $('knobEditBtn').onclick = () => { editing = !editing; if (!editing) selKnob = -1; renderKnobs(); renderEditor(); };
    $('knobDefault').onclick = () => { knobs = defaultKnobs(); selKnob = -1; saveKnobs(); renderKnobs(); renderEditor(); kd.showToast('KNOB KEMBALI KE DEFAULT'); };

    // ---------- VU meter ----------
    let vuView = store.get('kd.vuview') || 'analog', vuResp = store.get('kd.vuresp') || 'vu', vuOff = Number(store.get('kd.vusens') || 0);
    if (['analog', 'digital', 'bar', 'peak', 'spec'].indexOf(vuView) < 0) vuView = 'analog';
    if (!RESP[vuResp]) vuResp = 'vu';
    vuOff = clamp(Number.isFinite(vuOff) ? vuOff : 0, -12, 12);
    const V = { l: 0, r: 0, nl: 0, nr: 0, pl: { v: 0, t: 0 }, pr: { v: 0, t: 0 }, maxDb: [-99, -99], clip: 0, last: 0, t0: 0, act: false };
    const vuDb = (permil) => ampToDb(permil) + vuOff;
    kd.on('vu', (m) => { V.l = m.l; V.r = m.r; V.last = Date.now(); V.act = !!m.act; if (m.l >= 1000 || m.r >= 1000) V.clip++; V.maxDb[0] = Math.max(V.maxDb[0], ampToDb(m.l)); V.maxDb[1] = Math.max(V.maxDb[1], ampToDb(m.r)); histPush(m); });
    let vuCanv = [];
    function buildVu() {
      const w = $('vuWrap'); w.innerHTML = ''; vuCanv = [];
      const n = vuView === 'analog' ? 2 : 1;
      for (let i = 0; i < n; i++) { const c = el('canvas'); w.appendChild(c); vuCanv.push(c); }
      if (vuView === 'peak') { vuCanv[0].onclick = () => { V.maxDb = [-99, -99]; V.clip = 0; }; }
      $('vuTabs').querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.v === vuView));
      $('vuResp').querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.r === vuResp));
    }
    $('vuTabs').querySelectorAll('button').forEach((b) => { b.onclick = () => { vuView = b.dataset.v; store.set('kd.vuview', vuView); buildVu(); }; });
    $('vuResp').querySelectorAll('button').forEach((b) => { b.onclick = () => { vuResp = b.dataset.r; store.set('kd.vuresp', vuResp); buildVu(); }; });
    $('vuSens').value = vuOff; $('vuSensVal').textContent = (vuOff > 0 ? '+' : '') + vuOff + ' dB';
    $('vuSens').oninput = () => { vuOff = Number($('vuSens').value); store.set('kd.vusens', vuOff); $('vuSensVal').textContent = (vuOff > 0 ? '+' : '') + vuOff + ' dB'; };

    const SCALE = [-30, -20, -10, -6, -3, 0];
    function analogMeter(c, frac, peakFrac, label, clipped) {
      const W = 300, H = 180, g = sized(c, W, H), mono = doc.documentElement.dataset.theme === 'mono', light = doc.documentElement.dataset.theme === 'light';
      const cx = W / 2, cy = H * 1.02, R = H * 0.86, a0 = -50, a1 = 50;       // sapuan jarum ±50°
      const ang = (f) => (a0 + f * (a1 - a0) - 90) * Math.PI / 180;
      const face = mono ? '#ececec' : (light ? '#fbf6e6' : '#151d36'), ink = mono ? '#111' : (light ? '#2a2418' : '#dfe6ff'), red = mono ? '#111' : '#d83a2f';
      g.clearRect(0, 0, W, H);
      if (mono) { const bg = g.createLinearGradient(0, 0, 0, H); bg.addColorStop(0, '#3a3a3a'); bg.addColorStop(1, '#141414'); g.fillStyle = bg; } else g.fillStyle = cv('--panel2');
      g.fillRect(0, 0, W, H);
      g.fillStyle = face; g.beginPath(); g.roundRect ? g.roundRect(8, 8, W - 16, H - 16, 12) : g.rect(8, 8, W - 16, H - 16); g.fill();
      g.save(); g.beginPath(); g.rect(8, 8, W - 16, H - 16); g.clip();
      // busur skala (zona merah/tebal di -6..0 dB)
      g.lineWidth = 2; g.strokeStyle = ink; g.beginPath(); g.arc(cx, cy, R, ang(0), ang(dbToFrac(-6))); g.stroke();
      g.lineWidth = mono ? 7 : 5; g.strokeStyle = red; g.beginPath(); g.arc(cx, cy, R, ang(dbToFrac(-6)), ang(1)); g.stroke();
      g.fillStyle = ink; g.font = 'bold 11px ui-monospace, Menlo, monospace'; g.textAlign = 'center';
      for (let db = VU_MIN_DB; db <= 0; db += 2) {
        const f = dbToFrac(db), major = SCALE.indexOf(db) >= 0, a = ang(f), r1 = R - (major ? 14 : 7);
        g.lineWidth = major ? 2 : 1; g.strokeStyle = db > -6 ? red : ink; g.beginPath(); g.moveTo(cx + Math.cos(a) * R, cy + Math.sin(a) * R); g.lineTo(cx + Math.cos(a) * r1, cy + Math.sin(a) * r1); g.stroke();
        if (major) { g.fillStyle = db > -6 ? red : ink; g.fillText(String(db), cx + Math.cos(a) * (R - 26), cy + Math.sin(a) * (R - 26) + 4); }
      }
      g.fillStyle = ink; g.font = 'bold 13px system-ui'; g.fillText(mono ? 'VU' : 'dBFS', cx, H * 0.50); g.font = '11px system-ui'; g.fillText(label, 26, 28);
      // penunjuk puncak (tahan)
      const pa = ang(peakFrac); g.lineWidth = 3; g.strokeStyle = mono ? '#777' : cv('--accent'); g.beginPath(); g.moveTo(cx + Math.cos(pa) * (R + 2), cy + Math.sin(pa) * (R + 2)); g.lineTo(cx + Math.cos(pa) * (R - 12), cy + Math.sin(pa) * (R - 12)); g.stroke();
      // jarum
      const na = ang(frac); g.lineWidth = 2.2; g.strokeStyle = mono ? '#000' : (light ? '#1b1b1b' : '#ff6a3d'); g.beginPath(); g.moveTo(cx, cy); g.lineTo(cx + Math.cos(na) * (R - 4), cy + Math.sin(na) * (R - 4)); g.stroke();
      g.fillStyle = ink; g.beginPath(); g.arc(cx, cy, 6, 0, 7); g.fill();
      g.restore();
      if (mono) { const gl = g.createLinearGradient(0, 8, 0, H); gl.addColorStop(0, 'rgba(255,255,255,.35)'); gl.addColorStop(0.45, 'rgba(255,255,255,0)'); g.fillStyle = gl; g.fillRect(8, 8, W - 16, H - 16); g.strokeStyle = '#000'; g.lineWidth = 3; g.strokeRect(8, 8, W - 16, H - 16); }
      g.beginPath(); g.arc(W - 24, 26, 6, 0, 7); g.fillStyle = clipped ? '#ff2d2d' : (mono ? '#999' : '#3a3f55'); g.fill();   // indikator puncak
    }
    function drawVu(now) {
      const dt = Math.min(100, now - (V.t0 || now)); V.t0 = now;
      const live = Date.now() - V.last < 1500;
      const tl = live ? V.l : 0, tr = live ? V.r : 0;
      const fl = dbToFrac(vuDb(tl)), fr = dbToFrac(vuDb(tr));
      V.nl = needleStep(V.nl, fl, dt, RESP[vuResp]); V.nr = needleStep(V.nr, fr, dt, RESP[vuResp]);
      stepPeakHold(V.pl, fl, now, 1500); stepPeakHold(V.pr, fr, now, 1500);
      const badge = $('vuBadge'); badge.textContent = live ? (V.act ? 'STREAMING' : 'STANDBY') : 'menunggu data';
      const [cl, cr] = vuCanv;
      if (vuView === 'analog') { analogMeter(cl, V.nl, V.pl.v, 'L', tl >= 1000); analogMeter(cr, V.nr, V.pr.v, 'R', tr >= 1000); return; }
      const W = Math.max(240, Math.min(900, $('vuWrap').clientWidth || 320)), H = vuView === 'digital' ? 120 : (vuView === 'spec' ? 150 : 100), g = sized(cl, W, H);
      g.fillStyle = cv('--cv-bg'); g.fillRect(0, 0, W, H); g.font = '12px ui-monospace, Menlo, monospace'; g.textBaseline = 'middle';
      const lab = (t, x, y, col) => { g.fillStyle = col || cv('--cv-text'); g.fillText(t, x, y); };
      const grad = (x, w) => { const gr = g.createLinearGradient(x, 0, x + w, 0); gr.addColorStop(0, cv('--vu-a')); gr.addColorStop(0.65, cv('--vu-a')); gr.addColorStop(0.85, cv('--vu-b')); gr.addColorStop(1, cv('--vu-c')); return gr; };
      const dbTxt = (permil) => { const d = vuDb(permil); return permil < 1 ? ' -∞ ' : (d >= 0 ? '+' : '') + d.toFixed(1); };
      if (vuView === 'bar' || vuView === 'peak') {
        const x0 = 28, w = W - x0 - 12;
        [[fl, V.pl.v, 'L', tl], [fr, V.pr.v, 'R', tr]].forEach((r, i) => {
          const y = 14 + i * 34; lab(r[2], 8, y + 9);
          g.fillStyle = cv('--panel2'); g.fillRect(x0, y, w, 18); g.fillStyle = grad(x0, w); g.fillRect(x0, y, w * (vuView === 'bar' ? V['n' + r[2].toLowerCase()] : r[0]), 18);
          g.fillStyle = cv('--cv-fg'); g.fillRect(x0 + w * r[1] - 1, y - 2, 3, 22);
        });
        SCALE.forEach((db) => { const x = x0 + w * dbToFrac(db); g.fillStyle = cv('--cv-grid2'); g.fillRect(x, 78, 1, 6); lab(String(db), x - 8, 92); });
        if (vuView === 'peak') { lab(`PUNCAK  L ${V.maxDb[0] < -90 ? '-∞' : V.maxDb[0].toFixed(1)}  R ${V.maxDb[1] < -90 ? '-∞' : V.maxDb[1].toFixed(1)} dBFS   CLIP ${V.clip}  (klik = reset)`, 8, H - 4, cv('--cv-fg')); }
      } else if (vuView === 'digital') {
        [[tl, V.pl.v, 'L', 12], [tr, V.pr.v, 'R', 64]].forEach((r) => {
          g.fillStyle = cv('--cv-fg'); g.font = 'bold 26px ui-monospace, Menlo, monospace'; g.fillText(r[2] + ' ' + dbTxt(r[0]), 10, r[3] + 18); g.font = '12px ui-monospace, Menlo, monospace';
          const segs = 30, sx = 150, sw = (W - sx - 10) / segs;
          for (let s = 0; s < segs; s++) { const on = (s + 1) / segs <= dbToFrac(vuDb(r[0])) + 0.0001; g.fillStyle = on ? (s > segs * 0.85 ? cv('--vu-c') : s > segs * 0.65 ? cv('--vu-b') : cv('--vu-a')) : cv('--cv-grid'); g.fillRect(sx + s * sw, r[3] + 4, sw - 2, 28); }
        });
      } else {                                                           // spektrum 3 pita dari Audio Analyzer (bukan FFT)
        const bw = (id) => { const e = $(id); return e ? clamp(parseFloat(e.style.width) || 0, 0, 100) : 0; };
        const bands = [['BASS', bw('aiBarBass')], ['MID', bw('aiBarMid')], ['TREBLE', bw('aiBarTre')]], on = $('aiBtnAna') && /ON/.test($('aiBtnAna').textContent) && !/OFF/.test($('aiBtnAna').textContent);
        bands.forEach((b, i) => { const bx = 20 + i * ((W - 40) / 3), bwid = (W - 40) / 3 - 20, h = (H - 40) * b[1] / 100; g.fillStyle = cv('--cv-line'); g.fillRect(bx, H - 24 - h, bwid, h); lab(b[0], bx + bwid / 2 - 14, H - 10); });
        lab(on ? 'Energi 3 pita (Audio Analyzer ringan)' : 'Audio Analyzer OFF: nyalakan di halaman Audio Analyzer', 8, 10);
      }
    }
    let raf = 0;
    function loop(now) {
      raf = 0;
      if (doc.hidden || kd.page() !== 'vu' && kd.page() !== 'ovw') return;
      if (kd.page() === 'vu' && now - (loop.t || 0) >= 30) { loop.t = now; drawVu(now); }
      if (kd.page() === 'ovw' && now - (loop.o || 0) >= 200) { loop.o = now; drawOv(); }
      raf = root.requestAnimationFrame(loop);
    }
    const kick = () => { if (!raf && !doc.hidden) raf = root.requestAnimationFrame(loop); };
    doc.addEventListener('visibilitychange', kick); kd.on('page', kick);

    // ---------- ringkasan, riwayat, info perangkat ----------
    const H = { lv: [], c0: [], c1: [], pk: 0 };
    function histPush(m) { H.pk = Math.max(H.pk, Math.max(m.l, m.r)); }
    let lastSys = null, oled = null, bootAt = 0;
    kd.on('sys', (m) => {
      lastSys = m; H.lv.push(H.pk); H.pk = 0; H.c0.push(m.c0 / 10); H.c1.push(m.c1 / 10);
      [H.lv, H.c0, H.c1].forEach((a) => { if (a.length > 60) a.shift(); });
      renderOv(); renderSysExtra(m); renderDev();
    });
    ['stateSynced', 'ext', 'vu', 'oled'].forEach((e) => kd.on(e, () => { renderOv(); renderDev(); }));
    const bar = (id, pct, warn, bad) => { const e = $(id); if (!e) return; e.style.width = clamp(pct, 0, 100) + '%'; e.className = pct >= bad ? 'bad' : pct >= warn ? 'warn' : ''; };
    const T = (id, v) => { const e = $(id); if (e && e.textContent !== v) e.textContent = v; };
    function renderOv() {
      const s = st() || {}, on = kd.isConnected();
      T('ovConn', on ? 'Terhubung' : 'Terputus'); T('ovConnSub', on ? 'WebUSB aktif' : 'Klik HUBUNGKAN');
      const bits = (lastSys && lastSys.bits) || 24, sr = s.sr || 0;
      T('ovFmt', sr ? `${bits}-bit / ${(sr / 1000).toFixed(1)} kHz` : '-'); T('ovFmtSub', 'Stereo PCM • UAC2');
      T('ovStream', V.last && Date.now() - V.last < 1500 ? (V.act ? 'STREAMING' : 'STANDBY') : 'STANDBY');
      if (lastSys) {
        T('ovUsb', lastSys.kbs ? lastSys.kbs + ' KB/s' : '0 KB/s'); T('ovUsbSub', lastSys.kbs && sr ? Math.round(sr * bits * 2 / 1000) + ' kbps PCM' : 'tidak ada aliran');
        T('ovCpu', `${Math.round(lastSys.c0 / 10)}% / ${Math.round(lastSys.c1 / 10)}%`); T('ovCpuSub', `Core 0 / Core 1 • ${s.ckh ? Math.round(s.ckh / 1000) : '-'} MHz`);
        bar('ovC0', lastSys.c0 / 10, 70, 90); bar('ovC1', lastSys.c1 / 10, 70, 90);
        if (lastSys.ring !== undefined) { T('ovBuf', Math.round(lastSys.ring / 10) + '%'); T('ovBufSub', 'ring • drift ' + ['stabil', 'gabung', 'sisip'][lastSys.dst] + ' • und ' + lastSys.und); bar('ovBufBar', lastSys.ring / 10, 80, 92); }
        else { T('ovBuf', lastSys.und + ' und'); T('ovBufSub', 'firmware lama: tanpa data ring'); }
      }
      const dm = ['NORMAL', 'BIT-PERFECT', 'BYPASS (PROTEKSI)'][s.dm] || (s.byp ? 'BYPASS' : '-');
      T('ovDsp', s.pen !== undefined ? dm : (s.byp ? 'BYPASS' : 'AKTIF')); T('ovDspSub', `EQ ${s.eqEn ? 'ON' : 'OFF'} • LIM ${s.limEn ? ['', 'SOFT', 'HARD'][s.limM] || 'ON' : 'OFF'} • CF ${s.cfEn ? 'ON' : 'OFF'}`);
      T('ovPreset', s.names ? (s.names[s.preset] || 'P' + (s.preset + 1)) : '-'); T('ovPresetSub', s.preset !== undefined ? 'Slot ' + (s.preset + 1) : '-');
      T('ovOled', oled ? OLED_LAYOUTS[oled.layout][1] : '-'); T('ovOledSub', oled ? 'Layar ' + ['NORMAL', 'DIM', 'SLEEP', 'OFF'][oled.scr] + (oled.ok ? '' : ' • tidak terdeteksi') : 'menunggu firmware');
      T('sideVer', s.ver ? 'FW v' + s.ver : '');
    }
    function drawOv() {
      const c = $('ovCanvas'); if (!c) return; const W = Math.max(300, c.parentNode.clientWidth - 28), Ht = 180, g = sized(c, W, Ht);
      g.fillStyle = cv('--cv-bg'); g.fillRect(0, 0, W, Ht);
      g.strokeStyle = cv('--cv-grid'); g.lineWidth = 1; for (let i = 1; i < 4; i++) { g.beginPath(); g.moveTo(0, i * Ht / 4); g.lineTo(W, i * Ht / 4); g.stroke(); }
      const line = (a, col, max, dash, wid) => { if (a.length < 2) return; g.setLineDash(dash || []); g.strokeStyle = col; g.lineWidth = wid || 2; g.beginPath(); a.forEach((v, i) => { const x = i * W / 59, y = Ht - 4 - clamp(v / max, 0, 1) * (Ht - 8); i ? g.lineTo(x, y) : g.moveTo(x, y); }); g.stroke(); g.setLineDash([]); };
      line(H.lv, cv('--vu-b'), 1000, [], 2); line(H.c0, cv('--cv-line'), 100, [6, 5], 2); line(H.c1, cv('--cv-fg'), 100, [], 2);
      g.fillStyle = cv('--cv-text'); g.font = '10px system-ui'; g.fillText('100%', 4, 11); g.fillText('0', 4, Ht - 4);
    }
    function renderSysExtra(m) {
      if (m.ring === undefined) { ['bfRing', 'bfDrift', 'bfMerge', 'bfIns'].forEach((i) => T(i, '-')); T('bfBadge', 'firmware lama'); T('bfErr', `${m.und} / ${m.late} / ${m.ovf}`); return; }
      T('bfRing', Math.round(m.ring / 10) + '%'); bar('bfRingBar', m.ring / 10, 80, 92);
      T('bfDrift', ['Stabil', 'Menggabung frame (ring penuh)', 'Menyisip frame (ring kosong)'][m.dst] || '-'); T('bfMerge', String(m.dmg)); T('bfIns', String(m.dins));
      T('bfErr', `${m.und} / ${m.late} / ${m.ovf}`); T('bfBadge', m.und || m.ovf ? 'ADA ERROR' : 'SEHAT');
      const b = $('bfBadge'); if (b) b.className = 'badge ' + (m.und || m.ovf ? 'bad' : 'ok');
    }
    function renderDev() {
      const s = st() || {}; if (!kd.isConnected() && !lastSys) return;
      T('dvBadge', kd.isConnected() ? 'TERHUBUNG' : 'TERPUTUS'); T('dvFw', s.ver ? 'v' + s.ver : '-'); T('dvOut', s.out === 1 ? 'PICO PWM' : (s.out === 0 ? 'PCM5102A (I2S)' : '-'));
      T('dvClk', s.ckh ? `${Math.round(s.ckh / 1000)} / ${s.bkh ? Math.round(s.bkh / 1000) : '-'} MHz` : '-'); T('dvSafe', s.sm === undefined ? '-' : (s.sm & 1 ? 'AKTIF (boot berikut 240 MHz)' : 'tidak aktif'));
      if (lastSys) { T('dvOled', lastSys.oled ? 'Terdeteksi' : 'Tidak terdeteksi'); T('dvTemp', lastSys.temp + ' °C'); const u = lastSys.up; T('dvUp', `${Math.floor(u / 3600)}j ${Math.floor(u / 60) % 60}m ${u % 60}d`); T('dvHeap', (lastSys.heap / 1024).toFixed(0) + ' KB'); T('dvWdt', lastSys.wdt + ' kali'); }
    }

    // ---------- preset EQ web ----------
    const ps = $('eqPresetSel'); EQ_PRESETS.forEach((p, i) => ps.appendChild(el('option', { value: String(i), textContent: p[0] })));
    $('eqPresetApply').onclick = () => {
      const s = st(); if (!s || !Array.isArray(s.eq)) return;
      const p = EQ_PRESETS[Number(ps.value)]; if (!p) return;
      s.eq = eqPresetTo01dB(p[1]); s.eqEn = p[0] === 'Flat' ? 0 : 1;
      kd.sync(); kd.sendEq(); kd.sendCmd(`EQ ${s.eqEn ? 'ON' : 'OFF'}`); kd.markDirty(); kd.showToast('EQ: ' + p[0].toUpperCase());
    };

    // ---------- konfigurasi OLED ----------
    const O = { want: null, pend: 0, tm: 0, supported: null, built: false };
    function oledSend(cmd) {
      if (!cmd) return kd.showToast('NILAI OLED TIDAK VALID');
      kd.sendCmd(cmd); O.pend++; setOledBadge('mengirim…');
      root.clearTimeout(O.tm); O.tm = root.setTimeout(() => { if (O.pend) { O.pend = 0; setOledBadge('TIDAK ADA KONFIRMASI', 'bad'); kd.sendCmd('GET_OLED'); } }, 1800);
      kd.markDirty();
    }
    function setOledBadge(t, cls) { const b = $('oledSync'); b.textContent = t; b.className = 'badge' + (cls ? ' ' + cls : ''); }
    const oledDeb = {};
    const later = (key, fn, ms) => { root.clearTimeout(oledDeb[key]); oledDeb[key] = root.setTimeout(fn, ms || 350); };
    function buildOled() {
      const lay = $('oledLayout'); OLED_LAYOUTS.forEach((l) => lay.appendChild(el('option', { value: l[0], textContent: l[1] })));
      lay.onchange = () => oledSend(oledCmd('layout', lay.value));
      const cyc = $('oledCycle'); OLED_CYCLES.forEach((n) => cyc.appendChild(el('option', { value: String(n), textContent: n ? `tiap ${n} dtk` : 'Mati (layout tetap)' })));
      cyc.onchange = () => oledSend(oledCmd('cycle', cyc.value));
      $('oledRefresh').onchange = () => oledSend(oledCmd('refresh', $('oledRefresh').value));
      const sendTo = () => later('to', () => oledSend(oledCmd('timeout', $('oledDim').value, $('oledSleep').value)));
      $('oledDim').oninput = sendTo; $('oledSleep').oninput = sendTo;
      $('oledSens').oninput = () => { $('oledSensVal').textContent = Number($('oledSens').value) * 10 + '%'; later('sens', () => oledSend(oledCmd('sens', $('oledSens').value)), 250); };
      OLED_INFO.forEach((it, i) => { const cb = el('input', { type: 'checkbox', id: 'oledInf' + i }); cb.onchange = () => later('inf', () => oledSend(oledCmd('info', infoMask())), 200); $('oledInfo').appendChild(el('label', { className: 'chk' }, [cb, it[0]])); });
      OLED_LAYOUTS.forEach((l, i) => { const cb = el('input', { type: 'checkbox', id: 'oledPg' + i }); cb.onchange = () => { const m = pageMask(); if (!m) { cb.checked = true; return kd.showToast('MINIMAL 1 HALAMAN'); } later('pg', () => oledSend(oledCmd('pages', m)), 200); }; $('oledPages').appendChild(el('label', { className: 'chk' }, [cb, l[1]])); });
      for (let i = 0; i < 4; i++) { const s = el('select', { className: 'txt-input', id: 'oledCus' + i }); OLED_ITEMS.forEach((n, j) => s.appendChild(el('option', { value: String(j), textContent: n }))); s.onchange = () => later('cus', () => oledSend(oledCmd('custom', ...[0, 1, 2, 3].map((x) => $('oledCus' + x).value))), 200); $('oledCustom').appendChild(el('label', {}, ['Baris ' + (i + 1), s])); }
      $('oledDefault').onclick = () => oledSend(oledCmd('default'));
      $('oledAna').onclick = () => { const on = !(oled && oled.ana); kd.sendCmd('ANA ' + (on ? 'ON' : 'OFF')); O.pend++; setOledBadge('mengirim…'); };
      O.built = true;
    }
    const infoMask = () => OLED_INFO.reduce((m, it, i) => m | ($('oledInf' + i).checked ? it[1] : 0), 0);
    const pageMask = () => OLED_LAYOUTS.reduce((m, l, i) => m | ($('oledPg' + i).checked ? 1 << i : 0), 0);
    function renderOled(o) {
      const act = doc.activeElement && doc.activeElement.id;
      if (act !== 'oledLayout') $('oledLayout').value = OLED_LAYOUTS[o.layout][0];
      if (act !== 'oledCycle') $('oledCycle').value = String(o.cycle);
      if (act !== 'oledRefresh') $('oledRefresh').value = REFRESH_NAMES[o.refresh];
      if (act !== 'oledDim') $('oledDim').value = o.dim; if (act !== 'oledSleep') $('oledSleep').value = o.sleep;
      if (act !== 'oledSens') $('oledSens').value = o.sens; $('oledSensVal').textContent = o.sens * 10 + '%';
      OLED_INFO.forEach((it, i) => { $('oledInf' + i).checked = !!(o.info & it[1]); });
      OLED_LAYOUTS.forEach((l, i) => { $('oledPg' + i).checked = !!(o.pages & (1 << i)); });
      o.custom.forEach((v, i) => { if (act !== 'oledCus' + i) $('oledCus' + i).value = String(v); });
      $('oledAna').textContent = 'ANALYZER: ' + (o.ana ? 'ON' : (o.anaOff ? 'AUTO-OFF (beban tinggi)' : 'OFF'));
      $('oledAna').classList.toggle('active', o.ana);
    }
    kd.on('oled', (m) => {
      const o = parseOled(m);
      if (!o) return setOledBadge('RESPONS TIDAK VALID', 'bad');
      oled = o; O.supported = true; O.pend = Math.max(0, O.pend - 1); root.clearTimeout(O.tm);
      if (!O.built) buildOled();
      renderOled(o); setOledBadge('SINKRON DENGAN PERANGKAT', 'ok'); setControlsDisabled(false); renderOv();
    });
    function setControlsDisabled(d) { $('oledCard').querySelectorAll('input,select,button').forEach((e) => { e.disabled = d; }); }
    kd.on('stateSynced', () => {
      if (!O.built) buildOled();
      if (O.supported === null) { root.clearTimeout(O.cap); O.cap = root.setTimeout(() => { if (!oled) { O.supported = false; setControlsDisabled(true); setOledBadge('FIRMWARE BELUM MENDUKUNG (butuh v0.7.0)', 'bad'); } }, 2500); }
    });
    // pratinjau perkiraan (data live); layar asli digambar firmware
    function drawPrev() {
      const c = $('oledPrev'); if (!c || kd.page() !== 'oled' || !oled) return; const g = c.getContext('2d'), s = st() || {};
      g.fillStyle = '#000'; g.fillRect(0, 0, 128, 64); g.fillStyle = '#fff'; g.strokeStyle = '#fff'; g.font = '8px monospace'; g.textBaseline = 'top';
      const bits = (lastSys && lastSys.bits) || 24, sr = s.sr || 48000, fmt = `${bits}-BIT ${(sr / 1000).toFixed(1)} kHz`;
      const bars = (y, h) => [[V.l, y], [V.r, y + h + 3]].forEach((b) => { g.strokeRect(0.5, b[1] + 0.5, 127, h); g.fillRect(2, b[1] + 2, 124 * clamp(b[0] * ((s.vuSens || 100) / 100) / 1000, 0, 1), h - 3); });
      const L = OLED_LAYOUTS[oled.layout][0];
      const txt = (t, x, y) => g.fillText(t, x, y);
      if (L === 'VUPEAK') { txt('VU PEAK', 0, 0); bars(12, 14); txt('-dB 20 12 6 3 0', 0, 54); }
      else if (L === 'ANALYZER') { txt('3-BAND', 0, 0); txt(oled.ana ? 'bass / mid / treble' : 'ANALYZER OFF', 0, 28); }
      else if (L === 'INFO') { txt('PCM DAC', 0, 0); g.font = '16px monospace'; txt((sr / 1000).toFixed(1) + 'kHz', 0, 12); g.font = '8px monospace'; txt(bits + '-BIT STEREO PCM', 0, 32); }
      else if (L === 'SYSTEM') { txt(`SYS ${s.ckh ? Math.round(s.ckh / 1000) : '-'}MHz`, 0, 0); txt('C0', 0, 10); txt('C1', 0, 20); if (lastSys) { g.fillRect(14, 11, 86 * clamp(lastSys.c0 / 1000, 0, 1), 6); g.fillRect(14, 21, 86 * clamp(lastSys.c1 / 1000, 0, 1), 6); } }
      else if (L === 'COMPACT') { txt('PCM DAC', 0, 0); txt(fmt, 0, 10); bars(24, 8); }
      else if (L === 'CUSTOM') oled.custom.forEach((n, i) => { if (n) txt(OLED_ITEMS[n], 0, i * 10); });
      else { txt('PCM DAC', 0, 0); txt(fmt, 0, 9); bars(26, 7); txt(`EQ:${s.eqEn ? 'ON' : 'OF'}`, 0, 54); }
    }
    root.setInterval(() => { if (!doc.hidden) drawPrev(); }, 500);

    // ---------- pengaturan lokal & awal ----------
    $('kdResetLocal').onclick = () => { ['kd.theme', 'kd.knobs', 'kd.vuview', 'kd.vuresp', 'kd.vusens', 'kd.page', 'kd.fx'].forEach((k) => store.del(k)); if (root.__fx) root.__fx.reset(); knobs = defaultKnobs(); vuView = 'analog'; vuResp = 'vu'; vuOff = 0; $('vuSens').value = 0; $('vuSensVal').textContent = '0 dB'; applyTheme('dark'); renderKnobs(); buildVu(); kd.showToast('TAMPILAN WEB DIRESET'); };
    kd.on('stateSynced', () => { syncKnobs(); });
    kd.on('page', (p) => { if (p === 'ctl') { renderKnobs(); } if (p === 'vu') buildVu(); });
    function redrawAll() { if (kd.page() === 'ctl') renderKnobs(); if (kd.page() === 'vu') drawVu(root.performance.now()); if (kd.page() === 'ovw') drawOv(); }
    applyTheme(cleanTheme(doc.documentElement.dataset.theme));
    renderKnobs(); renderEditor(); buildVu(); renderOv(); kick();
    root.__kdApi = { applyTheme, getKnobs: () => knobs, getOled: () => oled, state: V };
  }
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this));
