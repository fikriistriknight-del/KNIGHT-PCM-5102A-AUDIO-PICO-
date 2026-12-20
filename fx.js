// fx.js (Fase 3) — animasi & efek UI. Murni kosmetik: tidak menyentuh jalur kontrol perangkat maupun audio.
// Aturan: hanya transform/opacity yang dianimasikan (kecuali count-up teks angka), berhenti saat tab tersembunyi,
// prefers-reduced-motion => efektif 'off'.
(function (root, factory) { if (typeof module === 'object' && module.exports) module.exports = factory(); else root.KnightFx = factory(); })(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  const MODES = ['full', 'lite', 'off'], KEY = 'kd.fx';
  const isMode = (m) => MODES.indexOf(m) >= 0;
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

  // ---------- fungsi murni (diuji di tes) ----------
  function weak(env) {
    env = env || {};
    return (typeof env.deviceMemory === 'number' && env.deviceMemory > 0 && env.deviceMemory <= 2) ||
      (typeof env.hardwareConcurrency === 'number' && env.hardwareConcurrency > 0 && env.hardwareConcurrency <= 2) || env.saveData === true;
  }
  const autoMode = (env) => (weak(env) ? 'lite' : 'full');
  // pref = pilihan tersimpan (atau null). reduced-motion menang atas segalanya.
  function effective(pref, env) { if (env && env.reduced) return 'off'; return isMode(pref) ? pref : autoMode(env); }
  const easeOut = (k) => 1 - Math.pow(1 - clamp(k, 0, 1), 3);
  const NUM = /-?\d+(?:\.\d+)?/g;
  // Tween angka di dalam teks. Kerangka teks (non-angka) harus sama, kalau tidak => null (tulis langsung).
  function tweenText(from, to, k) {
    from = String(from); to = String(to);
    const a = from.match(NUM), b = to.match(NUM);
    if (!a || !b || a.length !== b.length || from.replace(NUM, '#') !== to.replace(NUM, '#')) return null;
    if (k >= 1) return to;
    const e = easeOut(k); let i = 0;
    return to.replace(NUM, (s) => {
      const x = parseFloat(a[i]), y = parseFloat(s), dec = Math.max((a[i].split('.')[1] || '').length, (s.split('.')[1] || '').length); i++;
      return (x + (y - x) * e).toFixed(dec);
    });
  }
  // amplitudo permil (1000 = 0 dBFS, sama dengan VU di kd.js) -> 0..1 (-48 dB..0 dB)
  function levelGlow(l, r) {
    const a = Math.max(Number(l) || 0, Number(r) || 0); if (a <= 0) return 0;
    return clamp((20 * Math.log10(a / 1000) + 48) / 48, 0, 1);
  }

  // ---------- pemasangan ----------
  // ctx: { $, win, storage, kd: {on, page} }
  function mount(ctx) {
    const win = ctx.win, doc = win.document, $ = ctx.$, html = doc.documentElement, st = ctx.storage;
    const get = () => { try { return st && st.getItem(KEY); } catch (e) { return null; } };
    const put = (v) => { try { if (st) { if (v === null) st.removeItem(KEY); else st.setItem(KEY, v); } } catch (e) {} };
    const nav = win.navigator || {};
    const mq = () => { try { return !!(win.matchMedia && win.matchMedia('(prefers-reduced-motion: reduce)').matches); } catch (e) { return false; } };
    const env = () => ({ deviceMemory: nav.deviceMemory, hardwareConcurrency: nav.hardwareConcurrency, saveData: !!(nav.connection && nav.connection.saveData), reduced: mq() });
    let pref = isMode(get()) ? get() : null, mode = 'full';
    const api = { mode: () => mode, pref: () => pref, set, reset, tweening: () => active.size };

    // ----- mode -----
    function apply() {
      mode = effective(pref, env()); html.dataset.fx = mode;
      if (mode !== 'full') { hideThumb(true); setAura(0); }
      if (mode !== 'full') finishAll();
      renderSetting();
    }
    function set(m) { if (!isMode(m)) return; pref = m; put(m); apply(); }
    function reset() { pref = null; put(null); apply(); }
    function renderSetting() {
      const bar = $('fxBar'); if (!bar) return;
      const shown = pref || autoMode(env());
      bar.querySelectorAll('[data-fx]').forEach((b) => { const on = b.dataset.fx === shown; b.classList.toggle('active', on); b.setAttribute('aria-pressed', on ? 'true' : 'false'); });
      const n = $('fxNote'); if (!n) return;
      n.textContent = mq() ? 'OS meminta gerakan dikurangi: efek dimatikan otomatis.'
        : !pref ? (autoMode(env()) === 'lite' ? 'Otomatis: Hemat (perangkat terdeteksi terbatas).' : 'Otomatis: Penuh.') : 'Dipilih manual, tersimpan di browser ini.';
    }

    // ----- rAF bersama untuk count-up -----
    const active = new Map(), lastWrite = new Map(); let raf = 0;
    const wr = (el, v) => { lastWrite.set(el, v); el.textContent = v; };   // tulisan kita sendiri tidak diproses ulang oleh observer (callback-nya async)
    const DUR = 380;
    const now = () => (win.performance && win.performance.now ? win.performance.now() : Date.now());
    function step() {
      raf = 0; const t = now();
      active.forEach((o, el) => {
        const k = (t - o.t0) / DUR, s = tweenText(o.from, o.to, k);
        wr(el, s === null ? o.to : s); o.cur = el.textContent;
        if (k >= 1 || s === null) active.delete(el);
      });
      if (active.size && !doc.hidden) raf = win.requestAnimationFrame(step);
    }
    function startTween(el, from, to) {
      active.set(el, { from, to, t0: now(), cur: from });
      wr(el, from);                                             // tampilkan nilai lama dulu (sebelum paint), lalu geser ke nilai baru
      if (!raf) raf = win.requestAnimationFrame(step);
    }
    function finishAll() { active.forEach((o, el) => { wr(el, o.to); }); active.clear(); if (raf) { win.cancelAnimationFrame(raf); raf = 0; } }

    // ----- elemen yang diamati -----
    const COUNT_IDS = ['ovCpu', 'ovUsb', 'ovBuf'];
    const seen = new Map();                                   // el -> teks terakhir yang tampil
    function flash(el) { if (mode !== 'full') return; el.classList.remove('fx-flash'); void el.offsetWidth; el.classList.add('fx-flash'); }
    function onText(el) {
      const id = el.id, txt = el.textContent;
      const mine = lastWrite.get(el) === txt; lastWrite.delete(el);
      if (mine) return;
      const prev = active.has(el) ? active.get(el).cur : seen.get(el);
      if (el.classList.contains('v') && el.closest('.kpi')) el.classList.toggle('fx-skel', txt === '-' || txt === '');
      if (id === 'ovStream') setLive(/STREAMING/.test(txt));
      if (id === 'ovFmt' && prev !== undefined && prev !== txt && prev !== '-' ) flash(el);
      if (COUNT_IDS.indexOf(id) >= 0 && mode === 'full' && !doc.hidden && prev !== undefined && prev !== txt) {
        if (tweenText(prev, txt, 0) !== null) { seen.set(el, txt); startTween(el, prev, txt); return; }
      }
      seen.set(el, txt);
    }
    function setLive(on) {
      const b = $('ovStream'), d = $('statusDot');
      if (b) b.classList.toggle('fx-live', on); if (d) d.classList.toggle('fx-live', on);
      html.classList.toggle('fx-streaming', on);
    }
    const watch = [];
    doc.querySelectorAll('.kpi .v').forEach((e) => watch.push(e)); const so = $('ovStream'); if (so) watch.push(so);
    watch.forEach((e) => seen.set(e, e.textContent));
    watch.forEach((e) => { if (e.classList.contains('v')) e.classList.toggle('fx-skel', e.textContent === '-' || e.textContent === ''); });
    doc.querySelectorAll('.kpis .kpi').forEach((e, i) => e.style.setProperty('--fx-k', String(Math.min(i, 8))));
    if (win.MutationObserver) {
      const mo = new win.MutationObserver((recs) => { const s = new Set(); recs.forEach((r) => { const el = r.target.nodeType === 3 ? r.target.parentNode : r.target; if (el) s.add(el); }); s.forEach((el) => { if (watch.indexOf(el) >= 0) onText(el); }); });
      watch.forEach((e) => mo.observe(e, { childList: true, characterData: true, subtree: true }));
    }

    // ----- transisi halaman: urutan muncul kartu -----
    function stagger() { let i = 0; doc.querySelectorAll('.card.show, .kpis.show').forEach((c) => { c.style.setProperty('--fx-i', String(Math.min(i++, 5))); }); }
    if (ctx.kd) ctx.kd.on('page', stagger);

    // ----- glow level sinyal (aura di tepi atas; hanya opacity) -----
    const aura = doc.createElement('div'); aura.className = 'fx-aura'; aura.setAttribute('aria-hidden', 'true'); doc.body.appendChild(aura);
    let lastAura = 0, lastVu = 0;
    function setAura(g) { aura.style.opacity = g.toFixed(2); }
    if (ctx.kd) ctx.kd.on('vu', (m) => {
      const t = now(); lastVu = t; if (mode !== 'full' || doc.hidden || t - lastAura < 66) return;
      lastAura = t; setAura(m && m.act === false ? 0 : levelGlow(m.l, m.r) * 0.85);
    });
    const idle = win.setInterval(() => { if (lastVu && now() - lastVu > 1500) { setAura(0); lastVu = 0; } }, 1000);

    // ----- slider: glow mengikuti ibu jari (elemen melayang, opacity + transform) -----
    const thumb = doc.createElement('div'); thumb.className = 'fx-thumb'; thumb.setAttribute('aria-hidden', 'true'); doc.body.appendChild(thumb);
    let dragEl = null, thumbTm = 0, posRaf = 0;
    function place(el) {
      const r = el.getBoundingClientRect(), mn = Number(el.min || 0), mx = Number(el.max || 100), v = Number(el.value), f = mx > mn ? clamp((v - mn) / (mx - mn), 0, 1) : 0;
      thumb.style.transform = 'translate3d(' + (r.left + 10 + f * Math.max(0, r.width - 20) - 22).toFixed(1) + 'px,' + (r.top + r.height / 2 - 22).toFixed(1) + 'px,0)';
    }
    function showThumb(el) { if (mode !== 'full') return; place(el); thumb.classList.add('on'); }
    function hideThumb(now_) { dragEl = null; win.clearTimeout(thumbTm); thumb.classList.remove('on'); if (now_) thumb.style.transform = 'translate3d(-99px,-99px,0)'; }
    const isRange = (e) => e && e.tagName === 'INPUT' && e.type === 'range';
    doc.addEventListener('pointerdown', (e) => { if (isRange(e.target)) { dragEl = e.target; showThumb(dragEl); } }, true);
    ['pointerup', 'pointercancel'].forEach((n) => doc.addEventListener(n, () => { if (dragEl) hideThumb(); }, true));
    doc.addEventListener('input', (e) => {
      if (!isRange(e.target) || mode !== 'full') return;
      if (!posRaf) posRaf = win.requestAnimationFrame(() => { posRaf = 0; if (isRange(e.target)) showThumb(e.target); });
      if (!dragEl) { win.clearTimeout(thumbTm); thumbTm = win.setTimeout(() => hideThumb(), 450); }   // geser lewat keyboard / program
    }, true);
    win.addEventListener('scroll', () => { if (dragEl) place(dragEl); }, { passive: true });

    // ----- toggle & kartu preset: "pop" singkat -----
    function pop(el) { if (mode !== 'full' || !el) return; el.classList.remove('fx-pop'); void el.offsetWidth; el.classList.add('fx-pop'); }
    doc.addEventListener('animationend', (e) => { if (e.animationName === 'fx-pop') e.target.classList.remove('fx-pop'); if (e.animationName === 'fx-flash') e.target.classList.remove('fx-flash'); });
    doc.addEventListener('change', (e) => { const t = e.target; if (t && t.tagName === 'INPUT' && t.type === 'checkbox') pop(t); }, true);
    doc.addEventListener('click', (e) => { const t = e.target && e.target.closest ? e.target.closest('.preset-btn, .seg-group .btn') : null; if (t) pop(t); }, true);

    // ----- tab tersembunyi: hentikan semua -----
    function vis() { html.classList.toggle('fx-hidden', !!doc.hidden); if (doc.hidden) { finishAll(); setAura(0); hideThumb(); } }
    doc.addEventListener('visibilitychange', vis);

    // ----- kontrol pengaturan + perubahan preferensi OS -----
    const bar = $('fxBar');
    if (bar) bar.addEventListener('click', (e) => { const b = e.target.closest('[data-fx]'); if (b) set(b.dataset.fx); });
    try { const m = win.matchMedia && win.matchMedia('(prefers-reduced-motion: reduce)'); if (m && m.addEventListener) m.addEventListener('change', apply); } catch (e) {}

    apply(); vis(); stagger();
    api.destroy = () => { win.clearInterval(idle); finishAll(); };
    return api;
  }
  return { MODES, KEY, autoMode, effective, tweenText, levelGlow, mount };
});
