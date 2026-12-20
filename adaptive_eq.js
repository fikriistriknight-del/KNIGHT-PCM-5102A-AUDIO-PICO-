// Knight-DAC — Music Adaptive EQ / Auto EQ (Fase 8), sisi PWA. UMD, inti tanpa DOM (diuji di Node).
// Heuristik deterministik berbasis fitur analyzer (BUKAN model AI, BUKAN pengukuran respons IEM). Firmware tetap memvalidasi tiap EQ_BATCH.
// Mode: STATIC (hanya basis: isi kartu EQ AI saat dinyalakan, mis. hasil profil IEM), ADAPTIVE (hanya adaptasi musik),
// HYBRID (basis + adaptasi di sisa ruang kebijakan; basis TIDAK diubah). Tidak ada Auto EQ di Bit-Perfect; Bit-Perfect tidak pernah diubah.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./ai_center.js'));
  else root.KnightAutoEq = factory(root.KnightAI);
})(typeof self !== 'undefined' ? self : this, function (K) {
  'use strict';
  const MODES = ['STATIC', 'ADAPTIVE', 'HYBRID'];
  // Konfigurasi (semua dapat diubah). MODERATE: kebijakan ±3,0 dB datang dari ai.getPolicy().
  const DEFAULTS = {
    intervalMs: 750, minIntervalMs: 500, maxIntervalMs: 1000,   // update EQ 500–1000 ms
    maxStepTenth: 5,            // perubahan per band per update <= 0,5 dB (bertahap)
    deadbandTenth: 2,           // kirim hanya bila ada band berubah >= 0,2 dB dari yang terakhir dikirim
    featureTauMs: 2000,         // EMA fitur musik (menahan transien)
    gainPerDb: 0.25,            // adaptasi: 0,25 dB koreksi per 1 dB penyimpangan energi pita dari referensi (MODERATE)
    ref: { bass: 55, mid: 35, treble: 10 },   // keseimbangan energi referensi (%), PERKIRAAN AWAL yang dapat diubah; bukan standar
    maxFails: 3, silenceDb: -60, clipPeakDb: -1
  };
  const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
  const round1 = (db) => Math.round(db * 10);                  // dB -> 0,1 dB integer (setengah menjauhi nol tidak penting di sini)

  // Bobot band 0..9 (31..16k) ke kelompok: bass (0-3), mid (4-6), treble (7-9); band peralihan 3/4 dan 6/7 dibagi dua.
  const W = [[1, 0, 0], [1, 0, 0], [1, 0, 0], [0.5, 0.5, 0], [0, 1, 0], [0, 1, 0], [0, 0.5, 0.5], [0, 0, 1], [0, 0, 1], [0, 0, 1]];

  function emaFeatures(prev, f, dtMs, tauMs) {
    if (!prev) return { bass: f.bassPct, mid: f.midPct, treble: f.treblePct };
    const a = 1 - Math.exp(-Math.max(0, dtMs) / Math.max(1, tauMs));
    return { bass: prev.bass + a * (f.bassPct - prev.bass), mid: prev.mid + a * (f.midPct - prev.mid), treble: prev.treble + a * (f.treblePct - prev.treble) };
  }
  // Delta adaptif (dB per band, float) dari penyimpangan energi pita terhadap referensi: koreksi menuju referensi (kompresi penyimpangan).
  function adaptiveDeltaDb(feat, cfg) {
    const tot = (feat.bass + feat.mid + feat.treble) || 1;
    const sh = [feat.bass, feat.mid, feat.treble].map((v) => Math.max(0.5, v * 100 / tot));         // lantai 0,5 % agar log aman
    const rt = (cfg.ref.bass + cfg.ref.mid + cfg.ref.treble) || 1;
    const rf = [cfg.ref.bass, cfg.ref.mid, cfg.ref.treble].map((v) => Math.max(0.5, v * 100 / rt));
    const dev = sh.map((v, i) => 10 * Math.log10(v / rf[i]));          // dB energi pita vs referensi
    const mean = (dev[0] + dev[1] + dev[2]) / 3;                       // hanya bentuk relatif (tanpa kenaikan keseluruhan)
    const grp = dev.map((d) => -cfg.gainPerDb * (d - mean));
    return W.map((w) => w[0] * grp[0] + w[1] * grp[1] + w[2] * grp[2]);
  }
  // Gabungkan basis + delta -> 10 integer 0,1 dB yang PASTI lolos kebijakan. strengthPct hanya menskalakan bagian adaptif.
  function combine(mode, base, deltaDb, strengthPct, policy, ctx) {
    ctx = ctx || {};
    const k = clamp(strengthPct, 0, 100) / 100, out = [];
    for (let i = 0; i < 10; i++) {
      const b = mode === 'ADAPTIVE' ? 0 : (base[i] || 0);
      let d = mode === 'STATIC' ? 0 : round1(deltaDb[i] * k);
      if (ctx.noBoost && d > 0) d = 0;                                  // klip / puncak tinggi: adaptasi tidak boleh menambah level
      // sisa ruang kebijakan di sekitar basis (basis dipertahankan persis)
      const lo = -policy.maxAbs - b, hi = Math.min(policy.maxAbs, policy.maxBoost) - b;
      d = clamp(d, Math.min(lo, 0), Math.max(hi, 0));
      out.push(clamp(b + d, -policy.maxAbs, Math.min(policy.maxAbs, policy.maxBoost)));
    }
    return out;
  }
  function stepToward(cur, target, maxStep) { return cur.map((c, i) => c + clamp(target[i] - c, -maxStep, maxStep)); }
  const sameWithin = (a, b, tol) => a.every((v, i) => Math.abs(v - b[i]) < tol);

  // Teks EQ untuk pemulihan (protokol baris lama, <= 56 B): EQBATCH bila muat, jika tidak EQB per band.
  function restoreLines(eq) {
    const f = (v) => String(Number(((v || 0) / 10).toFixed(1)));
    const line = 'EQBATCH ' + eq.map(f).join(' ');
    return line.length <= 56 ? [line] : eq.map((v, i) => 'EQB ' + (i + 1) + ' ' + f(v));
  }

  // env: {ai (mountUi), getState(), sendCmd(line), setTimer, clearTimer, now(), cfg?}
  function createAutoEq(env) {
    const cfg = Object.assign({}, DEFAULTS, env.cfg || {}); cfg.ref = Object.assign({}, DEFAULTS.ref, (env.cfg || {}).ref || {});
    const ai = env.ai; const A = { on: false, mode: 'HYBRID', strength: 50, timer: null, base: null, preEq: null, cur: null, lastSent: null, prevSent: null, feat: null,
      lastTickMs: null, fails: 0, status: 'OFF', note: '', applied: 0, busy: false, lastTarget: null };
    const st = () => env.getState() || {};
    const policy = () => ai.getPolicy();
    function setStatus(s, note) { A.status = s; A.note = note || ''; if (env.onStatus) env.onStatus(A); }
    function clearTimer() { if (A.timer !== null) { env.clearTimer(A.timer); A.timer = null; } }
    // Kegagalan tak terduga di dalam tick TIDAK boleh membiarkan Auto EQ menggantung: matikan dan laporkan.
    function safeTick() { return tick().catch((e) => { A.busy = false; off('Auto EQ dimatikan: galat internal (' + (e && e.message ? e.message : e) + '). EQ terakhir dipertahankan.'); }); }
    function schedule() { clearTimer(); if (A.on) A.timer = env.setTimer(() => { A.timer = null; safeTick(); }, clamp(cfg.intervalMs, cfg.minIntervalMs, cfg.maxIntervalMs)); }
    function off(note) { A.on = false; clearTimer(); setStatus('OFF', note || ''); }

    function blockReason() {
      const s = st();
      if (!env.isConnected()) return ['TERPUTUS', 'Perangkat terputus: Auto EQ menunggu. EQ terakhir dipertahankan.'];
      if (s.byp) return ['DIBLOKIR BIT-PERFECT', 'EQ belum dapat diterapkan: Bit-Perfect aktif. Bit-Perfect tidak diubah otomatis.'];
      if (ai.ui.lock) return ['DIKUNCI MANUAL OVERRIDE', 'Manual Override aktif: Auto EQ tidak mengirim EQ.'];
      if (ai.ui.linkOk !== true) return ['LINK AI BELUM OK', 'Link protokol AI belum OK: Auto EQ menunggu.'];
      return null;
    }
    function features() {
      const a = ai.ui.ana;
      if (!a || !a.enabled || a.autoOff || !a.valid) return null;
      const tot = (a.bass + a.mid + a.treble) || 1, p = (v) => v * 100 / tot;
      return { bassPct: p(a.bass), midPct: p(a.mid), treblePct: p(a.treble), rmsDb: a.rmsDb, peakDb: a.peakDb, clip: !!(a.clipFlag || a.clipFrames > 0) };
    }
    function compute(f) {                                         // -> {target (int[10]), hold: note|null}
      const pol = policy(); let delta = new Array(10).fill(0), noBoost = false;
      if (A.mode !== 'STATIC') {
        if (!f) return { hold: 'Analyzer tidak aktif/tanpa data: EQ dipertahankan. Nyalakan Audio Analyzer (tidak dinyalakan otomatis).' };
        if (f.rmsDb < cfg.silenceDb || f.rmsDb === -Infinity) return { hold: 'Sinyal terlalu pelan/diam: EQ dipertahankan.' };
        delta = adaptiveDeltaDb(A.feat, cfg);
        noBoost = f.clip || f.peakDb > cfg.clipPeakDb;
      }
      return { target: combine(A.mode, A.base, delta, A.strength, pol, { noBoost }), noBoost };
    }
    function manualChange() {                                     // EQ di perangkat berbeda dari yang kita kirim -> pengguna mengubah manual
      const e = st().eq; if (!Array.isArray(e) || !A.lastSent) return false;
      const cur = e.slice(0, 10); while (cur.length < 10) cur.push(0);
      return !(sameWithin(cur, A.lastSent, 1) || (A.prevSent && sameWithin(cur, A.prevSent, 1)) || (A.preEq && A.applied === 0 && sameWithin(cur, A.preEq, 1)));
    }
    async function tick() {
      if (!A.on || A.busy) { schedule(); return; }
      const now = env.now(); const dt = A.lastTickMs === null ? cfg.intervalMs : now - A.lastTickMs; A.lastTickMs = now;
      const blk = blockReason(); if (blk) { setStatus(blk[0], blk[1]); schedule(); return; }
      if (manualChange()) { off('EQ diubah manual: Auto EQ dimatikan (EQ saat ini dipertahankan).'); return; }
      const f = features(); if (f && A.mode !== 'STATIC') A.feat = emaFeatures(A.feat, f, dt, cfg.featureTauMs);
      const c = compute(f); if (c.hold) { setStatus('MENAHAN', c.hold); schedule(); return; }
      if (!A.cur) { const e = st().eq; A.cur = (Array.isArray(e) ? e.slice(0, 10) : []).concat(new Array(10).fill(0)).slice(0, 10); if (!A.preEq) A.preEq = A.cur.slice(); }
      const next = stepToward(A.cur, c.target, cfg.maxStepTenth).map((v) => Math.round(v));
      const sent = A.lastSent || A.cur;
      if (sameWithin(next, sent, cfg.deadbandTenth)) { setStatus('AKTIF', c.noBoost ? 'Stabil (boost adaptif ditahan: puncak/klip tinggi)' : 'Stabil: tidak ada perubahan berarti'); schedule(); return; }
      const v = K.validateGains(next, policy()); if (!v.ok) { off('Dibatalkan: nilai tidak lolos kebijakan (band ' + (v.band + 1) + ').'); return; }
      A.busy = true; const r = await ai.runCmd('Auto EQ', K.CMD.EQ_BATCH, K.toInt8Payload(next)); A.busy = false;
      if (!A.on) return;                                          // dimatikan selagi menunggu
      if (r.ok) { A.fails = 0; A.prevSent = A.lastSent; A.lastSent = next.slice(); A.cur = next.slice(); A.applied++; setStatus('AKTIF', 'EQ diperbarui (' + A.applied + 'x), bertahap ≤ ' + cfg.maxStepTenth / 10 + ' dB/langkah'); }
      else if (r.reason === 'nack' && r.nack === K.NACK.BITPERFECT) setStatus('DIBLOKIR BIT-PERFECT', 'Firmware menolak: Bit-Perfect aktif. Auto EQ menunggu.');
      else if (r.reason === 'disconnected') setStatus('TERPUTUS', 'Perangkat terputus: Auto EQ menunggu.');
      else { A.fails++; if (A.fails >= cfg.maxFails) { off('Auto EQ dimatikan: ' + cfg.maxFails + ' kegagalan beruntun (' + (r.text || r.reason) + '). EQ terakhir dipertahankan.'); return; } setStatus('GAGAL SEMENTARA', (r.text || r.reason) + ' (percobaan ' + A.fails + '/' + cfg.maxFails + ')'); }
      schedule();
    }
    return {
      state: A, cfg,
      turnOn() {
        if (A.on) return { ok: true };
        const pol = policy(), base = ai.ui.proposal.slice(), v = K.validateGains(base, pol);
        if (!v.ok) { setStatus('OFF', 'Basis (kartu EQ AI) tidak lolos kebijakan: band ' + (v.band + 1) + '. Perbaiki dulu.'); return { ok: false }; }
        Object.assign(A, { on: true, base, cur: null, lastSent: null, prevSent: null, feat: null, lastTickMs: null, fails: 0, applied: 0, preEq: null });
        setStatus('MENUNGGU', 'Auto EQ dinyalakan; menunggu kondisi aman.'); schedule(); safeTick(); return { ok: true };
      },
      turnOff() { off('Auto EQ dimatikan; EQ terakhir dipertahankan. Gunakan KEMBALIKAN EQ SEBELUMNYA bila perlu.'); },
      setMode(m) { if (!MODES.includes(m)) return false; A.mode = m; return true; },
      setStrength(p) { A.strength = clamp(Math.round(Number(p) || 0), 0, 100); },
      setIntervalMs(ms) { cfg.intervalMs = clamp(Math.round(Number(ms) || DEFAULTS.intervalMs), cfg.minIntervalMs, cfg.maxIntervalMs); },
      // Pratinjau sekali (tanpa mengirim): mengisi kartu EQ AI.
      preview() { const f = features(); if (f) A.feat = emaFeatures(A.feat, f, cfg.intervalMs, cfg.featureTauMs); const c = compute(f); if (c.hold) return { ok: false, note: c.hold }; return { ok: true, target: c.target }; },
      // EQ sebelum Auto EQ mulai mengirim (disimpan di PWA; batch AI hanya menyimpan 1 langkah di firmware).
      restorePrevious() {
        if (!A.preEq) return { ok: false, note: 'Tidak ada EQ sebelumnya tersimpan.' };
        if (A.on) off('Auto EQ dimatikan untuk memulihkan EQ.');
        const lines = restoreLines(A.preEq); lines.forEach((l) => env.sendCmd(l)); env.sendCmd('GET_STATE');
        A.lastSent = null; A.prevSent = null; A.cur = null; return { ok: true, lines };
      }
    };
  }


  // ---------------- pemasangan UI (DOM tipis) ----------------
  // env: {$, ai, getState, sendCmd, setTimer, clearTimer, now, isConnected}
  function mountAutoEqUi(env) {
    const $ = env.$;
    let ctl = null;
    const e2 = Object.assign({}, env, { onStatus: () => paint() });
    ctl = createAutoEq(e2);
    function paint() {
      const A = ctl.state;
      $('aeBtnOn').textContent = 'AUTO EQ: ' + (A.on ? 'ON' : 'OFF'); $('aeBtnOn').classList.toggle('active', A.on);
      MODES.forEach((m) => { $('aeMode' + m).classList.toggle('active', A.mode === m); });
      $('aeStrengthVal').textContent = A.strength + '%'; $('aeIntervalVal').textContent = ctl.cfg.intervalMs + ' ms';
      $('aeStatus').textContent = A.status + (A.note ? ' — ' + A.note : '');
      $('aeBtnPrevEq').disabled = !A.preEq;
    }
    $('aeBtnOn').onclick = () => { if (ctl.state.on) ctl.turnOff(); else ctl.turnOn(); paint(); };
    MODES.forEach((m) => { $('aeMode' + m).onclick = () => { ctl.setMode(m); paint(); }; });
    $('aeStrength').oninput = () => { ctl.setStrength($('aeStrength').value); paint(); };
    $('aeInterval').oninput = () => { ctl.setIntervalMs($('aeInterval').value); paint(); };
    $('aeBtnPreview').onclick = () => {
      const r = ctl.preview();
      if (!r.ok) { $('aeStatus').textContent = 'PRATINJAU: ' + r.note; return; }
      env.ai.setProposal(r.target, 'dari Auto EQ (' + ctl.state.mode + ')'); paint();
    };
    $('aeBtnPrevEq').onclick = () => { const r = ctl.restorePrevious(); $('aeStatus').textContent = r.ok ? 'EQ sebelum Auto EQ dikirim kembali (' + r.lines.length + ' perintah).' : r.note; paint(); };
    paint();
    return { ctl, paint };
  }

  return { mountAutoEqUi, createAutoEq, adaptiveDeltaDb, combine, emaFeatures, stepToward, restoreLines, MODES, DEFAULTS, W };
});
