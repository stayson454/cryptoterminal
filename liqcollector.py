"""Постоянный сбор ликвидаций по рынку (Binance USD-M, OKX, Bybit) на сервере.

Источники и их неполнота (как в FlowLens, docs/FORMULAS.md → «Ликвидации по рынку»):
  Binance  !forceOrder@arr (маршрут /market после обновления WS Binance) — не больше одной ликвидации в секунду на символ → суммы занижены.
  OKX      liquidation-orders, все свопы; размер в контрактах × ctVal × ctMult
           (обратные свопы: ctVal в USD). Без спецификации контракта событие пропускается.
  Bybit    liquidation.{symbol} для 50 самых торгуемых USDT-фьючерсов; side Buy = ликвидирован лонг.

Сторона: «long» — ликвидирована длинная позиция (ордер ликвидации продаёт).
Суммы — номинал в USD. Агрегация: минута × биржа × базовый актив.
Хранение: data/liq.jsonl (7 дней), в памяти — 48 часов.
"""
import json
import os
import re
import threading
import time
import urllib.request

from wsclient import WSClient

RETAIN_FILE_S = 7 * 86400
KEEP_MEM_S = 48 * 3600
QUOTES = ('USDT', 'USDC', 'BUSD', 'FDUSD', 'USD')


def base_of(symbol):
    s = symbol.upper().replace('-SWAP', '')
    if '-' in s:
        return s.split('-')[0]
    for q in QUOTES:
        if s.endswith(q) and len(s) > len(q):
            return s[:-len(q)]
    return s


def _get(url, timeout=20):
    req = urllib.request.Request(url, headers={'User-Agent': 'CryptoTerminal/1.0'})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode('utf-8'))


def _f(v):
    try:
        x = float(v)
        return x if x == x else 0.0
    except (TypeError, ValueError):
        return 0.0


