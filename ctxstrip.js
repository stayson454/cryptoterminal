/* Лента контекста над графиком (по монете): funding четырёх бирж, базис, премии Coinbase/Корея, F&G,
   открытый интерес и его изменения, сигнал OI, DVOL / P/C / RR25 (Deribit), киты Hyperliquid, ближайшее событие.
   Нет данных → «—», а не 0. Каждый источник грузится отдельно: упавший не гасит остальные. Кэш 60 с на монету. */
(function () {
  'use strict';
  const cfg = window.CT_CONFIG || {};
  const staticHost = /\.github\.io$/.test(location.hostname) || location.protocol === 'file:';
  const API = staticHost ? String(cfg.marginApi || '').replace(/\/+$/, '') : '';
  const cache = new Map();
  const TTL = 60000;

  async function j(url, opt) {
    const r = await fetch(url, Object.assign({ cache: 'no-store' }, opt || {}));
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  }
  const num = (v) => { const x = parseFloat(v); return isFinite(x) ? x : null; };
  const pct = (a, b) => (a && b ? (a / b - 1) * 100 : null);

  /** Ряды открытого интереса в монетах по часам (последние 26 точек); ключ — час (мс). */
  async function oiBinance(c) {
    const h = await j('https://fapi.binance.com/futures/data/openInterestHist?symbol=' + c + 'USDT&period=1h&limit=26');
    return h.map((x) => [+x.timestamp, num(x.sumOpenInterest)]);
  }
  async function oiBybit(c) {
    const h = await j('https://api.bybit.com/v5/market/open-interest?category=linear&symbol=' + c + 'USDT&intervalTime=1h&limit=26');
    return ((h.result && h.result.list) || []).map((x) => [+x.timestamp, num(x.openInterest)]).reverse();
  }
  // OKX: история OI не отдаётся браузеру (нет CORS), поэтому в сумму входят Binance и Bybit

  async function load(c) {
    const out = {
      ts: Date.now(), coin: c,
      funding: { bin: null, byb: null, okx: null, hl: null }, basis: null,
      cb: null, kr: null, fng: null, fngText: null,
      oi: null, oiN: 0, oi1h: null, oi24h: null, sig1h: null, sig4h: null,
      dvol: null, pc: null, rr7: null,
      whale: null, event: null
    };
    let px1h = null; let px4h = null; let pxNow = null;
    const tasks = [
      j('https://fapi.binance.com/fapi/v1/premiumIndex?symbol=' + c + 'USDT').then((p) => {
        out.funding.bin = num(p.lastFundingRate);
        const mk = num(p.markPrice); const ix = num(p.indexPrice);
        out.basis = mk && ix ? (mk / ix - 1) * 100 : null;
      }),
      j('https://api.bybit.com/v5/market/tickers?category=linear&symbol=' + c + 'USDT').then((t) => {
        const x = t.result && t.result.list && t.result.list[0]; if (x) out.funding.byb = num(x.fundingRate);
      }),
      j('https://www.okx.com/api/v5/public/funding-rate?instId=' + c + '-USDT-SWAP').then((t) => {
        const x = t.data && t.data[0]; if (x) out.funding.okx = num(x.fundingRate);
      }),
      j('https://api.hyperliquid.xyz/info', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'metaAndAssetCtxs' }) }).then((r) => {
        const i = r[0].universe.findIndex((u) => u.name === c);
        if (i >= 0) { const f = num(r[1][i].funding); out.funding.hl = f === null ? null : f * 8; }   // у HL ставка за час → за 8 ч
      }),
      // премии: Coinbase (USD) и Upbit (KRW) к споту Binance
      (async () => {
        const [bn, cb] = await Promise.allSettled([
          j('https://api.binance.com/api/v3/ticker/price?symbol=' + c + 'USDT'),
          j('https://api.exchange.coinbase.com/products/' + c + '-USD/ticker')
        ]);
        const ref = bn.status === 'fulfilled' ? num(bn.value.price) : null;
        if (ref && cb.status === 'fulfilled') out.cb = (num(cb.value.price) / ref - 1) * 100;
        try {
          const u = await j('https://api.upbit.com/v1/ticker?markets=KRW-' + c + ',KRW-USDT');
          const a = u.find((x) => x.market === 'KRW-' + c); const t = u.find((x) => x.market === 'KRW-USDT');
          if (a && t && ref) out.kr = (a.trade_price / t.trade_price / ref - 1) * 100;
        } catch (e) { /* нет пары на Upbit */ }
      })(),
      j('https://api.alternative.me/fng/?limit=1').then((f) => {
        const x = f.data && f.data[0]; if (x) { out.fng = +x.value; out.fngText = x.value_classification; }
      }),
      // открытый интерес на трёх биржах + цена (для сигнала)
      (async () => {
        const [k, ...series] = await Promise.allSettled([
          j('https://fapi.binance.com/fapi/v1/klines?symbol=' + c + 'USDT&interval=1h&limit=6'),
          oiBinance(c), oiBybit(c)
        ]);
        if (k.status === 'fulfilled' && k.value.length >= 5) {
          const cl = k.value.map((x) => +x[4]);
          pxNow = cl[cl.length - 1]; px1h = cl[cl.length - 2]; px4h = cl[cl.length - 5];
        }
        const ok = series.filter((s) => s.status === 'fulfilled' && s.value.length >= 5).map((s) => s.value);
        if (!ok.length) return;
        out.oiN = ok.length;
        // суммируем по часам, общим для всех бирж с историей
        const maps = ok.map((arr) => new Map(arr.map((x) => [Math.round(x[0] / 3600e3), x[1]])));
        const hours = [...maps[0].keys()].filter((h) => maps.every((m) => m.has(h))).sort((a, b) => a - b);
        const tot = hours.map((h) => maps.reduce((s, m) => s + m.get(h), 0));
        if (tot.length >= 5) {
          const last = tot[tot.length - 1];
          out.oi = last;
          out.oi1h = pct(last, tot[tot.length - 2]);
          out.oi4h = pct(last, tot[tot.length - 5]);
          out.oi24h = tot.length >= 25 ? pct(last, tot[tot.length - 25]) : null;
        }
      })(),
      (window.CTOpt && (c === 'BTC' || c === 'ETH') ? window.CTOpt.compute(c).then((o) => {
        out.dvol = o.dvol; out.pc = o.pcOi; out.rr7 = o.c7 ? o.c7.rr : null;
      }) : Promise.resolve()),
      j(API + '/api/hl').then((h) => {
        const n = (h.net || []).find((x) => x.coin === c);
        out.whale = n ? { net: n.net, long: n.long, short: n.short, n: n.n } : null;
      }),
      j(API + '/api/oi?coin=' + c + '&hours=25').then((o) => {
        const rows = o.rows || [];
        if (!rows.length) return;
        const sum = (r) => Object.values(r[1]).reduce((a, b) => a + b, 0);
        const last = rows[rows.length - 1];
        out.oiAll = sum(last); out.oiAllN = Object.keys(last[1]).length;
        const ago = rows.find((r) => r[0] >= last[0] - 3600e3 - 90e3);
        if (ago && last[0] - ago[0] >= 3300e3) out.oiAll1h = pct(out.oiAll, sum(ago));
      }).catch(() => {}),
      j(API + '/api/calendar').then((cal) => {
        const now = Date.now();
        const list = (cal.events || cal || []).map((e) => ({ t: new Date(e.date || e.time || e.ts).getTime(), title: e.title || e.name, impact: String(e.impact || '').toLowerCase(), country: e.country })).filter((e) => e.t > now && /high/.test(e.impact) && (!e.country || e.country === 'USD')).sort((a, b) => a.t - b.t);
        if (list[0]) out.event = list[0];
      })
    ];
    await Promise.allSettled(tasks);
    // сигнал OI: направление цены × направление OI
    const sig = (dp, doi) => {
      if (dp === null || doi === null) return null;
      if (Math.abs(dp) < 0.15 || Math.abs(doi) < 0.15) return { t: 'нет чёткого сигнала', k: '' };
      if (dp > 0 && doi > 0) return { t: 'лонги открываются', k: 'up' };
      if (dp > 0 && doi < 0) return { t: 'шорты закрываются', k: 'up' };
      if (dp < 0 && doi > 0) return { t: 'шорты открываются', k: 'dn' };
      return { t: 'лонги закрываются', k: 'dn' };
    };
    out.sig1h = sig(pxNow && px1h ? pct(pxNow, px1h) : null, out.oi1h);
    out.sig4h = sig(pxNow && px4h ? pct(pxNow, px4h) : null, out.oi4h);
    return out;
  }

  function get(coin, onReady) {
    let e = cache.get(coin);
    if (!e) { e = { data: null, loading: false }; cache.set(coin, e); }
    const fresh = e.data && Date.now() - e.data.ts < TTL;
    if (!fresh && !e.loading) {
      e.loading = true;
      load(coin).then((d) => { e.data = d; }).catch(() => { /* оставляем прежнее */ }).then(() => { e.loading = false; if (onReady) onReady(); });
    }
    return e.data;
  }

  // ---------- отображение
  const f = (v, n) => (v === null || v === undefined || !isFinite(v) ? '—' : v.toLocaleString('ru-RU', { minimumFractionDigits: n, maximumFractionDigits: n }));
  const sg = (v, n, suf) => (v === null || v === undefined || !isFinite(v) ? '—' : (v > 0 ? '+' : v < 0 ? '−' : '') + f(Math.abs(v), n) + (suf || ''));
  const cl = (v) => (v > 0 ? 'up' : v < 0 ? 'dn' : '');
  const cmp = (v) => (v === null || v === undefined || !isFinite(v) ? '—' : Math.abs(v) >= 1e9 ? f(v / 1e9, 2) + ' B' : Math.abs(v) >= 1e6 ? f(v / 1e6, 1) + ' M' : Math.abs(v) >= 1e3 ? f(v / 1e3, 0) + ' k' : f(v, 0));
  const it = (label, val, k, title) => '<span class="cx-i" title="' + String(title || '').replace(/"/g, '&quot;') + '"><i>' + label + '</i> <b class="' + (k || '') + '">' + val + '</b></span>';

  function untilText(t) {
    const m = Math.max(0, Math.round((t - Date.now()) / 60000));
    const d = Math.floor(m / 1440); const h = Math.floor((m % 1440) / 60); const mm = m % 60;
    return (d ? d + ' д ' : '') + h + ':' + String(mm).padStart(2, '0');
  }

  function html(coin, d) {
    if (!d) return '<span class="cx-i"><i>Контекст ' + coin + ': загрузка…</i></span>';
    const fu = d.funding;
    const fnd = (v) => sg(v === null ? null : v * 100, 4, '');
    let h = '';
    h += it('Funding 8ч', 'Bin ' + fnd(fu.bin) + ' Byb ' + fnd(fu.byb) + ' OKX ' + fnd(fu.okx) + ' HL ' + fnd(fu.hl), '', 'Ставка финансирования за 8 часов, %: плюс — лонги платят шортам. HL — часовая ставка ×8.');
    h += it('Базис', sg(d.basis, 3, ' %'), cl(d.basis), 'Mark / Index − 1 (Binance перпетуал)');
    h += it('Coinbase', sg(d.cb, 3, ' %'), cl(d.cb), 'Цена ' + d.coin + ' на Coinbase (USD) к споту Binance (USDT); плюс — американцы платят больше');
    h += it('Корея', sg(d.kr, 2, ' %'), cl(d.kr), 'Upbit в KRW по курсу KRW-USDT к споту Binance');
    h += it('F&G', d.fng === null ? '—' : d.fng + ' ' + (d.fngText || ''), '', 'Индекс страха и жадности alternative.me, 0 — крайний страх, 100 — крайняя жадность');
    h += it('OI', d.oi === null ? '—' : cmp(d.oi) + ' ' + d.coin, '', 'Открытый интерес перпетуалов в монетах; бирж с историей: ' + d.oiN + ' (Binance и Bybit; у остальных бирж история недоступна из браузера)');
    if (d.oiAll) h += it('OI все биржи', cmp(d.oiAll) + ' $' + (d.oiAll1h !== undefined && d.oiAll1h !== null ? ' ' + sg(d.oiAll1h, 2, ' %') : ''), d.oiAll1h > 0 ? 'up' : d.oiAll1h < 0 ? 'dn' : '', 'Сумма открытого интереса ' + d.oiAllN + ' бирж (Binance, Bybit, OKX, Bitget, Gate, Hyperliquid) в $; записывает наш сервер, изменение за час появляется, когда накоплен час данных');
    h += it('1ч', sg(d.oi1h, 2, ' %'), cl(d.oi1h), 'Изменение OI за час');
    h += it('24ч', sg(d.oi24h, 2, ' %'), cl(d.oi24h), 'Изменение OI за 24 часа');
    if (d.sig1h || d.sig4h) {
      h += it('Сигнал OI', (d.sig1h ? '1ч ' + d.sig1h.t : '') + (d.sig4h ? ' · 4ч ' + d.sig4h.t : ''), d.sig1h ? d.sig1h.k : '', 'Цена вверх + OI вверх — лонги открываются; цена вверх + OI вниз — шорты закрываются; цена вниз + OI вверх — шорты открываются; цена вниз + OI вниз — лонги закрываются. Это описание, а не прогноз.');
    }
    if (d.dvol !== null || d.pc !== null || d.rr7 !== null) {
      h += it('DVOL', f(d.dvol, 1), '', 'Индекс волатильности Deribit');
      h += it('P/C', f(d.pc, 2), '', 'Путы/коллы по открытому интересу, Deribit');
      h += it('RR25 7д', sg(d.rr7, 1, ''), cl(d.rr7), 'Risk reversal 25Δ с постоянным сроком 7 дней; минус — путы дороже коллов');
    }
    if (d.whale) h += it('Киты', sg(d.whale.net / 1e6, 1, ' M$') + ' (' + d.whale.n + ' поз.)', cl(d.whale.net), 'Нетто отслеживаемых кошельков Hyperliquid: лонги ' + cmp(d.whale.long) + ' $ / шорты ' + cmp(d.whale.short) + ' $. Это не весь рынок.');
    if (d.event) h += it('Событие', (d.event.title || '').slice(0, 28) + ' через ' + untilText(d.event.t), '', 'Ближайшее важное событие календаря (USD)');
    return h;
  }

  window.CTCtx = { get, html };
})();
