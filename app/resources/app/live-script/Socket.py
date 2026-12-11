
import binascii
import hashlib
import hmac
import itertools
import json
import os
import queue
import select
import socket
import threading
import time

from .Config import PASSWORD, PLUGIN_NAME, WEBSOCKET_HOST, WEBSOCKET_PORT
from .Logging import logger
from .WebSocket import (
    MAX_FRAME_BYTES,
    FrameTooLarge,
    OPCODE_CLOSE,
    OPCODE_CONTINUATION,
    OPCODE_PING,
    OPCODE_PONG,
    OPCODE_TEXT,
    complete_websocket_handshake,
    encode_close_frame,
    encode_pong_frame,
    encode_text_frame,
    is_websocket_upgrade,
    read_http_request,
    to_bytes,
    to_text,
    try_read_frame,
)

# djwf: frames go out on the caller thread (Live's main thread) and NEVER block it (ClientConnection): what the socket cannot
# take now queues, in order, for the client's own send thread. A deep send buffer (~90 s of events at ~11 KB/s); a client
# that leaves 32 MB unread is dropped instead of growing without bound. Stock 5.0.3 blocked up to 3 s here.
SEND_BUFFER_BYTES = 1 << 20
MAX_BACKLOG_BYTES = 32 << 20

# The callers' lanes; frames leave in the order they were made (stock let events overtake queued results).
PRIORITY_HIGH = 0
PRIORITY_LOW = 1


def _readable(sock):
    # djwf: poll where it exists (select() fails for a descriptor >= 1024 on POSIX); Windows has select only
    if hasattr(select, "poll"):
        p = select.poll()
        p.register(sock, select.POLLIN)
        return bool(p.poll(0))
    r, _, _ = select.select([sock], [], [], 0)
    return bool(r)


def _wait_writable(sock, timeout):
    if hasattr(select, "poll"):
        p = select.poll()
        p.register(sock, select.POLLOUT)
        p.poll(int(timeout * 1000))
        return
    select.select([], [sock], [], timeout)


def _auth_enabled():
    return bool(PASSWORD)


def _random_salt():
    raw = binascii.hexlify(os.urandom(16))
    if isinstance(raw, bytes):
        return raw.decode("ascii")
    return raw


def _auth_hash(salt):
    return hmac.new(to_bytes(PASSWORD), to_bytes(salt), hashlib.sha256).hexdigest()


class ClientConnection:
    """djwf: LIVE'S MAIN THREAD NEVER WAITS ON A CLIENT. A frame goes out with one non-blocking send; whatever the socket
    cannot take right now (a slow or stalled client) queues, in order, for this client's own send thread, which may wait.
    In normal running the deep send buffer takes every frame at once, so nothing queues and nothing is slower."""

    def __init__(self, sock):
        self.sock = sock
        self.sock.setblocking(False)
        try:
            self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, SEND_BUFFER_BYTES)
        except Exception:
            pass
        self.pending_connect = None
        self.out_queue = queue.Queue()
        self._lock = threading.Lock()
        self._backlog = 0  # bytes queued or being written by the send thread; > 0 = every new frame queues behind them
        self._closed = False
        self.authenticated = not _auth_enabled()
        self.auth_salt = None
        thread = threading.Thread(target=self._send_loop, daemon=True)
        thread.start()

    def send_or_enqueue(self, frame, priority=PRIORITY_LOW):
        # priority is ignored: frames leave in the order they were made (an event before the reply of the write that raised it)
        with self._lock:
            if self._closed:
                return False
            if self._backlog == 0:
                try:
                    n = self.sock.send(frame)
                except BlockingIOError:
                    n = 0
                except OSError:
                    return False
                if n >= len(frame):
                    return True
                frame = frame[n:]
            if self._backlog + len(frame) > MAX_BACKLOG_BYTES:
                return False  # a client that stopped reading: the caller drops it
            self._backlog += len(frame)
            self.out_queue.put_nowait(frame)
            return True

    def enqueue(self, frame, priority=PRIORITY_LOW):
        return self.send_or_enqueue(frame, priority)

    def close(self):
        if self._closed:
            return
        self._closed = True
        try:
            self.out_queue.put_nowait(None)
        except:
            pass
        try:
            self.sock.close()
        except:
            pass

    def _send_loop(self):
        while True:
            frame = self.out_queue.get()
            if frame is None:
                break
            view, sent = memoryview(frame), 0
            try:
                while sent < len(frame):
                    if self._closed:
                        return
                    try:
                        sent += self.sock.send(view[sent:])
                    except BlockingIOError:
                        _wait_writable(self.sock, 1.0)
            except Exception:
                self._closed = True
                break
            with self._lock:
                self._backlog -= len(frame)
        try:
            self.sock.close()
        except:
            pass


