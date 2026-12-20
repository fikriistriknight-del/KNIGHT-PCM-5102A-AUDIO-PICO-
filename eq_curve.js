/* eq_curve.js (Fase 1) — kurva respons EQ di Overview: dB vs Hz, sumbu log 20 Hz–20 kHz.
 * Perhitungan memakai KnightProfile.eqResponseDb (iem_profile.js) = model koefisien firmware (tes interop Q28: tests/test_eq_curve.js).
 * Kurva ikut berubah halus (easing); target IEM (profil aktif) bisa ditumpuk lewat toggle.
 * Hemat daya: rAF hanya berjalan selama kurva bergerak, berhenti bila tab tersembunyi / bukan halaman Overview.
 * prefers-reduced-motion: tanpa easing (langsung ke nilai akhir). Murni di inti (tanpa DOM) agar bisa diuji di Node. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.KnightEqCurve = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const F_MIN = 20, F_MAX = 20000, GRID_N = 160, DB_RANGE = 18, PREF_KEY = 'knightdac.ovEqTarget';
  const LOGMIN = Math.log10(F_MIN), LOGSPAN = Math.log10(F_MAX) - LOGMIN;
  const FREQ_TICKS = [[20, '20'], [50, '50'], [100, '100'], [200, '200'], [500, '500'], [1000, '1k'], [2000, '2k'], [5000, '5k'], [10000, '10k'], [20000, '20k']];
  const DB_TICKS = [18, 12, 6, 0, -6, -12, -18];

  function makeGrid(n) {
    n = n || GRID_N; const g = [];
    for (let i = 0; i <= n; i++) g.push(Math.pow(10, LOGMIN + LOGSPAN * i / n));
    return g;
  }

  // ---------------- inti: kurva EQ & target ----------------
  // gains01: 10 nilai (0,1 dB). EQ mati -> flat (firmware: EQ OFF melewati filter).
  function eqCurve(P, gains01, eqEn, sr, freqs) {
    const out = new Array(freqs.length).fill(0);
    if (!eqEn) return out;
    for (let i = 0; i < freqs.length; i++) out[i] = P.eqResponseDb(gains01, freqs[i], sr || P.DEFAULT_SR);
    return out;
  }
  // Target = (kurva target custom relatif 1 kHz) + kurva selera (preferensi bass/mid/treble); NaN di luar cakupan data target. null bila tidak ada keduanya.
  function targetCurve(P, profile, freqs) {
    if (!profile) return null;
    const pr = profile.prefs || { bass: 0, mid: 0, treble: 0 };
    const taste = Math.abs(pr.bass) + Math.abs(pr.mid) + Math.abs(pr.treble) > 0;
    let pts = profile.target && profile.target.points ? P.cleanPoints(profile.target.points).points : null;
    if (pts && pts.length < 2) pts = null;
    const ref = pts ? P.smoothedDb(pts, 1000, 1 / 6) : 0;
    if (pts && ref === null) pts = null;
    if (!pts && !taste) return null;
    return freqs.map((f) => {
      let v = taste ? P.tasteDb(pr, f) : 0;
      if (pts) { const t = P.smoothedDb(pts, f, 1 / 6); if (t === null) return NaN; v += t - ref; }
      return v;
    });
  }
  // Satu langkah easing cur -> goal (in-place). Mengembalikan sisa selisih terbesar (0 = sudah sampai).
  function ease(cur, goal, a) {
    let rem = 0;
    for (let i = 0; i < cur.length; i++) {
      const g = goal[i], c = cur[i];
      if (!Number.isFinite(g) || !Number.isFinite(c)) { cur[i] = g; continue; }
      let n = c + (g - c) * a;
      if (Math.abs(g - n) < 0.02) n = g;
      cur[i] = n; rem = Math.max(rem, Math.abs(g - n));
    }
    return rem;
  }
  function peakInfo(freqs, db) {
    let bi = 0;
    for (let i = 1; i < db.length; i++) if (Math.abs(db[i]) > Math.abs(db[bi])) bi = i;
    return { db: db[bi] || 0, f: freqs[bi] };
  }
  const fmtHz = (f) => (f >= 1000 ? (Math.round(f / 100) / 10) + ' kHz' : Math.round(f) + ' Hz');
  const fmtDb = (d) => (d > 0 ? '+' : '') + d.toFixed(1) + ' dB';

  // ---------------- gambar (ctx apa pun yang kompatibel Canvas 2D) ----------------
  // o: {dpr, grid, cur, tgt (atau null), tAlpha, eqOn, bands, colors:{bg,grid,grid2,text,fg,line,fill,accent}}
  function draw(ctx, W, H, o) {
    const c = o.colors, pad = { l: 36, r: 10, t: 10, b: 20 }, pw = W - pad.l - pad.r, ph = H - pad.t - pad.b;
    const X = (f) => pad.l + (Math.log10(f) - LOGMIN) / LOGSPAN * pw;
    const Y = (d) => pad.t + (DB_RANGE - Math.max(-DB_RANGE, Math.min(DB_RANGE, d))) / (2 * DB_RANGE) * ph;
    ctx.setTransform(o.dpr, 0, 0, o.dpr, 0, 0);
    ctx.fillStyle = c.bg; ctx.fillRect(0, 0, W, H);
    ctx.font = '10px monospace'; ctx.lineWidth = 1; ctx.setLineDash([]);
    ctx.textAlign = 'right';
    for (const d of DB_TICKS) {
      const y = Math.round(Y(d)) + 0.5;
      ctx.strokeStyle = d === 0 ? c.grid2 : c.grid; ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(pad.l + pw, y); ctx.stroke();
      ctx.fillStyle = d === 0 ? c.fg : c.text; ctx.fillText((d > 0 ? '+' : '') + d, pad.l - 5, y + 3);
    }
    ctx.textAlign = 'center';
    for (const [f, lbl] of FREQ_TICKS) {
      const x = Math.round(X(f)) + 0.5;
      ctx.strokeStyle = c.grid; ctx.beginPath(); ctx.moveTo(x, pad.t); ctx.lineTo(x, pad.t + ph); ctx.stroke();
      ctx.fillStyle = c.text; ctx.fillText(lbl, Math.min(Math.max(x, pad.l + 8), W - 12), pad.t + ph + 14);
    }
    ctx.strokeStyle = c.grid2; ctx.strokeRect(pad.l + 0.5, pad.t + 0.5, pw, ph);
    const g = o.grid, n = g.length, zeroY = Y(0);
    const trace = (arr) => {
      ctx.beginPath(); let pen = false;
      for (let i = 0; i < n; i++) {
        if (!Number.isFinite(arr[i])) { pen = false; continue; }
        const x = X(g[i]), y = Y(arr[i]);
        if (pen) ctx.lineTo(x, y); else ctx.moveTo(x, y);
        pen = true;
      }
    };
    // isi + garis EQ
    trace(o.cur); ctx.lineTo(X(g[n - 1]), zeroY); ctx.lineTo(X(g[0]), zeroY); ctx.closePath();
    ctx.fillStyle = o.eqOn ? c.fill : c.grid; ctx.fill();
    trace(o.cur); ctx.strokeStyle = o.eqOn ? c.line : c.text; ctx.lineWidth = o.eqOn ? 2.2 : 1.4;
    if (!o.eqOn) ctx.setLineDash([4, 3]);
    ctx.stroke(); ctx.setLineDash([]);
    // titik pusat 10 band pada kurva
    if (o.eqOn) {
      for (const f of o.bands) {
        const t = (Math.log10(f) - LOGMIN) / LOGSPAN * (n - 1), i0 = Math.min(n - 2, Math.floor(t)), v = o.cur[i0] + (o.cur[i0 + 1] - o.cur[i0]) * (t - i0);
        ctx.beginPath(); ctx.arc(X(f), Y(v), 3, 0, Math.PI * 2); ctx.fillStyle = c.bg; ctx.fill(); ctx.strokeStyle = c.line; ctx.lineWidth = 1.4; ctx.stroke();
      }
    }
    // target IEM (putus-putus + warna aksen: tidak bergantung warna saja)
    if (o.tgt && o.tAlpha > 0.005) {
      ctx.globalAlpha = o.tAlpha; trace(o.tgt); ctx.strokeStyle = c.accent; ctx.lineWidth = 2; ctx.setLineDash([7, 4]); ctx.stroke(); ctx.setLineDash([]); ctx.globalAlpha = 1;
    }
    if (!o.eqOn) { ctx.fillStyle = c.text; ctx.textAlign = 'left'; ctx.fillText('EQ OFF · flat', pad.l + 6, pad.t + 13); }
  }

  // ---------------- pemasangan ke DOM ----------------
  // env: {$, P (KnightProfile), win, getState, getProfile, storage (opsional)}
  function mount(env) {
    const $ = env.$, P = env.P, win = env.win;
    const cv = $('ovEqCanvas'), card = $('ovEqCard'), btn = $('ovEqTgt'), info = $('ovEqInfo'), badge = $('ovEqBadge'), tnote = $('ovEqTgtNote');
    if (!cv || !card || !P) return null;
    const grid = makeGrid(), doc = win.document;
    let cur = new Array(grid.length).fill(0), goal = cur.slice(), tCur = null, tGoal = null, alpha = 0, alphaGoal = 0;
    let showT = false, shown = false, raf = 0, last = 0, sig = '', timer = 0, frames = 0, draws = 0, eqOn = false;
    try { showT = env.storage && env.storage.getItem(PREF_KEY) === '1'; } catch (e) { showT = false; }

    const visible = () => card.classList.contains('show') && !doc.hidden;
    const reduced = () => { try { return !!(win.matchMedia && win.matchMedia('(prefers-reduced-motion: reduce)').matches); } catch (e) { return false; } };
    const cssVar = (n) => (win.getComputedStyle(doc.documentElement).getPropertyValue(n).trim() || '#888');
    const profSig = (p) => (p ? [p.id, p.updated, p.prefs && p.prefs.bass, p.prefs && p.prefs.mid, p.prefs && p.prefs.treble, p.target && p.target.points ? p.target.points.length : 0].join(':') : '-');
    const signature = () => { const s = env.getState(); return [(s.eq || []).join(','), s.eqEn, s.sr, showT ? 1 : 0, profSig(env.getProfile()), doc.documentElement.dataset.theme].join('|'); };

    function render() {
      if (!visible()) return;
      const dpr = Math.min(win.devicePixelRatio || 1, 2), W = cv.clientWidth || 320, H = cv.clientHeight || 200;
      if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
      const ctx = cv.getContext('2d'); if (!ctx) return;
      draws++;
      draw(ctx, W, H, {
        dpr, grid, cur, tgt: tCur, tAlpha: alpha, eqOn, bands: P.BAND_HZ,
        colors: { bg: cssVar('--cv-bg'), grid: cssVar('--cv-grid'), grid2: cssVar('--cv-grid2'), text: cssVar('--cv-text'), fg: cssVar('--cv-fg'), line: cssVar('--cv-line'), fill: cssVar('--cv-fill'), accent: cssVar('--accent') }
      });
    }
    // sudah di tujuan (selisih < 0,02 dB, fade target selesai): cukup gambar sekali, tanpa rAF
    function settled() {
      if (alpha !== alphaGoal) return false;
      for (let i = 0; i < cur.length; i++) if (!(Math.abs(cur[i] - goal[i]) < 0.02)) return false;
      if (tCur && tGoal) for (let i = 0; i < tCur.length; i++) { const a = tCur[i], b = tGoal[i]; if (Number.isFinite(a) !== Number.isFinite(b) || (Number.isFinite(a) && Math.abs(a - b) >= 0.02)) return false; }
      return !!tCur === !!tGoal || alphaGoal === 0;
    }
    function snap() {
      cur = goal.slice(); alpha = alphaGoal; tCur = tGoal ? tGoal.slice() : null;
      render();
    }
    function tick(ts) {
      raf = 0;
      if (!visible()) { shown = false; snap(); last = 0; return; }       // tersembunyi: berhenti, lompat ke nilai akhir; digambar saat tampil lagi
      frames++;
      const dt = last ? Math.min(64, ts - last) : 16; last = ts;
      let rem = ease(cur, goal, 1 - Math.exp(-dt / 70));
      if (tCur && tGoal) rem = Math.max(rem, ease(tCur, tGoal, 1 - Math.exp(-dt / 70)));
      alpha += (alphaGoal - alpha) * (1 - Math.exp(-dt / 120));
      if (Math.abs(alphaGoal - alpha) < 0.01) alpha = alphaGoal; else rem = Math.max(rem, 1);
      render();
      if (rem > 0) raf = win.requestAnimationFrame(tick);
      else { last = 0; if (alpha === 0 && !tGoal) tCur = null; }
    }
    function text() {
      const pk = peakInfo(grid, goal), flat = Math.abs(pk.db) < 0.05;
      badge.textContent = eqOn ? 'EQ ON' : 'EQ OFF'; badge.className = 'badge' + (eqOn ? ' ok' : '');
      info.textContent = !eqOn ? 'EQ nonaktif: respons flat (0 dB).' : flat ? 'EQ aktif, semua band 0 dB (flat).' : 'Puncak ' + fmtDb(pk.db) + ' pada ' + fmtHz(pk.f) + '. Titik = pusat 10 band.';
      cv.setAttribute('aria-label', 'Kurva respons EQ 20 Hz sampai 20 kHz. ' + info.textContent + (showT && tGoal ? ' Target IEM ditumpuk.' : ''));
      const p = env.getProfile();
      btn.disabled = !tGoal; btn.setAttribute('aria-pressed', showT ? 'true' : 'false'); btn.classList.toggle('active', showT && !!tGoal);
      tnote.textContent = tGoal ? 'Target: profil "' + (p && p.name ? p.name : '') + '"' : 'Belum ada target: isi target/preferensi di AI Center → Profil.';
    }
    function invalidate() {
      sig = signature();
      const s = env.getState(), g = [];
      for (let i = 0; i < 10; i++) g.push(Number(s.eq && s.eq[i]) || 0);
      eqOn = !!s.eqEn;
      goal = eqCurve(P, g, eqOn, s.sr, grid);
      tGoal = targetCurve(P, env.getProfile(), grid);
      alphaGoal = showT && tGoal ? 1 : 0;
      if (tGoal && !tCur) tCur = tGoal.slice();            // target baru: hanya fade-in, bentuk tidak "meluncur" dari nol
      text();
      const v = visible(), fresh = v && !shown; shown = v;   // baru muncul lagi (halaman/tab): langsung mutakhir, tanpa meluncur dari nilai lama
      if (!v || fresh || reduced() || settled()) { if (raf) { win.cancelAnimationFrame(raf); raf = 0; } snap(); last = 0; return; }
      if (!raf) raf = win.requestAnimationFrame(tick);
    }

    btn.addEventListener('click', () => {
      showT = !showT;
      try { env.storage && env.storage.setItem(PREF_KEY, showT ? '1' : '0'); } catch (e) { /* hanya memori */ }
      invalidate();
    });
    win.addEventListener('kd:theme', render);
    win.addEventListener('resize', render);
    doc.addEventListener('visibilitychange', () => { if (doc.hidden) shown = false; else invalidate(); });
    timer = win.setInterval(() => { if (visible() && signature() !== sig) invalidate(); }, 300);   // jaring pengaman: perubahan state dari jalur mana pun
    invalidate();
    return {
      invalidate, render,
      getCurve: () => cur.slice(), getGoal: () => goal.slice(), getTarget: () => (tCur ? tCur.slice() : null), grid,
      stats: () => ({ frames, draws, animating: !!raf, showTarget: showT }),
      destroy: () => { win.clearInterval(timer); if (raf) win.cancelAnimationFrame(raf); raf = 0; }
    };
  }

  return { F_MIN, F_MAX, GRID_N, DB_RANGE, PREF_KEY, makeGrid, eqCurve, targetCurve, ease, peakInfo, draw, mount };
});
