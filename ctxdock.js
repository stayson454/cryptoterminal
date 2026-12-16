/* Раздел «Контекст» в правой панели: сворачиваемые блоки (ликвидации рынка, киты Hyperliquid,
   опционы Deribit по экспирациям, ключевые уровни карты ликвидаций). Данные те же, что на странице «Контекст рынка». */
(function () {
  'use strict';
  const cfg = window.CT_CONFIG || {};
  const staticHost = /\.github\.io$/.test(location.hostname) || location.protocol === 'file:';
  const API = staticHost ? String(cfg.marginApi || '').replace(/\/+$/, '') : '';
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const f = (v, n) => (v === null || v === undefined || !isFinite(v) ? '—' : v.toLocaleString('ru-RU', { minimumFractionDigits: n || 0, maximumFractionDigits: n || 0 }));
  const sg = (v, n) => (v === null || v === undefined || !isFinite(v) ? '—' : (v > 0 ? '+' : v < 0 ? '−' : '') + f(Math.abs(v), n));
  const cmp = (v) => (v === null || v === undefined || !isFinite(v) ? '—' : Math.abs(v) >= 1e9 ? f(v / 1e9, 2) + ' B' : Math.abs(v) >= 1e6 ? f(v / 1e6, 1) + ' M' : Math.abs(v) >= 1e3 ? f(v / 1e3, 0) + ' k' : f(v, 0));
  const cl = (v) => (v > 0 ? 'up' : v < 0 ? 'dn' : '');
  const ago = (t) => { const m = Math.round((Date.now() - t) / 60000); return m < 1 ? 'сейчас' : m < 60 ? m + ' мин' : Math.round(m / 60) + ' ч'; };

  window.CTViz = Object.assign({ bigMin: 0, bigAlpha: 0.32, liqMin: 200000 }, (() => { try { return JSON.parse(localStorage.getItem('cryptoterminal.viz')) || {}; } catch (e) { return {}; } })());
  const S = { liq: null, hl: null, opt: null, optCoin: null, open: { liq: true, tape: true, set: false, whales: false, opt: false, lvl: true }, err: {} };
  let root = null; let coin = 'BTC'; let timer = null; let loading = {};

  async function getJ(u) { const r = await fetch(u, { cache: 'no-store' }); if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); }

  async function loadAll() {
    const jobs = [];
    if (!loading.liq) { loading.liq = true; jobs.push(getJ(API + '/api/liq?hours=24').then((d) => { S.liq = d; S.err.liq = null; }).catch((e) => { S.err.liq = e.message; }).then(() => { loading.liq = false; })); }
    if (!loading.hl) { loading.hl = true; jobs.push(getJ(API + '/api/hl').then((d) => { S.hl = d; S.err.hl = null; }).catch((e) => { S.err.hl = e.message; }).then(() => { loading.hl = false; })); }
    if (window.CTOpt && (coin === 'BTC' || coin === 'ETH') && !loading.opt && (S.optCoin !== coin || !S.opt || Date.now() - S.opt.ts > 300000)) {
      loading.opt = true;
      jobs.push(window.CTOpt.compute(coin).then((d) => { S.opt = { ts: Date.now(), d }; S.optCoin = coin; S.err.opt = null; }).catch((e) => { S.err.opt = e.message; }).then(() => { loading.opt = false; }));
    }
    await Promise.allSettled(jobs);
    render();
  }

  function sec(key, title, meta, body) {
    return '<details class="cd-sec" data-k="' + key + '"' + (S.open[key] ? ' open' : '') + '><summary><span>' + title + '</span><i>' + (meta || '') + '</i></summary><div class="cd-body">' + body + '</div></details>';
  }
  const wait = (k) => '<div class="cd-empty">' + (S.err[k] ? 'нет данных (' + esc(S.err[k]) + ')' : 'загрузка…') + '</div>';

  function render() {
    if (!root) return;
    let h = '';
    // ликвидации рынка
    {
      const d = S.liq; let b = wait('liq'); let meta = '';
      if (d) {
        meta = Object.keys(d.status || {}).length + ' бирж · ' + f(d.covered_hours, 1) + ' ч данных';
        const rows = ['1', '4', '12', '24'].map((w) => { const x = d.windows[w] || { long: 0, short: 0 }; const part = d.covered_hours + 0.05 < +w; return '<tr><td>' + w + ' ч</td><td class="dn">' + (part ? '≥ ' : '') + cmp(x.long) + '</td><td class="up">' + (part ? '≥ ' : '') + cmp(x.short) + '</td></tr>'; }).join('');
        b = '<table class="cd-t"><thead><tr><th></th><th>лонги</th><th>шорты</th></tr></thead><tbody>' + rows + '</tbody></table>' +
          '<div class="cd-note">«≥» — сервер накопил меньше данных, чем окно. Binance, OKX и Bybit; считается с момента старта сборщика.</div>';
      }
      h += sec('liq', 'Ликвидации по рынку', meta, b);
    }
    // лента крупных заявок активного графика
    {
      const e = window.CTApp && window.CTApp.engine;
      const all = e && e.bigOrders ? e.bigOrders.filter((o) => o.notional >= 250000).slice(-14).reverse() : [];
      const tm = (t) => new Date(t).toTimeString().slice(0, 8);
      const b = all.length ? '<table class="cd-t"><thead><tr><th>Время</th><th>Сторона</th><th>Цена</th><th>Сумма</th></tr></thead><tbody>' +
        all.map((o) => '<tr><td>' + tm(o.t) + '</td><td class="' + (o.buy ? 'up' : 'dn') + '">' + (o.buy ? 'покупка' : 'продажа') + '</td><td>' + f(o.price, 1) + '</td><td>' + cmp(o.notional) + ' $</td></tr>').join('') + '</tbody></table>' +
        '<div class="cd-note">Сведённые рыночные заявки от 250 тыс. $ на графике, который открыт сейчас.</div>' : '<div class="cd-empty">крупных заявок пока нет (лента копится, пока график открыт)</div>';
      h += sec('tape', 'Лента крупных заявок', e ? e.symbol : '', b);
    }
    // настройки слоёв
    {
      const V = window.CTViz;
      const opt = (arr, cur, fmt) => arr.map((x) => '<option value="' + x + '"' + (+x === +cur ? ' selected' : '') + '>' + fmt(x) + '</option>').join('');
      const b = '<div class="cd-set"><label>Крупные заявки: минимум <select data-viz="bigMin">' + opt([0, 250000, 500000, 1000000, 2000000], V.bigMin, (x) => x ? cmp(x) + ' $' : 'авто') + '</select></label>' +
        '<label>Заливка кругов <select data-viz="bigAlpha">' + opt([0.15, 0.32, 0.5, 0.7], V.bigAlpha, (x) => Math.round(x * 100) + ' %') + '</select></label>' +
        '<label>Ромбы ликвидаций: минимум <select data-viz="liqMin">' + opt([50000, 200000, 500000, 1000000], V.liqMin, (x) => cmp(x) + ' $') + '</select></label></div>';
      h += sec('set', 'Настройки слоёв', '', b);
    }
    // киты
    {
      const d = S.hl; let b = wait('hl'); let meta = '';
      if (d) {
        const trades = (d.big_trades || []).slice(0, 12);
        meta = 'последние ' + trades.length;
        b = trades.length ? '<table class="cd-t"><thead><tr><th>Время</th><th>Монета</th><th>Сторона</th><th>Сумма</th></tr></thead><tbody>' +
          trades.map((t) => { const buy = t.side === 'B' || t.side === 'buy' || t.side === 'long'; return '<tr><td>' + ago(t.t) + '</td><td>' + esc(t.coin) + '</td><td class="' + (buy ? 'up' : 'dn') + '">' + (buy ? 'купил' : 'продал') + '</td><td>' + cmp(t.notional) + ' $</td></tr>'; }).join('') + '</tbody></table>' +
          '<div class="cd-note">Тейкер-заявки от 250 тыс. $ на Hyperliquid. Подробности — на странице «Контекст рынка».</div>' : '<div class="cd-empty">крупных сделок пока нет</div>';
      }
      h += sec('whales', 'Крупные сделки Hyperliquid', meta, b);
    }
    // опционы
    {
      let b; let meta = '';
      if (coin !== 'BTC' && coin !== 'ETH') b = '<div class="cd-empty">Опционы Deribit есть только для BTC и ETH</div>';
      else if (!S.opt || S.optCoin !== coin) b = wait('opt');
      else {
        const d = S.opt.d; meta = coin + ' · DVOL ' + f(d.dvol, 1);
        b = '<table class="cd-t"><thead><tr><th>Экспирация</th><th>IV</th><th>RR25</th><th>P/C</th></tr></thead><tbody>' +
          d.exps.slice(0, 8).map((e) => '<tr><td>' + new Date(e.exp).toISOString().slice(5, 10) + '</td><td>' + f(e.iv, 1) + '</td><td class="' + cl(e.rr) + '">' + sg(e.rr, 1) + '</td><td>' + f(e.pc, 2) + '</td></tr>').join('') + '</tbody></table>' +
          '<div class="cd-note">ATM IV и RR25 (25Δ), %. 7 дн: RR25 ' + (d.c7 ? sg(d.c7.rr, 1) : '—') + ', 30 дн: ' + (d.c30 ? sg(d.c30.rr, 1) : '—') + '.</div>';
      }
      h += sec('opt', 'Опционы Deribit по экспирациям', meta, b);
    }
    // ключевые уровни карты ликвидаций
    {
      let b; let meta = '';
      if (!window.CTLiqMap) b = '<div class="cd-empty">модуль не загружен</div>';
      else {
        const c = window.CTLiqMap.get(coin + 'USDT', () => render());
        if (c.state !== 'ready') b = '<div class="cd-empty">' + (c.state === 'error' ? 'нет данных (' + esc(c.err) + ')' : 'расчёт по истории открытого интереса…') + '</div>';
        else {
          meta = coin + ' · ' + f(c.res.price, 1);
          b = '<table class="cd-t"><thead><tr><th>Уровень</th><th>Сторона</th><th>Расст.</th><th>Номинал</th></tr></thead><tbody>' +
            c.res.key.map((k) => '<tr><td>' + f(k.price, 1) + '</td><td class="' + (k.side === 'long' ? 'dn' : 'up') + '">' + (k.side === 'long' ? 'лонги' : 'шорты') + '</td><td>' + sg(k.dist, 2) + ' %</td><td>' + cmp(k.notional) + ' $</td></tr>').join('') + '</tbody></table>' +
            '<div class="cd-note">ОЦЕНКА по изменениям открытого интереса Binance USD-M (модель, не реальные позиции).</div>';
        }
      }
      h += sec('lvl', 'Ключевые уровни карты ликвидаций', meta, b);
    }
    // сохраняем состояние раскрытия
    const scroll = root.scrollTop;
    root.innerHTML = h;
    root.scrollTop = scroll;
  }

  function mount(el) {
    if (root === el) return;
    root = el;
    root.addEventListener('change', (e) => {
      const k = e.target.dataset && e.target.dataset.viz; if (!k) return;
      window.CTViz[k] = +e.target.value; try { localStorage.setItem('cryptoterminal.viz', JSON.stringify(window.CTViz)); } catch (x) { /* нет места */ }
      if (window.CTApp) window.CTApp.redraw();
    });
    root.addEventListener('toggle', (e) => { const d = e.target.closest('details[data-k]'); if (d) S.open[d.dataset.k] = d.open; }, true);
  }
  function start(c) {
    coin = c || 'BTC';
    render();
    loadAll();
    if (!timer) timer = setInterval(() => { if (!document.hidden && root && !root.closest('[hidden]')) loadAll(); }, 15000);
  }
  function setCoin(c) { if (c !== coin) { coin = c; render(); loadAll(); } }

  window.CTDock = { mount, start, setCoin };
})();
