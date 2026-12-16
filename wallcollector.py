"""Стенки с трёх бирж (Binance, Bybit, OKX) для BTC/ETH/SOL: раз в 5 с читаем стаканы (по 400–500 уровней около цены),
складываем лимитные заявки в ценовые корзины и ищем корзины, где суммарная заявка ≥ порога.
Стенка живёт, пока корзина остаётся выше порога (до 30 с пропуска). История стенок хранится в памяти (3 часа,
теряется при перезапуске сервера). Глубина ограничена: видны только стенки вблизи цены (обычно доли процента)."""
import json
import threading
import time
import urllib.request

SYMS = {
    # шаг корзины ($), порог стенки ($ суммарно по биржам)
    'BTC': (20.0, 3_000_000.0),
    'ETH': (1.0, 1_500_000.0),
    'SOL': (0.1, 600_000.0),
}
OKX_CT = {'BTC': 0.01, 'ETH': 0.1, 'SOL': 1.0}
POLL_S = 5
GONE_MS = 30000
KEEP_MS = 3 * 3600 * 1000
MIN_LIFE_MS = 20000


def _get(url, timeout=8):
    req = urllib.request.Request(url, headers={'User-Agent': 'cryptoterminal-walls'})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode())


class WallCollector:
    def __init__(self):
        self.lock = threading.Lock()
        self.active = {}            # (coin, side, bucket) -> dict
        self.ended = {c: [] for c in SYMS}
        self.mid = {}
        self.status = {}
        self.started = int(time.time() * 1000)

    def start(self):
        threading.Thread(target=self._run, daemon=True).start()

    def _books(self, c):
        out = {}
        try:
            d = _get('https://fapi.binance.com/fapi/v1/depth?symbol=%sUSDT&limit=500' % c)
            out['Binance'] = ([(float(p), float(q)) for p, q in d['bids']], [(float(p), float(q)) for p, q in d['asks']])
            self.status['Binance'] = 'ok'
        except Exception as e:
            self.status['Binance'] = 'ошибка: %s' % e
        try:
            d = _get('https://api.bybit.com/v5/market/orderbook?category=linear&symbol=%sUSDT&limit=500' % c)['result']
            out['Bybit'] = ([(float(p), float(q)) for p, q in d['b']], [(float(p), float(q)) for p, q in d['a']])
            self.status['Bybit'] = 'ok'
        except Exception as e:
            self.status['Bybit'] = 'ошибка: %s' % e
        try:
            d = _get('https://www.okx.com/api/v5/market/books?instId=%s-USDT-SWAP&sz=400' % c)['data'][0]
            m = OKX_CT[c]
            out['OKX'] = ([(float(x[0]), float(x[1]) * m) for x in d['bids']], [(float(x[0]), float(x[1]) * m) for x in d['asks']])
            self.status['OKX'] = 'ok'
        except Exception as e:
            self.status['OKX'] = 'ошибка: %s' % e
        return out

    def _step(self, c):
        step, thr = SYMS[c]
        books = self._books(c)
        if not books:
            return
        mids = [(b[0][0][0] + b[1][0][0]) / 2 for b in books.values() if b[0] and b[1]]
        if not mids:
            return
        mid = sum(mids) / len(mids)
        self.mid[c] = mid
        # общий диапазон: только то, что видят ВСЕ ответившие биржи (иначе у мелкой глубины стенка «исчезает»)
        lo = max(min(p for p, _ in b[0]) for b in books.values() if b[0])
        hi = min(max(p for p, _ in b[1]) for b in books.values() if b[1])
        now = int(time.time() * 1000)
        found = {}
        for ex, (bids, asks) in books.items():
            for side, rows in (('bid', bids), ('ask', asks)):
                for p, q in rows:
                    if p < lo or p > hi:
                        continue
                    k = (c, side, int(p // step))
                    g = found.setdefault(k, {})
                    g[ex] = g.get(ex, 0.0) + p * q
        with self.lock:
            for k, g in found.items():
                tot = sum(g.values())
                if tot < thr:
                    continue
                w = self.active.get(k)
                if w is None:
                    w = {'t0': now, 'max': 0.0}
                    self.active[k] = w
                w['t1'] = now
                w['now'] = tot
                w['max'] = max(w['max'], tot)
                w['ex'] = {e: round(v) for e, v in g.items()}
                w['range'] = [lo, hi]
            for k in [k for k, w in self.active.items() if k[0] == c and now - w['t1'] > GONE_MS]:
                w = self.active.pop(k)
                if w['t1'] - w['t0'] >= MIN_LIFE_MS:
                    side = k[1]
                    reason = 'ended'
                    self.ended[c].append({'side': side, 'price': round((k[2] + 0.5) * step, 6), 't0': w['t0'], 't1': w['t1'], 'max': round(w['max']), 'ex': w['ex']})
            lim = now - KEEP_MS
            self.ended[c] = [w for w in self.ended[c] if w['t1'] >= lim][-300:]

    def _run(self):
        while True:
            t0 = time.time()
            for c in SYMS:
                try:
                    self._step(c)
                except Exception as e:
                    self.status['err'] = str(e)
            time.sleep(max(1.0, POLL_S - (time.time() - t0)))

    def get(self, coin):
        coin = coin.upper()
        if coin not in SYMS:
            return None
        step, thr = SYMS[coin]
        now = int(time.time() * 1000)
        with self.lock:
            act = [{'side': k[1], 'price': round((k[2] + 0.5) * step, 6), 't0': w['t0'], 't1': w['t1'], 'now': round(w['now']), 'max': round(w['max']), 'ex': w['ex'], 'active': True}
                   for k, w in self.active.items() if k[0] == coin]
            old = [dict(w, active=False) for w in self.ended[coin]]
        return {'now': now, 'since': self.started, 'step': step, 'min_usd': thr, 'mid': self.mid.get(coin), 'status': self.status, 'walls': old + act}