class LiqCollector:
    def __init__(self, data_dir):
        self.dir = data_dir
        self.file = os.path.join(data_dir, 'liq.jsonl')
        self.meta_file = os.path.join(data_dir, 'liq_meta.json')
        self.lock = threading.Lock()
        self.min = {}          # minute_ms -> {(ex, base): [long, short, n]}
        self.flushed = set()   # минуты, уже записанные в файл
        self.events = []       # последние события
        self.on_event = None   # колбэк уведомлений
        self.ws = {}
        self.seen = {}         # защита от повторной доставки одного события после переподключения
        self.okx_spec = {}
        self.started = time.time()
        self.first_start = self.started

    # ------------------------------------------------------------ запуск
    def start(self):
        os.makedirs(self.dir, exist_ok=True)
        self._load()
        threading.Thread(target=self._boot, name='liq-boot', daemon=True).start()
        threading.Thread(target=self._flush_loop, name='liq-flush', daemon=True).start()

    def _boot(self):
        self.ws['binance'] = WSClient('liq-binance', 'wss://fstream.binance.com/market/stream?streams=!forceOrder@arr', on_message=self._on_binance)
        self.ws['binance'].start()
        try:
            for i in _get('https://www.okx.com/api/v5/public/instruments?instType=SWAP').get('data', []):
                self.okx_spec[i['instId']] = {'ctVal': _f(i.get('ctVal')), 'ctMult': _f(i.get('ctMult')) or 1.0, 'usd': i.get('ctValCcy') == 'USD'}
        except Exception as e:  # noqa: BLE001
            print('[liq] OKX instruments:', e)

        def okx_open(ws):
            ws.send(json.dumps({'op': 'subscribe', 'args': [{'channel': 'liquidation-orders', 'instType': 'SWAP'}]}))
        self.ws['okx'] = WSClient('liq-okx', 'wss://ws.okx.com/ws/v5/public', on_open=okx_open, on_message=self._on_okx, app_ping='ping')
        self.ws['okx'].start()
        syms = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'XRPUSDT', 'DOGEUSDT']
        try:
            lst = _get('https://api.bybit.com/v5/market/tickers?category=linear')['result']['list']
            syms = [x['symbol'] for x in sorted((x for x in lst if x['symbol'].endswith('USDT')), key=lambda x: -_f(x.get('turnover24h')))[:50]]
        except Exception as e:  # noqa: BLE001
            print('[liq] Bybit tickers:', e)

        def bybit_open(ws):
            for i in range(0, len(syms), 10):
                ws.send(json.dumps({'op': 'subscribe', 'args': ['liquidation.' + s for s in syms[i:i + 10]]}))
        self.ws['bybit'] = WSClient('liq-bybit', 'wss://stream.bybit.com/v5/public/linear', on_open=bybit_open, on_message=self._on_bybit, app_ping='{"op":"ping"}')
        self.ws['bybit'].start()
        print('[liq] потоки ликвидаций запущены (Binance, OKX, Bybit[%d])' % len(syms))

    # ------------------------------------------------------------ разбор
    def _on_binance(self, text):
        d = json.loads(text)
        d = d.get('data') or d     # конверт {stream, data} маршрута /market
        o = d.get('o') or {}
        qty = _f(o.get('z')) or _f(o.get('q'))
        px = _f(o.get('ap')) or _f(o.get('p'))
        if qty <= 0 or px <= 0:
            return
        sym = o.get('s', '')
        # поток отдаёт и COIN-M (BTCUSD_PERP, …_261225): там количество в контрактах по 10/100 $, номинал считался бы неверно
        if not (sym.endswith('USDT') or sym.endswith('USDC')):
            return
        self._add('binance', sym, base_of(sym), 'long' if o.get('S') == 'SELL' else 'short', px, qty * px, int(o.get('T') or d.get('E') or time.time() * 1000))

    def _on_okx(self, text):
        if text == 'pong':
            return
        m = json.loads(text)
        for item in m.get('data') or []:
            inst = item.get('instId', '')
            sp = self.okx_spec.get(inst)
            if not sp or not sp['ctVal']:
                continue
            for x in item.get('details') or []:
                sz, px = _f(x.get('sz')), _f(x.get('bkPx'))
                if sz <= 0 or px <= 0:
                    continue
                nt = sz * sp['ctVal'] if sp['usd'] else sz * sp['ctVal'] * sp['ctMult'] * px
                ps = x.get('posSide')
                side = ps if ps in ('long', 'short') else ('long' if x.get('side') == 'sell' else 'short')
                self._add('okx', inst, base_of(inst), side, px, nt, int(x.get('ts') or time.time() * 1000))

    def _on_bybit(self, text):
        m = json.loads(text)
        if not str(m.get('topic', '')).startswith('liquidation.'):
            return
        d = m.get('data')
        for x in (d if isinstance(d, list) else [d]):
            if not isinstance(x, dict):
                continue
            sz, px = _f(x.get('size') or x.get('v')), _f(x.get('price') or x.get('p'))
            if sz <= 0 or px <= 0:
                continue
            sym = x.get('symbol') or x.get('s') or ''
            self._add('bybit', sym, base_of(sym), 'long' if (x.get('side') or x.get('S')) == 'Buy' else 'short', px, sz * px,
                      int(x.get('updatedTime') or x.get('T') or m.get('ts') or time.time() * 1000))

    def _add(self, ex, symbol, base, side, price, notional, ts):
        if notional <= 0:
            return
        mk = int(ts // 60000 * 60000)
        key = (ex, symbol, int(ts), round(price, 8), round(notional, 2), side)
        with self.lock:
            if key in self.seen:
                return
            self.seen[key] = ts
            if len(self.seen) > 5000:
                for k in sorted(self.seen, key=self.seen.get)[:2500]:
                    del self.seen[k]
            row = self.min.setdefault(mk, {}).setdefault((ex, base), [0.0, 0.0, 0])
            row[0 if side == 'long' else 1] += notional
            row[2] += 1
            self.flushed.discard(mk)
            self.events.append({'ts': ts, 'ex': ex, 'symbol': symbol, 'base': base, 'side': side, 'price': price, 'notional': notional})
            if len(self.events) > 300:
                del self.events[:len(self.events) - 300]
            if self.on_event:
                try:
                    self.on_event(self.events[-1])
                except Exception:
                    pass

    # ------------------------------------------------------------ хранение
    def _load(self):
        try:
            with open(self.meta_file, encoding='utf-8') as f:
                self.first_start = float(json.load(f).get('first_start', self.started))
        except (OSError, ValueError):
            self.first_start = self.started
            self._save_meta()
        cut = time.time() - RETAIN_FILE_S
        keep = []
        try:
            with open(self.file, encoding='utf-8') as f:
                for line in f:
                    try:
                        r = json.loads(line)
                    except ValueError:
                        continue
                    if r.get('ex') == 'binance' and '_' in str(r.get('b', '')):
                        continue      # ранее записанные COIN-M события с неверным номиналом
                    if r['t'] / 1000 >= cut:
                        keep.append(line)
                        if r['t'] / 1000 >= time.time() - KEEP_MEM_S:
                            row = self.min.setdefault(r['t'], {}).setdefault((r['ex'], r['b']), [0.0, 0.0, 0])
                            row[0] += r['l']; row[1] += r['s']; row[2] += r['n']
                            self.flushed.add(r['t'])
        except OSError:
            pass
        with open(self.file, 'w', encoding='utf-8') as f:
            f.writelines(keep)
        print('[liq] загружено минут из файла: %d' % len(self.min))

    def _save_meta(self):
        try:
            with open(self.meta_file, 'w', encoding='utf-8') as f:
                json.dump({'first_start': self.first_start}, f)
        except OSError:
            pass

    def _flush_loop(self):
        while True:
            time.sleep(30)
            try:
                self._flush()
            except Exception as e:  # noqa: BLE001
                print('[liq] flush:', e)

    def _flush(self):
        cur = int(time.time() // 60 * 60) * 1000
        lines = []
        with self.lock:
            for mk, rows in list(self.min.items()):
                if mk < cur and mk not in self.flushed:
                    for (ex, b), v in rows.items():
                        lines.append(json.dumps({'t': mk, 'ex': ex, 'b': b, 'l': round(v[0], 2), 's': round(v[1], 2), 'n': v[2]}, separators=(',', ':')))
                    self.flushed.add(mk)
            cut = (time.time() - KEEP_MEM_S) * 1000
            for mk in [k for k in self.min if k < cut]:
                del self.min[mk]
                self.flushed.discard(mk)
        if lines:
            with open(self.file, 'a', encoding='utf-8') as f:
                f.write('\n'.join(lines) + '\n')

    # ------------------------------------------------------------ API
    def by_base(self, base, hours=48):
        """Минутные суммы ликвидаций одной монеты по всем биржам: [[t, long, short]]."""
        base = base.upper()
        from_ms = (time.time() - max(1, min(48, float(hours))) * 3600) * 1000
        out = []
        with self.lock:
            for mk in sorted(self.min):
                if mk < from_ms:
                    continue
                lo = sh = 0.0
                for (ex, b), v in self.min[mk].items():
                    if b == base:
                        lo += v[0]; sh += v[1]
                if lo or sh:
                    out.append([mk, round(lo, 2), round(sh, 2)])
        return {'base': base, 'rows': out, 'since': int(self.first_start * 1000)}

    def snapshot(self, hours=48):
        now = time.time()
        hours = max(1, min(48, float(hours)))
        from_ms = (now - hours * 3600) * 1000
        with self.lock:
            minutes = []
            wins = {w: [0.0, 0.0] for w in (1, 4, 12, 24, 48)}
            assets = {}
            for mk in sorted(self.min):
                tl = ts_ = 0.0
                for (ex, b), v in self.min[mk].items():
                    tl += v[0]; ts_ += v[1]
                    age_h = (now * 1000 - mk) / 3600e3
                    for w in wins:
                        if age_h <= w:
                            wins[w][0] += v[0]; wins[w][1] += v[1]
                    if age_h <= 24:
                        a = assets.setdefault((ex, b), [0.0, 0.0, 0])
                        a[0] += v[0]; a[1] += v[1]; a[2] += v[2]
                if mk >= from_ms:
                    minutes.append([mk, round(tl, 2), round(ts_, 2)])
            top = sorted(assets.items(), key=lambda kv: -(kv[1][0] + kv[1][1]))[:20]
            events = list(self.events[-60:])
        status = {k: {'state': w.state, 'msgs': w.msgs, 'error': w.error} for k, w in self.ws.items()}
        return {
            'now': int(now * 1000), 'first_start': int(self.first_start * 1000),
            'covered_hours': round((now - self.first_start) / 3600, 2),
            'windows': {str(w): {'long': round(v[0], 2), 'short': round(v[1], 2)} for w, v in wins.items()},
            'minutes': minutes,
            'assets': [{'ex': k[0], 'base': k[1], 'long': round(v[0], 2), 'short': round(v[1], 2), 'n': v[2]} for k, v in top],
            'events': events, 'status': status
        }
