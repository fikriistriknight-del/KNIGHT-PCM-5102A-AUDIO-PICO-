/* iem_profile.js (v0.6.0-dev, Fase 6) — Profil IEM + Target Custom + perhitungan EQ koreksi untuk PWA Knight-DAC.
 * Logika murni (tanpa DOM di inti) sehingga diuji di Node: tests/test_iem_profile.js. `mountProfileUi` hanya menghubungkan DOM.
 *
 * Prinsip (sesuai spesifikasi):
 *  - Target suara selalu CUSTOM (dibuat pengguna). Tidak ada Harman/preset yang dipaksakan.
 *  - Layer A (koreksi IEM) HANYA dihitung bila ada: (1) data pengukuran IEM yang lolos pemeriksaan kewajaran DAN dikonfirmasi pengguna,
 *    (2) target custom yang lolos pemeriksaan. Tanpa itu, Layer A dilewati dan alasannya ditampilkan (tidak dipaksakan).
 *  - Analisis musik (analyzer) BUKAN pengukuran IEM dan tidak pernah dipakai sebagai data pengukuran.
 *  - Hasil hanyalah PROPOSAL EQ 10 band (0,1 dB) untuk pratinjau; pengiriman tetap lewat AI Center -> EQ_BATCH, dan firmware memvalidasi ulang.
 *  - Profil disimpan di PWA (localStorage, berversi + CRC32), BUKAN di Flash RP2040 (Flash v6 tidak berubah).
 *  - Mode STATIC saja di fase ini. ADAPTIVE/HYBRID (adaptasi musik) = Fase 8; Cloud AI = Fase 7. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.KnightProfile = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ---------------- konstanta (cermin src/dsp_audio.h: EQ_FREQS, Q = 1,414, peaking RBJ) ----------------
  const BAND_HZ = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
  const EQ_Q = 1.414, DEFAULT_SR = 48000, ONE_KHZ = 1000;
  const STORE_KEY = 'knightdac.iem.profiles', STORE_VER = 1, MAX_PROFILES = 20, MAX_POINTS = 256;
  const MAX_TEXT = 200000, MAX_LINES = 5000, MAX_JSON = 300000;
  const LIM = { name: 32, iem: 40, notes: 200, source: 60, prefDb: 6, preMin: -24, preMax: 6 };
  const DEFAULT_POLICY = { hwMin: -120, hwMax: 120, maxAbs: 30, maxBoost: 30 };   // sama dengan ai_center.js (MODERATE)

  const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
  const r1 = (x) => Math.round(x * 10) / 10;

  // ---------------- CRC32 (integritas penyimpanan) ----------------
  let _crcT = null;
  function crc32(str) {
    if (!_crcT) { _crcT = []; for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1); _crcT[n] = c >>> 0; } }
    let c = 0xFFFFFFFF;
    for (let i = 0; i < str.length; i++) {
      let ch = str.charCodeAt(i);
      if (ch > 255) { c = _crcT[(c ^ (ch & 255)) & 255] ^ (c >>> 8); ch >>>= 8; }   // karakter non-Latin1: dua byte
      c = _crcT[(c ^ ch) & 255] ^ (c >>> 8);
    }
    return ((c ^ 0xFFFFFFFF) >>> 0).toString(16).padStart(8, '0');
  }

  // ---------------- respons filter peaking firmware (RBJ), presisi ganda ----------------
  // |H| dalam dB untuk satu band; sama dengan calcPeakingCoefs() di firmware (band tidak aktif bila |gain| < 0,05 dB).
  function peakingDb(f, fc, sr, q, gDb) {
    if (Math.abs(gDb) < 0.05) return 0;
    if (fc > sr * 0.45) fc = sr * 0.45;
    const A = Math.pow(10, gDb / 40), w0 = 2 * Math.PI * fc / sr, sn = Math.sin(w0), cs = Math.cos(w0), al = sn / (2 * q);
    const b0 = 1 + al * A, b1 = -2 * cs, b2 = 1 - al * A, a0 = 1 + al / A, a1 = -2 * cs, a2 = 1 - al / A;
    const w = 2 * Math.PI * Math.min(f, sr * 0.5) / sr, c1 = Math.cos(w), s1 = Math.sin(w), c2 = Math.cos(2 * w), s2 = Math.sin(2 * w);
    const nr = b0 + b1 * c1 + b2 * c2, ni = -(b1 * s1 + b2 * s2), dr = a0 + a1 * c1 + a2 * c2, di = -(a1 * s1 + a2 * s2);
    return 10 * Math.log10((nr * nr + ni * ni) / (dr * dr + di * di));
  }
  // gains01 = 10 nilai (0,1 dB) -> respons gabungan 10 band (dB) pada f.
  function eqResponseDb(gains01, f, sr) {
    let s = 0; sr = sr || DEFAULT_SR;
    for (let i = 0; i < 10; i++) s += peakingDb(f, BAND_HZ[i], sr, EQ_Q, gains01[i] / 10);
    return s;
  }

  // ---------------- parsing data kurva (CSV / teks "frekuensi dB") ----------------
  // Menerima pemisah koma, titik koma, spasi, tab. Baris judul / komentar (#, *, //) dilewati. Tidak ada tebakan desimal-koma.
  // -> {points:[{f,db}], skipped, errors:[teks]}   (belum diurutkan/dinormalisasi: lihat cleanPoints)
  function parsePoints(text) {
    const out = { points: [], skipped: 0, errors: [] };
    if (typeof text !== 'string') { out.errors.push('bukan teks'); return out; }
    if (text.length > MAX_TEXT) { out.errors.push('teks terlalu besar (maks ' + MAX_TEXT + ' karakter)'); return out; }
    const lines = text.split(/\r\n|\r|\n/);
    if (lines.length > MAX_LINES) { out.errors.push('terlalu banyak baris (maks ' + MAX_LINES + ')'); return out; }
    for (let i = 0; i < lines.length; i++) {
      const ln = lines[i].trim();
      if (!ln || ln[0] === '#' || ln[0] === '*' || ln.startsWith('//')) continue;
      const tok = ln.split(/[\s,;]+/).filter((t) => t.length);
      const num = /^[-+]?(\d+(\.\d*)?|\.\d+)([eE][-+]?\d+)?$/;
      if (tok.length >= 2 && num.test(tok[0]) && num.test(tok[1])) { out.points.push({ f: Number(tok[0]), db: Number(tok[1]) }); }
      else if (!num.test(tok[0] || '')) { out.skipped++; }                 // baris judul ("frequency, spl")
      else out.errors.push('baris ' + (i + 1) + ': format "frekuensi dB" tidak valid');
      if (out.errors.length >= 5) { out.errors.push('…'); break; }
    }
    return out;
  }
  // Bersihkan: buang di luar 10..30000 Hz atau dB tak wajar, urutkan, gabungkan frekuensi sama (rata-rata), batasi MAX_POINTS (rata-rata per bin log).
  function cleanPoints(pts) {
    let a = pts.filter((p) => isNum(p.f) && isNum(p.db) && p.f >= 10 && p.f <= 30000 && Math.abs(p.db) <= 200);
    const dropped = pts.length - a.length;
    a.sort((x, y) => x.f - y.f);
    const m = [];
    for (const p of a) {
      const l = m[m.length - 1];
      if (l && Math.abs(l.f - p.f) < 1e-9) { l.s += p.db; l.n++; } else m.push({ f: p.f, s: p.db, n: 1 });
    }
    a = m.map((p) => ({ f: p.f, db: p.s / p.n }));
    if (a.length > MAX_POINTS) {
      const lo = Math.log(a[0].f), hi = Math.log(a[a.length - 1].f), bins = new Array(MAX_POINTS).fill(null).map(() => ({ sf: 0, sd: 0, n: 0 }));
      for (const p of a) { const b = Math.min(MAX_POINTS - 1, Math.floor((Math.log(p.f) - lo) / (hi - lo + 1e-12) * MAX_POINTS)); bins[b].sf += Math.log(p.f); bins[b].sd += p.db; bins[b].n++; }
      a = bins.filter((b) => b.n).map((b) => ({ f: Math.exp(b.sf / b.n), db: b.sd / b.n }));
    }
    return { points: a, dropped };
  }
  // dB pada f dengan interpolasi linier di sumbu log-frekuensi; null di luar jangkauan data (TIDAK ada ekstrapolasi).
  function interpDb(pts, f) {
    const n = pts.length; if (n < 2 || f < pts[0].f || f > pts[n - 1].f) return null;
    let lo = 0, hi = n - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (pts[mid].f <= f) lo = mid; else hi = mid; }
    const a = pts[lo], b = pts[hi], t = (Math.log(f) - Math.log(a.f)) / (Math.log(b.f) - Math.log(a.f));
    return a.db + (b.db - a.db) * t;
  }
  // Rata-rata dB dalam jendela lebar `oct` oktaf di sekitar f (penghalus: 10 band Q=1,41 tidak bisa mengikuti puncak sempit).
  function smoothedDb(pts, f, oct) {
    if (!oct) return interpDb(pts, f);
    const lo = f / Math.pow(2, oct / 2), hi = f * Math.pow(2, oct / 2); let s = 0, n = 0;
    for (let k = 0; k <= 8; k++) { const ff = lo * Math.pow(hi / lo, k / 8), v = interpDb(pts, ff); if (v !== null) { s += v; n++; } }
    return n >= 5 ? s / n : null;
  }

  // ---------------- pemeriksaan kewajaran kurva ----------------
  // kind 'measurement' (lebih ketat) atau 'target'. -> {ok, reasons[], stats}
  function assessCurve(pts, kind) {
    const r = [], st = { n: pts ? pts.length : 0, fMin: null, fMax: null, spreadDb: null };
    const minN = kind === 'measurement' ? 24 : 5, needLo = kind === 'measurement' ? 60 : 100, needHi = kind === 'measurement' ? 10000 : 8000;
    if (!pts || pts.length === 0) return { ok: false, reasons: ['tidak ada data'], stats: st };
    st.fMin = pts[0].f; st.fMax = pts[pts.length - 1].f;
    if (pts.length < minN) r.push('titik data kurang (' + pts.length + ' < ' + minN + ')');
    if (st.fMin > needLo) r.push('data tidak mencakup frekuensi rendah (mulai ' + Math.round(st.fMin) + ' Hz, perlu ≤ ' + needLo + ' Hz)');
    if (st.fMax < needHi) r.push('data tidak mencakup frekuensi tinggi (sampai ' + Math.round(st.fMax) + ' Hz, perlu ≥ ' + needHi + ' Hz)');
    for (let i = 1; kind === 'measurement' && i < pts.length; i++) {              // celah > 1,5 oktaf di 40..12000 Hz = pengukuran tidak dapat dipercaya (target boleh jarang: diinterpolasi)
      const a = pts[i - 1].f, b = pts[i].f;
      if (b > 40 && a < 12000 && Math.log2(b / a) > 1.5) { r.push('celah data > 1,5 oktaf di sekitar ' + Math.round(a) + '–' + Math.round(b) + ' Hz'); break; }
    }
    const ref = smoothedDb(pts, ONE_KHZ, 1 / 3);
    if (ref === null) r.push('tidak ada data di sekitar 1 kHz (acuan level)');
    let mn = Infinity, mx = -Infinity;
    for (let k = 0; k <= 40; k++) { const f = 100 * Math.pow(80, k / 40), v = smoothedDb(pts, f, 1 / 3); if (v !== null) { mn = Math.min(mn, v); mx = Math.max(mx, v); } }
    if (mx >= mn) { st.spreadDb = mx - mn; if (st.spreadDb > 45) r.push('rentang level tidak wajar (' + st.spreadDb.toFixed(0) + ' dB di 100 Hz–8 kHz)'); }
    return { ok: r.length === 0, reasons: r, stats: st };
  }

  // ---------------- profil: sanitasi & validasi ketat ----------------
  let _idCtr = 0;
  function newId(rand) { _idCtr++; return 'p' + Date.now().toString(36) + (rand ? rand() : Math.floor(Math.random() * 1e6)).toString(36) + _idCtr; }
  function defaultProfile(o) {
    return {
      v: STORE_VER, id: (o && o.id) || newId(), name: 'Profil baru', iem: '', notes: '',
      prefs: { bass: 0, mid: 0, treble: 0 }, preampDb: 0, autoPreamp: true,
      target: { kind: 'custom', points: null },
      measurement: { points: null, confirmed: false, source: '' }, updated: 0
    };
  }
  const pointsOk = (p) => p === null || (Array.isArray(p) && p.length <= MAX_POINTS && p.every((q) => q && isNum(q.f) && isNum(q.db) && q.f >= 10 && q.f <= 30000 && Math.abs(q.db) <= 200));
  // -> {ok, profile, errors[]}. Menolak (bukan memotong diam-diam) nilai di luar rentang. Menyalin ke objek baru (tidak membawa field asing).
  function sanitizeProfile(raw) {
    const e = []; const d = defaultProfile();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, profile: null, errors: ['profil bukan objek'] };
    const p = defaultProfile({ id: typeof raw.id === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(raw.id) ? raw.id : undefined });
    const str = (k, max, req) => {
      if (req && raw[k] === undefined) { e.push(k + ': wajib diisi'); return ''; }
      const v = raw[k] === undefined ? d[k] : raw[k];
      if (typeof v !== 'string') { e.push(k + ': harus teks'); return d[k]; }
      const t = v.trim(); if (t.length > max) e.push(k + ': terlalu panjang (maks ' + max + ')');
      if (req && t.length === 0) e.push(k + ': wajib diisi');
      return t.slice(0, max);
    };
    p.name = str('name', LIM.name, true); p.iem = str('iem', LIM.iem); p.notes = str('notes', LIM.notes);
    const pr = raw.prefs === undefined ? d.prefs : raw.prefs;
    if (!pr || typeof pr !== 'object') e.push('prefs: harus objek');
    else for (const k of ['bass', 'mid', 'treble']) {
      const v = pr[k] === undefined ? 0 : pr[k];
      if (!isNum(v) || Math.abs(v) > LIM.prefDb) e.push('preferensi ' + k + ': harus angka −' + LIM.prefDb + '..+' + LIM.prefDb + ' dB'); else p.prefs[k] = r1(v);
    }
    const pre = raw.preampDb === undefined ? 0 : raw.preampDb;
    if (!isNum(pre) || pre < LIM.preMin || pre > LIM.preMax) e.push('preamp: harus angka ' + LIM.preMin + '..+' + LIM.preMax + ' dB'); else p.preampDb = r1(pre);
    if (raw.autoPreamp !== undefined && typeof raw.autoPreamp !== 'boolean') e.push('autoPreamp: harus true/false'); else if (raw.autoPreamp !== undefined) p.autoPreamp = raw.autoPreamp;
    const tg = raw.target === undefined ? d.target : raw.target;
    if (!tg || typeof tg !== 'object') e.push('target: harus objek');
    else {
      if (tg.kind !== undefined && tg.kind !== 'custom') e.push('target.kind: hanya "custom" (target preset tidak dipaksakan)');
      if (tg.points !== undefined && !pointsOk(tg.points)) e.push('target.points: tidak valid'); else p.target.points = tg.points === undefined ? null : (tg.points ? tg.points.map((q) => ({ f: q.f, db: q.db })) : null);
    }
    const me = raw.measurement === undefined ? d.measurement : raw.measurement;
    if (!me || typeof me !== 'object') e.push('measurement: harus objek');
    else {
      if (me.points !== undefined && !pointsOk(me.points)) e.push('measurement.points: tidak valid'); else p.measurement.points = me.points === undefined ? null : (me.points ? me.points.map((q) => ({ f: q.f, db: q.db })) : null);
      if (me.confirmed !== undefined && typeof me.confirmed !== 'boolean') e.push('measurement.confirmed: harus true/false'); else p.measurement.confirmed = !!me.confirmed;
      if (me.source !== undefined) { if (typeof me.source !== 'string' || me.source.length > LIM.source) e.push('measurement.source: teks maks ' + LIM.source); else p.measurement.source = me.source.trim(); }
    }
    p.updated = isNum(raw.updated) ? raw.updated : 0;
    return e.length ? { ok: false, profile: null, errors: e } : { ok: true, profile: p, errors: [] };
  }

  // ---------------- kurva selera (preferensi bass/mid/treble) ----------------
  // Tiga bobot halus (logistik di sumbu log-frekuensi): bass sudut ~200 Hz, treble sudut ~4 kHz, mid = sisanya.
  function tasteWeights(f) {
    const lo = 1 / (1 + Math.pow(f / 200, 2)), hi = 1 / (1 + Math.pow(4000 / f, 2));
    return { lo, hi, mid: Math.max(0, 1 - lo - hi) };
  }
  const tasteDb = (prefs, f) => { const w = tasteWeights(f); return prefs.bass * w.lo + prefs.mid * w.mid + prefs.treble * w.hi; };

  // ---------------- penyelesaian kuadrat terkecil 10x10 ----------------
  function solve(M, b) {
    const n = b.length, a = M.map((r, i) => r.concat([b[i]]));
    for (let c = 0; c < n; c++) {
      let p = c; for (let r = c + 1; r < n; r++) if (Math.abs(a[r][c]) > Math.abs(a[p][c])) p = r;
      if (Math.abs(a[p][c]) < 1e-12) return null;
      const t = a[c]; a[c] = a[p]; a[p] = t;
      for (let r = c + 1; r < n; r++) { const k = a[r][c] / a[c][c]; for (let j = c; j <= n; j++) a[r][j] -= k * a[c][j]; }
    }
    const x = new Array(n).fill(0);
    for (let i = n - 1; i >= 0; i--) { let s = a[i][n]; for (let j = i + 1; j < n; j++) s -= a[i][j] * x[j]; x[i] = s / a[i][i]; }
    return x;
  }
  // Cari 10 gain (dB, kontinu) yang responsnya mendekati d[k] pada grid fk. Dua iterasi koreksi (respons peaking tidak persis linear terhadap gain).
  function fitGains(fk, d, sr, lambda) {
    const K = fk.length, B = [];
    for (let i = 0; i < 10; i++) { B.push(fk.map((f) => peakingDb(f, BAND_HZ[i], sr, EQ_Q, 1))); }   // respons per 1 dB (basis)
    const lam = lambda === undefined ? 0.01 : lambda;
    function ls(target) {
      const M = [], rhs = [];
      for (let i = 0; i < 10; i++) { const row = []; for (let j = 0; j < 10; j++) { let s = 0; for (let k = 0; k < K; k++) s += B[i][k] * B[j][k]; row.push(s + (i === j ? lam * K : 0)); } M.push(row); let s2 = 0; for (let k = 0; k < K; k++) s2 += B[i][k] * target[k]; rhs.push(s2); }
      return solve(M, rhs);
    }
    let g = ls(d); if (!g) return new Array(10).fill(0);
    for (let it = 0; it < 2; it++) {
      const res = fk.map((f, k) => d[k] - eqResponseDb(g.map((x) => x * 10), f, sr));
      const dg = ls(res); if (!dg) break;
      g = g.map((x, i) => x + dg[i]);
    }
    return g;
  }

  // ---------------- inti: profil -> proposal EQ 10 band ----------------
  // opts: {sr, policy:{hwMin,hwMax,maxAbs,maxBoost (0,1 dB)}, corrFadeHz:[8000,12000]}
  // -> {gains[10] (int, 0,1 dB), layerA:{used,reason}, layerB:{used}, scale (<=1), clipped, fitRmsDb, fitMaxDb, preamp:{...}, notes[]}
  function computeCorrection(profile, opts) {
    opts = opts || {};
    const sr = opts.sr || DEFAULT_SR, pol = Object.assign({}, DEFAULT_POLICY, opts.policy || {});
    const fade = opts.corrFadeHz || [8000, 12000];
    const notes = [];
    const prefs = profile.prefs || { bass: 0, mid: 0, treble: 0 };
    const tgt = profile.target && profile.target.points ? cleanPoints(profile.target.points).points : null;
    const mea = profile.measurement && profile.measurement.points ? cleanPoints(profile.measurement.points).points : null;
    // ---- Layer A: syarat ketat ----
    let aReason = '', aOn = false, tA = null, mA = null;
    if (!mea) aReason = 'tidak ada data pengukuran IEM — koreksi IEM tidak dihitung (analisis musik bukan pengukuran IEM)';
    else if (!profile.measurement.confirmed) aReason = 'data pengukuran belum dikonfirmasi pengguna sebagai pengukuran IEM ini — koreksi IEM dilewati';
    else {
      const am = assessCurve(mea, 'measurement');
      if (!am.ok) aReason = 'data pengukuran tidak dapat dipercaya: ' + am.reasons.join('; ');
      else if (!tgt) aReason = 'target custom belum diisi — koreksi IEM tidak dihitung (target tidak dipaksakan)';
      else { const at = assessCurve(tgt, 'target'); if (!at.ok) aReason = 'target custom tidak memadai: ' + at.reasons.join('; '); else { aOn = true; tA = tgt; mA = mea; } }
    }
    // ---- grid frekuensi 1/6 oktaf, 25 Hz .. 0,45*sr (maks 20 kHz) ----
    const fMax = Math.min(20000, sr * 0.45), fk = [];
    for (let f = 25; f <= fMax; f *= Math.pow(2, 1 / 6)) fk.push(f);
    let refT = 0, refM = 0;
    if (aOn) { refT = smoothedDb(tA, ONE_KHZ, 1 / 6); refM = smoothedDb(mA, ONE_KHZ, 1 / 3); }
    let aCover = 0;
    const d = fk.map((f) => {
      let v = 0;
      if (aOn) {
        const t = smoothedDb(tA, f, 1 / 6), m = smoothedDb(mA, f, 1 / 3);
        if (t !== null && m !== null) {
          let tp = 1; if (f > fade[1]) tp = 0; else if (f > fade[0]) tp = 0.5 * (1 + Math.cos(Math.PI * (f - fade[0]) / (fade[1] - fade[0])));
          v += ((t - refT) - (m - refM)) * tp; if (tp > 0) aCover++;
        }
      }
      return v + tasteDb(prefs, f);
    });
    if (aOn && aCover < fk.length * 0.4) { notes.push('cakupan data/target sempit: koreksi IEM hanya berlaku sebagian rentang frekuensi'); }
    const bTaste = Math.abs(prefs.bass) + Math.abs(prefs.mid) + Math.abs(prefs.treble) > 0;
    let g = fitGains(fk, d, sr);
    // ---- kebijakan MODERATE: skala seragam (bentuk kurva dipertahankan), bukan pemotongan per band ----
    const lim = (v) => v;   // satuan 0,1 dB
    const posMax = Math.min(pol.hwMax, pol.maxBoost) / 10, negMax = Math.min(-pol.hwMin, pol.maxAbs) / 10;
    let scale = 1;
    for (const x of g) { if (x > posMax) scale = Math.min(scale, posMax / x); if (-x > negMax) scale = Math.min(scale, negMax / -x); }
    if (scale < 1) { g = g.map((x) => x * scale); notes.push('kurva diperkecil ke ' + Math.round(scale * 100) + '% agar sesuai batas MODERATE (±' + (pol.maxAbs / 10).toFixed(1) + ' dB, boost ≤ +' + (pol.maxBoost / 10).toFixed(1) + ' dB); bentuk kurva dipertahankan'); }
    let clipped = 0;
    const gains = g.map((x) => { let q = Math.round(lim(x) * 10); const c = Math.max(Math.max(pol.hwMin, -pol.maxAbs), Math.min(Math.min(pol.hwMax, pol.maxBoost), q)); if (c !== q) clipped++; return c === 0 ? 0 : c; });
    // ---- kecocokan: respons nyata 10 band vs yang diinginkan (terhadap d*scale) ----
    let se = 0, mx = 0;
    for (let k = 0; k < fk.length; k++) { const e = eqResponseDb(gains, fk[k], sr) - d[k] * scale; se += e * e; mx = Math.max(mx, Math.abs(e)); }
    const fitRmsDb = Math.sqrt(se / fk.length);
    // ---- preamp: kompensasi headroom (informasi + tombol terpisah; tidak pernah otomatis) ----
    const maxBoost = Math.max(0, ...gains) / 10, pre = profile.preampDb || 0;
    let suggest = pre, ptxt = '';
    if (profile.autoPreamp !== false) { suggest = Math.min(pre, -maxBoost); suggest = Math.max(LIM.preMin, r1(suggest)); }
    if (suggest !== pre) ptxt = 'Preamp disarankan ' + suggest.toFixed(1) + ' dB (profil: ' + pre.toFixed(1) + ' dB; boost maks +' + maxBoost.toFixed(1) + ' dB) agar tidak clipping.';
    else if (pre + maxBoost > 0.05) ptxt = 'Peringatan: preamp ' + pre.toFixed(1) + ' dB + boost +' + maxBoost.toFixed(1) + ' dB > 0 dB: berisiko clipping (kompensasi otomatis profil OFF).';
    if (!aOn && !bTaste) notes.push('tidak ada koreksi yang dihitung: tidak ada data IEM yang dapat dipercaya dan preferensi semuanya 0 dB');
    return {
      gains, layerA: { used: aOn, reason: aReason }, layerB: { used: bTaste }, scale, clipped, fitRmsDb, fitMaxDb: mx,
      preamp: { profileDb: pre, suggestDb: suggest, maxBoostDb: maxBoost, text: ptxt }, notes,
      sr, desired: BAND_HZ.map((f) => { let best = 0, bd = Infinity; fk.forEach((x, k) => { const dd = Math.abs(Math.log(x / f)); if (dd < bd) { bd = dd; best = d[k] * scale; } }); return r1(best); })
    };
  }

  // ---------------- penyimpanan profil (localStorage-like; berversi + CRC32) ----------------
  // storage: {getItem,setItem,removeItem} atau null (hanya memori). Data korup TIDAK dibuang: disalin ke KEY + '.corrupt'.
  function createStore(storage, opts) {
    opts = opts || {};
    const key = opts.key || STORE_KEY;
    let profiles = [], activeId = null, readOnly = false, warn = '', memOnly = !storage;
    const body = () => JSON.stringify({ v: STORE_VER, activeId, profiles });
    function load() {
      profiles = []; activeId = null; readOnly = false; warn = ''; memOnly = !storage;
      if (!storage) { warn = 'penyimpanan browser tidak tersedia: profil hanya di memori (hilang saat halaman ditutup)'; return; }
      let raw = null;
      try { raw = storage.getItem(key); } catch (_) { memOnly = true; warn = 'penyimpanan browser tidak dapat dibaca'; return; }
      if (raw === null || raw === undefined) return;
      let obj = null;
      try { obj = JSON.parse(raw); } catch (_) { obj = null; }
      if (!obj || typeof obj !== 'object' || typeof obj.crc !== 'string' || !Array.isArray(obj.profiles)) { quarantine(raw, 'data profil rusak (format)'); return; }
      if (typeof obj.v === 'number' && obj.v > STORE_VER) { readOnly = true; warn = 'data profil dari versi PWA yang lebih baru (v' + obj.v + '): tidak diubah, mode baca-saja'; return; }
      const chk = crc32(JSON.stringify({ v: obj.v, activeId: obj.activeId === undefined ? null : obj.activeId, profiles: obj.profiles }));
      if (chk !== obj.crc) { quarantine(raw, 'CRC data profil tidak cocok (rusak)'); return; }
      const ok = [];
      for (const q of obj.profiles) { const s = sanitizeProfile(q); if (s.ok) ok.push(s.profile); }
      profiles = ok.slice(0, MAX_PROFILES);
      activeId = profiles.some((p) => p.id === obj.activeId) ? obj.activeId : null;
      if (ok.length !== obj.profiles.length) warn = (obj.profiles.length - ok.length) + ' profil tidak valid dilewati';
    }
    function quarantine(raw, msg) {
      warn = msg + ' — salinan disimpan di "' + key + '.corrupt", mulai dari kosong';
      try { storage.setItem(key + '.corrupt', raw); } catch (_) { warn = msg + ' — mulai dari kosong (salinan tidak dapat disimpan)'; }
    }
    function persist() {
      if (readOnly) return { ok: false, reason: 'mode baca-saja (data dari versi lebih baru)' };
      if (!storage) return { ok: true, memOnly: true };
      try { const b = body(); storage.setItem(key, JSON.stringify(Object.assign(JSON.parse(b), { crc: crc32(b) }))); return { ok: true }; }
      catch (e) { return { ok: false, reason: 'penyimpanan gagal (penuh/diblokir)' }; }
    }
    function upsert(raw) {
      if (readOnly) return { ok: false, errors: ['mode baca-saja'] };
      const s = sanitizeProfile(raw); if (!s.ok) return { ok: false, errors: s.errors };
      const p = s.profile; p.updated = opts.now ? opts.now() : Date.now();
      const i = profiles.findIndex((x) => x.id === p.id);
      if (i < 0 && profiles.length >= MAX_PROFILES) return { ok: false, errors: ['jumlah profil maks ' + MAX_PROFILES + ': hapus satu dulu'] };
      const prev = profiles.slice(), pa = activeId;
      if (i >= 0) profiles[i] = p; else profiles.push(p);
      const r = persist();
      if (!r.ok) { profiles = prev; activeId = pa; return { ok: false, errors: [r.reason] }; }
      return { ok: true, profile: p, memOnly: !!r.memOnly };
    }
    function remove(id) {
      const i = profiles.findIndex((x) => x.id === id); if (i < 0) return { ok: false, errors: ['profil tidak ada'] };
      const prev = profiles.slice(), pa = activeId; profiles.splice(i, 1); if (activeId === id) activeId = null;
      const r = persist(); if (!r.ok) { profiles = prev; activeId = pa; return { ok: false, errors: [r.reason] }; }
      return { ok: true };
    }
    function setActive(id) {
      if (id !== null && !profiles.some((x) => x.id === id)) return { ok: false, errors: ['profil tidak ada'] };
      const pa = activeId; activeId = id; const r = persist(); if (!r.ok) { activeId = pa; return { ok: false, errors: [r.reason] }; }
      return { ok: true };
    }
    const get = (id) => profiles.find((x) => x.id === id) || null;
    function exportJson(id) {
      const p = get(id); if (!p) return null;
      return JSON.stringify({ knightdac: 'iem-profile', v: STORE_VER, profile: p }, null, 1);
    }
    // Impor selalu membuat profil BARU (id baru) agar tidak menimpa profil yang ada tanpa sengaja.
    function importJson(text) {
      if (typeof text !== 'string' || text.length === 0) return { ok: false, errors: ['kosong'] };
      if (text.length > MAX_JSON) return { ok: false, errors: ['berkas terlalu besar'] };
      let o; try { o = JSON.parse(text); } catch (_) { return { ok: false, errors: ['bukan JSON yang valid'] }; }
      if (!o || o.knightdac !== 'iem-profile' || typeof o.v !== 'number') return { ok: false, errors: ['bukan berkas profil Knight-DAC'] };
      if (o.v > STORE_VER) return { ok: false, errors: ['versi berkas lebih baru (v' + o.v + ') dari yang didukung (v' + STORE_VER + ')'] };
      const raw = Object.assign({}, o.profile); delete raw.id;
      return upsert(raw);
    }
    load();
    return { load, upsert, remove, setActive, get, exportJson, importJson, list: () => profiles.slice(), active: () => get(activeId), activeId: () => activeId, warning: () => warn, isReadOnly: () => readOnly, isMemoryOnly: () => memOnly };
  }

  // ---------------- teks ringkas hasil (jujur) ----------------
  function describeResult(res) {
    const L = [];
    L.push('Layer A (koreksi IEM): ' + (res.layerA.used ? 'DIPAKAI' : 'DILEWATI — ' + res.layerA.reason));
    L.push('Layer B-statis (preferensi): ' + (res.layerB.used ? 'dipakai' : 'tidak ada (0 dB)'));
    L.push('Kecocokan 10 band (Q 1,41) vs kurva yang diinginkan: galat RMS ' + res.fitRmsDb.toFixed(2) + ' dB, maks ' + res.fitMaxDb.toFixed(2) + ' dB.');
    res.notes.forEach((n) => L.push(n + '.'));
    if (res.preamp.text) L.push(res.preamp.text);
    return L.join('\n');
  }

  // ---------------- pemasangan UI (DOM tipis) ----------------
  // env: {$, storage, getState(), setProposal(gains, note), applyPreamp(db), onChange()}  (setProposal/applyPreamp dari KnightAI.mountUi)
  function mountProfileUi(env) {
    const $ = env.$;
    const store = createStore(env.storage || null, { now: env.now });
    const ui = { cur: null, dirty: false, last: null };
    const say = (m) => { $('aiProfMsg').textContent = m; };
    const st = () => (env.getState && env.getState()) || {};
    const fmt = (x) => (x > 0 ? '+' : '') + x.toFixed(1);

    const mkOpt = env.createOption || ((v, t) => { const o = document.createElement('option'); o.value = v; o.textContent = t; return o; });
    function fillSelect() {
      const sel = $('aiProfSel'); sel.innerHTML = '';
      sel.appendChild(mkOpt('', '— profil baru —'));
      store.list().forEach((p) => sel.appendChild(mkOpt(p.id, p.name + (p.id === store.activeId() ? '  ★ aktif' : ''))));
      sel.value = ui.cur ? ui.cur.id : '';
    }
    function readForm() {
      const num = (id) => Number($(id).value);
      const base = ui.cur ? JSON.parse(JSON.stringify(ui.cur)) : defaultProfile();
      const tp = parsePoints($('aiProfTarget').value || ''), mp = parsePoints($('aiProfMeas').value || '');
      const errs = [];
      if (tp.errors.length) errs.push('target: ' + tp.errors.join('; '));
      if (mp.errors.length) errs.push('pengukuran: ' + mp.errors.join('; '));
      const raw = {
        id: base.id, name: $('aiProfName').value, iem: $('aiProfIem').value, notes: $('aiProfNotes').value,
        prefs: { bass: num('aiProfBass'), mid: num('aiProfMid'), treble: num('aiProfTre') },
        preampDb: num('aiProfPre'), autoPreamp: !!$('aiProfAutoPre').checked,
        target: { kind: 'custom', points: tp.points.length ? cleanPoints(tp.points).points : null },
        measurement: { points: mp.points.length ? cleanPoints(mp.points).points : null, confirmed: !!$('aiProfMeasOk').checked, source: $('aiProfSource').value }
      };
      return { raw, errs };
    }
    function pointsToText(pts) { return pts ? pts.map((p) => p.f.toFixed(1) + ', ' + p.db.toFixed(2)).join('\n') : ''; }
    function loadForm(p) {
      ui.cur = p; const q = p || defaultProfile();
      $('aiProfName').value = p ? q.name : ''; $('aiProfIem').value = q.iem; $('aiProfNotes').value = q.notes;
      $('aiProfBass').value = String(q.prefs.bass); $('aiProfMid').value = String(q.prefs.mid); $('aiProfTre').value = String(q.prefs.treble);
      $('aiProfPre').value = String(q.preampDb); $('aiProfAutoPre').checked = q.autoPreamp;
      $('aiProfTarget').value = pointsToText(q.target.points); $('aiProfMeas').value = pointsToText(q.measurement.points);
      $('aiProfSource').value = q.measurement.source; $('aiProfMeasOk').checked = q.measurement.confirmed;
      ui.dirty = false; ui.last = null; fillSelect(); refresh();
    }
    function assessText() {
      const tp = parsePoints($('aiProfTarget').value || ''), mp = parsePoints($('aiProfMeas').value || '');
      const t = cleanPoints(tp.points).points, m = cleanPoints(mp.points).points, L = [];
      if (t.length) { const a = assessCurve(t, 'target'); L.push('Target custom: ' + t.length + ' titik — ' + (a.ok ? 'memadai' : 'TIDAK memadai: ' + a.reasons.join('; '))); } else L.push('Target custom: belum diisi (tidak ada target yang dipaksakan)');
      if (m.length) { const a = assessCurve(m, 'measurement'); L.push('Pengukuran IEM: ' + m.length + ' titik — ' + (a.ok ? 'lolos pemeriksaan kewajaran' : 'TIDAK dapat dipercaya: ' + a.reasons.join('; ')) + (a.ok && !$('aiProfMeasOk').checked ? ' (belum dikonfirmasi)' : '')); } else L.push('Pengukuran IEM: tidak ada → koreksi IEM dilewati');
      return L.join('\n');
    }
    function refresh() {
      $('aiProfBassV').textContent = fmt(Number($('aiProfBass').value) || 0); $('aiProfMidV').textContent = fmt(Number($('aiProfMid').value) || 0); $('aiProfTreV').textContent = fmt(Number($('aiProfTre').value) || 0);
      $('aiProfAssess').textContent = assessText();
      const bp = !!st().byp, hasCur = !!ui.cur;
      $('aiProfBtnDel').disabled = !hasCur; $('aiProfBtnAct').disabled = !hasCur; $('aiProfBtnExp').disabled = !hasCur;
      $('aiProfBtnCalc').disabled = false;
      $('aiProfBtnPre').disabled = !ui.last || bp;
      $('aiProfWarn').textContent = store.warning();
      $('aiProfActive').textContent = store.active() ? 'Profil aktif: ' + store.active().name : 'Profil aktif: tidak ada';
      $('aiProfResult').textContent = ui.last ? describeResult(ui.last) : '';
      if (env.onChange) env.onChange();
    }
    const form = ['aiProfName', 'aiProfIem', 'aiProfNotes', 'aiProfBass', 'aiProfMid', 'aiProfTre', 'aiProfPre', 'aiProfAutoPre', 'aiProfTarget', 'aiProfMeas', 'aiProfSource', 'aiProfMeasOk'];
    form.forEach((id) => { const f = () => { ui.dirty = true; ui.last = null; refresh(); }; $(id).oninput = f; $(id).onchange = f; });

    $('aiProfSel').onchange = () => { const id = $('aiProfSel').value; loadForm(id ? store.get(id) : null); say(id ? 'Profil dimuat.' : 'Profil baru (belum disimpan).'); };
    $('aiProfBtnSave').onclick = () => {
      const f = readForm(); if (f.errs.length) { say('Tidak disimpan: ' + f.errs.join(' | ')); return; }
      const r = store.upsert(f.raw);
      if (!r.ok) { say('Tidak disimpan: ' + r.errors.join('; ')); return; }
      loadForm(r.profile); say('Profil "' + r.profile.name + '" disimpan' + (r.memOnly ? ' (hanya di memori)' : '') + '.');
    };
    $('aiProfBtnDel').onclick = () => {
      if (!ui.cur) return; const n = ui.cur.name, r = store.remove(ui.cur.id);
      if (!r.ok) { say('Tidak dihapus: ' + r.errors.join('; ')); return; } loadForm(null); say('Profil "' + n + '" dihapus.');
    };
    $('aiProfBtnAct').onclick = () => { if (!ui.cur) return; const r = store.setActive(ui.cur.id); say(r.ok ? 'Profil "' + ui.cur.name + '" dipilih sebagai aktif. EQ TIDAK berubah sampai Anda menekan Hitung lalu Apply EQ.' : 'Gagal: ' + r.errors.join('; ')); fillSelect(); refresh(); };
    $('aiProfBtnCalc').onclick = () => {
      const f = readForm(); if (f.errs.length) { say('Tidak dihitung: ' + f.errs.join(' | ')); return; }
      const s = sanitizeProfile(f.raw); if (!s.ok) { say('Tidak dihitung: ' + s.errors.join('; ')); return; }
      const sr = st().sr || DEFAULT_SR; const pol = env.getPolicy ? env.getPolicy() : undefined;
      ui.last = computeCorrection(s.profile, { sr, policy: pol });
      if (env.setProposal) env.setProposal(ui.last.gains, 'dari profil "' + s.profile.name + '"');
      say('Proposal EQ dihitung dari profil dan dimasukkan ke pratinjau. Belum dikirim: tekan APPLY EQ di kartu EQ AI.'); refresh();
    };
    $('aiProfBtnPre').onclick = () => {
      if (!ui.last) return; const db = ui.last.preamp.suggestDb;
      if (env.applyPreamp) env.applyPreamp(db); say('Perintah preamp ' + db.toFixed(1) + ' dB dikirim (lihat nilai di tab Suara).'); refresh();
    };
    $('aiProfBtnExp').onclick = () => { if (!ui.cur) return; $('aiProfJson').value = store.exportJson(ui.cur.id) || ''; say('Profil diekspor ke kotak teks di bawah: salin dan simpan.'); };
    $('aiProfBtnImp').onclick = () => {
      const r = store.importJson($('aiProfJson').value);
      if (!r.ok) { say('Impor gagal: ' + r.errors.join('; ')); return; } loadForm(r.profile); say('Profil "' + r.profile.name + '" diimpor sebagai profil baru.');
    };
    loadForm(store.active());
    // Fase 7: hanya angka preferensi aktif (tanpa nama/catatan) untuk konteks Cloud AI
    function getActivePrefs() { const a = store.active(); return a && a.prefs ? { bass: a.prefs.bass, mid: a.prefs.mid, treble: a.prefs.treble } : null; }
    return { store, ui, refresh, loadForm, computeCorrection, getActivePrefs };
  }

  return {
    BAND_HZ, EQ_Q, DEFAULT_SR, STORE_KEY, STORE_VER, MAX_PROFILES, MAX_POINTS, LIM, DEFAULT_POLICY,
    crc32, peakingDb, eqResponseDb, parsePoints, cleanPoints, interpDb, smoothedDb, assessCurve,
    defaultProfile, sanitizeProfile, tasteWeights, tasteDb, solve, fitGains, computeCorrection, createStore, describeResult, mountProfileUi
  };
});
