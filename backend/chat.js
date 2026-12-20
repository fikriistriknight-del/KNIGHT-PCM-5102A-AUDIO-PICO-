// Knight-DAC — chat multi-provider (Fase 5A). Node >= 18, TANPA dependensi.
// POST /v1/chat  : stateless. Web mengirim riwayat; backend meneruskan ke provider dan mengembalikan TEKS MENTAH
//                  (blok [[KD ...]] tetap utuh). Backend TIDAK menafsirkan/mengeksekusi apa pun dari teks itu.
// GET  /v1/models: proxy daftar model provider, difilter whitelist.
// Kunci API (server atau BYOK) hanya dipakai sebagai header ke provider: tidak masuk log, galat, atau respons.
// Modul ini sengaja terpisah dari server.js supaya perilaku /v1/recommend tidak tersentuh.
'use strict';
const http = require('http');
const https = require('https');
const net = require('net');
const crypto = require('crypto');

const DEFAULT_BASE = 'https://router.bangunweb.com/v1';
const ANTHROPIC_BASE = 'https://api.anthropic.com/v1';
const PROVIDERS = ['openai', 'anthropic'];

const num = (v, d, lo, hi) => { const n = Number(v); return Number.isFinite(n) && n >= lo && n <= hi ? Math.floor(n) : d; };
const flag = (v) => /^(1|true|on|yes)$/i.test(String(v || ''));
const list = (v) => String(v || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);

function chatCfgFromEnv(env) {
  env = env || {};
  const model = env.AI_MODEL || 'bw-swift';
  const allowedModels = String(env.AI_ALLOWED_MODELS || '').split(',').map((x) => x.trim()).filter(Boolean);
  return {
    baseUrl: env.AI_BASE_URL || DEFAULT_BASE,
    apiKey: env.AI_API_KEY || '',
    provider: PROVIDERS.includes(env.AI_PROVIDER) ? env.AI_PROVIDER : 'openai',
    model,
    allowedModels: allowedModels.length ? allowedModels : [model],         // kosong = hanya model default
    allowedHosts: list(env.AI_ALLOWED_HOSTS).length ? list(env.AI_ALLOWED_HOSTS) : ['router.bangunweb.com', 'api.anthropic.com'],
    allowLocal: flag(env.AI_ALLOW_LOCAL),                                    // Ollama lokal: http/IP/localhost, TETAP harus ada di allowedHosts
    allowByok: env.AI_ALLOW_BYOK === undefined || env.AI_ALLOW_BYOK === '' ? true : flag(env.AI_ALLOW_BYOK),
    maxBody: num(env.CHAT_MAX_BODY, 98304, 1024, 4194304),
    maxMessages: num(env.CHAT_MAX_MESSAGES, 40, 1, 200),
    maxMsgChars: num(env.CHAT_MAX_MSG_CHARS, 8000, 100, 100000),
    maxTotalChars: num(env.CHAT_MAX_TOTAL_CHARS, 60000, 100, 400000),
    maxSystemChars: num(env.CHAT_MAX_SYSTEM_CHARS, 24000, 0, 100000),
    maxTokens: num(env.CHAT_MAX_TOKENS, 2048, 16, 16384),
    timeoutMs: num(env.CHAT_TIMEOUT_MS, 30000, 100, 300000),
    ratePerIp: num(env.CHAT_RATE_PER_MIN_IP, 20, 1, 100000),
    ratePerToken: num(env.CHAT_RATE_PER_MIN_TOKEN, 40, 1, 100000),
    authFailPerMin: num(env.CHAT_AUTH_FAIL_PER_MIN, 10, 1, 100000)
  };
}

// ---- model: nama aman + whitelist (akhiran * = awalan; '*' saja = bebas) ----
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:\/-]{0,99}$/;
function modelAllowed(cfg, m) {
  if (typeof m !== 'string' || !MODEL_RE.test(m)) return false;
  return cfg.allowedModels.some((a) => a === '*' || a === m || (a.endsWith('*') && m.startsWith(a.slice(0, -1))));
}

