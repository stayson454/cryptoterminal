"""Киты Hyperliquid (перенос из FlowLens, docs/FORMULAS.md → «Киты Hyperliquid»).

  • Крупная сделка — заявка тейкера: исполнения из потока trades с одной монетой,
    временем, стороной и кошельком тейкера складываются; записывается от 250 тыс. $.
  • Отслеживаемые кошельки — топ leaderboard по размеру счёта (раз в 6 ч) и тейкеры
    крупных сделок, не больше TRACK_MAX. Опрос clearinghouseState по кругу (≈1 запрос/с).
  • Маркет-мейкеры (> MM_POSITIONS позиций) исключаются.
  • Изменение позиции — разница между опросами (≥ 10 % размера и ≥ 500 тыс. $).
    Время события — момент обнаружения, не момент сделки.
  • Нетто по монете — только по отслеживаемым кошелькам, это не весь рынок.
Всё хранится в памяти (после перезапуска копится заново).
"""
import heapq
import json
import re
import threading
import time
import urllib.request
from collections import deque

from wsclient import WSClient

REST = 'https://api.hyperliquid.xyz'
STATS = 'https://stats-data.hyperliquid.xyz/Mainnet/leaderboard'
BIG_USD = 250_000.0
LB_TOP = 100
LB_EVERY_S = 6 * 3600
TRACK_MAX = 150
MM_POSITIONS = 25
EVENT_USD = 500_000.0
WHALE_MIN_USD = 1_000_000.0
NEAR_LIQ_PCT = 5.0
POLL_PERIOD_S = 1.0
TRADE_TTL_S = 24 * 3600
AUTO_COINS = 8


def _f(x):
    try:
        v = float(x)
        return v if v == v else None
    except (TypeError, ValueError):
        return None


def _post(body, timeout=20):
    req = urllib.request.Request(REST + '/info', data=json.dumps(body).encode(), headers={'Content-Type': 'application/json', 'User-Agent': 'CryptoTerminal/1.0'})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode('utf-8'))


TOKEN_RE = re.compile(rb'"(ethAddress|accountValue)"\s*:\s*"([^"]{1,80})"')


def scan_leaderboard(top_n):
    """Потоковый разбор leaderboard (десятки МБ) без загрузки документа в память."""
    heap, pending, buf = [], {}, b''
    req = urllib.request.Request(STATS, headers={'User-Agent': 'CryptoTerminal/1.0'})
    with urllib.request.urlopen(req, timeout=120) as r:
        while True:
            chunk = r.read(1 << 16)
            if not chunk:
                break
            b = buf + chunk
            end = 0
            for m in TOKEN_RE.finditer(b):
                end = m.end()
                key, val = m.group(1), m.group(2)
                if key in pending:
                    pending = {}
                pending[key] = val
                if len(pending) == 2:
                    a = pending[b'ethAddress'].decode('ascii', 'ignore').lower()
                    try:
                        v = float(pending[b'accountValue'])
                    except ValueError:
                        v = None
                    pending = {}
                    if v is not None and re.fullmatch(r'0x[0-9a-f]{40}', a):
                        if len(heap) < top_n:
                            heapq.heappush(heap, (v, a))
                        elif v > heap[0][0]:
                            heapq.heapreplace(heap, (v, a))
            buf = b[max(end, len(b) - 160):]
    return [(a, v) for v, a in sorted(heap, reverse=True)]


