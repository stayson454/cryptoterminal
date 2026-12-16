"""Запись сделок Binance USD-M по BTC/ETH/SOL на сервере: минутные гистограммы объёма по цене (для POC свечей)
и крупные рыночные заявки (для кружков на графике). Браузер берёт отсюда историю, которой у него нет:
сам он видит только сделки с момента открытия страницы. Хранится 3 суток; данные «как есть», ничего не достраивается."""
import json
import os
import threading
import time

from wsclient import WSClient

SYMS = {'BTCUSDT': 10.0, 'ETHUSDT': 0.5, 'SOLUSDT': 0.05}   # шаг цены корзины гистограммы
BIG_MIN_USD = 100_000.0
RETAIN_S = 3 * 86400
GAP_MS = 1000


class TradeRec:
    def __init__(self, data_dir):
        self.dir = data_dir
        self.hfile = os.path.join(data_dir, 'trades_hist.jsonl')
        self.bfile = os.path.join(data_dir, 'trades_big.jsonl')
        self.lock = threading.Lock()
        self.hist = {s: {} for s in SYMS}       # sym -> minute_ms -> {bucket: [buy, sell]}
        self.flushed = {s: set() for s in SYMS}
        self.big = {s: [] for s in SYMS}        # [t, buy(1/0), price, qty, notional]
        self.open = {}                           # (sym, side) -> группа
        self.since = {s: None for s in SYMS}
        self.ws = None
        self.msgs = 0

    def start(self):
        os.makedirs(self.dir, exist_ok=True)
        self._load()
        streams = '/'.join(s.lower() + '@aggTrade' for s in SYMS)
        self.ws = WSClient('trades-binance', 'wss://fstream.binance.com/market/stream?streams=' + streams, on_message=self._on_msg)
        self.ws.start()
        threading.Thread(target=self._loop, name='trades-flush', daemon=True).start()

    # ------------------------------------------------------------ приём
    def _on_msg(self, text):
        d = json.loads(text)
        d = d.get('data') or d
        sym = d.get('s')
        if sym not in SYMS or d.get('e') != 'aggTrade':
            return
        p = float(d['p']); q = float(d['q']); t = int(d['T']); buy = not d['m']
        self.msgs += 1
        mk = t - t % 60000
        b = int(p // SYMS[sym])
        with self.lock:
            if self.since[sym] is None:
                self.since[sym] = mk
            h = self.hist[sym].setdefault(mk, {}).setdefault(b, [0.0, 0.0])
            h[0 if buy else 1] += q
            self.flushed[sym].discard(mk)
            # крупная заявка тейкера: подряд идущие исполнения одной стороны (пауза ≤ 1 с) складываем
            k = (sym, buy)
            g = self.open.get(k)
            if g and t - g['last'] <= GAP_MS:
                g['qty'] += q; g['n'] += p * q; g['last'] = t
            else:
                if g:
                    self._close(sym, buy, g)
                self.open[k] = {'t': t, 'qty': q, 'n': p * q, 'last': t}

    def _close(self, sym, buy, g):
        if g['n'] >= BIG_MIN_USD:
            row = [g['t'], 1 if buy else 0, round(g['n'] / g['qty'], 6), round(g['qty'], 6), round(g['n'], 2)]
            self.big[sym].append(row)
            try:
                with open(self.bfile, 'a', encoding='utf-8') as f:
                    f.write(json.dumps({'s': sym, 'r': row}) + '\n')
            except OSError:
                pass

    # ------------------------------------------------------------ хранение
    def _loop(self):
        n = 0
        while True:
            time.sleep(5)
            now = time.time() * 1000
            with self.lock:
                for k in [k for k, g in self.open.items() if now - g['last'] > GAP_MS]:
                    self._close(k[0], k[1], self.open.pop(k))
            n += 1
            if n % 6 == 0:
                self._flush()

    def _flush(self):
        cut_min = int(time.time() // 60) * 60000 - 60000   # последняя минута ещё пополняется
        lines = []
        with self.lock:
            for s in SYMS:
                for mk, h in self.hist[s].items():
                    if mk <= cut_min and mk not in self.flushed[s]:
                        lines.append(json.dumps({'s': s, 't': mk, 'h': {str(b): [round(v[0], 6), round(v[1], 6)] for b, v in h.items()}}))
                        self.flushed[s].add(mk)
                lim = time.time() * 1000 - RETAIN_S * 1000
                for mk in [m for m in self.hist[s] if m < lim]:
                    del self.hist[s][mk]; self.flushed[s].discard(mk)
                self.big[s] = [r for r in self.big[s] if r[0] >= lim]
        if lines:
            try:
                with open(self.hfile, 'a', encoding='utf-8') as f:
                    f.write('\n'.join(lines) + '\n')
            except OSError:
                pass

    def _load(self):
        lim = time.time() * 1000 - RETAIN_S * 1000
        keep = []
        try:
            with open(self.hfile, encoding='utf-8') as f:
                for line in f:
                    try:
                        r = json.loads(line)
                    except ValueError:
                        continue
                    if r['t'] < lim or r['s'] not in SYMS:
                        continue
                    keep.append(line)
                    self.hist[r['s']][r['t']] = {int(b): v for b, v in r['h'].items()}
                    self.flushed[r['s']].add(r['t'])
                    if self.since[r['s']] is None or r['t'] < self.since[r['s']]:
                        self.since[r['s']] = r['t']
            with open(self.hfile, 'w', encoding='utf-8') as f:
                f.writelines(keep)
        except OSError:
            pass
        keepb = []
        try:
            with open(self.bfile, encoding='utf-8') as f:
                for line in f:
                    try:
                        r = json.loads(line)
                    except ValueError:
                        continue
                    if r['r'][0] >= lim and r['s'] in SYMS:
                        keepb.append(line); self.big[r['s']].append(r['r'])
            with open(self.bfile, 'w', encoding='utf-8') as f:
                f.writelines(keepb)
        except OSError:
            pass
        print('[trades] загружено минут: %s' % {s: len(self.hist[s]) for s in SYMS})

    # ------------------------------------------------------------ API
    def poc(self, sym, tf_ms, t_from, t_to):
        """POC по свечам [t_from, t_to]: цена корзины с наибольшим объёмом. Свеча, которой записи не хватает (начало
        периода записи раньше её старта — нет), не отдаётся."""
        if sym not in SYMS or tf_ms < 60000 or tf_ms % 60000:
            return None
        step = SYMS[sym]
        with self.lock:
            since = self.since[sym]
            cands = {}
            for mk, h in self.hist[sym].items():
                if mk < t_from or mk > t_to:
                    continue
                ct = mk - mk % tf_ms
                c = cands.setdefault(ct, {})
                for b, v in h.items():
                    a = c.setdefault(b, [0.0, 0.0])
                    a[0] += v[0]; a[1] += v[1]
            n_min = {}
            for mk in self.hist[sym]:
                if t_from <= mk <= t_to:
                    ct = mk - mk % tf_ms
                    n_min[ct] = n_min.get(ct, 0) + 1
        rows = []
        need = tf_ms // 60000
        for ct in sorted(cands):
            if since is not None and ct < since:
                continue          # запись началась позже старта свечи — POC неполный
            if n_min.get(ct, 0) < max(1, need - 1) and ct + tf_ms <= time.time() * 1000 - 120000:
                continue          # в закрытой свече пропущено больше одной минуты
            b, v = max(cands[ct].items(), key=lambda kv: kv[1][0] + kv[1][1])
            rows.append([ct, round((b + 0.5) * step, 6), round(v[0] + v[1], 6)])
        return {'step': step, 'since': since, 'rows': rows}

    def big_orders(self, sym, t_from):
        if sym not in SYMS:
            return None
        with self.lock:
            rows = [r for r in self.big[sym] if r[0] >= t_from]
            since = self.since[sym]
        return {'since': since, 'min_usd': BIG_MIN_USD, 'rows': rows[-3000:]}

    def netbuy(self, sym, tf_ms, t_from):
        """Нетто-покупки рыночными заявками по свечам: класс «100 тыс.–1 млн $» и класс «от 1 млн $» (покупки минус продажи, $).
        Считается из записанных крупных заявок; свеча без заявок отдаётся клиентом как 0 только внутри периода записи."""
        if sym not in SYMS or tf_ms < 60000 or tf_ms % 60000:
            return None
        with self.lock:
            rows = [r for r in self.big[sym] if r[0] >= t_from]
            since = self.since[sym]
        acc = {}
        for t, buy, _p, _q, n in rows:
            ct = t - t % tf_ms
            a = acc.setdefault(ct, [0.0, 0.0])
            a[1 if n >= 1_000_000 else 0] += n if buy else -n
        return {'since': since, 'rows': [[ct, round(v[0], 2), round(v[1], 2)] for ct, v in sorted(acc.items())]}
