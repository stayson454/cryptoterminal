"""Telegram-уведомления сервера (правила задаются ТОЛЬКО в config.local.json на сервере).

Токен бота и chat_id нигде, кроме config.local.json (он в .gitignore), не хранятся и в браузер не отдаются.
Браузер ничего сюда отправить не может: правила и пороги читаются из локального файла, поэтому чужой
пользователь не сможет заспамить ваш чат. Исследовательские фильтры, а не обещание прибыли.

Пример config.local.json:
  "telegram": {"token": "123:ABC...", "chat_id": "123456789",
               "liq_usd": 1000000, "whale_event_usd": 2000000, "big_trade_usd": 5000000,
               "max_per_hour": 20}
Любой порог 0 или отсутствие ключа — правило выключено.
"""
import json
import queue
import threading
import time
import urllib.parse
import urllib.request


class Notifier:
    def __init__(self, cfg):
        t = (cfg or {}).get('telegram') or {}
        self.token = str(t.get('token') or '').strip()
        self.chat = str(t.get('chat_id') or '').strip()
        self.enabled = bool(self.token and self.chat)
        self.rules = {k: float(t.get(k) or 0) for k in ('liq_usd', 'whale_event_usd', 'big_trade_usd')}
        self.max_per_hour = int(t.get('max_per_hour') or 20)
        self.q = queue.Queue(maxsize=100)
        self.sent = []          # отметки времени отправок (лимит в час)
        self.cool = {}          # key -> когда можно снова
        self.last_error = None
        self.total = 0

    def start(self):
        if self.enabled:
            threading.Thread(target=self._run, daemon=True).start()
            self.push('init', 'CryptoTerminal: уведомления включены. Правила: ' + ', '.join(
                '%s ≥ %s' % (k, '{:,.0f}'.format(v).replace(',', ' ')) for k, v in self.rules.items() if v) or 'нет', cool=0)

    def push(self, key, text, cool=300):
        """Поставить сообщение в очередь. cool — пауза (с) для повтора с тем же key."""
        if not self.enabled:
            return
        now = time.time()
        if self.cool.get(key, 0) > now:
            return
        self.cool[key] = now + cool
        if len(self.cool) > 2000:
            self.cool = {k: v for k, v in self.cool.items() if v > now}
        try:
            self.q.put_nowait(text)
        except queue.Full:
            pass

    # --- правила
    def on_liq(self, ev):
        lim = self.rules['liq_usd']
        if lim and ev['notional'] >= lim:
            who = 'лонг' if ev['side'] == 'long' else 'шорт'
            self.push('liq:%s:%s:%d' % (ev['ex'], ev['symbol'], ev['ts'] // 60000),
                      '⚡ Ликвидация %s %s %s: $%s по %s' % (ev['ex'], ev['symbol'], who, '{:,.0f}'.format(ev['notional']).replace(',', ' '), ev['price']))

    def on_whale_event(self, ev):
        lim = self.rules['whale_event_usd']
        if lim and ev['value'] >= lim:
            self.push('we:%s:%s' % (ev['addr'], ev['coin']),
                      '🐋 Hyperliquid %s: %s %s, $%s (позиция $%s)\n%s' % (
                          ev['coin'], ev['kind'], ev['side'], '{:,.0f}'.format(ev['value']).replace(',', ' '),
                          '{:,.0f}'.format(ev['position_usd']).replace(',', ' '), ev['addr']))

    def on_big_trade(self, tr):
        lim = self.rules['big_trade_usd']
        if lim and tr['notional'] >= lim:
            self.push('bt:%s:%s:%d' % (tr['taker'], tr['coin'], tr['t'] // 60000),
                      '💥 Hyperliquid %s: тейкер %s $%s по %s' % (
                          tr['coin'], 'купил' if tr['side'] in ('B', 'buy', 'long') else 'продал',
                          '{:,.0f}'.format(tr['notional']).replace(',', ' '), round(tr['price'], 4)))

    # --- отправка
    def _run(self):
        while True:
            text = self.q.get()
            now = time.time()
            self.sent = [x for x in self.sent if now - x < 3600]
            if len(self.sent) >= self.max_per_hour:
                continue  # лимит в час
            try:
                data = urllib.parse.urlencode({'chat_id': self.chat, 'text': text[:3500], 'disable_web_page_preview': 'true'}).encode()
                req = urllib.request.Request('https://api.telegram.org/bot%s/sendMessage' % self.token, data=data)
                with urllib.request.urlopen(req, timeout=15) as r:
                    json.loads(r.read().decode())
                self.sent.append(now)
                self.total += 1
                self.last_error = None
            except Exception as e:  # токен в сообщении ошибки не показываем
                self.last_error = type(e).__name__ + ': ' + str(e).replace(self.token, '***')[:120]
            time.sleep(1.2)

    def status(self):
        return {'enabled': self.enabled, 'sent': self.total, 'last_error': self.last_error,
                'rules': {k: v for k, v in self.rules.items() if v}}
