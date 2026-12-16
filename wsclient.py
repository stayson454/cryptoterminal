"""Минимальный WebSocket-клиент на стандартной библиотеке (без зависимостей).

Нужен серверу для постоянного сбора потоков бирж (ликвидации, сделки китов).
Поддерживает ws/wss, текстовые кадры, ping/pong, автопереподключение и сторож
тишины. Один экземпляр = один поток (thread).
"""
import base64
import hashlib
import os
import socket
import ssl
import struct
import threading
import time
import urllib.parse


class WSClient(threading.Thread):
    def __init__(self, name, url, on_open=None, on_message=None, app_ping=None, ping_every=20, silence=120):
        super().__init__(name='ws-' + name, daemon=True)
        self.url = url
        self.on_open = on_open
        self.on_message = on_message
        self.app_ping = app_ping          # текст, который биржа ждёт вместо ping-кадра (OKX: 'ping')
        self.ping_every = ping_every
        self.silence = silence            # секунд без входящих данных → переподключение
        self.state = 'connecting'
        self.last_rx = 0.0
        self.msgs = 0
        self.error = None
        self._sock = None
        self._lock = threading.Lock()
        self._halt = False

    # ------------------------------------------------------------ низкий уровень
    def _connect(self):
        u = urllib.parse.urlparse(self.url)
        port = u.port or (443 if u.scheme == 'wss' else 80)
        s = socket.create_connection((u.hostname, port), timeout=15)
        if u.scheme == 'wss':
            s = ssl.create_default_context().wrap_socket(s, server_hostname=u.hostname)
        key = base64.b64encode(os.urandom(16)).decode()
        path = (u.path or '/') + ('?' + u.query if u.query else '')
        req = ('GET %s HTTP/1.1\r\nHost: %s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
               'Sec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\nUser-Agent: CryptoTerminal/1.0\r\n\r\n') % (path, u.netloc, key)
        s.sendall(req.encode())
        buf = b''
        while b'\r\n\r\n' not in buf:
            chunk = s.recv(4096)
            if not chunk:
                raise ConnectionError('закрыто при рукопожатии')
            buf += chunk
            if len(buf) > 65536:
                raise ConnectionError('слишком длинный ответ рукопожатия')
        head, rest = buf.split(b'\r\n\r\n', 1)
        first = head.split(b'\r\n', 1)[0]
        if b' 101' not in first:
            raise ConnectionError('рукопожатие отклонено: ' + first.decode('latin1', 'replace'))
        accept = base64.b64encode(hashlib.sha1((key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').encode()).digest()).decode()
        if accept.lower() not in head.decode('latin1').lower():
            raise ConnectionError('неверный Sec-WebSocket-Accept')
        s.settimeout(self.ping_every)
        self._rest = rest
        return s

    def _recv_exact(self, s, n):
        out = b''
        if self._rest:
            out, self._rest = self._rest[:n], self._rest[n:]
        while len(out) < n:
            chunk = s.recv(n - len(out))
            if not chunk:
                raise ConnectionError('соединение закрыто')
            out += chunk
        return out

    def _send_frame(self, opcode, payload=b''):
        s = self._sock
        if s is None:
            return
        n = len(payload)
        head = bytes([0x80 | opcode])
        if n < 126:
            head += bytes([0x80 | n])
        elif n < 65536:
            head += bytes([0x80 | 126]) + struct.pack('>H', n)
        else:
            head += bytes([0x80 | 127]) + struct.pack('>Q', n)
        mask = os.urandom(4)
        body = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
        with self._lock:
            s.sendall(head + mask + body)

    def send(self, text):
        self._send_frame(0x1, text.encode('utf-8'))

    def _read_message(self, s):
        """Возвращает текст сообщения или None, если пришёл служебный кадр / тайм-аут."""
        data = b''
        opcode0 = None
        while True:
            try:
                h = self._recv_exact(s, 2)
            except socket.timeout:
                return None
            fin = h[0] & 0x80
            op = h[0] & 0x0F
            ln = h[1] & 0x7F
            if ln == 126:
                ln = struct.unpack('>H', self._recv_exact(s, 2))[0]
            elif ln == 127:
                ln = struct.unpack('>Q', self._recv_exact(s, 8))[0]
            payload = self._recv_exact(s, ln) if ln else b''
            self.last_rx = time.time()
            if op == 0x8:
                raise ConnectionError('сервер закрыл соединение')
            if op == 0x9:
                self._send_frame(0xA, payload)
                return None
            if op == 0xA:
                return None
            if op in (0x1, 0x2):
                opcode0 = op
                data = payload
            elif op == 0x0:
                data += payload
            if fin:
                return data.decode('utf-8', 'replace') if opcode0 == 0x1 else None

    # ------------------------------------------------------------ основной цикл
    def run(self):
        tries = 0
        while not self._halt:
            try:
                self.state = 'connecting'
                self._rest = b''
                self._sock = self._connect()
                self.state = 'live'
                self.error = None
                self.last_rx = time.time()
                tries = 0
                if self.on_open:
                    self.on_open(self)
                last_ping = time.time()
                while not self._halt:
                    msg = self._read_message(self._sock)
                    now = time.time()
                    if msg is not None:
                        self.msgs += 1
                        if self.on_message:
                            try:
                                self.on_message(msg)
                            except Exception as e:  # noqa: BLE001 — разбор одного сообщения не должен рвать поток
                                self.error = 'разбор: %s' % e
                    if now - last_ping >= self.ping_every:
                        last_ping = now
                        if self.app_ping:
                            self.send(self.app_ping)
                        else:
                            self._send_frame(0x9, b'cl')
                    if now - self.last_rx > self.silence:
                        raise TimeoutError('нет данных %d с' % self.silence)
            except Exception as e:  # noqa: BLE001
                self.error = str(e)
                self.state = 'reconnect'
            finally:
                try:
                    if self._sock:
                        self._sock.close()
                except OSError:
                    pass
                self._sock = None
            tries += 1
            time.sleep(min(30, 2 * tries))

    def stop(self):
        self._halt = True
