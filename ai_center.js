/* ai_center.js (v0.6.0-dev, Fase 5; Fase 6 menambah setProposal/applyPreamp untuk iem_profile.js) — inti AI Center untuk PWA Knight-DAC.
 * Murni (tanpa DOM) sehingga bisa diuji di Node: tests/test_ai_center.js.
 * Mencerminkan src/ai_proto.h, src/eq_batch.h, src/analyzer.h. Firmware tetap memvalidasi SEMUA nilai; kebijakan di sini
 * hanya mencegah pengiriman yang pasti ditolak dan memberi pesan jujur ke pengguna.
 * Cloud AI (Fase 7) dan Adaptive EQ (Fase 8) BELUM ada: modul ini tidak membuat rekomendasi AI apa pun.
 * Profil IEM (Fase 6) ada di iem_profile.js: menghasilkan PROPOSAL lewat setProposal(); pengiriman tetap lewat Apply di sini. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.KnightAI = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ---------------- konstanta protokol (sama dengan ai_proto.h) ----------------
  const MAGIC = 0xA5, VER = 1, MAX_PAYLOAD = 24, MAX_FRAME = 5 + MAX_PAYLOAD + 2;
  const CMD = { PING: 0x01, SYNC: 0x02, EQ_BATCH: 0x10, EQ_RESTORE: 0x11, ANA_GET: 0x20, ANA_CFG: 0x21, ACK: 0x80, NACK: 0x81, ANA_DATA: 0x90 };
  const NACK = { VERSION: 1, CRC: 2, LEN: 3, SEQ: 4, CMD: 5, RANGE: 6, POLICY: 7, BITPERFECT: 8, NOSNAPSHOT: 9, FORMAT: 10 };
  const NACK_TEXT = {
    1: 'versi protokol tidak cocok', 2: 'CRC salah (paket rusak)', 3: 'panjang paket salah', 4: 'nomor urut salah',
    5: 'perintah tidak dikenal firmware (firmware lama?)', 6: 'nilai di luar rentang perangkat', 7: 'ditolak kebijakan MODERATE firmware',
    8: 'Bit-Perfect aktif: EQ belum dapat diterapkan', 9: 'belum ada EQ sebelumnya untuk dikembalikan', 10: 'format paket salah'
  };
  const ACK_TIMEOUT_MS = 300, MAX_RETRY = 3;
  // Vendor FIFO efektif 64 B; PWA lama memecah baris > 56 B. Baris "AI:<hex>" juga dijaga <= 56 B (frame <= 26 B).
  const MAX_LINE = 56;
  const ANA_PAYLOAD_LEN = 11, ANA_UNITS_MIN = 10, ANA_UNITS_MAX = 25;

  // ---------------- CRC / frame / hex ----------------
  function crc16(bytes, n) {
    let c = 0xFFFF; const len = n === undefined ? bytes.length : n;
    for (let i = 0; i < len; i++) {
      c ^= (bytes[i] & 0xFF) << 8;
      for (let b = 0; b < 8; b++) c = (c & 0x8000) ? (((c << 1) ^ 0x1021) & 0xFFFF) : ((c << 1) & 0xFFFF);
    }
    return c;
  }
  function encode(cmd, seq, payload) {
    const pl = payload || [];
    if (pl.length > MAX_PAYLOAD) return null;
    const out = [MAGIC, VER, cmd & 0xFF, seq & 0xFF, pl.length];
    for (let i = 0; i < pl.length; i++) out.push(pl[i] & 0xFF);
    const c = crc16(out);
    out.push(c & 0xFF, (c >> 8) & 0xFF);
    return out;
  }
  // -> {err:0, cmd, seq, payload:[...]} atau {err:NACK.xxx}
  function decode(b) {
    if (!b || b.length < 7) return { err: NACK.LEN };
    if (b[0] !== MAGIC) return { err: NACK.FORMAT };
    if (b[1] !== VER) return { err: NACK.VERSION };
    const len = b[4];
    if (len > MAX_PAYLOAD || b.length !== 7 + len) return { err: NACK.LEN };
    const c = crc16(b, 5 + len);
    if (b[5 + len] !== (c & 0xFF) || b[6 + len] !== ((c >> 8) & 0xFF)) return { err: NACK.CRC };
    return { err: 0, cmd: b[2], seq: b[3], payload: b.slice(5, 5 + len) };
  }
  function toHex(bytes) { return bytes.map((x) => (x < 16 ? '0' : '') + x.toString(16).toUpperCase()).join(''); }
  function fromHex(h) {
    if (typeof h !== 'string' || h.length === 0 || (h.length & 1) || !/^[0-9a-fA-F]+$/.test(h)) return null;
    const o = []; for (let i = 0; i < h.length; i += 2) o.push(parseInt(h.substr(i, 2), 16));
    return o;
  }
  const toLine = (frame) => 'AI:' + toHex(frame);

  // ---------------- klien protokol: satu permintaan dalam penerbangan, timeout+retry, SYNC ----------------
  // opts: send(line)->void|Promise, setTimer/clearTimer (default setTimeout/clearTimeout), rand()->0..255, log(msg)
  function createClient(opts) {
    const send = opts.send;
    const setT = opts.setTimer || ((f, ms) => setTimeout(f, ms));
    const clrT = opts.clearTimer || ((t) => clearTimeout(t));
    const rand = opts.rand || (() => Math.floor(Math.random() * 256));
    const log = opts.log || (() => {});
    let lastSeq = 0, synced = false, inflight = null, connected = false, busySync = false;
    const queue = [];
    const stats = { sent: 0, retries: 0, timeouts: 0, nacks: 0, crcBad: 0, acks: 0 };

    function finish(job, res) {
      if (job.timer) { clrT(job.timer); job.timer = null; }
      if (inflight === job) inflight = null;
      job.resolvers.forEach((r) => r(res));
      pump();
    }
    function failAll(reason) {
      const jobs = [];
      if (inflight) jobs.push(inflight);
      while (queue.length) jobs.push(queue.shift());
      inflight = null;
      jobs.forEach((j) => { if (j.timer) { clrT(j.timer); j.timer = null; } j.resolvers.forEach((r) => r({ ok: false, reason })); });
    }
    function transmit(job) {
      const frame = encode(job.cmd, job.seq, job.payload);
      const line = toLine(frame);
      if (line.length > MAX_LINE) { finish(job, { ok: false, reason: 'too_long' }); return; }
      stats.sent++;
      job.timer = setT(() => onTimeout(job), ACK_TIMEOUT_MS);
      try { const r = send(line); if (r && typeof r.catch === 'function') r.catch(() => {}); } catch (_) {}
    }
    function onTimeout(job) {
      job.timer = null;
      if (inflight !== job) return;
      if (job.tries < MAX_RETRY) { job.tries++; stats.retries++; transmit(job); return; }   // seq SAMA (firmware membuang duplikat)
      stats.timeouts++;
      synced = false;                     // ACK terakhir mungkin hilang padahal perintah dieksekusi: seq ambigu -> SYNC ulang
      log('timeout ' + hexCmd(job.cmd));
      finish(job, { ok: false, reason: 'timeout', cmd: job.cmd });
    }
    function hexCmd(c) { return '0x' + (c < 16 ? '0' : '') + c.toString(16); }
    function pump() {
      if (inflight || !connected || busySync || queue.length === 0) return;
      if (!synced) { doSync(); return; }
      const job = queue.shift();
      job.seq = (lastSeq + 1) & 0xFF; lastSeq = job.seq;
      job.tries = 0; inflight = job; transmit(job);
    }
    function doSync() {
      busySync = true;
      const seq = rand() & 0xFF;
      const job = { cmd: CMD.SYNC, payload: [], seq, tries: 0, resolvers: [], isSync: true, timer: null };
      job.resolvers.push((res) => {
        busySync = false;
        if (res.ok) { synced = true; lastSeq = seq; }
        else { failAll('sync_failed'); return; }
        pump();
      });
      inflight = job; transmit(job);
    }
    // coalesceKey: permintaan sama yang masih antre/berjalan tidak ditumpuk (mis. polling ANA_GET).
    function request(cmd, payload, o) {
      o = o || {};
      if (!connected) return Promise.resolve({ ok: false, reason: 'disconnected' });
      return new Promise((resolve) => {
        if (o.coalesceKey) {
          const dup = (inflight && inflight.key === o.coalesceKey && inflight) || queue.find((j) => j.key === o.coalesceKey);
          if (dup) { dup.resolvers.push(resolve); return; }
        }
        if (queue.length >= 8) { resolve({ ok: false, reason: 'busy' }); return; }
        queue.push({ cmd, payload: payload || [], key: o.coalesceKey, resolvers: [resolve], seq: 0, tries: 0, timer: null, seqRetried: false });
        pump();
      });
    }
    function onLine(line) {
      if (typeof line !== 'string' || !line.startsWith('AI:')) return false;
      const bytes = fromHex(line.slice(3).trim());
      const d = bytes ? decode(bytes) : { err: NACK.FORMAT };
      if (d.err) { stats.crcBad++; return true; }          // balasan rusak diabaikan; timeout + retry yang menangani
      const job = inflight;
      if (!job || d.seq !== job.seq) return true;           // balasan basi / bukan milik permintaan ini
      if (d.cmd === CMD.ACK) {
        stats.acks++;
        finish(job, { ok: true, cmd: job.cmd });
      } else if (d.cmd === CMD.ANA_DATA && job.cmd === CMD.ANA_GET) {
        stats.acks++;
        finish(job, { ok: true, cmd: job.cmd, ana: decodeAna(d.payload) });
      } else if (d.cmd === CMD.NACK) {
        stats.nacks++;
        const why = d.payload.length > 1 ? d.payload[1] : 0;
        if (why === NACK.SEQ && !job.isSync && !job.seqRetried) {   // sesi firmware berbeda: SYNC lalu coba SEKALI lagi
          job.seqRetried = true; synced = false;
          if (job.timer) { clrT(job.timer); job.timer = null; }
          inflight = null; queue.unshift(job); pump(); return true;
        }
        finish(job, { ok: false, reason: 'nack', nack: why, text: NACK_TEXT[why] || ('NACK ' + why), cmd: job.cmd });
      }
      return true;
    }
    function setConnected(c) {
      connected = !!c;
      if (!connected) { synced = false; busySync = false; failAll('disconnected'); }
    }
    return { request, onLine, setConnected, stats, isSynced: () => synced, pending: () => queue.length + (inflight ? 1 : 0) };
  }

  // ---------------- analyzer ----------------
  function toDb(x) { return x > 0 ? 20 * Math.log10(x) : -Infinity; }
  // 32768 = skala penuh (analyzer.h). Crest factor = puncak/RMS dihitung di sini (bukan di firmware).
  function decodeAna(p) {
    if (!p || p.length !== ANA_PAYLOAD_LEN) return null;
    const f = p[0];
    const rms = (p[1] | (p[2] << 8)) / 32768, peak = (p[3] | (p[4] << 8)) / 32768;
    const s8 = (v) => (v > 127 ? v - 256 : v);
    const rmsDb = toDb(rms), peakDb = toDb(peak);
    return {
      enabled: !!(f & 1), autoOff: !!(f & 2), clipFlag: !!(f & 4), valid: !!(f & 8),
      rms, peak, rmsDb, peakDb, crestDb: (rms > 0 && peak > 0) ? peakDb - rmsDb : null,
      bass: p[5], mid: p[6], treble: p[7],
      corr: Math.max(-1, s8(p[8]) / 127), clipFrames: p[9], seq: p[10]
    };
  }
  const fmtDb = (d) => (d === -Infinity || d === null || d === undefined) ? '-∞' : d.toFixed(1) + ' dB';
  // Teks tampilan jujur: analisis musik BUKAN respons frekuensi IEM; pita energi adalah perkiraan kasar.
  function analyzerView(a, ctx) {
    ctx = ctx || {};
    if (!a) return { status: ctx.polling ? 'MENUNGGU DATA' : 'TIDAK AKTIF', valid: false };
    if (a.autoOff) return { status: 'DIMATIKAN OTOMATIS OLEH FIRMWARE (beban/late) — nyalakan manual', valid: false };
    if (!a.enabled) return { status: 'MATI', valid: false };
    if (!a.valid) return { status: 'MENUNGGU DATA', valid: false };
    const tot = a.bass + a.mid + a.treble || 1, pct = (v) => Math.round(v * 100 / tot);
    return {
      status: 'AKTIF', valid: true,
      rms: fmtDb(a.rmsDb), peak: fmtDb(a.peakDb), crest: a.crestDb === null ? '-' : a.crestDb.toFixed(1) + ' dB',
      bassPct: pct(a.bass), midPct: pct(a.mid), treblePct: pct(a.treble),
      corr: a.corr.toFixed(2), clip: (a.clipFlag || a.clipFrames > 0) ? ('CLIPPING (' + a.clipFrames + ' frame)') : 'tidak ada'
    };
  }

  // ---------------- kebijakan EQ (satuan 0,1 dB; MODERATE dapat dikonfigurasi) ----------------
  const DEFAULT_POLICY = { hwMin: -120, hwMax: 120, maxAbs: 30, maxBoost: 30 };
  function makePolicy(o) { return Object.assign({}, DEFAULT_POLICY, o || {}); }
  // -> {ok, code:'count'|'int'|'range'|'policy', band}
  function validateGains(g, policy) {
    const p = policy || DEFAULT_POLICY;
    if (!Array.isArray(g) || g.length !== 10) return { ok: false, code: 'count', band: -1 };
    for (let i = 0; i < 10; i++) {
      if (!Number.isInteger(g[i])) return { ok: false, code: 'int', band: i };
      if (g[i] < p.hwMin || g[i] > p.hwMax) return { ok: false, code: 'range', band: i };
      if (g[i] > p.maxBoost || g[i] < -p.maxAbs) return { ok: false, code: 'policy', band: i };
    }
    return { ok: true, code: '', band: -1 };
  }
  // Pas ke kebijakan (untuk tombol "salin EQ saat ini"). Mengembalikan gains + jumlah band yang terpotong.
  function clampToPolicy(g, policy) {
    const p = policy || DEFAULT_POLICY; let clipped = 0;
    const out = g.map((v) => {
      let x = Math.round(Number.isFinite(v) ? v : 0);
      const lo = Math.max(p.hwMin, -p.maxAbs), hi = Math.min(p.hwMax, p.maxBoost);   // sama dengan eqbValidate firmware
      const c = Math.max(lo, Math.min(hi, x)); if (c !== x) clipped++; return c;
    });
    return { gains: out, clipped };
  }
  // Adaptation Strength 0..100 %: skala proposal ke arah flat. Pembulatan ke 0,1 dB.
  function scaleGains(g, strengthPct) {
    const k = Math.max(0, Math.min(100, Number(strengthPct))) / 100;
    return g.map((v) => { const x = Math.abs(v * k); return (v < 0 ? -1 : 1) * Math.round(x) + 0; });   // setengah menjauhi nol (simetris)
  }
  const toInt8Payload = (g) => g.map((v) => v & 0xFF);
  // Peringatan headroom: boost positif menambah risiko clipping; usul kompensasi preamp (HANYA informasi, tidak diterapkan otomatis).
  function headroomAdvice(g, preampDb) {
    const maxBoost = Math.max(0, ...g) / 10;
    const pre = Number.isFinite(preampDb) ? preampDb : 0;
    const need = maxBoost + pre;
    return need > 0.05 ? { warn: true, suggestPreampDb: -maxBoost, text: 'Boost maks +' + maxBoost.toFixed(1) + ' dB: pertimbangkan preamp ' + (-maxBoost).toFixed(1) + ' dB agar tidak clipping.' } : { warn: false, text: '' };
  }
  const POLICY_TEXT = { count: 'jumlah band bukan 10', int: 'nilai bukan kelipatan 0,1 dB', range: 'di luar batas perangkat ±12 dB', policy: 'di luar kebijakan MODERATE' };
  const BAND_HZ = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];

  // ---------------- model status (teks jujur; tanpa berpura-pura) ----------------
  // st = state PWA ('byp','sr','ps','ld','lv','late','und','ver'); ctx = {connected, linkOk, internet, cloud:{status}, ana, polling}
  const PERF_TXT = { 0: 'NORMAL', 1: 'NORMAL', 2: 'PERINGATAN', 3: 'DSP DIBYPASS' };
  function statusModel(st, ctx) {
    st = st || {}; ctx = ctx || {};
    let cloud = ctx.cloud && ctx.cloud.status ? ctx.cloud.status : 'unconfigured';
    if (cloud === 'connected' && ctx.internet === false) cloud = 'offline';      // internet putus: JANGAN tampil aktif
    const CLOUD_TXT = { connected: 'TERHUBUNG', checking: 'MEMERIKSA…', unconfigured: 'BELUM DIKONFIGURASI', offline: 'OFFLINE',
      error: 'ERROR' + (ctx.cloud && ctx.cloud.detail ? ': ' + ctx.cloud.detail : '') };
    const cloudTxt = ctx.internet === false ? 'OFFLINE' : (CLOUD_TXT[cloud] || 'BELUM DIKONFIGURASI');
    const bp = !!st.byp;
    return {
      device: ctx.connected ? 'TERHUBUNG' : 'TERPUTUS',
      link: !ctx.connected ? '-' : (ctx.linkOk === true ? 'OK' : (ctx.linkOk === false ? 'TIDAK MERESPONS (firmware tanpa protokol AI?)' : 'MENGUJI…')),
      internet: ctx.internet === false ? 'OFFLINE' : 'ONLINE',
      cloud: cloudTxt,
      cloudActive: cloud === 'connected',
      ai: cloud === 'connected' ? 'AKTIF' : 'OFF (tidak ada rekomendasi AI; musik & DSP tetap berjalan)',
      bitPerfect: bp ? 'AKTIF — EQ/crossfeed/DSP tidak diterapkan' : 'OFF',
      eqBlocked: bp,
      eqBlockedText: bp ? 'EQ belum dapat diterapkan: Bit-Perfect aktif. Bit-Perfect tidak diubah otomatis.' : '',
      sampleRate: st.sr ? (st.sr / 1000).toFixed(1) + ' kHz' : '-',
      protection: PERF_TXT[st.ps] !== undefined ? PERF_TXT[st.ps] : '-',
      dspLoad: st.lv ? ((st.ld || 0) / 10).toFixed(1) + '%' : 'TIDAK ADA STREAM',
      lateUnder: (st.late !== undefined || st.und !== undefined) ? ('late ' + (st.late || 0) + ' • underrun ' + (st.und || 0)) : '-'
    };
  }
  // Hasil penerapan perintah -> teks untuk log (jujur: bedakan ditolak firmware vs gagal komunikasi).
  function resultText(what, res) {
    if (res.ok) return what + ': DITERIMA firmware';
    if (res.reason === 'nack') return what + ': DITOLAK firmware — ' + res.text;
    if (res.reason === 'timeout') return what + ': GAGAL — tidak ada balasan (status tidak pasti, sesi disinkronkan ulang)';
    if (res.reason === 'disconnected') return what + ': GAGAL — perangkat terputus';
    if (res.reason === 'too_long') return what + ': GAGAL — paket melebihi batas FIFO 56 B';
    if (res.reason === 'busy') return what + ': GAGAL — antrean penuh';
    return what + ': GAGAL — ' + res.reason;
  }

  // ---------------- pemasangan UI (DOM tipis; logika ada di fungsi murni di atas) ----------------
  // env: {$, getState, sendCmd(line,isTelemetry), isConnected(), isVisible(), online(), setInterval, clearInterval, now()}
  function mountUi(env) {
    const $ = env.$;
    const setI = env.setInterval || ((f, ms) => setInterval(f, ms)), clrI = env.clearInterval || ((t) => clearInterval(t));
    const policy = makePolicy();
    const ui = { cloud: { status: 'unconfigured', detail: '' }, proposal: new Array(10).fill(0), strength: 100, lock: false, polling: null, pollFails: 0, ana: null, linkOk: null, units: 20, busy: false, logs: [] };
    const client = createClient({ send: (line) => env.sendCmd(line, true), setTimer: env.setTimer, clearTimer: env.clearTimer, rand: env.rand });
    const st = () => env.getState() || {};
    const scaled = () => scaleGains(ui.proposal, ui.strength);
    const fmt1 = (t) => (t > 0 ? '+' : '') + (t / 10).toFixed(1);
    const status = () => statusModel(st(), { connected: env.isConnected(), linkOk: ui.linkOk, internet: env.online ? env.online() : true, cloud: ui.cloud });

    function addLog(msg) {
      const t = (env.now ? env.now() : new Date()).toTimeString().slice(0, 8);
      ui.logs.unshift(t + ' ' + msg); if (ui.logs.length > 6) ui.logs.length = 6;
      $('aiLog').textContent = ui.logs.join('\n');
    }
    function say(msg) { $('aiEqMsg').textContent = msg; }
    // Fase 6: iem_profile.js mengisi proposal (10 int, 0,1 dB). Hanya mengisi pratinjau; TIDAK mengirim apa pun ke perangkat.
    function setProposal(gains, note) {
      if (!Array.isArray(gains) || gains.length !== 10 || !gains.every((x) => Number.isInteger(x))) { addLog('Proposal dari profil ditolak: format tidak valid'); return false; }
      ui.proposal = gains.slice();
      for (let i = 0; i < 10; i++) { $('aiSld' + i).value = String(ui.proposal[i]); $('aiSldv' + i).textContent = fmt1(ui.proposal[i]); }
      addLog('Proposal EQ diisi ' + (note || '') + ' (belum dikirim)'); refresh(); return true;
    }
    // Preamp: perintah teks lama `PRE <dB>` (firmware menjepit ±24 dB). Tidak ada ACK protokol AI untuk perintah ini: dilaporkan jujur.
    function applyPreamp(db) {
      if (!env.isConnected()) { say('Preamp tidak dikirim: perangkat terputus.'); return false; }
      if (ui.lock) { say('Manual Override aktif: AI Center tidak mengirim preamp.'); return false; }
      const sm = status(); if (sm.eqBlocked) { say(sm.eqBlockedText); return false; }
      if (!Number.isFinite(db) || db < -24 || db > 24) { say('Preamp ditolak: di luar ±24 dB.'); return false; }
      env.sendCmd('PRE ' + db.toFixed(1)); env.sendCmd('GET_STATE');
      addLog('Preamp ' + db.toFixed(1) + ' dB: perintah dikirim (tanpa ACK protokol AI; periksa nilai di tab Suara)'); return true;
    }

    function drawEq(cur, nw) {
      const cv = $('aiEqCanvas'); if (!cv || !cv.getContext) return; const c = cv.getContext('2d'); if (!c) return;
      const W = cv.width, H = cv.height, mid = H / 2, R = 60;   // sumbu ±6 dB
      c.clearRect(0, 0, W, H); c.strokeStyle = '#444'; c.beginPath(); c.moveTo(0, mid); c.lineTo(W, mid); c.stroke();
      const bw = W / 10, y = (t) => mid - Math.max(-R, Math.min(R, t)) / R * (mid - 4);
      for (let i = 0; i < 10; i++) {
        const x = i * bw + bw * 0.2, w = bw * 0.6;
        c.fillStyle = '#ffffff'; const yn = y(nw[i]); c.fillRect(x, Math.min(yn, mid), w, Math.abs(mid - yn) || 1);
        c.strokeStyle = '#888'; const yc = y(cur[i]); c.strokeRect(x - 2, Math.min(yc, mid), w + 4, Math.abs(mid - yc) || 1);
      }
    }
    function refresh() {
      const sm = status(), s = st();
      $('aiStDevice').textContent = sm.device; $('aiStLink').textContent = sm.link; $('aiStNet').textContent = sm.internet;
      $('aiStCloud').textContent = sm.cloud; $('aiStAi').textContent = sm.ai; $('aiStBp').textContent = sm.bitPerfect;
      $('aiStSr').textContent = sm.sampleRate; $('aiStProt').textContent = sm.protection; $('aiStLoad').textContent = sm.dspLoad; $('aiStLate').textContent = sm.lateUnder;
      $('aiBpNote').textContent = sm.eqBlockedText; $('aiBpNote').style.display = sm.eqBlocked ? 'block' : 'none';
      $('aiAsstStatus').textContent = sm.cloudActive ? 'Cloud AI: TERHUBUNG' : ('Cloud AI: ' + sm.cloud + ' — tidak ada rekomendasi AI yang dibuat');

      const ready = env.isConnected() && ui.linkOk === true && !ui.busy;
      const v = ana_view();
      $('aiBtnAna').textContent = ui.polling !== null ? 'ON' : 'OFF'; $('aiBtnAna').classList.toggle('active', ui.polling !== null); $('aiBtnAna').disabled = !ready;
      $('aiAnaStatus').textContent = v.status;
      const dash = '-';
      $('aiAnaRms').textContent = v.valid ? v.rms : dash; $('aiAnaPeak').textContent = v.valid ? v.peak : dash; $('aiAnaCrest').textContent = v.valid ? v.crest : dash;
      $('aiAnaCorr').textContent = v.valid ? v.corr : dash; $('aiAnaClip').textContent = v.valid ? v.clip : dash;
      $('aiAnaBass').textContent = v.valid ? v.bassPct + '%' : dash; $('aiAnaMid').textContent = v.valid ? v.midPct + '%' : dash; $('aiAnaTre').textContent = v.valid ? v.treblePct + '%' : dash;
      $('aiBarBass').style.width = (v.valid ? v.bassPct : 0) + '%'; $('aiBarMid').style.width = (v.valid ? v.midPct : 0) + '%'; $('aiBarTre').style.width = (v.valid ? v.treblePct : 0) + '%';

      const g = scaled(), cur = Array.isArray(s.eq) ? s.eq.slice(0, 10) : new Array(10).fill(0);
      while (cur.length < 10) cur.push(0);
      const val = validateGains(g, policy), blocked = sm.eqBlocked;
      const ch = []; for (let i = 0; i < 10; i++) if (g[i] !== cur[i]) ch.push(BAND_HZ[i] + ' Hz ' + fmt1(cur[i]) + '→' + fmt1(g[i]));
      $('aiEqDiff').textContent = ch.length ? 'Perubahan: ' + ch.join(' • ') : 'Tidak ada perubahan dari EQ saat ini.';
      // state.pre dalam 0,1 dB (Fase 6: sebelumnya dikirim tanpa /10 sehingga saran headroom salah)
      const hr = headroomAdvice(g, s.preEn ? (s.pre || 0) / 10 : 0); $('aiHeadroom').textContent = hr.text;
      $('aiBtnApply').disabled = !ready || blocked || ui.lock || !val.ok || ch.length === 0;
      $('aiBtnReset').disabled = !ready || blocked; $('aiBtnRestore').disabled = !ready || blocked; $('aiBtnCopy').disabled = false;
      $('aiBtnLock').textContent = ui.lock ? 'MANUAL OVERRIDE: ON' : 'MANUAL OVERRIDE: OFF'; $('aiBtnLock').classList.toggle('active', ui.lock);
      $('aiStrengthVal').textContent = ui.strength + '%';
      if (!val.ok) say('Proposal tidak valid (band ' + (val.band + 1) + '): ' + POLICY_TEXT[val.code]);
      else if (ui.lock) say('Manual Override aktif: AI Center tidak mengirim EQ.');
      else if (blocked) say(sm.eqBlockedText);
      else say('');
      drawEq(cur, g);
    }
    // Fase 7: status Cloud AI diatur HANYA oleh assistant.js setelah pemeriksaan /health nyata.
    function setCloud(status, detail) { ui.cloud = { status, detail: detail || '' }; refresh(); }
    function ana_view() { return analyzerView(ui.ana, { polling: ui.polling !== null }); }

    async function run(label, cmd, payload) {
      if (ui.busy) return { ok: false, reason: 'busy' };
      ui.busy = true; refresh();
      const r = await client.request(cmd, payload);
      ui.busy = false; addLog(resultText(label, r));
      if (r.ok && (cmd === CMD.EQ_BATCH || cmd === CMD.EQ_RESTORE)) env.sendCmd('GET_STATE');   // sinkronkan tab Suara dengan firmware
      refresh(); return r;
    }
    function stopPoll() { if (ui.polling !== null) { clrI(ui.polling); ui.polling = null; } }
    async function pollOnce() {
      if (!env.isConnected() || !env.isVisible()) return;
      const r = await client.request(CMD.ANA_GET, [], { coalesceKey: 'ana' });
      if (r.ok && r.ana) {
        ui.pollFails = 0; ui.ana = r.ana;
        if (!r.ana.enabled || r.ana.autoOff) { stopPoll(); if (r.ana.autoOff) addLog('Analyzer dimatikan otomatis oleh firmware (beban/late).'); }
      } else if (++ui.pollFails >= 3) { stopPoll(); addLog('Polling analyzer berhenti: tidak ada balasan.'); }
      refresh();
    }
    function startPoll() { stopPoll(); ui.pollFails = 0; ui.polling = setI(pollOnce, Math.max(150, ui.units * 10)); pollOnce(); }

    $('aiBtnAna').onclick = async () => {
      const want = ui.polling === null;
      const r = await run(want ? 'Analyzer ON' : 'Analyzer OFF', CMD.ANA_CFG, [want ? 1 : 0, ui.units]);
      if (r.ok) { if (want) startPoll(); else { stopPoll(); ui.ana = null; } refresh(); }
    };
    $('aiAnaInt').onchange = () => { ui.units = Math.max(ANA_UNITS_MIN, Math.min(ANA_UNITS_MAX, Math.round(Number($('aiAnaInt').value) / 10))); if (ui.polling !== null) { run('Analyzer interval', CMD.ANA_CFG, [1, ui.units]).then((r) => { if (r.ok) startPoll(); }); } };
    $('aiStrength').oninput = () => { ui.strength = Math.max(0, Math.min(100, Number($('aiStrength').value))); refresh(); };
    $('aiBtnLock').onclick = () => { ui.lock = !ui.lock; addLog(ui.lock ? 'Manual Override ON: Apply AI dikunci' : 'Manual Override OFF'); refresh(); };
    $('aiBtnCopy').onclick = () => {
      const s = st(); const r = clampToPolicy(Array.isArray(s.eq) ? s.eq.slice(0, 10) : [], policy);
      while (r.gains.length < 10) r.gains.push(0);
      ui.proposal = r.gains.slice(0, 10); for (let i = 0; i < 10; i++) $('aiSld' + i).value = String(ui.proposal[i]);
      refresh(); if (r.clipped) say(r.clipped + ' band EQ saat ini dibatasi ke kebijakan MODERATE (±' + (policy.maxAbs / 10).toFixed(1) + ' dB) pada proposal.');
    };
    for (let i = 0; i < 10; i++) {
      $('aiSld' + i).oninput = () => { ui.proposal[i] = Math.round(Number($('aiSld' + i).value)); $('aiSldv' + i).textContent = fmt1(ui.proposal[i]); refresh(); };
    }
    $('aiBtnApply').onclick = async () => {
      if (ui.lock) { say('Manual Override aktif: AI Center tidak mengirim EQ.'); return; }
      const sm = status(); if (sm.eqBlocked) { say(sm.eqBlockedText); return; }
      const g = scaled(), v = validateGains(g, policy);
      if (!v.ok) { say('Proposal ditolak (band ' + (v.band + 1) + '): ' + POLICY_TEXT[v.code]); return; }
      await run('Apply EQ', CMD.EQ_BATCH, toInt8Payload(g));
    };
    $('aiBtnReset').onclick = async () => { if (status().eqBlocked) { say(status().eqBlockedText); return; } await run('Reset EQ', CMD.EQ_BATCH, toInt8Payload(new Array(10).fill(0))); };
    $('aiBtnRestore').onclick = async () => { if (status().eqBlocked) { say(status().eqBlockedText); return; } await run('Restore EQ', CMD.EQ_RESTORE, []); };

    async function onConnect() {
      client.setConnected(true); ui.linkOk = null; ui.ana = null; refresh();
      const r = await client.request(CMD.PING, []);
      ui.linkOk = r.ok; addLog(r.ok ? 'Link protokol AI: OK' : resultText('Link protokol AI', r));
      refresh(); if (!r.ok) return;
      const a = await client.request(CMD.ANA_GET, [], { coalesceKey: 'ana' });        // sinkronkan status analyzer yang mungkin sudah ON
      if (a.ok && a.ana) { ui.ana = a.ana; if (a.ana.enabled && !a.ana.autoOff) startPoll(); }
      refresh();
    }
    function onDisconnect() { stopPoll(); client.setConnected(false); ui.linkOk = null; ui.ana = null; ui.busy = false; refresh(); }
    refresh();
    return { onLine: (l) => client.onLine(l), onConnect, onDisconnect, refresh, client, ui, policy, setProposal, applyPreamp, setCloud, runCmd: run, getPolicy: () => policy, _pollOnce: pollOnce };
  }

  return {
    mountUi, CMD, NACK, NACK_TEXT, ACK_TIMEOUT_MS, MAX_RETRY, MAX_LINE, BAND_HZ, DEFAULT_POLICY, POLICY_TEXT, ANA_UNITS_MIN, ANA_UNITS_MAX,
    crc16, encode, decode, toHex, fromHex, toLine, createClient, decodeAna, analyzerView, toDb,
    makePolicy, validateGains, clampToPolicy, scaleGains, toInt8Payload, headroomAdvice, statusModel, resultText
  };
});
