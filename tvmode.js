/* Режим TradingView: график библиотеки Lightweight Charts поверх основного (свечи + объём), данные те же, что у движка.
   Библиотека подгружается из интернета (jsDelivr, версия закреплена) только при первом включении режима.
   Если сеть/CDN недоступны — остаётся обычный график и показывается сообщение. Основной график не изменяется. */
(function () {
  'use strict';
  const LWC_URL = 'https://cdn.jsdelivr.net/npm/lightweight-charts@4.2.0/dist/lightweight-charts.standalone.production.js';
  let loading = null;
  let st = null;   // { box, chart, cs, vs, timer, key, n, last }

  function loadLib() {
    if (window.LightweightCharts) return Promise.resolve();
    if (loading) return loading;
    loading = new Promise((ok, fail) => {
      const s = document.createElement('script');
      s.src = LWC_URL;
      s.onload = () => ok();
      s.onerror = () => { loading = null; fail(new Error('не удалось загрузить Lightweight Charts с CDN')); };
      document.head.appendChild(s);
    });
    return loading;
  }

  const css = (n, d) => (getComputedStyle(document.documentElement).getPropertyValue(n) || '').trim() || d;

  function candleData(c) { return { time: Math.floor(c.t / 1000), open: c.o, high: c.h, low: c.l, close: c.c }; }
  function volData(c, up, dn) { return { time: Math.floor(c.t / 1000), value: c.v, color: c.c >= c.o ? up : dn }; }

  function fill() {
    const e = window.CTApp && window.CTApp.engine;
    if (!st || !e || !e.candles || !e.candles.length) return;
    const key = e.market + ':' + e.symbol + ':' + e.tf;
    const up = 'rgba(38,166,154,0.45)'; const dn = 'rgba(239,83,80,0.45)';
    const cs = e.candles;
    if (key !== st.key || cs.length < st.n || cs[0].t !== st.first) {
      st.key = key; st.n = cs.length; st.first = cs[0].t;
      st.cs.setData(cs.map(candleData));
      st.vs.setData(cs.map((c) => volData(c, up, dn)));
      st.chart.timeScale().fitContent();
      return;
    }
    for (let i = Math.max(0, cs.length - 2); i < cs.length; i++) {
      st.cs.update(candleData(cs[i]));
      st.vs.update(volData(cs[i], up, dn));
    }
    st.n = cs.length;
  }

  async function on(btn) {
    const view = window.CTApp && window.CTApp.views && window.CTApp.views.find((v) => v.active);
    if (!view) return;
    btn.setAttribute('aria-busy', 'true');
    try { await loadLib(); } catch (er) {
      btn.removeAttribute('aria-busy');
      btn.setAttribute('aria-pressed', 'false');
      window.alert('Режим TradingView недоступен: ' + er.message + '. Основной график работает как обычно.');
      return;
    }
    btn.removeAttribute('aria-busy');
    const host = view.el.querySelector('[data-el="host"]');
    const box = document.createElement('div');
    box.className = 'ct-tv-box';
    host.appendChild(box);
    const L = window.LightweightCharts;
    const fg = css('--color-foreground', '#cdd6df');
    const chart = L.createChart(box, {
      autoSize: true,
      layout: { background: { type: 'solid', color: css('--color-background', '#0d1620') }, textColor: fg },
      grid: { vertLines: { color: 'rgba(255,255,255,0.05)' }, horzLines: { color: 'rgba(255,255,255,0.05)' } },
      timeScale: { timeVisible: true, secondsVisible: false, borderColor: 'rgba(255,255,255,0.15)' },
      rightPriceScale: { borderColor: 'rgba(255,255,255,0.15)' },
      crosshair: { mode: 0 }
    });
    const cs = chart.addCandlestickSeries({ upColor: '#26a69a', downColor: '#ef5350', borderVisible: false, wickUpColor: '#26a69a', wickDownColor: '#ef5350' });
    const vs = chart.addHistogramSeries({ priceFormat: { type: 'volume' }, priceScaleId: 'vol' });
    chart.priceScale('vol').applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
    const tag = document.createElement('div');
    tag.className = 'ct-tv-tag';
    tag.textContent = 'TradingView · Lightweight Charts (внешняя библиотека из интернета)';
    box.appendChild(tag);
    st = { box, chart, cs, vs, key: '', n: 0, first: 0, timer: null };
    fill();
    st.timer = setInterval(fill, 500);
  }

  function off() {
    if (!st) return;
    clearInterval(st.timer);
    try { st.chart.remove(); } catch (e) { /* уже удалён */ }
    st.box.remove();
    st = null;
  }

  function init() {
    const btn = document.getElementById('tv-btn');
    if (!btn) return;
    btn.addEventListener('click', () => {
      if (st) { off(); btn.setAttribute('aria-pressed', 'false'); } else { btn.setAttribute('aria-pressed', 'true'); on(btn); }
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
