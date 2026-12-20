// Knight-DAC — Cloud AI Assistant (Fase 7), sisi PWA. UMD tanpa DOM di inti (diuji di Node).
// Prinsip: (1) HANYA fitur audio ringkas + instruksi yang dikirim ke backend (tidak ada audio mentah, nama IEM, catatan, atau kunci API);
// (2) respons backend divalidasi ULANG di sini (schema ketat); (3) rekomendasi hanya mengisi PRATINJAU — penerapan tetap lewat APPLY EQ
// (EQ_BATCH, divalidasi firmware); (4) status cloud hanya "TERHUBUNG" setelah /health nyata; (5) tanpa cloud: tidak ada rekomendasi palsu.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.KnightAssistant = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  const INTENTS = ['eq_proposal', 'explain_only', 'restore_hint'];
  const BAND_HZ = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
  const HEALTH_TIMEOUT_MS = 5000, RECOMMEND_TIMEOUT_MS = 25000;

  // URL backend: https, atau http hanya untuk localhost / 127.0.0.1 (pengembangan). Tanpa kredensial di URL.
  function validateUrl(u) {
    if (typeof u !== 'string' || u.length > 200) return { ok: false, reason: 'URL tidak valid' };
    let p; try { p = new URL(u.trim()); } catch (e) { return { ok: false, reason: 'URL tidak valid' }; }
    if (p.username || p.password) return { ok: false, reason: 'URL tidak boleh memuat kredensial' };
    const local = p.hostname === 'localhost' || p.hostname === '127.0.0.1';
    if (p.protocol !== 'https:' && !(p.protocol === 'http:' && local)) return { ok: false, reason: 'Wajib https (http hanya untuk localhost)' };
    return { ok: true, base: p.origin };
  }

  // v0.7.1: token akses backend (ACCESS_TOKEN). Hanya ASCII tercetak tanpa spasi (aman sebagai nilai header), 1..200 karakter.
  // Ini BUKAN kunci API Anthropic (kunci itu tidak pernah ada di klien). Dikirim hanya sebagai header Authorization ke backend.
  function validateToken(t) {
    if (typeof t !== 'string') return { ok: false, reason: 'Token kosong' };
    const v = t.trim();
    if (!v) return { ok: false, reason: 'Token kosong' };
    if (v.length > 200 || !/^[\x21-\x7e]+$/.test(v)) return { ok: false, reason: 'Token tidak valid (hanya karakter tercetak tanpa spasi, maks 200)' };
    return { ok: true, token: v };
  }

  const clampDb = (x) => (typeof x === 'number' && isFinite(x)) ? Math.max(-150, Math.min(6, x)) : -150;
  // Konteks minimum yang dikirim. Tidak ada nama profil/IEM/catatan; hanya angka.
  function buildRequest(instruction, state, ana, prefs, policy) {
    state = state || {};
    const eq = Array.isArray(state.eq) ? state.eq.slice(0, 10).map((v) => Math.max(-120, Math.min(120, Math.round(v || 0)))) : [];
    while (eq.length < 10) eq.push(0);
    const sr = [44100, 48000, 88200, 96000].includes(state.sr) ? state.sr : 48000;
    let a = null;
    if (ana && ana.valid !== false && ana.enabled) {
      const tot = (ana.bass + ana.mid + ana.treble) || 1, pct = (v) => Math.round(v * 100 / tot);
      a = { rmsDb: clampDb(ana.rmsDb), peakDb: clampDb(ana.peakDb), bassPct: pct(ana.bass), midPct: pct(ana.mid), treblePct: pct(ana.treble),
            corr: Math.max(-1, Math.min(1, ana.corr || 0)), clip: !!(ana.clipFlag || ana.clipFrames > 0) };
    }
    let pr = null;
    if (prefs && ['bass', 'mid', 'treble'].every((k) => typeof prefs[k] === 'number')) pr = { bass: prefs.bass, mid: prefs.mid, treble: prefs.treble };
    return { v: 1, instruction: String(instruction).trim().slice(0, 300),
      context: { sr, bitPerfect: !!state.byp, eq, ana: a, pref: pr, maxAbs: policy.maxAbs, maxBoost: policy.maxBoost } };
  }

  // Validasi respons backend (ulang di klien; backend belum tentu dapat dipercaya sepenuhnya).
  function validateResponse(o, policy) {
    if (!o || typeof o !== 'object' || Array.isArray(o)) return { ok: false, reason: 'format' };
    if (o.ok !== true || o.v !== 1) return { ok: false, reason: 'respons bukan ok/v1' };
    if (Object.keys(o).some((k) => !['ok', 'v', 'intent', 'gains', 'explanation'].includes(k))) return { ok: false, reason: 'field tak dikenal' };
    if (!INTENTS.includes(o.intent)) return { ok: false, reason: 'intent tak dikenal' };
    if (typeof o.explanation !== 'string' || !o.explanation.length || o.explanation.length > 400) return { ok: false, reason: 'penjelasan' };
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f<>]/.test(o.explanation)) return { ok: false, reason: 'karakter terlarang' };
    if (o.intent === 'eq_proposal') {
      if (!Array.isArray(o.gains) || o.gains.length !== 10) return { ok: false, reason: 'gains harus 10 nilai' };
      for (let i = 0; i < 10; i++) {
        const g = o.gains[i];
        if (!Number.isInteger(g)) return { ok: false, reason: 'band ' + (i + 1) + ' bukan integer' };
        if (Math.abs(g) > policy.maxAbs) return { ok: false, reason: 'band ' + (i + 1) + ' melewati batas ±' + policy.maxAbs / 10 + ' dB' };
        if (g > policy.maxBoost) return { ok: false, reason: 'band ' + (i + 1) + ' boost melewati batas' };
      }
    } else if (o.gains !== null && o.gains !== undefined) return { ok: false, reason: 'gains harus null' };
    return { ok: true, intent: o.intent, gains: o.intent === 'eq_proposal' ? o.gains.slice() : null, explanation: o.explanation };
  }

  // Klien HTTP. Semua kegagalan dilaporkan jujur; tidak ada retry otomatis (pengguna yang mengulang).
  function createCloudClient(o) {
    const f = o.fetch, setT = o.setTimer, clrT = o.clearTimer;
    async function call(url, init, ms) {
      let timedOut = false; const ac = (typeof AbortController !== 'undefined') ? new AbortController() : null;
      const t = setT(() => { timedOut = true; if (ac) ac.abort(); }, ms);
      try {
        const race = [f(url, Object.assign({ cache: 'no-store', credentials: 'omit', signal: ac ? ac.signal : undefined }, init))];
        if (!ac) race.push(new Promise((_, rej) => setT(() => rej(new Error('timeout')), ms)));
        const r = await Promise.race(race);
        let j = null; try { j = await r.json(); } catch (e) { j = null; }
        return { http: r.status, json: j };
      } catch (e) { return { err: timedOut ? 'timeout' : 'jaringan' }; }
      finally { clrT(t); }
    }
    return {
      // v0.7.1: backend hanya membuka keyConfigured untuk pemegang token. Bila token diberikan, dikirim sebagai Authorization: Bearer (sama seperti /v1/recommend).
      async health(base, token) {
        const init = { method: 'GET' }; if (token) init.headers = { authorization: 'Bearer ' + token };
        const r = await call(base + '/health', init, HEALTH_TIMEOUT_MS);
        if (r.err) return { status: r.err === 'timeout' ? 'error' : 'offline', detail: r.err === 'timeout' ? 'timeout' : 'tidak terjangkau' };
        if (r.http !== 200 || !r.json || r.json.ok !== true || r.json.service !== 'knight-dac-cloud-ai') return { status: 'error', detail: 'backend tidak dikenali (HTTP ' + r.http + ')' };
        if (r.json.keyConfigured === false) return { status: 'error', detail: 'kunci API belum dipasang di backend' };
        if (r.json.keyConfigured === undefined) return { status: 'connected', detail: 'kunci API di server belum diverifikasi (isi token akses lalu periksa lagi)' };   // tanpa token valid backend tidak melapor status kunci
        return { status: 'connected', detail: '' };
      },
      async recommend(base, req, policy, token) {
        const headers = { 'content-type': 'application/json' };
        if (token) headers.authorization = 'Bearer ' + token;
        const r = await call(base + '/v1/recommend', { method: 'POST', headers, body: JSON.stringify(req) }, RECOMMEND_TIMEOUT_MS);
        if (r.err) return { ok: false, reason: r.err === 'timeout' ? 'timeout' : 'offline', text: r.err === 'timeout' ? 'Cloud AI tidak menjawab tepat waktu' : 'Cloud AI tidak terjangkau' };
        if (r.http === 401) return { ok: false, reason: 'http', status: 401, text: 'Token akses Cloud AI salah atau belum cocok dengan server (HTTP 401). Periksa token lalu coba lagi.' };
        if (r.http !== 200) return { ok: false, reason: 'http', status: r.http, text: 'Cloud AI menolak/gagal (HTTP ' + r.http + (r.json && r.json.error ? ', ' + r.json.error : '') + ')' };
        const v = validateResponse(r.json, policy);
        if (!v.ok) return { ok: false, reason: 'invalid', text: 'Respons Cloud AI ditolak aplikasi: ' + v.reason };
        return v;
      }
    };
  }

  // Pembacaan LOKAL deterministik (bukan AI): kondisi DSP & clipping dari telemetri yang ada.
  function localClipReport(ana) {
    if (!ana || !ana.enabled) return 'LOKAL (bukan AI): analyzer MATI, clipping tidak dapat diperiksa. Nyalakan analyzer di kartu Audio Analyzer.';
    if (!ana.valid) return 'LOKAL (bukan AI): analyzer belum punya data.';
    const clip = ana.clipFlag || ana.clipFrames > 0;
    return 'LOKAL (bukan AI): ' + (clip ? 'CLIPPING terdeteksi (' + ana.clipFrames + ' frame pada jendela terakhir).' : 'tidak ada clipping pada jendela terakhir.') +
      ' Puncak ' + (ana.peakDb === -Infinity ? '-∞' : ana.peakDb.toFixed(1)) + ' dBFS. Ini keadaan saat ini, bukan jaminan seluruh lagu.';
  }
  function localDspReport(st) {
    st = st || {};
    const P = { 0: 'NORMAL', 1: 'NORMAL', 2: 'PERINGATAN', 3: 'DSP DIBYPASS' };
    return 'LOKAL (bukan AI): Bit-Perfect ' + (st.byp ? 'AKTIF (DSP dilewati)' : 'OFF') + '; sample rate ' + (st.sr ? (st.sr / 1000).toFixed(1) + ' kHz' : '-') +
      '; proteksi ' + (P[st.ps] !== undefined ? P[st.ps] : '-') + '; beban DSP ' + (st.lv ? ((st.ld || 0) / 10).toFixed(1) + '%' : 'tidak ada stream') +
      '; late ' + (st.late || 0) + ', underrun ' + (st.und || 0) + '.';
  }

  const STORE_KEY = 'knightdac.cloud.url';
  const TOKEN_KEY = 'knightdac.cloud.token';   // hanya di env.secretStorage (sessionStorage: hilang saat tab ditutup); TIDAK PERNAH di localStorage
  // env: {$, ai (mountUi hasil), getState(), getPrefs(), online(), fetch, setTimer, clearTimer, storage, secretStorage}
  function mountAssistant(env) {
    const $ = env.$, ai = env.ai;
    const client = createCloudClient({ fetch: env.fetch, setTimer: env.setTimer, clearTimer: env.clearTimer });
    const S = { base: '', pending: null, busy: false };
    const fmt1 = (t) => (t > 0 ? '+' : '') + (t / 10).toFixed(1);
    try { const u = env.storage && env.storage.getItem(STORE_KEY); if (u) { $('aiAsstUrl').value = u; } } catch (e) {}
    try { const k = env.secretStorage && env.secretStorage.getItem(TOKEN_KEY); if (k) { $('aiAsstToken').value = k; } } catch (e) {}
    function msg(t) { $('aiAsstReply').textContent = t; }
    function showRec() {
      const p = S.pending, bp = env.getState && env.getState().byp;
      $('aiAsstBtnPreview').disabled = !(p && p.gains);
      $('aiAsstRec').textContent = !p ? 'TIDAK ADA' : (p.gains ? 'Perubahan EQ (belum diterapkan): ' + p.gains.map((g, i) => BAND_HZ[i] + ' Hz ' + fmt1(g)).join(' • ') + (bp ? '\nBit-Perfect AKTIF: EQ belum dapat diterapkan.' : '') : 'Tanpa perubahan EQ (' + p.intent + ')');
    }
    async function check() {
      if (env.online && env.online() === false) { ai.setCloud('offline', ''); return; }
      const v = validateUrl($('aiAsstUrl').value);
      if (!v.ok) { S.base = ''; ai.setCloud(($('aiAsstUrl').value || '').trim() ? 'error' : 'unconfigured', ($('aiAsstUrl').value || '').trim() ? v.reason : ''); return; }
      S.base = v.base; try { env.storage && env.storage.setItem(STORE_KEY, v.base); } catch (e) {}
      ai.setCloud('checking', '');
      const tkn = validateToken($('aiAsstToken').value);
      const r = await client.health(S.base, tkn.ok ? tkn.token : undefined); ai.setCloud(r.status, r.detail);
    }
    async function send() {
      if (S.busy) return;
      const text = ($('aiAsstIn').value || '').trim();
      if (!text) { msg('Tulis instruksi dulu.'); return; }
      if (!S.base || ai.ui.cloud.status !== 'connected' || (env.online && env.online() === false)) {
        S.pending = null; showRec(); msg('Cloud AI tidak terhubung: tidak ada rekomendasi AI yang dibuat. Musik, DSP, dan EQ manual tetap berjalan.'); return;
      }
      const tk = validateToken($('aiAsstToken').value);
      if (!tk.ok) { S.pending = null; showRec(); msg(tk.reason === 'Token kosong' ? 'Isi token akses Cloud AI dulu (nilai ACCESS_TOKEN di server). Tidak ada permintaan yang dikirim.' : tk.reason); return; }
      try { env.secretStorage && env.secretStorage.setItem(TOKEN_KEY, tk.token); } catch (e) {}
      S.busy = true; $('aiAsstBtnSend').disabled = true; msg('Menunggu Cloud AI…');
      const ana = ai.ui.ana, req = buildRequest(text, env.getState(), ana, env.getPrefs ? env.getPrefs() : null, ai.getPolicy());
      const r = await client.recommend(S.base, req, ai.getPolicy(), tk.token);
      S.busy = false; $('aiAsstBtnSend').disabled = false;
      if (!r.ok) {
        S.pending = null; showRec(); msg(r.text);
        if (r.reason === 'offline') ai.setCloud('offline', ''); else if (r.reason === 'timeout') ai.setCloud('error', 'timeout');
        return;
      }
      S.pending = r; showRec(); msg(r.explanation);
    }
    $('aiAsstBtnCheck').onclick = check; $('aiAsstBtnSend').onclick = send;
    $('aiAsstBtnClip').onclick = () => msg(localClipReport(ai.ui.ana)); $('aiAsstBtnDsp').onclick = () => msg(localDspReport(env.getState()));
    $('aiAsstBtnPreview').onclick = () => {
      if (!S.pending || !S.pending.gains) return;
      const ok = ai.setProposal(S.pending.gains, 'dari Cloud AI');
      msg(ok ? 'Pratinjau diisi di kartu EQ AI. Periksa lalu tekan APPLY EQ (divalidasi firmware).' : 'Pratinjau ditolak aplikasi.');
    };
    showRec();
    return { check, send, state: S };
  }

  return { mountAssistant, createCloudClient, buildRequest, validateResponse, validateUrl, validateToken, localClipReport, localDspReport, INTENTS, STORE_KEY, TOKEN_KEY, HEALTH_TIMEOUT_MS, RECOMMEND_TIMEOUT_MS };
});