// ---- base URL: cegah SSRF ----
// Hanya https + host persis di daftar. IP/localhost/http HANYA bila AI_ALLOW_LOCAL=1 DAN hostnya tercantum eksplisit.
function localish(h) { const x = h.replace(/^\[|\]$/g, ''); return net.isIP(x) !== 0 || x === 'localhost' || x.endsWith('.localhost') || x.endsWith('.local') || x.endsWith('.internal') || !x.includes('.'); }
function checkBaseUrl(cfg, raw) {
  if (typeof raw !== 'string' || raw.length < 8 || raw.length > 300 || /[\u0000-\u0020\u007f\\]/.test(raw)) return { error: 'alamat_tidak_valid' };
  let u; try { u = new URL(raw); } catch (e) { return { error: 'alamat_tidak_valid' }; }
  if (u.username || u.password || u.search || u.hash) return { error: 'alamat_tidak_valid' };
  const host = u.hostname.toLowerCase();
  const local = localish(host);
  if (local && !cfg.allowLocal) return { error: 'host_terlarang' };
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local && cfg.allowLocal)) return { error: 'skema_terlarang' };
  const hp = u.port ? host + ':' + u.port : host;
  if (!cfg.allowedHosts.includes(hp) && !cfg.allowedHosts.includes(host)) return { error: 'host_terlarang' };
  if (!local && u.port && u.port !== '443') return { error: 'host_terlarang' };
  if (!/^\/[A-Za-z0-9._~\/-]*$/.test(u.pathname)) return { error: 'alamat_tidak_valid' };
  return { url: u.origin + u.pathname.replace(/\/+$/, '') };
}
const sameBase = (a, b) => a.replace(/\/+$/, '').toLowerCase() === b.replace(/\/+$/, '').toLowerCase();
const keyOk = (k) => typeof k === 'string' && k.length >= 8 && k.length <= 512 && /^[\x21-\x7e]+$/.test(k);

// ---- validasi badan /v1/chat (BUKAN isi teks: itu data, diteruskan apa adanya) ----
function validateChat(b, cfg) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return 'format';
  if (Object.keys(b).some((k) => !['v', 'messages', 'system', 'model', 'provider', 'apiKey', 'baseUrl', 'maxTokens'].includes(k))) return 'field_tak_dikenal';
  if (b.v !== 1) return 'versi';
  const m = b.messages;
  if (!Array.isArray(m) || m.length < 1) return 'riwayat_kosong';
  if (m.length > cfg.maxMessages) return 'riwayat_terlalu_panjang';
  let total = 0;
  for (const x of m) {
    if (!x || typeof x !== 'object' || Array.isArray(x) || Object.keys(x).some((k) => k !== 'role' && k !== 'content')) return 'pesan';
    if (x.role !== 'user' && x.role !== 'assistant') return 'peran';
    if (typeof x.content !== 'string' || x.content.length < 1) return 'isi_pesan';
    if (x.content.length > cfg.maxMsgChars) return 'pesan_terlalu_panjang';
    total += x.content.length;
  }
  if (total > cfg.maxTotalChars) return 'riwayat_terlalu_panjang';
  if (m[0].role !== 'user' || m[m.length - 1].role !== 'user') return 'urutan_peran';
  if (b.system !== undefined && (typeof b.system !== 'string' || b.system.length > cfg.maxSystemChars)) return 'system';
  if (b.model !== undefined && typeof b.model !== 'string') return 'model';
  if (b.provider !== undefined && !PROVIDERS.includes(b.provider)) return 'provider';
  if (b.apiKey !== undefined && !keyOk(b.apiKey)) return 'kunci_tidak_valid';
  if (b.baseUrl !== undefined && typeof b.baseUrl !== 'string') return 'alamat_tidak_valid';
  if (b.maxTokens !== undefined && !(Number.isInteger(b.maxTokens) && b.maxTokens >= 1 && b.maxTokens <= cfg.maxTokens)) return 'maxTokens';
  return null;
}

