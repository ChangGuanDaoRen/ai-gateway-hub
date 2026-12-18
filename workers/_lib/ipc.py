"""Stdio framed IPC runtime for Python workers (stdlib only).

Protocol: 4-byte BE frameLength, 4-byte BE headerLength, UTF-8 JSON header,
binary payload. stdout is reserved exclusively for frames; fd 1 is redirected to
stderr and prints go to logs. See docs/RPC_PROTOCOL.md.
"""
from __future__ import annotations

import json
import os
import queue
import signal
import struct
import sys
import threading
import time
import traceback

PROTOCOL_VERSION = 1
DEFAULT_MAX_FRAME_BYTES = 128 * 1024 * 1024
MAX_HEADER_BYTES = 1024 * 1024


class FrameError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code
        self.message = message


class ProtocolIO:
    def __init__(self, max_frame_bytes=DEFAULT_MAX_FRAME_BYTES):
        self.max_frame_bytes = max_frame_bytes
        # Reserve fd 1 for frames; route all normal stdout/logging to stderr.
        proto_fd = os.dup(1)
        try:
            os.dup2(2, 1)
        except Exception:
            pass
        self._out = os.fdopen(proto_fd, "wb", buffering=0)
        self._write_lock = threading.Lock()
        self._buf = bytearray()
        self._need = None

    def log(self, *args):
        try:
            print(*args, file=sys.stderr, flush=True)
        except Exception:
            pass

    def _write_all(self, data):
        view = memoryview(data)
        while view:
            written = os.write(self._out.fileno(), view)
            if written <= 0:
                raise OSError("short write to protocol stdout")
            view = view[written:]

    def write_frame(self, header, payload=b""):
        if not isinstance(header, dict):
            raise FrameError("FRAME_BAD_HEADER", "header must be an object")
        header = dict(header)
        header.setdefault("v", PROTOCOL_VERSION)
        if header.get("v") != PROTOCOL_VERSION:
            raise FrameError("FRAME_UNSUPPORTED_VERSION", "bad protocol version")
        if not isinstance(header.get("type"), str) or not header.get("type"):
            raise FrameError("FRAME_BAD_HEADER", "header.type required")
        if not isinstance(header.get("id"), str) or not header.get("id"):
            raise FrameError("FRAME_BAD_HEADER", "header.id required")
        if isinstance(payload, str):
            payload = payload.encode("utf-8")
        elif isinstance(payload, bytearray):
            payload = bytes(payload)
        elif not isinstance(payload, (bytes, memoryview)):
            raise FrameError("FRAME_BAD_PAYLOAD", "payload must be bytes")
        if isinstance(payload, memoryview):
            payload = payload.tobytes()
        hb = json.dumps(header, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        if len(hb) > MAX_HEADER_BYTES:
            raise FrameError("FRAME_HEADER_TOO_LARGE", "header too large")
        frame_len = 4 + len(hb) + len(payload)
        if frame_len > self.max_frame_bytes:
            raise FrameError("FRAME_TOO_LARGE", "frame too large")
        if frame_len > 0xFFFFFFFF:
            raise FrameError("FRAME_TOO_LARGE", "frame exceeds uint32")
        head = struct.pack(">II", frame_len, len(hb))
        with self._write_lock:
            self._write_all(head)
            self._write_all(hb)
            if payload:
                self._write_all(payload)

    def _read_exact(self, n):
        while len(self._buf) < n:
            chunk = os.read(0, 65536)
            if not chunk:
                if self._buf:
                    raise FrameError("FRAME_TRUNCATED", "stdin EOF with partial frame")
                return None
            self._buf.extend(chunk)
        out = bytes(self._buf[:n])
        del self._buf[:n]
        return out

    def read_frame(self):
        raw_head = self._read_exact(8)
        if raw_head is None:
            return None
        frame_len, header_len = struct.unpack(">II", raw_head)
        if frame_len < 4:
            raise FrameError("FRAME_INVALID_LENGTH", "frameLength < 4")
        if frame_len > self.max_frame_bytes:
            raise FrameError("FRAME_TOO_LARGE", "frame too large")
        if header_len > frame_len - 4 or header_len > MAX_HEADER_BYTES:
            raise FrameError("FRAME_INVALID_HEADER_LENGTH", "bad header length")
        body_len = frame_len - 4
        body = self._read_exact(body_len)
        if body is None:
            raise FrameError("FRAME_TRUNCATED", "stdin EOF inside frame")
        hb = body[:header_len]
        payload = body[header_len:]
        try:
            header = json.loads(hb.decode("utf-8"))
        except Exception as exc:
            raise FrameError("FRAME_BAD_JSON", "invalid JSON header: %s" % exc)
        if not isinstance(header, dict):
            raise FrameError("FRAME_BAD_JSON", "header must be an object")
        if header.get("v") != PROTOCOL_VERSION:
            raise FrameError("FRAME_UNSUPPORTED_VERSION", "unsupported version %r" % header.get("v"))
        if not isinstance(header.get("type"), str) or not header.get("type"):
            raise FrameError("FRAME_BAD_HEADER", "header.type required")
        if not isinstance(header.get("id"), str) or not header.get("id"):
            raise FrameError("FRAME_BAD_HEADER", "header.id required")
        return header, payload


class RequestCancelled(Exception):
    pass


class RequestState:
    def __init__(self, runtime, header):
        self.runtime = runtime
        self.id = header["id"]
        self.method = str(header.get("method") or "GET")
        self.path = str(header.get("path") or "/")
        self.query = str(header.get("query") or "")
        self.headers = header.get("headers") if isinstance(header.get("headers"), dict) else {}
        self._cond = threading.Condition()
        self._chunks = []
        self._body_bytes = 0
        self._body_ended = False
        self._body_error = None
        self._last_data_seq = -1
        self.cancelled = False
        self.cancel_reason = ""
        self._cancel_callbacks = []
        self._resp_started = False
        self._resp_ended = False
        self._seq_out = 0
        self._resp_lock = threading.Lock()
        self._started_at = time.time()

    # ---- request body ----
    def _push_body(self, header, payload):
        seq = header.get("seq")
        if not isinstance(seq, int) or isinstance(seq, bool) or seq < 0:
            self._fail_body("request.data requires non-negative integer seq")
            return
        with self._cond:
            if seq <= self._last_data_seq:
                self._fail_body("request.data out of order")
                return
            if seq != self._last_data_seq + 1:
                self._fail_body("request.data seq gap")
                return
            self._last_data_seq = seq
            if self._body_error is not None:
                return
            self._chunks.append(payload)
            self._body_bytes += len(payload)
            if self._body_bytes > self.runtime.max_body_buffer_bytes:
                self._body_error = "request body buffer limit exceeded"
                self._chunks.clear()
                self._body_bytes = 0
            self._cond.notify_all()

    def _end_body(self):
        with self._cond:
            self._body_ended = True
            self._cond.notify_all()

    def _fail_body(self, message):
        self._body_error = message
        self._body_ended = True
        self._cond.notify_all()

    def iter_body(self):
        while True:
            with self._cond:
                while not self._chunks and not self._body_ended and not self.cancelled and self._body_error is None:
                    self._cond.wait(timeout=0.5)
                if self.cancelled:
                    raise RequestCancelled(self.cancel_reason or "cancelled")
                if self._chunks:
                    chunk = self._chunks.pop(0)
                    self._body_bytes -= len(chunk)
                    self._cond.notify_all()
                    yield chunk
                    continue
                if self._body_error is not None:
                    raise RequestError("REQUEST_BODY_BUFFER_LIMIT", self._body_error)
                if self._body_ended:
                    return

    def read_body(self, max_bytes=None):
        out = bytearray()
        for chunk in self.iter_body():
            out.extend(chunk)
            if max_bytes is not None and len(out) > max_bytes:
                raise RequestError("REQUEST_TOO_LARGE", "request body too large")
        return bytes(out)

    # ---- cancellation ----
    def on_cancel(self, callback):
        with self._cond:
            if self.cancelled:
                run_now = True
            else:
                run_now = False
                self._cancel_callbacks.append(callback)
        if run_now:
            try:
                callback()
            except Exception:
                pass

    def cancel(self, reason=""):
        callbacks = []
        with self._cond:
            if self.cancelled:
                return
            self.cancelled = True
            self.cancel_reason = reason
            callbacks = self._cancel_callbacks[:]
            self._cancel_callbacks.clear()
            self._cond.notify_all()
        for cb in callbacks:
            try:
                cb()
            except Exception:
                pass

    def wait_cancelled(self, timeout=None):
        with self._cond:
            if self.cancelled:
                return True
            self._cond.wait(timeout=timeout)
            return self.cancelled

    # ---- response ----
    def send_response_start(self, status_code, headers=None):
        with self._resp_lock:
            if self.cancelled or self._resp_started or self._resp_ended:
                return False
            self._resp_started = True
            self.runtime.protocol.write_frame({
                "v": 1, "id": self.id, "type": "response.start",
                "statusCode": int(status_code), "headers": headers or {},
            })
            return True

    def send_response_data(self, data):
        if isinstance(data, str):
            data = data.encode("utf-8")
        if not isinstance(data, (bytes, bytearray, memoryview)):
            raise FrameError("FRAME_BAD_PAYLOAD", "response data must be bytes/str")
        if isinstance(data, memoryview):
            data = data.tobytes()
        elif isinstance(data, bytearray):
            data = bytes(data)
        with self._resp_lock:
            if self.cancelled or self._resp_ended or not self._resp_started:
                return False
            seq = self._seq_out
            self._seq_out += 1
            self.runtime.protocol.write_frame({
                "v": 1, "id": self.id, "type": "response.data", "seq": seq,
            }, data)
            return True

    def send_response_end(self):
        with self._resp_lock:
            if self._resp_ended or not self._resp_started:
                return False
            self._resp_ended = True
            if self.cancelled:
                return False
            self.runtime.protocol.write_frame({
                "v": 1, "id": self.id, "type": "response.end", "seq": self._seq_out,
            })
            return True

    def send_json(self, status_code, obj):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response_start(status_code, {"content-type": "application/json; charset=utf-8", "content-length": str(len(body))})
        if body:
            self.send_response_data(body)
        self.send_response_end()

    def send_error(self, status_code, message, code="error"):
        self.send_json(status_code, {"error": {"message": message, "code": code}})


class RequestError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code
        self.message = message


class WorkerRuntime:
    def __init__(self, handler, name="worker", version="0.0.0", metadata=None,
                 max_concurrent=64, max_body_buffer_bytes=8 * 1024 * 1024,
                 max_frame_bytes=DEFAULT_MAX_FRAME_BYTES, protocol=None):
        self.protocol = protocol or ProtocolIO(max_frame_bytes=max_frame_bytes)
        self.handler = handler
        self.name = name
        self.version = version
        self.metadata = metadata or {}
        self.max_concurrent = max_concurrent
        self.max_body_buffer_bytes = max_body_buffer_bytes
        self._states = {}
        self._states_lock = threading.Lock()
        self._stop = threading.Event()

    def log(self, *args):
        self.protocol.log(*args)

    def emit_event(self, event, data=None, request_id=None):
        header = {"v": 1, "id": request_id or "worker", "type": "worker.event", "event": event}
        if data is not None:
            header["data"] = data
        self.protocol.write_frame(header)

    def emit_error(self, code, message, request_id="worker"):
        self.protocol.write_frame({"v": 1, "id": request_id, "type": "worker.error", "code": code, "message": message})

    def serve(self):
        ready = {
            "v": 1, "id": "worker", "type": "worker.ready",
            "name": self.name, "version": self.version,
            "protocolVersion": PROTOCOL_VERSION,
            "capabilities": self.metadata,
            "pid": os.getpid(),
        }
        self.protocol.write_frame(ready)
        try:
            while not self._stop.is_set():
                try:
                    frame = self.protocol.read_frame()
                except FrameError as exc:
                    self.log("protocol error:", exc.code, exc.message)
                    self.emit_error(exc.code, exc.message)
                    break
                if frame is None:
                    break
                header, payload = frame
                self._dispatch(header, payload)
        finally:
            self._shutdown()

    def stop(self):
        self._stop.set()

    def _dispatch(self, header, payload):
        typ = header.get("type")
        req_id = header.get("id")
        if typ == "request.start":
            self._start_request(header)
        elif typ == "request.data":
            state = self._get_state(req_id)
            if state:
                state._push_body(header, payload)
        elif typ == "request.end":
            state = self._get_state(req_id)
            if state:
                state._end_body()
        elif typ == "cancel":
            state = self._get_state(req_id)
            if state:
                reason = str(header.get("reason") or "cancelled")
                state.cancel(reason)
                self.emit_event("cancelled", {"reason": reason}, request_id=req_id)
        elif typ == "ping":
            self.protocol.write_frame({"v": 1, "id": req_id, "type": "pong"})
        else:
            self.emit_error("UNKNOWN_FRAME_TYPE", "unknown frame type %r" % typ, request_id=req_id or "worker")

    def _get_state(self, req_id):
        with self._states_lock:
            return self._states.get(req_id)

    def _start_request(self, header):
        req_id = header["id"]
        with self._states_lock:
            active = len(self._states)
            if active >= self.max_concurrent:
                state = RequestState(self, header)
                state.send_response_start(429, {"content-type": "application/json; charset=utf-8"})
                state.send_response_data(b'{"error":{"message":"too many concurrent requests","code":"TOO_MANY_REQUESTS"}}')
                state.send_response_end()
                return
            state = RequestState(self, header)
            self._states[req_id] = state
        thread = threading.Thread(target=self._run_handler, args=(state,), name="req-%s" % req_id[:18], daemon=True)
        state.thread = thread
        thread.start()

    def _run_handler(self, state):
        try:
            self.handler(state)
            if not state.cancelled and state._resp_started and not state._resp_ended:
                state.send_response_end()
        except RequestCancelled:
            pass
        except RequestError as exc:
            if not state.cancelled:
                if not state._resp_started:
                    state.send_error(413 if exc.code == "REQUEST_BODY_BUFFER_LIMIT" else 400, exc.message, exc.code)
                elif not state._resp_ended:
                    state.send_response_end()
        except Exception as exc:
            self.log("handler error for %s: %s" % (state.id, exc))
            self.log(traceback.format_exc())
            if not state.cancelled:
                try:
                    if not state._resp_started:
                        state.send_error(500, str(exc), "HANDLER_ERROR")
                    elif not state._resp_ended:
                        state.send_response_end()
                except Exception:
                    pass
        finally:
            with self._states_lock:
                self._states.pop(state.id, None)

    def _shutdown(self):
        with self._states_lock:
            states = list(self._states.values())
        for st in states:
            st.cancel("worker shutting down")
        # Give handlers a brief moment to unwind; process exit will clean up daemons.
        deadline = time.time() + 1.0
        for st in states:
            th = getattr(st, "thread", None)
            if th and th.is_alive():
                th.join(max(0.0, deadline - time.time()))


def install_signal_handlers(runtime):
    def _stop(signum, frame):
        runtime.stop()
    for sig in (getattr(signal, "SIGINT", None), getattr(signal, "SIGTERM", None)):
        if sig is not None:
            try:
                signal.signal(sig, _stop)
            except Exception:
                pass