class Socket:
    @staticmethod
    def set_message(func):
        Socket.show_message = func

    def __init__(self, handler, disconnect_handler=None):
        self.input_handler = handler
        self.disconnect_handler = disconnect_handler
        self._queue = queue.Queue()
        self._connections = []
        self._lock = threading.Lock()
        self._socket = None
        self._running = True
        self._last_error = ""
        self._host = WEBSOCKET_HOST
        self._port = int(WEBSOCKET_PORT)

        self._thread = threading.Thread(target=self._serve, daemon=True)
        self._thread.start()

    def log_error_once(self, msg):
        if self._last_error != msg:
            self._last_error = msg
            logger.error(msg)

    def send_to(self, connection, name, obj=None, uuid=None):
        self._send_json(name, obj, uuid, connection)

    def broadcast(self, name, obj=None, uuid=None):
        self._send_json(name, obj, uuid, None)

    def _send_json(self, name, obj, uuid, connection):
        def jsonReplace(o):
            try:
                return list(o)
            except:
                pass
            return str(o)

        # Command responses are matched by uuid on the client and it's
        # already waiting on that promise, so they can queue behind push
        # events, which drive live UI state and are latency-sensitive.
        priority = PRIORITY_LOW if name in ("result", "error") else PRIORITY_HIGH

        try:
            data = json.dumps(
                # djwf: pt = Live's precise clock (ms) as the frame is made; the app times Live's own events by it (song_time_js)
                {"event": name, "data": obj, "uuid": uuid, "ts": round(time.time() * 1000), "pt": round(time.perf_counter() * 1000, 2)},
                default=jsonReplace,
                ensure_ascii=False,
            )
            frame = encode_text_frame(to_bytes(data))
            if connection is None:
                self._broadcast_frame(frame, priority)
            else:
                self._send_frame(frame, connection, priority)
        except Exception as e:
            logger.error(f"Error {name}({uuid}):")
            logger.exception(e)

    def _send_frame(self, frame, connection, priority=PRIORITY_LOW):
        self._deliver_frame(frame, [connection], priority)

    def _broadcast_frame(self, frame, priority=PRIORITY_LOW):
        with self._lock:
            targets = list(self._connections)
        self._deliver_frame(frame, targets, priority)

    def _deliver_frame(self, frame, targets, priority=PRIORITY_LOW):
        stale = []
        for conn in targets:
            if not conn.send_or_enqueue(frame, priority):
                stale.append(conn)

        if stale:
            with self._lock:
                for conn in stale:
                    self._drop_connection(conn)

    def _drop_connection(self, conn):
        try:
            self._connections.remove(conn)
        except:
            pass
        conn.close()
        # Live listener teardown must run on the main thread via process().
        try:
            self._queue.put((conn, None))
        except:
            pass

    def shutdown(self):
        logger.info("Shutting down...")
        self._running = False
        with self._lock:
            clients = list(self._connections)
            self._connections = []
        for conn in clients:
            conn.enqueue(encode_close_frame(), PRIORITY_HIGH)
            conn.close()
        if self._socket:
            try:
                self._socket.close()
            except:
                pass
            self._socket = None

    def process(self):
        self._read_clients()
        while True:
            try:
                connection, payload = self._queue.get_nowait()
            except queue.Empty:
                return
            try:
                if payload is None:
                    if self.disconnect_handler:
                        self.disconnect_handler(connection)
                elif self.input_handler:
                    self.input_handler(payload, connection)
            except Exception as e:
                logger.error("Error processing request:")
                logger.exception(e)

    def _serve(self):
        while self._running:
            try:
                self._bind_and_listen()
                self._accept_loop()
            except Exception as e:
                if not self._running:
                    return
                msg = (
                    f"ERROR: Cannot bind to {self._host}:{self._port}: {e.args}, trying again. If this keeps happening, try restarting your computer."
                )
                self.log_error_once(msg)
                self.show_message(msg)
                if self._socket:
                    try:
                        self._socket.close()
                    except:
                        pass
                    self._socket = None
                time.sleep(5)

    def _bind_and_listen(self):
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        except:
            pass
        sock.bind((self._host, self._port))
        sock.listen(16)
        self._socket = sock
        self._last_error = ""
        logger.info(f"WebSocket server listening on {self._host}:{self._port}")
        self.show_message(f"Started {PLUGIN_NAME} on {self._host}:{self._port}")

    def _accept_loop(self):
        while self._running and self._socket:
            try:
                conn, addr = self._socket.accept()
            except OSError:
                if not self._running:
                    return
                continue
            try:
                conn.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            except:
                pass
            logger.info(f"Client connected: {addr}")
            thread = threading.Thread(
                target=self._handle_connection, args=(conn,), daemon=True
            )
            thread.start()

    def _handle_connection(self, conn):
        parsed = read_http_request(conn)
        if parsed is None:
            try:
                conn.close()
            except:
                pass
            return

        method, path, headers, leftover = parsed

        if "origin" in headers:
            # djwf: a browser always sends Origin and the app's Node client never does, so no web page can drive Live
            logger.info(f"Refused a connection from {headers.get('origin')}")
            try:
                conn.close()
            except:
                pass
            return

        if is_websocket_upgrade(headers):
            if not complete_websocket_handshake(conn, headers):
                try:
                    conn.close()
                except:
                    pass
                return
            self._handle_websocket(conn, leftover)
            return

        try:
            conn.close()
        except:
            pass

    def _handle_websocket(self, conn, leftover):
        client = ClientConnection(conn)
        client.rbuf = bytearray(to_bytes(leftover))
        client.fragments = bytearray()
        client.fragment_opcode = None
        connect_data = {"port": self._port}
        if _auth_enabled():
            client.auth_salt = _random_salt()
            connect_data["requiresAuth"] = True
            connect_data["salt"] = client.auth_salt
        # djwf: the connect frame goes out from Live's MAIN thread (_read_clients), so the app reads "connected" only once
        # Live can serve it (5.0.3 sent it from this thread while a set was still loading)
        client.pending_connect = connect_data
        with self._lock:
            self._connections.append(client)

    # djwf: read every client ON Live's main thread inside the pass; 5.0.3's reader thread handed each frame over a pass late
    def _read_clients(self):
        with self._lock:
            clients = list(self._connections)
        for client in clients:
            if client._closed:
                # djwf: closed by its send thread (a failed write): drop it, so its listeners come off
                with self._lock:
                    if client in self._connections:
                        self._drop_connection(client)
                continue
            if client.pending_connect is not None:
                data, client.pending_connect = client.pending_connect, None
                self.send_to(client, "connect", data)
                if client._closed:
                    continue
            gone = False
            try:
                while True:
                    if not _readable(client.sock):
                        break
                    try:
                        data = client.sock.recv(65536)
                    except BlockingIOError:
                        break
                    if not data:
                        gone = True
                        break
                    client.rbuf.extend(bytearray(to_bytes(data)))
            except Exception:
                gone = True
            try:
                # djwf: frames that arrived with the EOF still run (a command sent just before a close)
                gone = self._drain_frames(client) or gone
            except Exception:
                gone = True  # FrameTooLarge, or a malformed frame
            if gone:
                with self._lock:
                    self._drop_connection(client)
                logger.info("Client disconnected")

    def _drain_frames(self, client):
        while True:
            frame = try_read_frame(client.rbuf)
            if frame is None:
                return False
            opcode, fin, payload = frame
            if opcode == OPCODE_CLOSE:
                client.enqueue(encode_close_frame(), PRIORITY_HIGH)
                return True
            if opcode == OPCODE_PING:
                self._send_frame(encode_pong_frame(payload), client, PRIORITY_HIGH)
                continue
            if opcode == OPCODE_PONG:
                continue
            if opcode == OPCODE_CONTINUATION:
                if client.fragment_opcode is None:
                    continue
                if len(client.fragments) + len(payload) > MAX_FRAME_BYTES:
                    raise FrameTooLarge(len(client.fragments) + len(payload))
                client.fragments.extend(payload)
                if fin:
                    self._handle_payload(client.fragment_opcode, client.fragments, client)
                    client.fragments = bytearray()
                    client.fragment_opcode = None
                continue
            if not fin:
                client.fragment_opcode = opcode
                client.fragments = bytearray(payload)
                continue
            self._handle_payload(opcode, payload, client)

    def _handle_payload(self, opcode, payload, client):
        if opcode != OPCODE_TEXT:
            return
        try:
            text = to_text(bytes(payload))
            parsed = json.loads(text)
        except Exception as e:
            logger.error("Error decoding request:")
            logger.exception(e)
            return

        if self._gate_auth(client, parsed):
            return

        self._queue.put((client, parsed))

    def _gate_auth(self, client, parsed):
        """Return True if the message was consumed and should not be queued."""
        if not _auth_enabled() or client.authenticated:
            return False

        uuid = parsed.get("uuid")
        commands = parsed.get("commands")
        if not isinstance(commands, list) or len(commands) == 0:
            self.send_to(client, "error", "Unauthorized", uuid)
            return True

        first = commands[0] or {}
        if first.get("ns") != "internal" or first.get("name") != "authenticate":
            self.send_to(client, "error", "Unauthorized", uuid)
            return True

        args = first.get("args") or {}
        if client.auth_salt and args.get("hash") == _auth_hash(client.auth_salt):
            client.authenticated = True
            logger.info("Client authenticated")
            return False

        logger.info("Client authentication failed")
        self.send_to(client, "error", "Invalid password", uuid)
        with self._lock:
            self._drop_connection(client)
        return True
