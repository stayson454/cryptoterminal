/* Лента контекста над графиком: funding, базис, OI (Δ1ч / Δ24ч), ликвидации 24 ч.
   Только Binance USD-M. Нет данных → «—», а не 0. Кэш 60 с на символ. */
(function () {
  'use strict';
  const cfg = window.CT_CONFIG || {};
  const staticHost = /\.github\.io$/.test(location.hostname) || location.protocol === 'file:';
  const API = staticHost ? String(cfg.marginApi || '').replace(/\/+$/, '') : '';
  const cache = new Map();
  const TTL = 60000;

  async function j(url) {
    const r = await fetch(url, { cache: 'no-store' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  }
  const num = (v) => { const x = parseFloat(v); return isFinite(x) ? x : null; };

  async function load(symbol) {
    const base = symbol.replace(/USDT$/, '');
    const out = { ts: Date.now(), funding: null, nextFunding: null, basis: null, oi: null, oi1h: null, oi24h: null, liq24: null, liqLong: null, liqShort: null };
    const tasks = [
      j('https://fapi.binance.com/fapi/v1/premiumIndex?symbol=' + symbol).then((p) => {
        out.funding = num(p.lastFundingRate); out.nextFunding = +p.nextFundingTime || null;
        const mk = num(p.markPrice); const ix = num(p.indexPrice);
        out.basis = mk && ix ? (mk / ix - 1) * 100 : null;
      }),
      j('https://fapi.binance.com/futures/data/openInterestHist?symbol=' + symbol + '&period=1h&limit=26').then((h) => {
        if (!Array.isArray(h) || h.length < 2) return;
        const v = h.map((x) => num(x.sumOpenInterestValue));
        const last = v[v.length - 1]; out.oi = last;
        const pct = (a, b) => (a && b ? (a / b - 1) * 100 : null);
        out.oi1h = pct(last, v[v.length - 2]);
        out.oi24h = v.length >= 25 ? pct(last, v[v.length - 25]) : null;
      }),
      j(API + '/api/liq?hours=24').then((d) => {
        const rows = (d.assets || []).filter((a) => a.base === base);
        if (!rows.length) { out.liq24 = (d.covered_hours || 0) >= 24 ? 0 : null; return; }
        out.liqLong = rows.reduce((s, a) => s + a.long, 0);
        out.liqShort = rows.reduce((s, a) => s + a.short, 0);
        out.liq24 = out.liqLong + out.liqShort;
        out.liqCovered = d.covered_hours;
      })
    ];
    await Promise.allSettled(tasks);
    return out;
  }

  function get(symbol, onReady) {
    const c = cache.get(symbol);
    const fresh = c && c.data && Date.now() - c.data.ts < TTL;
    if (!fresh && !(c && c.loading)) {
      const e = c || { data: null, loading: false };
      e.loading = true; cache.set(symbol, e);
      load(symbol).then((d) => { e.data = d; }).catch(() => { /* оставляем прежнее */ }).then(() => { e.loading = false; if (onReady) onReady(); });
    }
    return cache.get(symbol).data;
  }

  window.CTCtx = { get };
})();
