/* ==========================================================================
   market-page.js — страница «Рынок»: рыночный контекст, ликвидации, скринер,
   календарь. Перенесено из проекта FlowLens (формулы — docs/FORMULAS.md там же).

   Правила: нет данных → «—» и причина, а не 0; ничего не придумываем.
   Источники работают прямо из браузера (публичные API без ключей):
     Контекст   — alternative.me, Coinbase, Upbit, Binance, Deribit, Hyperliquid
     Ликвидации — Binance !forceOrder@arr, OKX liquidation-orders, Bybit liquidation.*
     Скринер    — Binance USD-M, Bybit linear, OKX swap (тикеры)
     Календарь  — Forex Factory через сервер (/api/calendar)
   История ликвидаций копится только пока открыта страница/вкладка.
   ========================================================================== */
(function () {
  'use strict';

  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const API = (function () {
    const cfg = window.CT_CONFIG || {};
    const staticHost = /\.github\.io$/.test(location.hostname) || location.protocol === 'file:';
    return staticHost ? String(cfg.marginApi || '').replace(/\/+$/, '') : '';
  })();
  const STORE = 'cryptoterminal.market.v1';

  // ------------------------------------------------------------ helpers
  const nf = (v, d) => (v === null || v === undefined || !isFinite(v) ? '—' : Number(v).toLocaleString('ru-RU', { minimumFractionDigits: d || 0, maximumFractionDigits: d || 0 }).replace(/ /g, ' '));
  const sgn = (v, d) => (v === null || v === undefined || !isFinite(v) ? '—' : (v > 0 ? '+' : v < 0 ? '−' : '') + nf(Math.abs(v), d));
  const cmp = (v) => {
    if (v === null || v === undefined || !isFinite(v)) return '—';
    const a = Math.abs(v);
    const s = v < 0 ? '−' : '';
    if (a >= 1e9) return s + nf(a / 1e9, 2) + ' B';
    if (a >= 1e6) return s + nf(a / 1e6, 2) + ' M';
    if (a >= 1e3) return s + nf(a / 1e3, 1) + ' k';
    return s + nf(a, a < 10 ? 2 : 0);
  };
  const cls = (v) => (v > 0 ? 'mk-up' : v < 0 ? 'mk-dn' : '');
  const pnum = (v) => { const x = parseFloat(v); return isFinite(x) ? x : null; };
  async function getJSON(url, opt) {
    const ac = new AbortController();
    const to = setTimeout(() => ac.abort(), 15000);
    try {
      const r = await fetch(url, Object.assign({ signal: ac.signal }, opt || {}));
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.json();
    } finally { clearTimeout(to); }
  }
  function load() { try { return JSON.parse(localStorage.getItem(STORE)) || {}; } catch (e) { return {}; } }
  const st = Object.assign({
    tab: 'context', coin: 'BTC', optCoin: 'BTC', depthCoin: 'BTC',
    scr: { ex: 'all', minVol: 5, minChg: 0, fMin: '', fMax: '', q: '', sort: 'vol', dir: -1 },
    cal: { country: 'USD', impact: 'Medium' }
  }, load());
  const save = () => { try { localStorage.setItem(STORE, JSON.stringify({ tab: st.tab, coin: st.coin, optCoin: st.optCoin, depthCoin: st.depthCoin, scr: st.scr, cal: st.cal })); } catch (e) { /* */ } };

  const mod = {}; // состояние каждого блока: { state, ts, err, data }
  const setMod = (k, v) => { mod[k] = Object.assign(mod[k] || {}, v); render(); };
  const badge = (m) => {
    if (!m) return '<span class="mk-badge" data-s="wait">ожидание</span>';
    if (m.err) return '<span class="mk-badge" data-s="err" title="' + esc(m.err) + '">ошибка</span>';
    if (!m.ts) return '<span class="mk-badge" data-s="wait">загрузка…</span>';
    const age = (Date.now() - m.ts) / 1000;
    return '<span class="mk-badge" data-s="' + (age > (m.stale || 120) ? 'stale' : 'live') + '">' + (age > (m.stale || 120) ? 'STALE' : 'LIVE') + ' · ' + new Date(m.ts).toLocaleTimeString('ru-RU') + '</span>';
  };
  const card = (title, m, body, note, wide) => '<section class="mk-card' + (wide ? ' mk-wide' : '') + '"><header><h3>' + title + '</h3>' + badge(m) + '</header>' + (m && m.err ? '<p class="mk-err">Нет данных: ' + esc(m.err) + '</p>' : body) + (note ? '<p class="mk-note">' + note + '</p>' : '') + '</section>';

  // ============================================================ КОНТЕКСТ
  async function loadFng() {
    try {
      const j = await getJSON('https://api.alternative.me/fng/?limit=31');
      const a = j.data || [];
      const at = (i) => (a[i] ? { v: +a[i].value, c: a[i].value_classification } : null);
      setMod('fng', { ts: Date.now(), err: null, stale: 90000, data: { now: at(0), d1: at(1), d7: at(7), d30: at(30), hist: a.map((x) => +x.value).reverse() } });
    } catch (e) { setMod('fng', { err: e.message }); }
  }

  async function loadPrem() {
    const c = st.coin;
    try {
      const [bn, cb, cu, up] = await Promise.allSettled([
        getJSON('https://api.binance.com/api/v3/ticker/bookTicker?symbol=' + c + 'USDT'),
        getJSON('https://api.exchange.coinbase.com/products/' + c + '-USD/ticker'),
        getJSON('https://api.exchange.coinbase.com/products/USDT-USD/ticker'),
        getJSON('https://api.upbit.com/v1/ticker?markets=KRW-' + c + ',KRW-USDT')
      ]);
      const mid = (b, a) => (b && a ? (b + a) / 2 : null);
      const ref = bn.status === 'fulfilled' ? mid(pnum(bn.value.bidPrice), pnum(bn.value.askPrice)) : null;
      const cbm = cb.status === 'fulfilled' ? mid(pnum(cb.value.bid), pnum(cb.value.ask)) : null;
      const usd = cu.status === 'fulfilled' ? mid(pnum(cu.value.bid), pnum(cu.value.ask)) : null;
      let ubtc = null; let uusdt = null;
      if (up.status === 'fulfilled') for (const t of up.value) { if (t.market === 'KRW-' + c) ubtc = t.trade_price; if (t.market === 'KRW-USDT') uusdt = t.trade_price; }
      const d = {
        coin: c, ref, cbm, usd, ubtc, uusdt,
        cb: ref && cbm ? (cbm / ref - 1) * 100 : null,
        cbAdj: ref && cbm && usd ? (cbm / (ref * usd) - 1) * 100 : null,
        kr: ref && ubtc && uusdt ? (ubtc / uusdt / ref - 1) * 100 : null
      };
      if (!ref) throw new Error('нет опорной цены Binance');
      setMod('prem', { ts: Date.now(), err: null, stale: 60, data: d });
    } catch (e) { setMod('prem', { err: e.message }); }
  }

  // --- Deribit
  const MON = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };
  function parseOpt(name) {
    const m = /^([A-Z]+)-(\d{1,2})([A-Z]{3})(\d{2})-(\d+(?:d\d+)?)-([CP])$/.exec(name);
    if (!m) return null;
    const exp = Date.UTC(2000 + +m[4], MON[m[3]], +m[2], 8, 0, 0);
    return { exp, K: parseFloat(m[5].replace('d', '.')), cp: m[6] };
  }
  const median = (a) => { if (!a.length) return null; const s = a.slice().sort((x, y) => x - y); const n = s.length; return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2; };
  function atmIv(opts, F) {
    // улыбка вне денег: пут ниже форварда и колл на форварде или выше
    const puts = opts.filter((o) => o.cp === 'P' && o.K < F && o.iv).sort((a, b) => b.K - a.K);
    const calls = opts.filter((o) => o.cp === 'C' && o.K >= F && o.iv).sort((a, b) => a.K - b.K);
    if (!puts.length || !calls.length) return null;
    const p = puts[0]; const c = calls[0];
    const w = (Math.log(F) - Math.log(p.K)) / (Math.log(c.K) - Math.log(p.K));
    return p.iv + (c.iv - p.iv) * w;
  }
  // --- RR25 / BF25 (Блэк-76 на форварде, r=0, σ=mark_iv, T по 365 дням)
  function normCdf(x) {
    const t = 1 / (1 + 0.2316419 * Math.abs(x));
    const d = 0.3989422804014327 * Math.exp(-x * x / 2);
    const p = d * t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
    return x >= 0 ? 1 - p : p;
  }
  function bsDelta(F, K, T, sig, call) {
    if (!(F > 0 && K > 0 && T > 0 && sig > 0)) return null;
    const d1 = (Math.log(F / K) + sig * sig * T / 2) / (sig * Math.sqrt(T));
    const n = normCdf(d1);
    return call ? n : n - 1;
  }
  /** IV при |Δ|=0.25: линейная интерполяция по |Δ| между двумя страйками вне денег, окружающими 0.25 */
  function ivAtDelta(F, T, smile, call, target) {
    const pts = [];
    for (const o of smile) {
      if (!o.iv) continue;
      if (call ? o.K < F : o.K > F) continue;
      const d = bsDelta(F, o.K, T, o.iv / 100, call);
      if (d === null) continue;
      pts.push([Math.abs(d), o.iv]);
    }
    pts.sort((a, b) => a[0] - b[0]);
    for (let i = 0; i + 1 < pts.length; i++) {
      const a = pts[i]; const b = pts[i + 1];
      if (a[0] <= target && target <= b[0] && b[0] > a[0]) return a[1] + (b[1] - a[1]) * (target - a[0]) / (b[0] - a[0]);
    }
    return null;
  }
  /** Постоянный срок 30 дней между двумя экспирациями вокруг него. IV — по полной дисперсии IV²·T, RR/BF — линейно по сроку. */
  function constMaturity(exps, now, days) {
    const T0 = days / 365;
    const list = exps.filter((e) => e.T > 0).sort((a, b) => a.T - b.T);
    let lo = null; let hi = null;
    for (const e of list) { if (e.T <= T0) lo = e; if (e.T >= T0 && !hi) hi = e; }
    if (!lo || !hi) return null;
    if (lo === hi) return { iv: lo.iv, rr: lo.rr, bf: lo.bf, lo: lo.exp, hi: hi.exp };
    const w = (T0 - lo.T) / (hi.T - lo.T);
    const lin = (a, b) => (a === null || b === null ? null : a + (b - a) * w);
    let iv = null;
    if (lo.iv && hi.iv) { const v = (lo.iv * lo.iv * lo.T) + ((hi.iv * hi.iv * hi.T) - (lo.iv * lo.iv * lo.T)) * w; iv = Math.sqrt(v / T0); }
    return { iv, rr: lin(lo.rr, hi.rr), bf: lin(lo.bf, hi.bf), lo: lo.exp, hi: hi.exp };
  }
  async function computeOptions(cur) {
    {
      const now = Date.now();
      const [sum, dv] = await Promise.all([
        getJSON('https://www.deribit.com/api/v2/public/get_book_summary_by_currency?currency=' + cur + '&kind=option'),
        getJSON('https://www.deribit.com/api/v2/public/get_volatility_index_data?currency=' + cur + '&start_timestamp=' + (now - 8 * 864e5) + '&end_timestamp=' + now + '&resolution=3600')
      ]);
      const rows = [];
      for (const r of sum.result || []) {
        const p = parseOpt(r.instrument_name);
        if (!p || p.exp <= now) continue;
        rows.push({ exp: p.exp, K: p.K, cp: p.cp, oi: r.open_interest || 0, vol: r.volume_usd || 0, iv: r.mark_iv > 0 ? r.mark_iv : null, u: r.underlying_price, est: r.estimated_delivery_price });
      }
      const index = median(rows.map((x) => x.est).filter((x) => x > 0));
      const byExp = new Map();
      for (const r of rows) { if (!byExp.has(r.exp)) byExp.set(r.exp, []); byExp.get(r.exp).push(r); }
      const exps = [];
      for (const [exp, list] of byExp) {
        const F = median(list.map((x) => x.u).filter((x) => x > 0));
        const oiC = list.filter((x) => x.cp === 'C').reduce((s, x) => s + x.oi, 0);
        const oiP = list.filter((x) => x.cp === 'P').reduce((s, x) => s + x.oi, 0);
        const strikes = [...new Set(list.map((x) => x.K))].sort((a, b) => a - b);
        let best = null; let bestV = Infinity;
        for (const S of strikes) {
          let pay = 0;
          for (const x of list) pay += x.oi * (x.cp === 'C' ? Math.max(0, S - x.K) : Math.max(0, x.K - S));
          if (pay < bestV) { bestV = pay; best = S; }
        }
        const T = (exp - now) / (365 * 864e5);
        const iv = F ? atmIv(list, F) : null;
        const c25 = F ? ivAtDelta(F, T, list.filter((x) => x.cp === 'C'), true, 0.25) : null;
        const p25 = F ? ivAtDelta(F, T, list.filter((x) => x.cp === 'P'), false, 0.25) : null;
        const rr = c25 !== null && p25 !== null ? c25 - p25 : null;
        const bf = c25 !== null && p25 !== null && iv !== null ? (c25 + p25) / 2 - iv : null;
        exps.push({ T, c25, p25, rr, bf, exp, F, oiC, oiP, pc: oiC > 0 ? oiP / oiC : null, maxPain: best, iv: F ? atmIv(list, F) : null, oiUsd: (oiC + oiP) * (index || 0) });
      }
      exps.sort((a, b) => a.exp - b.exp);
      const oiC = rows.filter((x) => x.cp === 'C').reduce((s, x) => s + x.oi, 0);
      const oiP = rows.filter((x) => x.cp === 'P').reduce((s, x) => s + x.oi, 0);
      const vC = rows.filter((x) => x.cp === 'C').reduce((s, x) => s + x.vol, 0);
      const vP = rows.filter((x) => x.cp === 'P').reduce((s, x) => s + x.vol, 0);
      // страйки с наибольшим OI (в пределах 45 дней)
      const lim = now + 45 * 864e5;
      const agg = new Map();
      for (const r of rows) { if (r.exp > lim) continue; const k = r.cp + r.K; agg.set(k, (agg.get(k) || { cp: r.cp, K: r.K, oi: 0 })); agg.get(k).oi += r.oi; }
      const all = [...agg.values()];
      const top = (cp) => all.filter((x) => x.cp === cp).sort((a, b) => b.oi - a.oi).slice(0, 5);
      const cand = dv.result && dv.result.data ? dv.result.data : [];
      const last = cand.length ? cand[cand.length - 1] : null; // [ts, o, h, l, c]
      let prev = null;
      for (let i = cand.length - 1; i >= 0; i--) if (cand[i][0] <= (last ? last[0] : 0) - 864e5) { prev = cand[i]; break; }
      return { cur, index, exps, c30: constMaturity(exps, now, 30), c7: constMaturity(exps, now, 7), pcOi: oiC > 0 ? oiP / oiC : null, pcVol: vC > 0 ? vP / vC : null, oiC, oiP, dvol: last ? last[4] : null, dvol24: last && prev ? last[4] - prev[4] : null, topC: top('C'), topP: top('P') };
    }
  }
  async function loadOptions() {
    try { setMod('opt', { ts: Date.now(), err: null, stale: 900, data: await computeOptions(st.optCoin) }); } catch (e) { setMod('opt', { err: e.message }); }
  }
  // общий доступ для ленты контекста над графиком
  window.CTOpt = { compute: computeOptions };

  // --- Hyperliquid
  async function loadHl() {
    try {
      const j = await getJSON('https://api.hyperliquid.xyz/info', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'metaAndAssetCtxs' }) });
      const uni = j[0].universe; const ctx = j[1];
      const rows = [];
      for (let i = 0; i < uni.length; i++) {
        const c = ctx[i]; if (!c || uni[i].isDelisted) continue;
        const mark = pnum(c.markPx);
        rows.push({ name: uni[i].name, mark, funding: pnum(c.funding) === null ? null : pnum(c.funding) * 100, oiUsd: pnum(c.openInterest) !== null && mark ? pnum(c.openInterest) * mark : null, vol: pnum(c.dayNtlVlm), prem: pnum(c.premium) === null ? null : pnum(c.premium) * 100 });
      }
      rows.sort((a, b) => (b.vol || 0) - (a.vol || 0));
      setMod('hl', { ts: Date.now(), err: null, stale: 300, data: rows.slice(0, 20) });
    } catch (e) { setMod('hl', { err: e.message }); }
  }

  // --- киты Hyperliquid (серверный сбор: leaderboard, позиции кошельков, крупные сделки)
  async function loadWhales() {
    try {
      const j = await getJSON(API + '/api/hl');
      if (!j || !j.status) throw new Error('нет данных');
      setMod('whales', { ts: Date.now(), err: null, stale: 90, data: j });
    } catch (e) { setMod('whales', { err: 'нужен сервер (' + e.message + ')' }); }
  }
  const short = (a) => (a ? a.slice(0, 6) + '…' + a.slice(-4) : '—');
  const KIND = { open: 'открыл', close: 'закрыл', increase: 'нарастил', reduce: 'сократил', flip: 'перевернул' };

  function renderWhales() {
    const m = mod.whales;
    const d = m && m.data;
    let body = '';
    if (d) {
      const s = d.status; const P = d.params;
      body += '<div class="mk-conn"><span class="mk-badge" data-s="' + (s.ws === 'live' ? 'live' : 'wait') + '">поток сделок: ' + (s.ws === 'live' ? 'live' : esc(s.ws)) + '</span>' +
        '<span class="mk-badge" data-s="' + (s.leaderboard ? 'live' : 'wait') + '">leaderboard: ' + (s.leaderboard ? new Date(s.leaderboard).toLocaleTimeString('ru-RU') : 'загрузка…') + '</span>' +
        '<span class="mk-badge" data-s="live">кошельков опрошено: ' + s.polled_wallets + ' / ' + s.tracked + '</span>' +
        (s.error ? '<span class="mk-badge" data-s="err" title="' + esc(s.error) + '">есть ошибка</span>' : '') + '</div>';
      body += '<div class="mk-split"><div class="mk-tbl"><table><thead><tr><th>Монета</th><th>Лонги, $</th><th>Шорты, $</th><th>Нетто, $</th><th>Шт.</th></tr></thead><tbody>' +
        (d.net.length ? d.net.map((r) => '<tr><td>' + esc(r.coin) + '</td><td class="mk-up">' + cmp(r.long) + '</td><td class="mk-dn">' + cmp(r.short) + '</td><td class="' + cls(r.net) + '">' + cmp(r.net) + '</td><td>' + r.n + '</td></tr>').join('') : '<tr><td colspan="5" class="mk-empty">Позиции собираются — кошельки опрашиваются по кругу…</td></tr>') + '</tbody></table></div>';
      body += '<div class="mk-tbl"><table><thead><tr><th>Кошелёк</th><th>Монета</th><th>Сторона</th><th>Позиция, $</th><th>До ликв., %</th></tr></thead><tbody>' +
        (d.near_liq.length ? d.near_liq.map((p) => '<tr><td>' + short(p.addr) + '</td><td>' + esc(p.coin) + '</td><td class="' + (p.side === 'long' ? 'mk-up' : 'mk-dn') + '">' + (p.side === 'long' ? 'лонг' : 'шорт') + '</td><td>' + cmp(p.value) + '</td><td class="mk-warn">' + nf(p.dist_liq, 2) + '</td></tr>').join('') : '<tr><td colspan="5" class="mk-empty">Нет позиций ≥ ' + cmp(P.whale_min_usd) + ' $ ближе ' + P.near_liq_pct + ' % к ликвидации</td></tr>') + '</tbody></table></div></div>';
      body += '<div class="mk-split"><div class="mk-tbl"><table><thead><tr><th>Время</th><th>Монета</th><th>Тейкер</th><th>Цена</th><th>Сумма, $</th><th>Контрагент</th></tr></thead><tbody>' +
        (d.big_trades.length ? d.big_trades.slice(0, 20).map((b) => '<tr><td>' + new Date(b.t).toLocaleTimeString('ru-RU') + '</td><td>' + esc(b.coin) + '</td><td class="' + (b.side === 'buy' ? 'mk-up' : 'mk-dn') + '">' + (b.side === 'buy' ? 'купил ' : 'продал ') + short(b.taker) + '</td><td>' + nf(b.price, b.price < 10 ? 4 : 2) + '</td><td>' + cmp(b.notional) + '</td><td>' + short(b.maker) + (b.maker_share != null ? ' · ' + nf(b.maker_share * 100, 0) + ' %' : '') + '</td></tr>').join('') : '<tr><td colspan="6" class="mk-empty">Крупных сделок ≥ ' + cmp(P.big_usd) + ' $ пока не было</td></tr>') + '</tbody></table></div>';
      body += '<div class="mk-tbl"><table><thead><tr><th>Обнаружено</th><th>Кошелёк</th><th>Монета</th><th>Действие</th><th>Изменение, $</th><th>Позиция, $</th></tr></thead><tbody>' +
        (d.events.length ? d.events.slice(0, 20).map((e) => '<tr><td>' + new Date(e.t).toLocaleTimeString('ru-RU') + '</td><td>' + short(e.addr) + '</td><td>' + esc(e.coin) + '</td><td class="' + (e.side === 'long' ? 'mk-up' : 'mk-dn') + '">' + KIND[e.kind] + ' ' + (e.side === 'long' ? 'лонг' : 'шорт') + '</td><td>' + cmp(e.value) + '</td><td>' + cmp(e.position_usd) + '</td></tr>').join('') : '<tr><td colspan="6" class="mk-empty">Событий ≥ ' + cmp(P.event_usd) + ' $ пока не было</td></tr>') + '</tbody></table></div></div>';
    }
    return card('Киты Hyperliquid', m, body, 'Отслеживаются топ-' + (d ? d.params.leaderboard_top : 100) + ' счетов leaderboard и тейкеры крупных сделок; маркет-мейкеры (> ' + (d ? d.params.mm_positions : 25) + ' позиций) исключены. «Нетто» — только по отслеживаемым кошелькам, это не весь рынок. Время события — момент обнаружения при опросе, не момент сделки. Данные копит сервер, история после его перезапуска начинается заново.', true);
  }

  // --- Глубина по биржам: REST-снимки стаканов, суммы заявок от середины до ±r
  const DEPTH_BANDS = [0.0025, 0.005, 0.01, 0.03, 0.05, 0.1];
  const DEPTH_SRC = [
    { id: 'Binance', kind: 'fut', url: (c) => 'https://fapi.binance.com/fapi/v1/depth?symbol=' + c + 'USDT&limit=1000', parse: (j) => ({ b: j.bids, a: j.asks }) },
    { id: 'Binance', kind: 'spot', url: (c) => 'https://api.binance.com/api/v3/depth?symbol=' + c + 'USDT&limit=5000', parse: (j) => ({ b: j.bids, a: j.asks }) },
    { id: 'Bybit', kind: 'fut', url: (c) => 'https://api.bybit.com/v5/market/orderbook?category=linear&symbol=' + c + 'USDT&limit=500', parse: (j) => ({ b: j.result.b, a: j.result.a }) },
    { id: 'Bybit', kind: 'spot', url: (c) => 'https://api.bybit.com/v5/market/orderbook?category=spot&symbol=' + c + 'USDT&limit=200', parse: (j) => ({ b: j.result.b, a: j.result.a }) },
    { id: 'OKX', kind: 'fut', url: (c) => 'https://www.okx.com/api/v5/market/books?instId=' + c + '-USDT-SWAP&sz=400', parse: (j) => ({ b: j.data[0].bids, a: j.data[0].asks, ctVal: true }) },
    { id: 'OKX', kind: 'spot', url: (c) => 'https://www.okx.com/api/v5/market/books?instId=' + c + '-USDT&sz=400', parse: (j) => ({ b: j.data[0].bids, a: j.data[0].asks }) }
  ];
  const okxCt = {};
  async function okxCtVal(c) {
    if (okxCt[c]) return okxCt[c];
    const j = await getJSON('https://www.okx.com/api/v5/public/instruments?instType=SWAP&instId=' + c + '-USDT-SWAP');
    const x = j.data && j.data[0]; if (!x) throw new Error('OKX: нет инструмента');
    return (okxCt[c] = parseFloat(x.ctVal) * (parseFloat(x.ctMult) || 1));
  }
  async function loadDepth() {
    const coin = st.depthCoin;
    try {
      const res = await Promise.all(DEPTH_SRC.map(async (src) => {
        try {
          const raw = src.parse(await getJSON(src.url(coin)));
          const k = raw.ctVal ? await okxCtVal(coin) : 1;
          const bids = raw.b.map((x) => [+x[0], +x[1] * k]).filter((x) => x[0] > 0 && x[1] > 0);
          const asks = raw.a.map((x) => [+x[0], +x[1] * k]).filter((x) => x[0] > 0 && x[1] > 0);
          if (!bids.length || !asks.length) throw new Error('пустой стакан');
          const bb = Math.max.apply(null, bids.map((x) => x[0])); const ba = Math.min.apply(null, asks.map((x) => x[0]));
          const mid = (bb + ba) / 2;
          const floor = Math.min.apply(null, bids.map((x) => x[0])); const ceil = Math.max.apply(null, asks.map((x) => x[0]));
          const bands = DEPTH_BANDS.map((r) => {
            let B = 0; let A = 0;
            for (const x of bids) if (x[0] >= mid * (1 - r)) B += x[0] * x[1];
            for (const x of asks) if (x[0] <= mid * (1 + r)) A += x[0] * x[1];
            return { r, B, A, ok: floor <= mid * (1 - r) && ceil >= mid * (1 + r) };
          });
          return { id: src.id, kind: src.kind, mid, bands, err: null };
        } catch (e) { return { id: src.id, kind: src.kind, err: e.message }; }
      }));
      setMod('depth', { ts: Date.now(), err: res.every((x) => x.err) ? 'нет данных' : null, stale: 60, data: { coin, rows: res } });
    } catch (e) { setMod('depth', { err: e.message }); }
  }
  function renderDepth() {
    const m = mod.depth; const d = m && m.data;
    const sel = '<div class="mk-seg" data-seg="depthCoin">' + ['BTC', 'ETH', 'SOL', 'XRP'].map((x) => '<button data-v="' + x + '" aria-pressed="' + (st.depthCoin === x) + '">' + x + '</button>').join('') + '</div>';
    let body = '';
    if (d) {
      const sum = (rows, i) => { let B = 0; let A = 0; let ok = true; let n = 0; for (const r of rows) { if (r.err) continue; n++; B += r.bands[i].B; A += r.bands[i].A; if (!r.bands[i].ok) ok = false; } return n ? { B, A, ok } : null; };
      const grp = [['Все', d.rows], ['Фьючерсы', d.rows.filter((r) => r.kind === 'fut')], ['Спот', d.rows.filter((r) => r.kind === 'spot')]];
      body += '<div class="mk-tbl"><table><thead><tr><th>Группа</th>' + DEPTH_BANDS.map((r) => '<th>±' + nf(r * 100, r < 0.01 ? 2 : 0) + ' %</th>').join('') + '</tr></thead><tbody>' +
        grp.map((g) => '<tr><td>' + g[0] + '</td>' + DEPTH_BANDS.map((r, i) => {
          const x = sum(g[1], i); if (!x) return '<td>—</td>';
          const imb = 100 * (x.B - x.A) / (x.B + x.A);
          return '<td>' + (x.ok ? '' : '≥ ') + cmp(x.B + x.A) + ' <i class="' + cls(imb) + '">' + sgn(imb, 0) + ' %</i></td>';
        }).join('') + '</tr>').join('') + '</tbody></table></div>';
      body += '<div class="mk-tbl"><table><thead><tr><th>Биржа</th><th>Тип</th><th>Середина</th>' + DEPTH_BANDS.map((r) => '<th>±' + nf(r * 100, r < 0.01 ? 2 : 0) + ' %</th>').join('') + '</tr></thead><tbody>' +
        d.rows.map((r) => r.err ? '<tr><td>' + r.id + '</td><td>' + (r.kind === 'fut' ? 'фьюч.' : 'спот') + '</td><td colspan="' + (DEPTH_BANDS.length + 1) + '">нет данных (' + esc(r.err) + ')</td></tr>' :
          '<tr><td>' + r.id + '</td><td>' + (r.kind === 'fut' ? 'фьюч.' : 'спот') + '</td><td>' + nf(r.mid, r.mid < 100 ? 4 : 1) + '</td>' + r.bands.map((b) => '<td>' + (b.ok ? '' : '≥ ') + cmp(b.B + b.A) + ' <i class="' + cls(b.B - b.A) + '">' + sgn(100 * (b.B - b.A) / (b.B + b.A), 0) + ' %</i></td>').join('') + '</tr>').join('') + '</tbody></table></div>';
    }
    return card('Глубина по биржам ' + sel, m, body, 'Сумма заявок bid+ask в $ от середины стакана до ±r; цветной % — дисбаланс 100·(B−A)/(B+A) (плюс — больше бидов). «≥» — снимок биржи не дотягивается до края полосы, сумма занижена. Снимки: Binance fut 1000 / spot 5000 уровней, Bybit 500 / 200, OKX 400. В сумму входят только эти три биржи.', true);
  }

  // --- карта ликвидаций (оценка) — расчёт в браузере по истории OI Binance USD-M
  function renderLiqMap() {
    const sym = st.optCoin + 'USDT';
    const c = window.CTLiqMap ? window.CTLiqMap.get(sym, () => { if (visible && st.tab === 'context') render(); }) : null;
    const sel = '<div class="mk-seg" data-seg="optCoin">' + ['BTC', 'ETH'].map((x) => '<button data-v="' + x + '" aria-pressed="' + (st.optCoin === x) + '">' + x + '</button>').join('') + '</div>';
    const m = c ? { ts: c.state === 'ready' ? c.ts : 0, err: c.state === 'error' ? c.err : null, stale: 900 } : { err: 'модуль не загружен' };
    let body = '';
    if (c && c.state === 'ready') {
      const r = c.res;
      body += '<div class="mk-kv"><div><span>Цена</span><b>' + nf(r.price, 2) + '</b><i>последняя свеча 5м</i></div>' +
        r.skew.map((k) => '<div><span>Перекос в ±' + k.range + ' %</span><b>' + (k.ratio === null ? '—' : nf(k.ratio, 2)) + '</b><i><span class="mk-dn">лонги ' + cmp(k.longs) + '</span> / <span class="mk-up">шорты ' + cmp(k.shorts) + '</span></i></div>').join('') + '</div>';
      body += '<div class="mk-split"><div class="mk-tbl"><table><thead><tr><th>Сторона</th><th>Уровень</th><th>Расстояние</th><th>Номинал, $</th></tr></thead><tbody>' +
        r.key.map((k) => '<tr><td class="' + (k.side === 'long' ? 'mk-dn' : 'mk-up') + '">' + (k.side === 'long' ? 'лонги' : 'шорты') + '</td><td>' + nf(k.price, 0) + '</td><td>' + sgn(k.dist, 2) + ' %</td><td>' + cmp(k.notional) + '</td></tr>').join('') + '</tbody></table></div>' +
        '<div class="mk-tbl"><table><thead><tr><th>Ход цены</th><th>Вверх: шорты, $</th><th>Вниз: лонги, $</th></tr></thead><tbody>' +
        r.moves.map((k) => '<tr><td>±' + k.pct + ' %</td><td class="mk-up">' + cmp(k.up) + '</td><td class="mk-dn">' + cmp(k.down) + '</td></tr>').join('') + '</tbody></table></div></div>';
    } else if (c && c.state !== 'error') body = '<p class="mk-note">Идёт расчёт по истории открытого интереса за 7 суток (около 10 запросов)…</p>';
    return card('Карта ликвидаций — ОЦЕНКА ' + sel, m, body, 'Это модель, а не реальные позиции: рост OI делится на лонги и шорты по плечам 10× 30 % / 25× 30 % / 50× 25 % / 100× 15 % (mmr 0,5 %), падение OI уменьшает все уровни пропорционально, уровень снимается, когда цена дошла до него. Шаг истории 5 минут, 7 суток. На графике включается слоем «Ликв. (оценка)».', true);
  }

  function renderContext() {
    let h = '';
    const f = mod.fng;
    h += card('Индекс страха и жадности', f, f && f.data ? (() => {
      const d = f.data; const col = (v) => (v == null ? '' : v < 25 ? 'mk-dn' : v < 45 ? 'mk-warn' : v < 56 ? '' : 'mk-up');
      const cell = (t, x) => '<div><span>' + t + '</span><b class="' + col(x && x.v) + '">' + (x ? x.v : '—') + '</b><i>' + (x ? esc(x.c) : '') + '</i></div>';
      return '<div class="mk-kv">' + cell('Сейчас', d.now) + cell('Вчера', d.d1) + cell('Неделю назад', d.d7) + cell('Месяц назад', d.d30) + '</div>' + spark(d.hist, 0, 100);
    })() : '', 'Значение alternative.me (0–100) как есть, обновляется раз в сутки.');

    const p = mod.prem;
    const coinSel = '<div class="mk-seg" data-seg="coin">' + ['BTC', 'ETH'].map((c) => '<button data-v="' + c + '" aria-pressed="' + (st.coin === c) + '">' + c + '</button>').join('') + '</div>';
    h += card('Премии Coinbase и Кореи ' + coinSel, p, p && p.data ? (() => {
      const d = p.data;
      return '<div class="mk-kv">' +
        '<div><span>Coinbase</span><b class="' + cls(d.cb) + '">' + sgn(d.cb, 3) + ' %</b><i>COIN-USD к Binance COIN-USDT</i></div>' +
        '<div><span>Coinbase, поправка на USDT</span><b class="' + cls(d.cbAdj) + '">' + sgn(d.cbAdj, 3) + ' %</b><i>' + (d.usd ? 'USDT-USD ' + nf(d.usd, 4) : 'USDT-USD нет') + '</i></div>' +
        '<div><span>Корея (Upbit)</span><b class="' + cls(d.kr) + '">' + sgn(d.kr, 3) + ' %</b><i>' + (d.ubtc ? nf(d.ubtc, 0) + ' ₩ / ' + nf(d.uusdt, 0) + ' ₩' : 'нет данных') + '</i></div>' +
        '<div><span>Опорная цена Binance</span><b>' + nf(d.ref, d.ref < 100 ? 4 : 2) + '</b><i>середина bookTicker</i></div></div>';
    })() : '', 'Coinbase = (середина COIN-USD / REF − 1); с поправкой делится ещё на USDT-USD. Корея = Upbit KRW-COIN / Upbit KRW-USDT / REF − 1. Опрос раз в 15 с.');

    const o = mod.opt;
    const optSel = '<div class="mk-seg" data-seg="optCoin">' + ['BTC', 'ETH'].map((c) => '<button data-v="' + c + '" aria-pressed="' + (st.optCoin === c) + '">' + c + '</button>').join('') + '</div>';
    h += card('Опционы Deribit ' + optSel, o, o && o.data ? (() => {
      const d = o.data;
      const lvl = (a, c) => a.map((x) => '<span class="' + c + '">' + nf(x.K, 0) + ' <i>' + cmp(x.oi) + '</i></span>').join(' ');
      let t = '<div class="mk-kv">' +
        '<div><span>DVOL</span><b>' + nf(d.dvol, 2) + '</b><i class="' + cls(d.dvol24) + '">' + sgn(d.dvol24, 2) + ' за 24 ч</i></div>' +
        '<div><span>P/C по OI</span><b>' + nf(d.pcOi, 2) + '</b><i>путы ' + cmp(d.oiP) + ' / коллы ' + cmp(d.oiC) + '</i></div>' +
        '<div><span>P/C по объёму 24 ч</span><b>' + nf(d.pcVol, 2) + '</b><i>USD</i></div>' +
        '<div><span>Индекс</span><b>' + nf(d.index, 0) + '</b><i>медиана estimated_delivery_price</i></div>' +
        '<div><span>30 дн.: ATM IV</span><b>' + (d.c30 ? nf(d.c30.iv, 1) : '—') + '</b><i>' + (d.c30 ? 'между ' + new Date(d.c30.lo).toISOString().slice(0, 10) + ' и ' + new Date(d.c30.hi).toISOString().slice(0, 10) : 'нет экспираций вокруг 30 дн.') + '</i></div>' +
        '<div><span>30 дн.: RR25</span><b class="' + cls(d.c30 && d.c30.rr) + '">' + (d.c30 ? sgn(d.c30.rr, 2) : '—') + '</b><i>колл − пут, минус — путы дороже</i></div>' +
        '<div><span>30 дн.: BF25</span><b class="' + cls(d.c30 && d.c30.bf) + '">' + (d.c30 ? sgn(d.c30.bf, 2) : '—') + '</b><i>кривизна улыбки</i></div></div>';
      t += '<div class="mk-tbl"><table><thead><tr><th>Экспирация (UTC)</th><th>Форвард</th><th>ATM IV, %</th><th>RR25</th><th>BF25</th><th>Max pain</th><th>P/C OI</th><th>OI, ' + d.cur + '</th><th>OI, $</th></tr></thead><tbody>' +
        d.exps.slice(0, 12).map((e) => '<tr><td>' + new Date(e.exp).toISOString().slice(0, 10) + '</td><td>' + nf(e.F, 0) + '</td><td>' + nf(e.iv, 1) + '</td><td class="' + cls(e.rr) + '">' + sgn(e.rr, 2) + '</td><td class="' + cls(e.bf) + '">' + sgn(e.bf, 2) + '</td><td>' + nf(e.maxPain, 0) + '</td><td>' + nf(e.pc, 2) + '</td><td>' + cmp(e.oiC + e.oiP) + '</td><td>' + cmp(e.oiUsd) + '</td></tr>').join('') + '</tbody></table></div>';
      t += '<div class="mk-lv"><b>Страйки с макс. OI (до 45 дн.)</b> коллы: ' + lvl(d.topC, 'mk-up') + ' · путы: ' + lvl(d.topP, 'mk-dn') + '</div>';
      return t;
    })() : '', 'ATM IV — mark_iv на форварде (интерполяция по ln K, улыбка вне денег). Max pain — страйк с минимальной выплатой держателям. Дельта — Блэк-76 (r=0, σ=mark_iv). RR25 = IV колла 25Δ − IV пута 25Δ; BF25 = среднее IV 25Δ − ATM IV (п.п.). 30 дней — интерполяция дисперсии IV²·T между соседними экспирациями.');

    const hl = mod.hl;
    h += card('Hyperliquid — деривативы (топ-20 по обороту)', hl, hl && hl.data ? '<div class="mk-tbl"><table><thead><tr><th>Монета</th><th>Марк</th><th>Funding, % / ч</th><th>Премия, %</th><th>OI, $</th><th>Оборот 24 ч, $</th></tr></thead><tbody>' +
      hl.data.map((r) => '<tr><td>' + esc(r.name) + '</td><td>' + nf(r.mark, r.mark < 10 ? 4 : 2) + '</td><td class="' + cls(r.funding) + '">' + sgn(r.funding, 4) + '</td><td class="' + cls(r.prem) + '">' + sgn(r.prem, 3) + '</td><td>' + cmp(r.oiUsd) + '</td><td>' + cmp(r.vol) + '</td></tr>').join('') + '</tbody></table></div>' : '',
      'Публичный API metaAndAssetCtxs. Киты — в отдельной карточке ниже.', true);
    h += renderDepth();
    h += renderLiqMap();
    h += renderWhales();
    return h;
  }

  function spark(arr, lo, hi) {
    if (!arr || arr.length < 2) return '';
    const w = 300; const h = 36;
    const mn = lo !== undefined ? lo : Math.min.apply(null, arr); const mx = hi !== undefined ? hi : Math.max.apply(null, arr);
    const pts = arr.map((v, i) => (i / (arr.length - 1) * w).toFixed(1) + ',' + (h - (v - mn) / ((mx - mn) || 1) * h).toFixed(1)).join(' ');
    return '<svg class="mk-spark" viewBox="0 0 ' + w + ' ' + h + '" preserveAspectRatio="none"><polyline fill="none" stroke="var(--color-accent)" stroke-width="1.5" points="' + pts + '"/></svg>';
  }

  // ============================================================ ЛИКВИДАЦИИ
  const liq = { events: [], min: new Map(), since: Date.now(), conn: {}, okxSpec: new Map(), assets: new Map(), count: 0 };
  const EXN = { binance: 'Binance', okx: 'OKX', bybit: 'Bybit' };
  function addLiq(ex, symbol, base, side, notional, price, ts) {
    if (!isFinite(notional) || notional <= 0) return; // side: 'long' | 'short' (кто ликвидирован)
    liq.count++;
    liq.events.push({ ex, symbol, side, notional, price, ts });
    if (liq.events.length > 400) liq.events.splice(0, liq.events.length - 400);
    const mk = Math.floor(ts / 60000) * 60000;
    let m = liq.min.get(mk);
    if (!m) { m = { long: 0, short: 0 }; liq.min.set(mk, m); }
    m[side] += notional;
    const cut = Date.now() - 49 * 3600e3;
    if (liq.min.size > 3000) for (const k of liq.min.keys()) if (k < cut) liq.min.delete(k);
    const key = ex + ':' + base;
    const a = liq.assets.get(key) || { ex, base, long: 0, short: 0, n: 0 };
    a[side] += notional; a.n++; liq.assets.set(key, a);
    scheduleLiqRender();
  }
  let liqTimer = 0;
  function scheduleLiqRender() { if (liqTimer) return; liqTimer = setTimeout(() => { liqTimer = 0; if (visible && st.tab === 'liq') render(); }, 800); }

  function wsOpen(name, url, onOpen, onMsg, ping) {
    const c = liq.conn[name] = liq.conn[name] || { state: 'connecting', last: 0, tries: 0 };
    const go = () => {
      let ws;
      try { ws = new WebSocket(url); } catch (e) { c.state = 'error'; setTimeout(go, 10000); return; }
      c.ws = ws; c.state = 'connecting';
      ws.onopen = () => { c.state = 'live'; c.tries = 0; c.last = Date.now(); onOpen(ws); };
      ws.onmessage = (ev) => { c.last = Date.now(); try { onMsg(JSON.parse(ev.data)); } catch (e) { /* не JSON (pong) */ } };
      ws.onerror = () => { c.state = 'error'; };
      ws.onclose = () => { c.state = 'reconnect'; c.tries++; setTimeout(go, Math.min(30000, 2000 * c.tries)); };
    };
    go();
    if (ping) setInterval(() => { if (c.ws && c.ws.readyState === 1) c.ws.send(ping); }, 20000);
    setInterval(() => { if (c.ws && c.ws.readyState === 1 && Date.now() - c.last > 90000 && ping) c.ws.close(); }, 15000);
  }

  let liqStarted = false;
  async function startLiq() {
    if (liqStarted) return; liqStarted = true;
    // Binance USD-M: все символы
    wsOpen('binance', 'wss://fstream.binance.com/market/stream?streams=!forceOrder@arr', () => { }, (m0) => {
      const m = (m0 && m0.data) || m0; const o = m && m.o; if (!o) return;
      const qty = pnum(o.z) || pnum(o.q); const px = pnum(o.ap) || pnum(o.p);
      addLiq('binance', o.s, o.s.replace(/(USDT|USDC|BUSD)$/, ''), o.S === 'SELL' ? 'long' : 'short', qty * px, px, o.T || m.E || Date.now());
    });
    // OKX: все свопы; без спецификации контракта событие пропускаем
    try {
      const j = await getJSON('https://www.okx.com/api/v5/public/instruments?instType=SWAP');
      for (const i of j.data || []) liq.okxSpec.set(i.instId, { ctVal: pnum(i.ctVal), ctMult: pnum(i.ctMult) || 1, usd: i.ctValCcy === 'USD', base: i.uly ? i.uly.split('-')[0] : i.instId.split('-')[0] });
    } catch (e) { /* без спецификации OKX-события пропускаются */ }
    wsOpen('okx', 'wss://ws.okx.com/ws/v5/public', (ws) => ws.send(JSON.stringify({ op: 'subscribe', args: [{ channel: 'liquidation-orders', instType: 'SWAP' }] })), (m) => {
      if (!m.data) return;
      for (const d of m.data) {
        const sp = liq.okxSpec.get(d.instId); if (!sp || !sp.ctVal) continue;
        for (const x of d.details || []) {
          const sz = pnum(x.sz); const px = pnum(x.bkPx); if (!sz || !px) continue;
          const nt = sp.usd ? sz * sp.ctVal : sz * sp.ctVal * sp.ctMult * px;
          const longLiq = x.posSide === 'long' || (x.posSide === 'net' && x.side === 'sell');
          addLiq('okx', d.instId, sp.base, longLiq ? 'long' : 'short', nt, px, +x.ts || Date.now());
        }
      }
    }, 'ping');
    // Bybit: 50 самых торгуемых USDT-фьючерсов
    let syms = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'XRPUSDT', 'DOGEUSDT'];
    try {
      const j = await getJSON('https://api.bybit.com/v5/market/tickers?category=linear');
      syms = j.result.list.filter((x) => /USDT$/.test(x.symbol)).sort((a, b) => pnum(b.turnover24h) - pnum(a.turnover24h)).slice(0, 50).map((x) => x.symbol);
    } catch (e) { /* список по умолчанию */ }
    wsOpen('bybit', 'wss://stream.bybit.com/v5/public/linear', (ws) => {
      for (let i = 0; i < syms.length; i += 10) ws.send(JSON.stringify({ op: 'subscribe', args: syms.slice(i, i + 10).map((s) => 'liquidation.' + s) }));
    }, (m) => {
      if (!m.topic || String(m.topic).indexOf('liquidation.') !== 0 || !m.data) return;
      const arr = Array.isArray(m.data) ? m.data : [m.data];
      for (const d of arr) {
        const sz = pnum(d.size); const px = pnum(d.price);
        addLiq('bybit', d.symbol, d.symbol.replace(/USDT$/, ''), d.side === 'Buy' ? 'long' : 'short', sz * px, px, d.updatedTime || m.ts || Date.now());
      }
    }, '{"op":"ping"}');
  }

  // Данные ликвидаций: сервер (копит постоянно, даже когда страница закрыта) или, если
  // сервер недоступен, локальные потоки браузера (копят только пока страница открыта).
  async function loadLiqServer() {
    try {
      const j = await getJSON(API + '/api/liq?hours=48');
      if (!j || !j.minutes) throw new Error('нет данных');
      liq.server = j; liq.serverTs = Date.now(); liq.serverErr = null;
    } catch (e) { liq.serverErr = e.message; if (Date.now() - (liq.serverTs || 0) > 60000) liq.server = null; }
    if (visible && st.tab === 'liq') render();
  }

  function liqView() {
    if (liq.server) {
      const j = liq.server;
      return {
        src: 'server', covH: j.covered_hours, wins: j.windows, minutes: j.minutes, assets: j.assets,
        events: j.events.map((e) => ({ ex: e.ex, symbol: e.symbol, side: e.side, notional: e.notional, price: e.price, ts: e.ts })).reverse(),
        status: Object.fromEntries(Object.entries(j.status).map(([k, v]) => [k, v.state])), since: j.first_start
      };
    }
    const wins = {};
    for (const w of [1, 4, 12, 24, 48]) { const from = Date.now() - w * 3600e3; let l = 0; let s2 = 0; for (const [k, v] of liq.min) if (k >= from) { l += v.long; s2 += v.short; } wins[w] = { long: l, short: s2 }; }
    const assets = [...liq.assets.values()].sort((a, b) => (b.long + b.short) - (a.long + a.short)).slice(0, 20);
    return {
      src: 'local', covH: (Date.now() - liq.since) / 3600e3, wins, minutes: [...liq.min.entries()].map(([k, v]) => [k, v.long, v.short]),
      assets, events: liq.events.slice(-60).reverse(), status: Object.fromEntries(Object.entries(liq.conn).map(([k, v]) => [k, v.state])), since: liq.since
    };
  }

  function renderLiq() {
    const V = liqView();
    const covH = V.covH;
    const live = Object.values(V.status).some((c) => c === 'live');
    let h = '<section class="mk-card"><header><h3>Ликвидации по рынку</h3><span class="mk-badge" data-s="' + (live ? 'live' : 'wait') + '" title="' + (V.src === 'server' ? 'Копит сервер круглосуточно' : 'Сервер недоступен — копим в браузере, пока страница открыта') + '">' + (V.src === 'server' ? 'сервер · ' : 'браузер · ') + 'собрано с ' + new Date(V.since).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) + ' (' + nf(covH, 1) + ' ч)</span></header>';
    h += '<div class="mk-kv">' + [1, 4, 12, 24, 48].map((w) => { const x = V.wins[w] || { long: 0, short: 0 }; const part = covH < w; return '<div><span>За ' + w + ' ч' + (part ? ' (≥)' : '') + '</span><b>' + (part ? '≥ ' : '') + cmp(x.long + x.short) + ' $</b><i><span class="mk-up">лонги ' + cmp(x.long) + '</span> · <span class="mk-dn">шорты ' + cmp(x.short) + '</span></i></div>'; }).join('') + '</div>';
    h += '<div class="mk-conn">' + Object.keys(EXN).map((k) => { const c = V.status[k]; return '<span class="mk-badge" data-s="' + (c === 'live' ? 'live' : c === 'error' ? 'err' : 'wait') + '">' + EXN[k] + ': ' + (c ? (c === 'live' ? 'поток' : c === 'error' ? 'ошибка' : 'подключение') : '—') + '</span>'; }).join(' ') + '</div>';
    h += '<canvas id="mk-liqchart" class="mk-liqchart" height="160"></canvas>';
    h += '<div class="mk-split"><div class="mk-tbl"><table><thead><tr><th>Биржа</th><th>Актив</th><th>Лонги, $</th><th>Шорты, $</th><th>Шт.</th></tr></thead><tbody>' +
      (V.assets.length ? V.assets.slice(0, 12).map((a) => '<tr><td>' + EXN[a.ex] + '</td><td>' + esc(a.base) + '</td><td class="mk-up">' + cmp(a.long) + '</td><td class="mk-dn">' + cmp(a.short) + '</td><td>' + a.n + '</td></tr>').join('') : '<tr><td colspan="5" class="mk-empty">Событий пока нет — ждём потоки бирж…</td></tr>') + '</tbody></table></div>';
    h += '<div class="mk-tbl"><table><thead><tr><th>Время</th><th>Биржа</th><th>Символ</th><th>Ликвидирован</th><th>Цена</th><th>Сумма, $</th></tr></thead><tbody>' +
      (V.events.length ? V.events.slice(0, 40).map((e) => '<tr><td>' + new Date(e.ts).toLocaleTimeString('ru-RU') + '</td><td>' + EXN[e.ex] + '</td><td>' + esc(e.symbol) + '</td><td class="' + (e.side === 'long' ? 'mk-up' : 'mk-dn') + '">' + (e.side === 'long' ? 'лонг' : 'шорт') + '</td><td>' + nf(e.price, e.price < 10 ? 4 : 2) + '</td><td>' + cmp(e.notional) + '</td></tr>').join('') : '<tr><td colspan="6" class="mk-empty">—</td></tr>') + '</tbody></table></div></div>';
    h += '<p class="mk-note">Лонги — ликвидированы длинные позиции (ордер ликвидации продаёт). Binance отдаёт не больше одной ликвидации в секунду на символ — суммы занижены; поток OKX по документации неполный; Bybit — только 50 самых торгуемых USDT-фьючерсов. За окна, которых ещё нет в собранной истории, суммы помечены «≥».</p></section>';
    return h;
  }

  function drawLiqChart() {
    const cv = $('#mk-liqchart'); if (!cv) return;
    const V = liqView();
    const byMin = new Map(V.minutes.map((m) => [m[0], m]));
    const dpr = window.devicePixelRatio || 1; const W = cv.clientWidth; const H = 160;
    cv.width = W * dpr; cv.height = H * dpr;
    const ctx = cv.getContext('2d'); ctx.scale(dpr, dpr);
    const N = 120; const now = Math.floor(Date.now() / 60000) * 60000;
    const bars = []; let mx = 1;
    for (let i = N - 1; i >= 0; i--) { const t = now - i * 60000; const m = byMin.get(t) || [t, 0, 0]; bars.push({ t, l: m[1], s: m[2] }); mx = Math.max(mx, m[1], m[2]); }
    const cs = getComputedStyle(document.body);
    const up = cs.getPropertyValue('--color-up') || '#2ecc71'; const dn = cs.getPropertyValue('--color-down') || '#ff5b6b';
    const mid = H / 2 - 8; const bw = (W - 50) / N;
    ctx.fillStyle = '#8a8f98'; ctx.font = '10px monospace';
    ctx.fillText('лонги ↑', 4, 12); ctx.fillText('шорты ↓', 4, H - 14);
    ctx.strokeStyle = 'rgba(255,255,255,.12)'; ctx.beginPath(); ctx.moveTo(0, mid + 8); ctx.lineTo(W, mid + 8); ctx.stroke();
    bars.forEach((b, i) => {
      const x = 46 + i * bw;
      ctx.fillStyle = dn.trim(); ctx.fillRect(x, mid + 8 - b.l / mx * (mid - 8), Math.max(1, bw - 1), b.l / mx * (mid - 8));
      ctx.fillStyle = up.trim(); ctx.fillRect(x, mid + 8, Math.max(1, bw - 1), b.s / mx * (mid - 8));
    });
    ctx.fillStyle = '#8a8f98'; ctx.fillText('макс ' + cmp(mx) + ' $/мин', W - 110, 12);
    ctx.fillText('−2 ч', 46, H - 2); ctx.fillText('сейчас', W - 40, H - 2);
  }

  // ============================================================ СКРИНЕР
  const scr = { rows: [], ts: 0, err: null, busy: false };
  async function loadScreener() {
    if (scr.busy) return; scr.busy = true;
    const rows = []; const errs = [];
    const jobs = [
      (async () => {
        const [t, p] = await Promise.all([getJSON('https://fapi.binance.com/fapi/v1/ticker/24hr'), getJSON('https://fapi.binance.com/fapi/v1/premiumIndex')]);
        const fund = new Map(p.map((x) => [x.symbol, pnum(x.lastFundingRate)]));
        for (const x of t) if (/USDT$/.test(x.symbol)) rows.push({ ex: 'binance', symbol: x.symbol, price: pnum(x.lastPrice), chg: pnum(x.priceChangePercent), vol: pnum(x.quoteVolume), fund: fund.get(x.symbol) == null ? null : fund.get(x.symbol) * 100, oi: null, chart: true });
      })(),
      (async () => {
        const j = await getJSON('https://api.bybit.com/v5/market/tickers?category=linear');
        for (const x of j.result.list) if (/USDT$/.test(x.symbol)) rows.push({ ex: 'bybit', symbol: x.symbol, price: pnum(x.lastPrice), chg: pnum(x.price24hPcnt) === null ? null : pnum(x.price24hPcnt) * 100, vol: pnum(x.turnover24h), fund: pnum(x.fundingRate) === null ? null : pnum(x.fundingRate) * 100, oi: pnum(x.openInterestValue) });
      })(),
      (async () => {
        const j = await getJSON('https://www.okx.com/api/v5/market/tickers?instType=SWAP');
        for (const x of j.data) if (/-USDT-SWAP$/.test(x.instId)) { const last = pnum(x.last); const o = pnum(x.open24h); rows.push({ ex: 'okx', symbol: x.instId.replace('-SWAP', ''), price: last, chg: last && o ? (last / o - 1) * 100 : null, vol: pnum(x.volCcy24h) !== null && last ? pnum(x.volCcy24h) * last : null, fund: null, oi: null }); }
      })()
    ];
    const res = await Promise.allSettled(jobs);
    res.forEach((r, i) => { if (r.status === 'rejected') errs.push(['Binance', 'Bybit', 'OKX'][i] + ': ' + r.reason.message); });
    scr.busy = false;
    if (!rows.length) { scr.err = errs.join('; ') || 'нет данных'; scr.ts = 0; } else { scr.rows = rows; scr.ts = Date.now(); scr.err = errs.length ? errs.join('; ') : null; }
    if (visible && st.tab === 'screener') render();
  }

  function renderScreener() {
    const f = st.scr;
    const rows = scr.rows.filter((r) =>
      (f.ex === 'all' || r.ex === f.ex) &&
      (r.vol === null || r.vol >= f.minVol * 1e6) &&
      (!f.minChg || (r.chg !== null && Math.abs(r.chg) >= f.minChg)) &&
      (f.fMin === '' || (r.fund !== null && r.fund >= +f.fMin)) &&
      (f.fMax === '' || (r.fund !== null && r.fund <= +f.fMax)) &&
      (!f.q || r.symbol.toLowerCase().indexOf(f.q.toLowerCase()) >= 0));
    const key = f.sort;
    rows.sort((a, b) => { const x = a[key]; const y = b[key]; if (x === null || x === undefined) return 1; if (y === null || y === undefined) return -1; return typeof x === 'string' ? x.localeCompare(y) * f.dir : (x - y) * f.dir; });
    const th = (k, t) => '<th data-sort="' + k + '" class="mk-sortable">' + t + (f.sort === k ? (f.dir < 0 ? ' ↓' : ' ↑') : '') + '</th>';
    let h = '<section class="mk-card"><header><h3>Скринер фьючерсов (USDT)</h3>' + (scr.err && !scr.rows.length ? '<span class="mk-badge" data-s="err">ошибка</span>' : '<span class="mk-badge" data-s="' + (scr.ts && Date.now() - scr.ts < 90000 ? 'live' : 'stale') + '">' + (scr.ts ? new Date(scr.ts).toLocaleTimeString('ru-RU') : 'загрузка…') + ' · строк ' + rows.length + '</span>') + '</header>';
    h += '<div class="mk-filters">' +
      '<label>Биржа <select data-f="ex">' + [['all', 'Все'], ['binance', 'Binance'], ['bybit', 'Bybit'], ['okx', 'OKX']].map((o) => '<option value="' + o[0] + '"' + (f.ex === o[0] ? ' selected' : '') + '>' + o[1] + '</option>').join('') + '</select></label>' +
      '<label>Оборот ≥ <input data-f="minVol" type="number" min="0" step="1" value="' + f.minVol + '"> млн $</label>' +
      '<label>|Изм. 24 ч| ≥ <input data-f="minChg" type="number" min="0" step="0.5" value="' + f.minChg + '"> %</label>' +
      '<label>Funding от <input data-f="fMin" type="number" step="0.005" value="' + f.fMin + '"> до <input data-f="fMax" type="number" step="0.005" value="' + f.fMax + '"> %</label>' +
      '<label>Поиск <input data-f="q" type="text" value="' + esc(f.q) + '" placeholder="BTC"></label></div>';
    if (scr.err) h += '<p class="mk-err">Часть источников недоступна: ' + esc(scr.err) + '</p>';
    h += '<div class="mk-tbl mk-tall"><table><thead><tr>' + th('ex', 'Биржа') + th('symbol', 'Символ') + th('price', 'Цена') + th('chg', '24 ч, %') + th('vol', 'Оборот, $') + th('fund', 'Funding, %') + th('oi', 'OI, $') + '</tr></thead><tbody>' +
      rows.slice(0, 300).map((r) => '<tr' + (r.chart ? ' class="mk-click" data-open="' + r.symbol + '" title="Открыть график"' : '') + '><td>' + EXN[r.ex] + '</td><td>' + esc(r.symbol) + '</td><td>' + nf(r.price, r.price < 1 ? 5 : r.price < 100 ? 3 : 2) + '</td><td class="' + cls(r.chg) + '">' + sgn(r.chg, 2) + '</td><td>' + cmp(r.vol) + '</td><td class="' + cls(r.fund) + '">' + sgn(r.fund, 4) + '</td><td>' + cmp(r.oi) + '</td></tr>').join('') + '</tbody></table></div>';
    h += '<p class="mk-note">Исследовательский фильтр, а не сигнал и не обещание прибыли. «—» — биржа не отдаёт значение в общем списке (OI есть только у Bybit; funding нет у OKX). Клик по строке Binance открывает график. Обновление раз в 30 с.</p></section>';
    return h;
  }

  // ============================================================ КАЛЕНДАРЬ
  const IMP = { Low: 1, Medium: 2, High: 3 };
  async function loadCal() {
    try {
      const j = await getJSON(API + '/api/calendar');
      if (j.error) throw new Error(j.error);
      setMod('cal', { ts: Date.now(), err: null, stale: 1800, data: j });
    } catch (e) { setMod('cal', { err: e.message + (API || location.protocol === 'file:' ? '' : '') }); }
  }
  function renderCal() {
    const m = mod.cal; const f = st.cal;
    let body = '';
    if (m && m.data) {
      const list = (m.data.events || []).filter((e) => (!f.country || e.country === f.country) && (IMP[e.impact] || 0) >= IMP[f.impact]);
      const countries = [...new Set((m.data.events || []).map((e) => e.country))].sort();
      body = '<div class="mk-filters"><label>Страна <select data-c="country"><option value="">Все</option>' + countries.map((c) => '<option' + (f.country === c ? ' selected' : '') + '>' + c + '</option>').join('') + '</select></label>' +
        '<label>Важность от <select data-c="impact">' + ['Low', 'Medium', 'High'].map((c) => '<option value="' + c + '"' + (f.impact === c ? ' selected' : '') + '>' + { Low: 'низкая', Medium: 'средняя', High: 'высокая' }[c] + '</option>').join('') + '</select></label></div>' +
        '<div class="mk-tbl mk-tall mk-left"><table><thead><tr><th>Время</th><th>Страна</th><th>Важность</th><th>Событие</th><th>Прогноз</th><th>Пред.</th></tr></thead><tbody>' +
        (list.length ? list.map((e) => { const t = new Date(e.date); return '<tr class="' + (t < Date.now() ? 'mk-past' : '') + '"><td>' + t.toLocaleString('ru-RU', { weekday: 'short', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) + '</td><td>' + esc(e.country) + '</td><td class="mk-imp-' + e.impact + '">' + { Low: 'низкая', Medium: 'средняя', High: 'высокая', Holiday: 'праздник' }[e.impact] + '</td><td>' + esc(e.title) + '</td><td>' + esc(e.forecast || '—') + '</td><td>' + esc(e.previous || '—') + '</td></tr>'; }).join('') : '<tr><td colspan="6" class="mk-empty">По фильтру событий нет</td></tr>') + '</tbody></table></div>';
      if (m.data.stale) body += '<p class="mk-err">Показана сохранённая копия от ' + new Date(m.data.fetched * 1000).toLocaleString('ru-RU') + ' — источник сейчас недоступен.</p>';
    }
    return card('Календарь событий (Forex Factory, текущая неделя)', m, body, 'Время показано локальное. Экспорт Forex Factory ограничивает частоту запросов, поэтому сервер обновляет его не чаще раза в 10 минут.');
  }

  // ============================================================ ядро страницы
  let visible = false; let inited = false; const timers = [];
  function render() {
    if (!visible) return;
    const body = $('#mk-body'); if (!body) return;
    if (document.activeElement && body.contains(document.activeElement) && /INPUT/.test(document.activeElement.tagName) && st.tab === 'screener' && document.activeElement.type === 'text') return;
    const sc = body.scrollTop;
    body.innerHTML = st.tab === 'context' ? renderContext() : st.tab === 'liq' ? renderLiq() : st.tab === 'screener' ? renderScreener() : renderCal();
    body.scrollTop = sc;
    $$('.mk-tab').forEach((b) => b.setAttribute('aria-pressed', b.dataset.tab === st.tab ? 'true' : 'false'));
    if (st.tab === 'liq') drawLiqChart();
  }

  function refreshAll() {
    if (st.tab === 'context') { loadFng(); loadPrem(); loadOptions(); loadHl(); loadWhales(); loadDepth(); }
    if (st.tab === 'screener') loadScreener();
    if (st.tab === 'cal' && (!mod.cal || !mod.cal.ts || Date.now() - mod.cal.ts > 300000)) loadCal();
  }

  function bind() {
    $$('.mk-tab').forEach((b) => b.addEventListener('click', () => { st.tab = b.dataset.tab; save(); if (st.tab === 'liq') loadLiqServer(); refreshAll(); render(); }));
    const body = $('#mk-body');
    body.addEventListener('click', (e) => {
      const seg = e.target.closest('[data-seg]button, .mk-seg button');
      if (seg) {
        const k = seg.parentElement.dataset.seg; st[k] = seg.dataset.v; save();
        if (k === 'coin') { mod.prem = null; loadPrem(); } else if (k === 'depthCoin') { mod.depth = null; loadDepth(); } else { mod.opt = null; loadOptions(); }
        render(); return;
      }
      const sort = e.target.closest('[data-sort]');
      if (sort) { const k = sort.dataset.sort; if (st.scr.sort === k) st.scr.dir *= -1; else { st.scr.sort = k; st.scr.dir = k === 'ex' || k === 'symbol' ? 1 : -1; } save(); render(); return; }
      const row = e.target.closest('[data-open]');
      if (row && window.CTApp && window.CTApp.openChart) window.CTApp.openChart(row.dataset.open);
    });
    body.addEventListener('change', (e) => {
      const t = e.target;
      if (t.dataset.f) { st.scr[t.dataset.f] = t.type === 'number' ? (t.value === '' ? '' : +t.value) : t.value; if (t.dataset.f === 'minVol' || t.dataset.f === 'minChg') st.scr[t.dataset.f] = +t.value || 0; save(); render(); }
      if (t.dataset.c) { st.cal[t.dataset.c] = t.value; save(); render(); }
    });
    body.addEventListener('input', (e) => { const t = e.target; if (t.dataset.f === 'q') { st.scr.q = t.value; save(); clearTimeout(bind.qt); bind.qt = setTimeout(() => { const pos = t.selectionStart; render(); const n = $('[data-f="q"]'); if (n) { n.focus(); n.setSelectionRange(pos, pos); } }, 250); } });
    window.addEventListener('resize', () => { if (visible && st.tab === 'liq') drawLiqChart(); });
  }

  function show() {
    visible = true;
    if (!inited) { inited = true; bind(); }
    loadLiqServer();
    setTimeout(() => { if (!liq.server) startLiq(); }, 4000); // запасной вариант: копим в браузере
    timers.push(setInterval(() => { if (st.tab === 'liq') loadLiqServer(); }, 10000));
    refreshAll(); render();
    timers.push(setInterval(() => { if (st.tab === 'context') { loadPrem(); loadWhales(); loadDepth(); } }, 15000));
    timers.push(setInterval(() => { if (st.tab === 'context') { loadFng(); loadOptions(); loadHl(); } }, 300000));
    timers.push(setInterval(() => { if (st.tab === 'screener') loadScreener(); }, 30000));
    timers.push(setInterval(() => { if (st.tab === 'cal') loadCal(); }, 600000));
    timers.push(setInterval(() => { if (st.tab === 'liq') drawLiqChart(); }, 5000));
  }
  function hide() { visible = false; while (timers.length) clearInterval(timers.pop()); }

  window.CTMarket = { show, hide, get liq() { return liq; } };
})();
