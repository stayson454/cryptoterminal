"""Открытый интерес (OI) по биржам для BTC/ETH/SOL: раз в минуту опрашивает публичные API
Binance, Bybit, OKX, Bitget, Gate и Hyperliquid, хранит 3 дня в data/oi.jsonl.
Значения в USD. Если биржа не ответила — её в этой минуте нет (не 0). Это не совет."""
import json
import os
import threading
import time
import urllib.request

COINS = ('BTC', 'ETH', 'SOL')
KEEP_S = 3 * 86400
POLL_S = 60


def _get(url, data=None, timeout=10):
    req = urllib.request.Request(url, data=data, headers={'User-Agent': 'cryptoterminal-oi', 'Content-Type': 'application/json'})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode())


class OICollector:
    def __init__(self, data_dir):
        self.path = os.path.join(data_dir, 'oi.jsonl')
        self.lock = threading.Lock()
        self.rows = []          # [t_ms, {coin: {ex: usd}}]
        self.status = {}
        self._load()

    def _load(self):
        cut = (time.time() - KEEP_S) * 1000
        try:
            with open(self.path, encoding='utf-8') as f:
                for line in f:
                    try:
                        r = json.loads(line)
                    except ValueError:
                        continue
                    if r[0] >= cut:
                        self.rows.append(r)
        except OSError:
            pass
        print('[oi] загружено точек: %d' % len(self.rows))

    def start(self):
        threading.Thread(target=self._run, daemon=True).start()

    # ---- биржи
    def _binance(self, c, px):
        d = _get('https://fapi.binance.com/fapi/v1/openInterest?symbol=%sUSDT' % c)
        return float(d['openInterest']) * px[c]

    def _bybit(self, c, px):
        d = _get('https://api.bybit.com/v5/market/tickers?category=linear&symbol=%sUSDT' % c)
        return float(d['result']['list'][0]['openInterestValue'])

    def _okx(self, c, px):
        d = _get('https://www.okx.com/api/v5/public/open-interest?instType=SWAP&instId=%s-USDT-SWAP' % c)
        return float(d['data'][0]['oiUsd'])

    def _bitget(self, c, px):
        d = _get('https://api.bitget.com/api/v2/mix/market/open-interest?symbol=%sUSDT&productType=USDT-FUTURES' % c)
        return float(d['data']['openInterestList'][0]['size']) * px[c]

    def _gate(self, c, px):
        d = _get('https://api.gateio.ws/api/v4/futures/usdt/contracts/%s_USDT' % c)
        return float(d['position_size']) * float(d['quanto_multiplier']) * float(d['mark_price'])

    def _hl(self, out, px):
        d = _get('https://api.hyperliquid.xyz/info', data=b'{"type":"metaAndAssetCtxs"}')
        names = [u['name'] for u in d[0]['universe']]
        for c in COINS:
            if c in names:
                ctx = d[1][names.index(c)]
                out[c]['Hyperliquid'] = float(ctx['openInterest']) * float(ctx['markPx'])

    def _poll(self):
        px = {}
        for c in COINS:
            try:
                px[c] = float(_get('https://fapi.binance.com/fapi/v1/premiumIndex?symbol=%sUSDT' % c)['markPrice'])
            except Exception:
                try:
                    px[c] = float(_get('https://api.bybit.com/v5/market/tickers?category=linear&symbol=%sUSDT' % c)['result']['list'][0]['markPrice'])
                except Exception:
                    pass
        out = {c: {} for c in COINS}
        for name, fn in (('Binance', self._binance), ('Bybit', self._bybit), ('OKX', self._okx), ('Bitget', self._bitget), ('Gate', self._gate)):
            ok = True
            for c in COINS:
                if name in ('Binance', 'Bitget') and c not in px:
                    continue
                try:
                    out[c][name] = round(fn(c, px), 2)
                except Exception as e:
                    ok = False
                    self.status[name] = 'ошибка: %s' % e
            if ok:
                self.status[name] = 'ok'
        try:
            self._hl(out, px)
            self.status['Hyperliquid'] = 'ok'
        except Exception as e:
            self.status['Hyperliquid'] = 'ошибка: %s' % e
        return out

    def _run(self):
        while True:
            t0 = time.time()
            try:
                out = self._poll()
                row = [int(t0 * 1000 // 60000 * 60000), out]
                with self.lock:
                    self.rows.append(row)
                    cut = (t0 - KEEP_S) * 1000
                    while self.rows and self.rows[0][0] < cut:
                        self.rows.pop(0)
                try:
                    with open(self.path, 'a', encoding='utf-8') as f:
                        f.write(json.dumps(row, separators=(',', ':')) + '\n')
                except OSError:
                    pass
            except Exception as e:
                print('[oi] ошибка опроса: %s' % e)
            time.sleep(max(5, POLL_S - (time.time() - t0)))

    # ---- API
    def get(self, coin, hours=24):
        coin = coin.upper()
        cut = (time.time() - max(1, min(72, float(hours))) * 3600) * 1000
        with self.lock:
            rows = [[r[0], r[1].get(coin, {})] for r in self.rows if r[0] >= cut and r[1].get(coin)]
        return {'coin': coin, 'rows': rows, 'status': self.status, 'since': self.rows[0][0] if self.rows else None}