class HlWhales:
    def __init__(self):
        self.lock = threading.Lock()
        self.marks = {}            # coin -> mark price
        self.vol = {}              # coin -> оборот 24 ч
        self.wallets = {}          # addr -> dict(account, positions{coin:{...}}, src set, last_poll, last_trade, mm)
        self.order = deque()
        self.open_trades = {}
        self.big = deque(maxlen=500)
        self.events = deque(maxlen=500)
        self.on_event = None    # колбэки уведомлений
        self.on_big = None
        self.status = {'ws': 'connecting', 'leaderboard': None, 'wallets': 0, 'polled': 0, 'error': None, 'trades': 0}
        self.ws = None

    def start(self):
        for fn, name in ((self._meta_loop, 'hl-meta'), (self._lb_loop, 'hl-lb'), (self._poll_loop, 'hl-poll'), (self._flush_loop, 'hl-flush')):
            threading.Thread(target=fn, name=name, daemon=True).start()

    # ------------------------------------------------------------ рыночные данные
    def _meta_loop(self):
        first = True
        while True:
            try:
                j = _post({'type': 'metaAndAssetCtxs'})
                with self.lock:
                    for u, c in zip(j[0]['universe'], j[1]):
                        m = _f(c.get('markPx'))
                        if m:
                            self.marks[u['name']] = m
                        self.vol[u['name']] = _f(c.get('dayNtlVlm')) or 0.0
                if first:
                    first = False
                    self._start_ws()
            except Exception as e:  # noqa: BLE001
                self.status['error'] = 'meta: %s' % e
            time.sleep(60)

    def _start_ws(self):
        coins = [c for c, _ in sorted(self.vol.items(), key=lambda kv: -kv[1])[:AUTO_COINS]]
        if 'BTC' not in coins:
            coins.insert(0, 'BTC')

        def on_open(ws):
            for c in coins:
                ws.send(json.dumps({'method': 'subscribe', 'subscription': {'type': 'trades', 'coin': c}}))
        self.ws = WSClient('hl-trades', 'wss://api.hyperliquid.xyz/ws', on_open=on_open, on_message=self._on_msg, app_ping='{"method":"ping"}', ping_every=30)
        self.ws.start()
        self.coins = coins

    def _on_msg(self, text):
        m = json.loads(text)
        if m.get('channel') != 'trades':
            return
        now = time.time() * 1000
        with self.lock:
            for x in m.get('data') or []:
                px, sz, users = _f(x.get('px')), _f(x.get('sz')), x.get('users') or []
                if not px or not sz or len(users) != 2 or x.get('side') not in ('B', 'A'):
                    continue
                buy = x['side'] == 'B'
                buyer, seller = str(users[0]).lower(), str(users[1]).lower()
                taker, maker = (buyer, seller) if buy else (seller, buyer)
                k = (x.get('coin'), int(x.get('time') or 0), buy, taker)
                g = self.open_trades.get(k)
                if g is None:
                    g = self.open_trades[k] = {'t': k[1], 'coin': k[0], 'side': 'buy' if buy else 'sell', 'taker': taker, 'qty': 0.0, 'notional': 0.0,
                                               'fills': 0, 'makers': {}, 'pmin': px, 'pmax': px}
                g['qty'] += sz; g['notional'] += px * sz; g['fills'] += 1
                g['pmin'] = min(g['pmin'], px); g['pmax'] = max(g['pmax'], px)
                g['makers'][maker] = g['makers'].get(maker, 0.0) + px * sz
                g['seen'] = now
                self.status['trades'] += 1

    def _flush_loop(self):
        while True:
            time.sleep(1)
            now = time.time() * 1000
            with self.lock:
                for k in [k for k, g in self.open_trades.items() if now - g['seen'] >= 1500]:
                    g = self.open_trades.pop(k)
                    if g['notional'] < BIG_USD:
                        continue
                    mk = sorted(g['makers'].items(), key=lambda kv: -kv[1])
                    self.big.append({
                        't': g['t'], 'coin': g['coin'], 'side': g['side'], 'taker': g['taker'],
                        'price': min(max(g['notional'] / g['qty'], g['pmin']), g['pmax']), 'qty': g['qty'], 'notional': g['notional'],
                        'fills': g['fills'], 'maker': mk[0][0] if mk else None, 'maker_share': mk[0][1] / g['notional'] if mk else None})
                    if self.on_big:
                        try:
                            self.on_big(self.big[-1])
                        except Exception:
                            pass
                    self._add_wallet(g['taker'], 'trade')

    # ------------------------------------------------------------ кошельки
    def _add_wallet(self, addr, src):
        w = self.wallets.get(addr)
        if w is None:
            w = self.wallets[addr] = {'addr': addr, 'src': set(), 'account': None, 'pos': {}, 'last_poll': 0, 'polls': 0, 'mm': False, 'last_trade': 0}
            self.order.append(addr)
        w['src'].add(src)
        if src == 'trade':
            w['last_trade'] = time.time()
        if len(self.wallets) > TRACK_MAX:
            def rank(a):
                x = self.wallets[a]
                return (0 if 'leaderboard' in x['src'] else 1, -(x['account'] or 0))
            for a in sorted(self.wallets, key=rank, reverse=True)[:len(self.wallets) - TRACK_MAX]:
                del self.wallets[a]
                try:
                    self.order.remove(a)
                except ValueError:
                    pass

    def _lb_loop(self):
        while True:
            try:
                rows = scan_leaderboard(LB_TOP)
                with self.lock:
                    for a, v in rows:
                        self._add_wallet(a, 'leaderboard')
                        self.wallets[a]['account'] = v
                    self.status['leaderboard'] = int(time.time() * 1000)
            except Exception as e:  # noqa: BLE001
                self.status['error'] = 'leaderboard: %s' % e
            time.sleep(LB_EVERY_S)

    def _poll_loop(self):
        while True:
            time.sleep(POLL_PERIOD_S)
            with self.lock:
                if not self.order:
                    continue
                self.order.rotate(-1)
                addr = self.order[0]
                self.status['wallets'] = len(self.wallets)
            try:
                j = _post({'type': 'clearinghouseState', 'user': addr})
            except Exception as e:  # noqa: BLE001
                self.status['error'] = 'poll: %s' % e
                time.sleep(5)
                continue
            now = int(time.time() * 1000)
            acct = _f((j.get('marginSummary') or {}).get('accountValue'))
            pos = {}
            for ap in j.get('assetPositions') or []:
                p = (ap or {}).get('position') or {}
                size = _f(p.get('szi'))
                if not size:
                    continue
                lev = p.get('leverage') or {}
                pos[str(p.get('coin'))] = {'size': size, 'entry': _f(p.get('entryPx')), 'value': abs(_f(p.get('positionValue')) or 0.0), 'upnl': _f(p.get('unrealizedPnl')),
                                           'lev': _f(lev.get('value')), 'liq': _f(p.get('liquidationPx'))}
            with self.lock:
                w = self.wallets.get(addr)
                if w is None:
                    continue
                first = w['polls'] == 0
                old = w['pos']
                w['account'] = acct if acct is not None else w['account']
                w['mm'] = len(pos) > MM_POSITIONS
                if not first and not w['mm']:
                    for coin in set(old) | set(pos):
                        ev = self._diff(addr, coin, old.get(coin), pos.get(coin), now)
                        if ev:
                            self.events.append(ev)
                            if self.on_event:
                                try:
                                    self.on_event(ev)
                                except Exception:
                                    pass
                w['pos'] = pos
                w['polls'] += 1
                w['last_poll'] = now
                self.status['polled'] += 1

    @staticmethod
    def _diff(addr, coin, o, n, now):
        so = o['size'] if o else 0.0
        sn = n['size'] if n else 0.0
        if so == sn:
            return None
        px = (n or o).get('entry') or 0
        d = abs(sn - so)
        base = max(abs(so), abs(sn))
        value = d * ((n['value'] / abs(sn)) if n and sn else (o['value'] / abs(so)) if o and so else px)
        if base and d / base < 0.10 or value < EVENT_USD:
            return None
        if so == 0:
            kind = 'open'
        elif sn == 0:
            kind = 'close'
        elif so * sn < 0:
            kind = 'flip'
        else:
            kind = 'increase' if abs(sn) > abs(so) else 'reduce'
        side = 'long' if (sn if sn else so) > 0 else 'short'
        return {'t': now, 'addr': addr, 'coin': coin, 'kind': kind, 'side': side, 'size_before': so, 'size_after': sn, 'value': value, 'position_usd': (n['value'] if n else 0.0)}

    # ------------------------------------------------------------ API
    def snapshot(self):
        now = time.time()
        with self.lock:
            marks = dict(self.marks)
            positions = []
            for a, w in self.wallets.items():
                if w['mm'] or not w['polls']:
                    continue
                for coin, p in w['pos'].items():
                    if p['value'] < WHALE_MIN_USD:
                        continue
                    mk = marks.get(coin)
                    dist = None
                    if mk and p['liq']:
                        dist = (mk - p['liq']) / mk * 100 if p['size'] > 0 else (p['liq'] - mk) / mk * 100
                    positions.append({'addr': a, 'coin': coin, 'side': 'long' if p['size'] > 0 else 'short', 'value': p['value'], 'entry': p['entry'], 'upnl': p['upnl'],
                                      'lev': p['lev'], 'liq': p['liq'], 'dist_liq': dist, 'account': w['account']})
            net = {}
            for p in positions:
                n = net.setdefault(p['coin'], {'long': 0.0, 'short': 0.0, 'n': 0})
                n[p['side']] += p['value']; n['n'] += 1
            positions.sort(key=lambda p: -p['value'])
            near = sorted((p for p in positions if p['dist_liq'] is not None and 0 <= p['dist_liq'] <= NEAR_LIQ_PCT), key=lambda p: p['dist_liq'])
            big = [b for b in list(self.big)[-80:] if now - b['t'] / 1000 < TRADE_TTL_S][::-1]
            events = list(self.events)[-80:][::-1]
            wallets = sum(1 for w in self.wallets.values() if w['polls'])
            tracked = len(self.wallets)
        st = dict(self.status)
        st['ws'] = self.ws.state if self.ws else 'connecting'
        st.update(tracked=tracked, polled_wallets=wallets, coins=getattr(self, 'coins', []))
        return {
            'now': int(now * 1000), 'status': st, 'big_trades': big, 'events': events,
            'positions': positions[:60], 'near_liq': near[:30],
            'net': sorted(({'coin': c, **v, 'net': v['long'] - v['short']} for c, v in net.items()), key=lambda x: -(x['long'] + x['short']))[:20],
            'params': {'big_usd': BIG_USD, 'event_usd': EVENT_USD, 'whale_min_usd': WHALE_MIN_USD, 'near_liq_pct': NEAR_LIQ_PCT, 'mm_positions': MM_POSITIONS, 'leaderboard_top': LB_TOP}
        }
