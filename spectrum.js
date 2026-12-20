/* spectrum.js (Fase 2) — spektrum 32 band log (20 Hz–20 kHz) di Overview dari capture audio browser (getDisplayMedia + AnalyserNode/FFT).
 * Kurva EQ (KnightProfile.eqResponseDb = model koefisien firmware) ditumpuk sebagai PREDIKSI: garis EQ + kontur "sesudah EQ" di atas tiap bar.
 * Yang ditangkap adalah audio SUMBER di PC/HP (sebelum EQ firmware), bukan keluaran Pico. Tidak ada library; tanpa jaringan.
 * Hemat daya: rAF hanya berjalan saat capture aktif/kurva bergerak DAN kartu tampil DAN tab terlihat. prefers-reduced-motion: tanpa fall-off/peak-hold, 15 fps.
 * Inti (pemetaan bin->band, bar, prediksi) murni tanpa DOM agar bisa diuji di Node. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.KnightSpectrum = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const N_BANDS = 32, F_MIN = 20, F_MAX = 20000, FFT_SIZE = 8192, DB_FLOOR = -80, DB_TOP = 0, EQ_RANGE = 18, LINE_N = 96;
  const PRED_KEY = 'knightdac.ovSpPred';
  const LOGMIN = Math.log10(F_MIN), LOGSPAN = Math.log10(F_MAX) - LOGMIN;
  const FREQ_TICKS = [[20, '20'], [50, '50'], [100, '100'], [200, '200'], [500, '500'], [1000, '1k'], [2000, '2k'], [5000, '5k'], [10000, '10k'], [20000, '20k']];
  const DB_TICKS = [0, -20, -40, -60, -80];
  const OPT = { fall: 34, hold: 600, peakFall: 18 };     // dB/dtk, ms, dB/dtk

  // ---------------- inti ----------------
  function bandEdges(n) { n = n || N_BANDS; const e = []; for (let i = 0; i <= n; i++) e.push(Math.pow(10, LOGMIN + LOGSPAN * i / n)); return e; }
  function bandCenters(n) { const e = bandEdges(n), c = []; for (let i = 0; i < e.length - 1; i++) c.push(Math.sqrt(e[i] * e[i + 1])); return c; }
  function bandOf(f, n) { n = n || N_BANDS; if (!(f >= F_MIN && f < F_MAX)) return -1; return Math.min(n - 1, Math.floor((Math.log10(f) - LOGMIN) / LOGSPAN * n)); }
  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

  // Peta bin FFT -> band untuk (sr, fftSize). Band sempit di bawah resolusi bin diinterpolasi antar dua bin; band di atas Nyquist = lantai.
  function makeMap(sr, fftSize, n) {
    n = n || N_BANDS; fftSize = fftSize || FFT_SIZE;
    const half = fftSize / 2, binHz = sr / fftSize, e = bandEdges(n), c = bandCenters(n);
    const lo = new Int32Array(n), hi = new Int32Array(n), fr = new Float32Array(n);
    for (let k = 0; k < n; k++) {
      if (e[k] >= sr / 2) { lo[k] = -1; hi[k] = -1; fr[k] = 0; continue; }
      let a = Math.max(1, Math.ceil(e[k] / binHz)), b = Math.min(half, Math.ceil(e[k + 1] / binHz));
      if (b > a) { lo[k] = a; hi[k] = b; fr[k] = -1; }
      else { const pos = c[k] / binHz, i0 = Math.max(1, Math.min(half - 2, Math.floor(pos))); lo[k] = i0; hi[k] = i0 + 1; fr[k] = clamp(pos - i0, 0, 1); }
    }
    return { n, sr, fftSize, lo, hi, fr };
  }
  // db: dB per bin (AnalyserNode.getFloatFrequencyData). out: Float32Array(n). Band lebar: rata-rata DAYA; band sempit: interpolasi dB.
  function binsToBands(map, db, out) {
    const bad = DB_FLOOR - 20, rd = (i) => { const v = db[i]; return Number.isFinite(v) ? v : bad; };
    for (let k = 0; k < map.n; k++) {
      let v;
      if (map.lo[k] < 0) v = DB_FLOOR;
      else if (map.fr[k] < 0) { let s = 0; const a = map.lo[k], b = map.hi[k]; for (let i = a; i < b; i++) s += Math.exp(rd(i) * 0.23025850929940456); v = 10 * Math.log10(s / (b - a)); }
      else { const i0 = map.lo[k], a = rd(i0), b = rd(i0 + 1); v = a + (b - a) * map.fr[k]; }
      out[k] = clamp(Number.isFinite(v) ? v : DB_FLOOR, DB_FLOOR, DB_TOP);
    }
    return out;
  }
  function makeBars(n) { n = n || N_BANDS; return { level: new Float32Array(n).fill(DB_FLOOR), peak: new Float32Array(n).fill(DB_FLOOR), hold: new Float32Array(n) }; }
  // Satu langkah bar: naik seketika, turun halus (fall-off); peak-hold lalu jatuh. dt dalam detik. smooth=false (reduced motion): ikut input, tanpa peak.
  function stepBars(st, input, dt, smooth, opt) {
    opt = opt || OPT;
    for (let k = 0; k < st.level.length; k++) {
      const x = clamp(input[k], DB_FLOOR, DB_TOP);
      if (!smooth) { st.level[k] = x; st.peak[k] = DB_FLOOR; st.hold[k] = 0; continue; }
      let l = st.level[k];
      l = x >= l ? x : Math.max(x, l - opt.fall * dt);
      st.level[k] = l;
      if (l >= st.peak[k]) { st.peak[k] = l; st.hold[k] = opt.hold; }
      else if (st.hold[k] > 0) st.hold[k] -= dt * 1000;
      else st.peak[k] = Math.max(l, st.peak[k] - opt.peakFall * dt);
    }
  }
  function predictDb(levelDb, eqDb) { return clamp(levelDb + eqDb, DB_FLOOR, DB_TOP); }
  // Kurva EQ (dB) pada daftar frekuensi; EQ mati -> 0 (firmware: EQ OFF melewati filter).
  function eqAt(P, gains01, eqEn, sr, freqs) {
    const out = new Float32Array(freqs.length);
    if (!eqEn) return out;
    for (let i = 0; i < freqs.length; i++) out[i] = P.eqResponseDb(gains01, freqs[i], sr || P.DEFAULT_SR);
    return out;
  }
  function easeArr(cur, goal, a) {
    let rem = 0;
    for (let i = 0; i < cur.length; i++) { let n = cur[i] + (goal[i] - cur[i]) * a; if (Math.abs(goal[i] - n) < 0.02) n = goal[i]; cur[i] = n; rem = Math.max(rem, Math.abs(goal[i] - n)); }
    return rem;
  }
  function peakBand(level) { let bi = 0; for (let i = 1; i < level.length; i++) if (level[i] > level[bi]) bi = i; return bi; }
  function support(win) {
    const nav = win.navigator || {}, md = nav.mediaDevices;
    if (win.isSecureContext === false) return { ok: false, why: 'insecure', msg: 'Capture audio butuh koneksi aman (HTTPS atau localhost). Buka aplikasi lewat alamat HTTPS.' };
    if (!md || typeof md.getDisplayMedia !== 'function' || !(win.AudioContext || win.webkitAudioContext)) return { ok: false, why: 'unsupported', msg: 'Browser ini tidak mendukung capture audio (getDisplayMedia). Pakai Chrome atau Edge di komputer; Chrome Android dan iOS belum mendukung. Bagian lain aplikasi tetap berfungsi.' };
    return { ok: true, why: '', msg: '' };
  }
  function errMsg(e) {
    const n = e && e.name;
    if (n === 'NotAllowedError' || n === 'AbortError') return 'Izin capture ditolak atau dibatalkan. Tekan Mulai lagi, lalu pilih tab/layar yang memutar musik.';
    if (n === 'NotFoundError') return 'Tidak ada sumber yang bisa ditangkap.';
    if (n === 'NotSupportedError' || n === 'TypeError') return 'Browser ini tidak bisa menangkap audio dari sumber itu. Coba pilih tab Chrome dan centang bagikan audio tab.';
    return 'Capture gagal' + (n ? ' (' + n + ')' : '') + '. Coba lagi.';
  }
  const NO_AUDIO_MSG = 'Tidak ada audio yang dibagikan. Ulangi, pilih Tab Chrome lalu centang "Bagikan audio tab" (Windows/ChromeOS: layar penuh + audio sistem juga bisa).';
  const SILENT_MSG = 'Belum ada sinyal. Pastikan musik diputar di tab/layar yang dibagikan dan tidak di-mute.';
  const fmtHz = (f) => (f >= 1000 ? (Math.round(f / 100) / 10) + ' kHz' : Math.round(f) + ' Hz');

  // ---------------- gambar ----------------
  // o: {dpr, colors:{bg,grid,grid2,text,fg,line,fill,accent}, active, level, peak, showPeaks, pred, eqOn, eqBand, eqLine, lineFreqs, bandF}
  function draw(ctx, W, H, o) {
    const c = o.colors, pad = { l: 34, r: 30, t: 10, b: 20 }, pw = W - pad.l - pad.r, ph = H - pad.t - pad.b, n = N_BANDS;
    const X = (f) => pad.l + (Math.log10(f) - LOGMIN) / LOGSPAN * pw;
    const YD = (d) => pad.t + (DB_TOP - clamp(d, DB_FLOOR, DB_TOP)) / (DB_TOP - DB_FLOOR) * ph;
    const YE = (d) => pad.t + (EQ_RANGE - clamp(d, -EQ_RANGE, EQ_RANGE)) / (2 * EQ_RANGE) * ph;
    ctx.setTransform(o.dpr, 0, 0, o.dpr, 0, 0);
    ctx.fillStyle = c.bg; ctx.fillRect(0, 0, W, H);
    ctx.font = '10px monospace'; ctx.lineWidth = 1; ctx.setLineDash([]); ctx.textAlign = 'right';
    for (const d of DB_TICKS) { const y = Math.round(YD(d)) + 0.5; ctx.strokeStyle = c.grid; ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(pad.l + pw, y); ctx.stroke(); ctx.fillStyle = c.text; ctx.fillText(String(d), pad.l - 5, y + 3); }
    ctx.textAlign = 'center';
    for (const [f, lbl] of FREQ_TICKS) { const x = Math.round(X(f)) + 0.5; ctx.strokeStyle = c.grid; ctx.beginPath(); ctx.moveTo(x, pad.t); ctx.lineTo(x, pad.t + ph); ctx.stroke(); ctx.fillStyle = c.text; ctx.fillText(lbl, Math.min(Math.max(x, pad.l + 8), W - 12), pad.t + ph + 14); }
    ctx.strokeStyle = c.grid2; ctx.strokeRect(pad.l + 0.5, pad.t + 0.5, pw, ph);
    const e = bandEdges(n), base = pad.t + ph;
    if (o.active) {
      ctx.fillStyle = c.line; ctx.globalAlpha = 0.6;
      for (let k = 0; k < n; k++) { const x0 = X(e[k]) + 0.75, x1 = X(e[k + 1]) - 0.75, y = YD(o.level[k]); if (base - y > 0.5) ctx.fillRect(x0, y, Math.max(1, x1 - x0), base - y); }
      ctx.globalAlpha = 1; ctx.fillStyle = c.fg;
      if (o.showPeaks) for (let k = 0; k < n; k++) { if (o.peak[k] <= DB_FLOOR + 0.5) continue; const x0 = X(e[k]) + 0.75, x1 = X(e[k + 1]) - 0.75; ctx.fillRect(x0, YD(o.peak[k]) - 2, Math.max(1, x1 - x0), 2); }
      if (o.pred && o.eqOn) {   // kontur "sesudah EQ": level + gain EQ di tengah band (putus-putus + aksen)
        ctx.beginPath(); ctx.strokeStyle = c.accent; ctx.lineWidth = 1.6; ctx.setLineDash([5, 3]);
        for (let k = 0; k < n; k++) { const y = YD(predictDb(o.level[k], o.eqBand[k])), x0 = X(e[k]), x1 = X(e[k + 1]); if (k === 0) ctx.moveTo(x0, y); else ctx.lineTo(x0, y); ctx.lineTo(x1, y); }
        ctx.stroke(); ctx.setLineDash([]);
      }
    }
    if (o.pred) {   // kurva EQ (skala sendiri ±18 dB, label di kanan), selalu tampil agar prediksi terlihat walau capture mati
      ctx.beginPath(); ctx.strokeStyle = c.accent; ctx.lineWidth = o.eqOn ? 2 : 1.2; ctx.globalAlpha = o.eqOn ? 1 : 0.6;
      for (let i = 0; i < o.lineFreqs.length; i++) { const x = X(o.lineFreqs[i]), y = YE(o.eqLine[i]); if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y); }
      ctx.stroke(); ctx.globalAlpha = 1;
      ctx.fillStyle = c.accent; ctx.textAlign = 'left';
      for (const d of [12, 0, -12]) ctx.fillText((d > 0 ? '+' : '') + d, pad.l + pw + 4, YE(d) + 3);
    }
    ctx.textAlign = 'center'; ctx.fillStyle = c.text;
    if (!o.active) ctx.fillText('Spektrum belum aktif. Tekan Mulai capture audio.', pad.l + pw / 2, pad.t + ph / 2 - 4);
    if (o.pred && !o.eqOn) { ctx.textAlign = 'left'; ctx.fillText('EQ OFF · prediksi = flat', pad.l + 6, pad.t + 13); }
  }

  // ---------------- pemasangan ke DOM ----------------
  // env: {$, P (KnightProfile), win, getState, storage (opsional)}
  function mount(env) {
    const $ = env.$, P = env.P, win = env.win, doc = win.document;
    const cv = $('ovSpCanvas'), card = $('ovSpCard'), btn = $('ovSpBtn'), pbtn = $('ovSpPred'), badge = $('ovSpBadge'), msgEl = $('ovSpMsg'), info = $('ovSpInfo');
    if (!cv || !card || !btn || !P) return null;
    const bandF = bandCenters(), lineFreqs = (() => { const g = []; for (let i = 0; i < LINE_N; i++) g.push(Math.pow(10, LOGMIN + LOGSPAN * i / (LINE_N - 1))); return g; })();
    const bars = makeBars(), input = new Float32Array(N_BANDS).fill(DB_FLOOR);
    let eqBand = new Float32Array(N_BANDS), eqBandG = new Float32Array(N_BANDS), eqLine = new Float32Array(LINE_N), eqLineG = new Float32Array(LINE_N);
    let pred = true; try { pred = !(env.storage && env.storage.getItem(PRED_KEY) === '0'); } catch (e) { pred = true; }
    let actx = null, analyser = null, stream = null, src = null, data = null, map = null, capturing = false, starting = false;
    let raf = 0, last = 0, sig = '', timer = 0, frames = 0, draws = 0, eqOn = false, shown = false, silentMs = 0, silentShown = false, lastInfo = 0, lastDraw = 0, sup = support(win);

    const visible = () => card.classList.contains('show') && !doc.hidden;
    const reduced = () => { try { return !!(win.matchMedia && win.matchMedia('(prefers-reduced-motion: reduce)').matches); } catch (e) { return false; } };
    const cssVar = (n) => (win.getComputedStyle(doc.documentElement).getPropertyValue(n).trim() || '#888');
    const signature = () => { const s = env.getState(); return [(s.eq || []).join(','), s.eqEn, s.sr, pred ? 1 : 0, doc.documentElement.dataset.theme].join('|'); };
    const setMsg = (t, bad) => { msgEl.textContent = t || ''; msgEl.classList.toggle('bad', !!bad); };

    function render() {
      if (!visible()) return;
      const dpr = Math.min(win.devicePixelRatio || 1, 2), W = cv.clientWidth || 320, H = cv.clientHeight || 220;
      if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
      const ctx = cv.getContext('2d'); if (!ctx) return;
      draws++;
      draw(ctx, W, H, {
        dpr, active: capturing, level: bars.level, peak: bars.peak, showPeaks: !reduced(), pred, eqOn, eqBand, eqLine, lineFreqs, bandF,
        colors: { bg: cssVar('--cv-bg'), grid: cssVar('--cv-grid'), grid2: cssVar('--cv-grid2'), text: cssVar('--cv-text'), fg: cssVar('--cv-fg'), line: cssVar('--cv-line'), fill: cssVar('--cv-fill'), accent: cssVar('--accent') }
      });
    }
    function ui() {
      badge.textContent = capturing ? 'AKTIF' : starting ? 'MEMULAI' : 'MATI'; badge.className = 'badge' + (capturing ? ' ok' : '');
      btn.textContent = capturing ? 'Hentikan capture' : 'Mulai capture audio'; btn.setAttribute('aria-pressed', capturing ? 'true' : 'false'); btn.classList.toggle('active', capturing);
      btn.disabled = starting || !sup.ok;
      pbtn.setAttribute('aria-pressed', pred ? 'true' : 'false'); pbtn.classList.toggle('active', pred);
      cv.setAttribute('aria-label', 'Spektrum audio 32 band, 20 Hz sampai 20 kHz.' + (capturing ? ' Capture aktif.' : ' Capture mati.') + (pred ? ' Kurva EQ ditumpuk sebagai prediksi.' : ''));
    }
    function updInfo(force) {
      const now = win.performance && win.performance.now ? win.performance.now() : Date.now();
      if (!force && now - lastInfo < 250) return; lastInfo = now;
      if (!capturing) { info.textContent = 'Bar = level audio sumber (sebelum EQ firmware). Garis dan kontur putus-putus = prediksi sesudah EQ.'; return; }
      const b = peakBand(bars.level);
      info.textContent = bars.level[b] <= DB_FLOOR + 0.5 ? 'Menunggu sinyal.' : 'Terkuat: sekitar ' + fmtHz(bandF[b]) + ' (' + Math.round(bars.level[b]) + ' dB). Garis putus-putus = perkiraan sesudah EQ.';
    }
    function easeEq(dt) {
      const a = 1 - Math.exp(-dt / 70);
      return Math.max(easeArr(eqBand, eqBandG, a), easeArr(eqLine, eqLineG, a));
    }
    function snapEq() { eqBand.set(eqBandG); eqLine.set(eqLineG); }
    function tick(ts) {
      raf = 0;
      if (!visible()) { shown = false; snapEq(); last = 0; return; }   // tersembunyi: berhenti total (kamera/mic tidak dipakai; stream tetap hidup)
      if (capturing && reduced() && last && ts - last < 66) { raf = win.requestAnimationFrame(tick); return; }   // reduced motion: ~15 fps
      const dt = (last ? Math.min(160, ts - last) : 16) / 1000; last = ts; frames++;
      let moving = false;
      if (capturing && analyser) {
        analyser.getFloatFrequencyData(data);
        binsToBands(map, data, input);
        stepBars(bars, input, dt, !reduced());
        let loud = false; for (let k = 0; k < N_BANDS; k++) if (input[k] > DB_FLOOR + 3) { loud = true; break; }
        if (loud) { silentMs = 0; if (silentShown) { silentShown = false; setMsg(''); } } else { silentMs += dt * 1000; if (silentMs > 2500 && !silentShown) { silentShown = true; setMsg(SILENT_MSG, false); } }
        moving = true; updInfo(false);
      }
      const rem = reduced() ? (snapEq(), 0) : easeEq(dt * 1000);
      render();
      if (moving || rem > 0) raf = win.requestAnimationFrame(tick); else last = 0;
    }
    function kick() { if (!raf && visible()) raf = win.requestAnimationFrame(tick); }
    function invalidate() {
      sig = signature();
      const s = env.getState(), g = [];
      for (let i = 0; i < 10; i++) g.push(Number(s.eq && s.eq[i]) || 0);
      eqOn = !!s.eqEn;
      eqBandG = eqAt(P, g, eqOn, s.sr, bandF); eqLineG = eqAt(P, g, eqOn, s.sr, lineFreqs);
      ui(); updInfo(true);
      const v = visible(), fresh = v && !shown; shown = v;
      if (!v) { if (raf) { win.cancelAnimationFrame(raf); raf = 0; } snapEq(); last = 0; return; }
      if (fresh || reduced()) { snapEq(); render(); if (capturing) kick(); return; }
      kick();
    }
    function teardown() {
      capturing = false; starting = false; silentMs = 0; silentShown = false;
      try { if (src) src.disconnect(); } catch (e) { /* ignore */ }
      try { if (stream) stream.getTracks().forEach((t) => { try { t.stop(); } catch (e) { /* ignore */ } }); } catch (e) { /* ignore */ }
      try { if (actx && actx.close) actx.close().catch(() => {}); } catch (e) { /* ignore */ }
      actx = analyser = stream = src = data = map = null;
      bars.level.fill(DB_FLOOR); bars.peak.fill(DB_FLOOR); bars.hold.fill(0);
    }
    function stop(text, bad) {
      const was = capturing || starting;
      teardown(); if (raf) { win.cancelAnimationFrame(raf); raf = 0; } last = 0;
      if (text !== undefined) setMsg(text, bad); else if (was) setMsg('');
      ui(); updInfo(true); snapEq(); render();
    }
    async function start() {
      if (capturing || starting) return;
      sup = support(win);
      if (!sup.ok) { setMsg(sup.msg, true); ui(); return; }
      starting = true; setMsg('Pilih tab atau layar yang memutar musik di jendela izin browser…'); ui();
      let st = null;
      try {
        st = await win.navigator.mediaDevices.getDisplayMedia({ video: true, audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
      } catch (e) { starting = false; setMsg(errMsg(e), true); ui(); return; }
      if (!starting) { try { st.getTracks().forEach((t) => t.stop()); } catch (e) { /* ignore */ } return; }
      const at = st.getAudioTracks ? st.getAudioTracks() : [];
      if (!at.length) { try { st.getTracks().forEach((t) => t.stop()); } catch (e) { /* ignore */ } starting = false; setMsg(NO_AUDIO_MSG, true); ui(); return; }
      try {
        (st.getVideoTracks ? st.getVideoTracks() : []).forEach((t) => { try { t.stop(); } catch (e) { /* ignore */ } });   // gambar tidak dipakai
        const AC = win.AudioContext || win.webkitAudioContext;
        actx = new AC(); if (actx.state === 'suspended' && actx.resume) await actx.resume();
        src = actx.createMediaStreamSource(st);
        analyser = actx.createAnalyser(); analyser.fftSize = FFT_SIZE; analyser.smoothingTimeConstant = 0.45; analyser.minDecibels = -100; analyser.maxDecibels = 0;
        src.connect(analyser);   // TIDAK ke destination: tidak ada suara ganda
        data = new Float32Array(analyser.frequencyBinCount); map = makeMap(actx.sampleRate || 48000, analyser.fftSize);
        stream = st;
        at.forEach((t) => { if (t.addEventListener) t.addEventListener('ended', () => { if (capturing && stream === st) stop('Capture berakhir karena berbagi dihentikan.', false); }); });
      } catch (e) { try { st.getTracks().forEach((t) => t.stop()); } catch (e2) { /* ignore */ } teardown(); setMsg(errMsg(e), true); ui(); return; }
      starting = false; capturing = true; silentMs = 0; silentShown = false; last = 0;
      setMsg(''); ui(); updInfo(true); kick();
    }

    btn.addEventListener('click', () => { if (capturing || starting) stop(); else start(); });
    pbtn.addEventListener('click', () => {
      pred = !pred;
      try { env.storage && env.storage.setItem(PRED_KEY, pred ? '1' : '0'); } catch (e) { /* hanya memori */ }
      invalidate();
    });
    win.addEventListener('kd:theme', render);
    win.addEventListener('resize', render);
    doc.addEventListener('visibilitychange', () => { if (doc.hidden) { shown = false; if (raf) { win.cancelAnimationFrame(raf); raf = 0; } last = 0; } else invalidate(); });
    timer = win.setInterval(() => { if (visible() && signature() !== sig) invalidate(); }, 300);   // jaring pengaman: state EQ berubah dari jalur mana pun
    if (!sup.ok) setMsg(sup.msg, true);
    invalidate();
    return {
      invalidate, render, start, stop,
      getLevels: () => Array.from(bars.level), getPeaks: () => Array.from(bars.peak), getEqBands: () => Array.from(eqBand), getEqLine: () => Array.from(eqLine),
      stats: () => ({ frames, draws, animating: !!raf, capturing, starting, predicted: pred, supported: sup.ok }),
      destroy: () => { win.clearInterval(timer); if (raf) win.cancelAnimationFrame(raf); raf = 0; teardown(); }
    };
  }

  return { N_BANDS, F_MIN, F_MAX, FFT_SIZE, DB_FLOOR, DB_TOP, EQ_RANGE, PRED_KEY, OPT, bandEdges, bandCenters, bandOf, makeMap, binsToBands, makeBars, stepBars, predictDb, eqAt, easeArr, peakBand, support, errMsg, draw, mount };
});