// ---- panggilan ke provider (tanpa redirect, ukuran balasan dibatasi, batas waktu keseluruhan) ----
function providerCall(cfg, o) {
  return new Promise((resolve, reject) => {
    const u = new URL(o.url);
    const lib = u.protocol === 'https:' ? https : http;
    const body = o.body === undefined ? undefined : JSON.stringify(o.body);
    const headers = Object.assign({ accept: 'application/json' }, o.headers);
    if (body !== undefined) { headers['content-type'] = 'application/json'; headers['content-length'] = Buffer.byteLength(body); }
    let done = false; const fin = (fn, v) => { if (done) return; done = true; clearTimeout(dl); fn(v); };
    const req = lib.request({ method: o.method, hostname: u.hostname.replace(/^\[|\]$/g, ''), port: u.port || (u.protocol === 'https:' ? 443 : 80), path: u.pathname + u.search, headers, agent: false }, (res) => {
      const chunks = []; let n = 0;
      res.on('data', (c) => { n += c.length; if (n > 1048576) { req.destroy(new Error('terlalu_besar')); return; } chunks.push(c); });
      res.on('end', () => { let j = null; try { j = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (e) {} fin(resolve, { status: res.statusCode, json: j }); });
      res.on('error', (e) => fin(reject, e));
    });
    const dl = setTimeout(() => { const e = new Error('timeout'); req.destroy(e); fin(reject, e); }, cfg.timeoutMs);
    req.on('error', (e) => fin(reject, e));
    req.end(body);
  });
}

function mapUpstreamStatus(s) {
  if (s === 401 || s === 403) return [502, 'kunci_ditolak_provider', 'Provider menolak kunci API.'];
  if (s === 429) return [429, 'provider_batas_laju', 'Provider sedang membatasi laju. Coba lagi sebentar.'];
  if (s === 402) return [502, 'provider_saldo_habis', 'Saldo/kuota provider tidak cukup.'];
  if (s >= 500) return [502, 'provider_error', 'Provider sedang bermasalah.'];
  return [502, 'provider_menolak_permintaan', 'Provider menolak permintaan (periksa model/alamat).'];
}
function mapNetError(e) {
  const m = String(e && e.message || e);
  if (m === 'timeout') return [504, 'provider_timeout', 'Provider tidak menjawab tepat waktu.'];
  return [502, 'provider_tidak_terjangkau', 'Provider tidak terjangkau.'];
}

function buildChatRequest(provider, base, key, o) {
  if (provider === 'anthropic') {
    return { method: 'POST', url: base + '/messages', headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      body: Object.assign({ model: o.model, max_tokens: o.maxTokens, messages: o.messages }, o.system ? { system: o.system } : {}) };
  }
  const msgs = (o.system ? [{ role: 'system', content: o.system }] : []).concat(o.messages);
  return { method: 'POST', url: base + '/chat/completions', headers: { authorization: 'Bearer ' + key }, body: { model: o.model, messages: msgs, max_tokens: o.maxTokens, stream: false } };
}
function extractText(provider, j) {
  if (!j || typeof j !== 'object') return null;
  if (provider === 'anthropic') return Array.isArray(j.content) ? j.content.filter((x) => x && x.type === 'text' && typeof x.text === 'string').map((x) => x.text).join('') : null;
  const c = j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
  if (typeof c === 'string') return c;
  return Array.isArray(c) ? c.filter((x) => x && typeof x.text === 'string').map((x) => x.text).join('') : null;
}
const scrub = (s, key) => (key && s.includes(key) ? s.split(key).join('[disembunyikan]') : s);

// deps: { createRateLimiter, clientIp, tokenOk, cfg (cfg server), hooks }
function createChatHandler(chatCfg, deps) {
  const { createRateLimiter, clientIp, tokenOk } = deps;
  const hooks = deps.hooks || {}; const cfg = deps.cfg;
  const log = (m) => { if (hooks.log) hooks.log(m); };                      // HANYA kode galat tetap; tidak pernah kunci/isi
  const mkL = (limit) => createRateLimiter({ limit, windowMs: 60000, maxKeys: cfg.maxTrackedIps || 10000 });
  const limIp = mkL(chatCfg.ratePerIp), limTok = mkL(chatCfg.ratePerToken), limFail = mkL(chatCfg.authFailPerMin);
  const sweep = () => { const n = Date.now(); limIp.sweep(n); limTok.sweep(n); limFail.sweep(n); };

  function guard(req, send) {            // urutan: token DULU (gagal dihitung di pembatas terpisah), baru batas laju per token & per IP
    const ip = clientIp(req, cfg), now = Date.now();
    if (!cfg.accessToken) { send(503, { ok: false, error: 'token_akses_belum_dipasang' }); return null; }
    if (!tokenOk(cfg.accessToken, req.headers.authorization)) {
      if (limFail.hit(ip, now)) send(429, { ok: false, error: 'terlalu_sering' }); else send(401, { ok: false, error: 'token_salah_atau_tidak_ada' }, { 'www-authenticate': 'Bearer' });
      return null;
    }
    const tk = 'tok:' + crypto.createHash('sha256').update(cfg.accessToken).digest('hex').slice(0, 16);
    const a = limTok.hit(tk, now), b = limIp.hit(ip, now);
    if (a || b) { send(429, { ok: false, error: 'terlalu_sering', batas: a ? 'token' : 'ip' }); return null; }
    return ip;
  }

  // Tentukan provider/alamat/kunci dari konfigurasi server + (opsional) BYOK. Kunci server TIDAK PERNAH ikut ke alamat lain.
  function resolve(b) {
    const byok = b.apiKey !== undefined;
    if (byok && !chatCfg.allowByok) return { code: 403, error: 'byok_dimatikan' };
    let base = chatCfg.baseUrl, provider = chatCfg.provider;
    const own = checkBaseUrl(chatCfg, base);
    if (b.baseUrl !== undefined) { const c = checkBaseUrl(chatCfg, b.baseUrl); if (c.error) return { code: 400, error: c.error }; base = c.url; }
    else if (own.error) return { code: 503, error: 'alamat_server_tidak_valid' };
    else base = own.url;
    const customBase = !own.url || !sameBase(own.url, base);
    if (b.provider !== undefined) provider = b.provider;
    if (new URL(base).hostname === 'api.anthropic.com') provider = 'anthropic';
    let key;
    if (byok) key = b.apiKey;
    else if (customBase) return { code: 400, error: 'kunci_diperlukan_untuk_alamat_kustom' };
    else key = chatCfg.apiKey;
    if (!key) return { code: 503, error: 'kunci_api_belum_ada' };
    return { base, provider, key, byok };
  }

  function readBody(req, send, cb) {
    const max = chatCfg.maxBody; const cl = Number(req.headers['content-length']);
    let over = false, n = 0; const parts = [];
    const tooBig = () => {
      if (over) return; over = true;
      // 413 DIKIRIM dulu (Connection: close); sisa badan dibuang tanpa disimpan, lalu soket ditutup setelah balasan terkirim.
      send(413, { ok: false, error: 'terlalu_besar' }, { connection: 'close' });
      const t = setTimeout(() => { try { req.destroy(); } catch (e) {} }, 1500); if (t.unref) t.unref();
    };
    if (Number.isFinite(cl) && cl > max) { tooBig(); req.on('data', (c) => { n += c.length; if (n > max * 8) req.destroy(); }); req.on('error', () => {}); return; }
    req.on('data', (c) => { if (over) { n += c.length; if (n > max * 8) req.destroy(); return; } n += c.length; if (n > max) { parts.length = 0; tooBig(); } else parts.push(c); });
    req.on('end', () => { if (!over) cb(Buffer.concat(parts).toString('utf8')); });
    req.on('error', () => {});
  }

  function handleChat(req, res, send) {
    if (req.method !== 'POST') return send(405, { ok: false, error: 'metode_tidak_didukung' });
    if (!guard(req, send)) return;
    readBody(req, send, async (raw) => {
      let b; try { b = JSON.parse(raw); } catch (e) { return send(400, { ok: false, error: 'json' }); }
      const bad = validateChat(b, chatCfg); if (bad) return send(400, { ok: false, error: 'permintaan_tidak_valid', detail: bad });
      const r = resolve(b); if (r.error) return send(r.code, { ok: false, error: r.error });
      const model = b.model === undefined ? chatCfg.model : b.model;
      if (!modelAllowed(chatCfg, model)) return send(400, { ok: false, error: 'model_tidak_diizinkan' });
      const rq = buildChatRequest(r.provider, r.base, r.key, { model, system: b.system || '', messages: b.messages, maxTokens: b.maxTokens || Math.min(1024, chatCfg.maxTokens) });
      try {
        const up = await providerCall(chatCfg, rq);
        if (up.status !== 200) { const [c, e, p] = mapUpstreamStatus(up.status); log('chat_upstream:' + up.status); return send(c, { ok: false, error: e, pesan: p }); }
        const text = extractText(r.provider, up.json);
        if (typeof text !== 'string' || !text.length) { log('chat_balasan_kosong'); return send(502, { ok: false, error: 'provider_balasan_kosong', pesan: 'Provider tidak mengirim teks.' }); }
        const u = up.json.usage || {};
        const usage = { in: Number(u.prompt_tokens || u.input_tokens) || 0, out: Number(u.completion_tokens || u.output_tokens) || 0 };
        return send(200, { ok: true, v: 1, text: scrub(text, r.key).slice(0, 40000), model, provider: r.provider, usage });
      } catch (e) {
        const [c, er, p] = mapNetError(e); log('chat_net:' + er); return send(c, { ok: false, error: er, pesan: p });
      }
    });
  }

  async function handleModels(req, res, send) {
    if (req.method !== 'GET') return send(405, { ok: false, error: 'metode_tidak_didukung' });
    if (!guard(req, send)) return;
    const h = req.headers, b = {};                                          // BYOK lewat header (bukan query: query masuk log proxy)
    if (typeof h['x-ai-key'] === 'string') b.apiKey = h['x-ai-key'];
    if (typeof h['x-ai-base-url'] === 'string') b.baseUrl = h['x-ai-base-url'];
    if (typeof h['x-ai-provider'] === 'string') b.provider = h['x-ai-provider'];
    if (b.apiKey !== undefined && !keyOk(b.apiKey)) return send(400, { ok: false, error: 'kunci_tidak_valid' });
    if (b.provider !== undefined && !PROVIDERS.includes(b.provider)) return send(400, { ok: false, error: 'provider' });
    const r = resolve(b); if (r.error) return send(r.code, { ok: false, error: r.error });
    const fallback = () => send(200, { ok: true, v: 1, models: chatCfg.allowedModels.filter((m) => !m.includes('*')), default: chatCfg.model, sumber: 'whitelist' });
    const rq = r.provider === 'anthropic' ? { method: 'GET', url: r.base + '/models', headers: { 'x-api-key': r.key, 'anthropic-version': '2023-06-01' } }
      : { method: 'GET', url: r.base + '/models', headers: { authorization: 'Bearer ' + r.key } };
    try {
      const up = await providerCall(chatCfg, rq);
      if (up.status === 401 || up.status === 403) { log('models_upstream:' + up.status); return send(502, { ok: false, error: 'kunci_ditolak_provider', pesan: 'Provider menolak kunci API.' }); }
      if (up.status === 429) return send(429, { ok: false, error: 'provider_batas_laju', pesan: 'Provider sedang membatasi laju. Coba lagi sebentar.' });
      const arr = up.status === 200 && up.json ? (Array.isArray(up.json.data) ? up.json.data : Array.isArray(up.json) ? up.json : null) : null;
      if (!arr) return fallback();                                          // provider tanpa /models: pakai whitelist
      const ids = arr.map((x) => (typeof x === 'string' ? x : x && x.id)).filter((x) => typeof x === 'string' && modelAllowed(chatCfg, x));
      return send(200, { ok: true, v: 1, models: Array.from(new Set(ids)).slice(0, 200), default: chatCfg.model, sumber: 'provider' });
    } catch (e) { const [c, er, p] = mapNetError(e); log('models_net:' + er); return send(c, { ok: false, error: er, pesan: p }); }
  }

  return {
    owns(req) { const p = String(req.url || '').split('?')[0]; return p === '/v1/chat' || p === '/v1/models'; },
    handle(req, res, send, origin) {
      const p = String(req.url || '').split('?')[0];
      if (req.method === 'OPTIONS') { res.writeHead(204, { 'access-control-allow-origin': origin || '', 'access-control-allow-methods': 'GET,POST', 'access-control-allow-headers': 'content-type, authorization, x-ai-key, x-ai-base-url, x-ai-provider', 'access-control-max-age': '600' }); return res.end(); }
      return p === '/v1/chat' ? handleChat(req, res, send) : handleModels(req, res, send);
    },
    sweep, _limiters: { ip: limIp, token: limTok, fail: limFail }
  };
}

module.exports = { chatCfgFromEnv, createChatHandler, checkBaseUrl, validateChat, modelAllowed, buildChatRequest, extractText, mapUpstreamStatus, DEFAULT_BASE, ANTHROPIC_BASE };
