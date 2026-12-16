/* ==========================================================================
   liqmap.js — карта ликвидаций (ОЦЕНКА). Перенос модели FlowLens
   (docs/FORMULAS.md → «Карта ликвидаций (оценка)»).

   Биржи не публикуют чужие позиции, поэтому это модель с явными допущениями:
     1. Рост открытого интереса на dOI за шаг = dOI новых лонгов и dOI новых
        шортов по цене закрытия шага P.
     2. Номинал dOI×P каждой стороны делится по плечам:
        10× 30 %, 25× 30 %, 50× 25 %, 100× 15 %.
     3. Цена ликвидации: лонг P×(1 − 1/L + mmr), шорт P×(1 + 1/L − mmr), mmr = 0,5 %.
     4. Падение OI закрывает позиции: все открытые уровни уменьшаются в одной
        пропорции 2×|dOI|×P / открытый номинал.
     5. Уровень снимается, когда минимум следующей свечи дошёл до уровня лонгов
        или максимум — до уровня шортов.
   История — 7 дней, шаг 5 минут (openInterestHist Binance USD-M + klines 5m).
   Это не наблюдение реальных позиций — везде подписано «оценка».
   ========================================================================== */
(function (global) {
  'use strict';

  const FAPI = 'https://fapi.binance.com';
  const PARAMS = { leverages: [[10, 0.30], [25, 0.30], [50, 0.25], [100, 0.15]], mmr: 0.005, days: 7 };
  const MOVES = [0.01, 0.02, 0.03, 0.05, 0.07, 0.10];
  const cache = new Map();

  async function fetchJSON(url) {
    const ac = new AbortController();
    const to = setTimeout(() => ac.abort(), 20000);
    try {
      const r = await fetch(url, { signal: ac.signal });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.json();
    } finally { clearTimeout(to); }
  }

  /** oi: [{t, v}] (v — монеты), candles: [{t, h, l, c}], шаг stepMs. */
  function build(oi, candles, params) {
    const P = params || PARAMS;
    const oiAt = new Map(oi.map((x) => [x.t, x.v]));
    let tiers = P.leverages.filter((x) => x[0] > 1 && x[1] > 0);
    const ws = tiers.reduce((s, x) => s + x[1], 0) || 1;
    tiers = tiers.map((x) => [x[0], x[1] / ws]);
    let longs = []; let shorts = [];
    const entries = [];
    let G = 1; let activeRaw = 0; let prev = null;
    const close = (e, t) => { e.alive = false; e.tEnd = t; e.effEnd = e.raw * G; activeRaw -= e.raw; };
    for (const cd of candles) {
      const t = cd.t;
      // 1) уровни, достигнутые диапазоном свечи, ликвидируются
      if (longs.length) { const keep = []; for (const e of longs) { if (e.px >= cd.l) close(e, t); else keep.push(e); } longs = keep; }
      if (shorts.length) { const keep = []; for (const e of shorts) { if (e.px <= cd.h) close(e, t); else keep.push(e); } shorts = keep; }
      // 2) изменение открытого интереса на закрытии шага
      const v = oiAt.get(t);
      if (v === undefined) continue;
      if (prev !== null) {
        const d = v - prev;
        if (d > 0 && cd.c > 0) {
          for (const [L, w] of tiers) {
            for (const side of ['long', 'short']) {
              const px = side === 'long' ? cd.c * (1 - 1 / L + P.mmr) : cd.c * (1 + 1 / L - P.mmr);
              const e = { side, px, raw: d * cd.c * w / G, tOpen: t, tEnd: null, effEnd: 0, lev: L, alive: true };
              entries.push(e); activeRaw += e.raw;
              (side === 'long' ? longs : shorts).push(e);
            }
          }
        } else if (d < 0 && activeRaw > 0) {
          const openN = activeRaw * G;
          const closed = -d * cd.c * 2;
          if (closed >= openN * 0.999) {
            // закрыто всё, что держит модель: уровни завершаются (это не ликвидации)
            for (const e of longs.concat(shorts)) if (e.alive) { e.alive = false; e.tEnd = t; e.effEnd = e.raw * G; }
            longs = []; shorts = []; activeRaw = 0; G = 1;
          } else {
            G *= 1 - closed / openN;
            if (G < 1e-6) { for (const e of longs.concat(shorts)) e.raw *= G; activeRaw *= G; G = 1; }
          }
        }
      }
      prev = v;
    }
    return entries.map((e) => ({ side: e.side, price: e.px, lev: e.lev, tOpen: e.tOpen, tEnd: e.tEnd, notional: e.tEnd !== null ? e.effEnd : e.raw * G }));
  }

  function summarize(entries, price, bucketPct, keyN) {
    bucketPct = bucketPct || 0.001; keyN = keyN || 4;
    if (!(price > 0)) return { key: [], moves: [], skew: [], streaks: [], width: 0 };
    const width = price * bucketPct;
    const open = new Map();
    for (const e of entries) {
      if (e.tEnd === null && e.notional > 0) {
        const k = e.side + '|' + Math.floor(e.price / width);
        open.set(k, (open.get(k) || 0) + e.notional);
      }
    }
    const items = [...open].map(([k, v]) => { const [s, b] = k.split('|'); return { side: s, b: +b, v, px: (+b + 0.5) * width }; });
    const key = [];
    for (const [side, above] of [['short', true], ['long', false]]) {
      const list = items.filter((x) => x.side === side && (x.px > price) === above).sort((a, b) => b.v - a.v).slice(0, keyN);
      for (const x of list) key.push({ side, price: x.px, dist: (x.px / price - 1) * 100, notional: x.v });
    }
    key.sort((a, b) => b.price - a.price);
    const moves = MOVES.map((m) => ({
      pct: m * 100,
      up: items.filter((x) => x.side === 'short' && x.px > price && x.px <= price * (1 + m)).reduce((s, x) => s + x.v, 0),
      down: items.filter((x) => x.side === 'long' && x.px < price && x.px >= price * (1 - m)).reduce((s, x) => s + x.v, 0)
    }));
    const skew = [0.05, 0.10].map((m) => { const mv = moves.find((x) => Math.abs(x.pct - m * 100) < 1e-9); return { range: m * 100, longs: mv.down, shorts: mv.up, ratio: mv.up > 0 ? mv.down / mv.up : null }; });
    // полосы для графика: сторона × ценовой бакет × час открытия × минута конца
    const st = new Map();
    for (const e of entries) {
      if (!(e.notional > 0)) continue;
      const k = e.side + '|' + Math.floor(e.price / width) + '|' + (e.tOpen - e.tOpen % 3600000) + '|' + e.tEnd;
      st.set(k, (st.get(k) || 0) + e.notional);
    }
    let streaks = [...st].map(([k, v]) => { const a = k.split('|'); return { side: a[0], price: (+a[1] + 0.5) * width, tOpen: +a[2], tEnd: a[3] === 'null' ? null : +a[3], notional: v }; });
    streaks.sort((a, b) => b.notional - a.notional);
    if (streaks.length) { const fl = streaks[0].notional * 0.002; streaks = streaks.filter((x) => x.notional >= fl).slice(0, 4000); }
    return { key, moves, skew, streaks, width };
  }

  async function loadHistory(symbol) {
    const step = 300000;
    const now = Date.now();
    const from = now - PARAMS.days * 864e5;
    const oi = [];
    // openInterestHist: до 500 точек за запрос, окно ≤ 30 суток
    for (let t = from; t < now; t += 500 * step) {
      const rows = await fetchJSON(FAPI + '/futures/data/openInterestHist?symbol=' + symbol + '&period=5m&limit=500&startTime=' + t + '&endTime=' + Math.min(now, t + 500 * step));
      for (const x of rows) { const v = parseFloat(x.sumOpenInterest); if (isFinite(v)) oi.push({ t: Math.floor(x.timestamp / step) * step, v }); }
    }
    const candles = [];
    for (let t = from; t < now; t += 1500 * step) {
      const rows = await fetchJSON(FAPI + '/fapi/v1/klines?symbol=' + symbol + '&interval=5m&limit=1500&startTime=' + t);
      for (const k of rows) candles.push({ t: k[0], h: +k[2], l: +k[3], c: +k[4] });
    }
    const seen = new Set();
    const cs = candles.filter((c) => (seen.has(c.t) ? false : (seen.add(c.t), true))).sort((a, b) => a.t - b.t);
    const od = new Map(); oi.forEach((x) => od.set(x.t, x));
    return { oi: [...od.values()].sort((a, b) => a.t - b.t), candles: cs };
  }

  /** Кэш на 5 минут; onReady вызывается после (пере)расчёта. Возвращает текущее состояние ячейки. */
  function get(symbol, onReady) {
    let c = cache.get(symbol);
    if (!c) { c = { symbol, state: 'idle', ts: 0, res: null, err: null, cbs: new Set() }; cache.set(symbol, c); }
    if (c.state !== 'loading' && Date.now() - c.ts > 300000) {
      c.state = 'loading'; c.ts = Date.now();
      loadHistory(symbol).then((h) => {
        if (h.oi.length < 20 || h.candles.length < 20) throw new Error('мало данных открытого интереса');
        const entries = build(h.oi, h.candles, PARAMS);
        const price = h.candles[h.candles.length - 1].c;
        c.res = Object.assign(summarize(entries, price), { price, tFrom: h.oi[0].t, tTo: h.oi[h.oi.length - 1].t, entries: entries.length });
        c.state = 'ready'; c.err = null;
      }).catch((e) => { c.state = 'error'; c.err = e.message; }).then(() => { const list = Array.from(c.cbs); c.cbs.clear(); list.forEach((f) => { try { f(c); } catch (e) { /* */ } }); });
    }
    if (onReady && c.state === 'loading') c.cbs.add(onReady);   // перерисовать, когда расчёт завершится
    return c;
  }

  global.CTLiqMap = { PARAMS, build, summarize, get, MOVES };
})(window);
