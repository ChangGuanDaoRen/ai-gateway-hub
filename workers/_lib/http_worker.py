"""Run an upstream Python BaseHTTPRequestHandler over an in-process socketpair.

No TCP listener is created: each IPC request gets a socketpair and a fresh
handler instance; the original handler reads/writes standard HTTP/1.1 bytes.
"""
from __future__ import annotations

import hashlib
import hmac
import os
import socket
import threading
import time

from ipc import RequestCancelled



def _header_value(headers, name):
    target = name.lower()
    for key, value in (headers or {}).items():
        if str(key).lower() != target:
            continue
        if isinstance(value, list):
            return str(value[0]) if value else ""
        return str(value)
    return ""


def verify_internal_auth(req):
    """Verify a Gateway-signed internal admin credential for this request."""
    if os.environ.get("AIGW_MANAGED") != "1":
        return False
    key = os.environ.get("AIGW_INTERNAL_KEY") or ""
    worker_id = os.environ.get("AIGW_WORKER_ID") or ""
    if not key or not worker_id:
        return False
    header = _header_value(req.headers, "x-aigw-internal-auth")
    parts = header.split(".") if header else []
    if len(parts) != 4 or parts[0] != "v1":
        return False
    _, ts_raw, nonce, signature = parts
    if not ts_raw.isdigit() or not nonce:
        return False
    if len(signature) != 64:
        return False
    try:
        timestamp = int(ts_raw)
    except ValueError:
        return False
    if abs(int(time.time()) - timestamp) > 60:
        return False
    payload = "\n".join([
        "v1", worker_id, str(req.method or "GET").upper(),
        str(req.path or "/"), str(req.query or ""), ts_raw, nonce,
    ])
    expected = hmac.new(key.encode("utf-8"), payload.encode("utf-8"), hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, signature.lower())


class FakeServer:
    """Minimal server object expected by BaseHTTPRequestHandler subclasses."""

    def __init__(self, handler_cls, address=("127.0.0.1", 18787), managed_panel=False):
        self.RequestHandlerClass = handler_cls
        self.server_address = address
        self.server_name = address[0]
        self.server_port = address[1]
        self.managed_panel = managed_panel
        self._shutdown_event = None
        self._runtime = None

    def serve_forever(self, *args, **kwargs):
        raise NotImplementedError

    def shutdown(self):
        if self._runtime is not None:
            self._runtime.stop()

    def server_close(self):
        pass

    def service_actions(self):
        pass


def _parse_headers(raw_lines):
    headers = {}
    for line in raw_lines:
        if not line:
            continue
        if b":" not in line:
            continue
        name, value = line.split(b":", 1)
        key = name.decode("latin-1").strip().lower()
        val = value.decode("latin-1").strip()
        if key in headers:
            if isinstance(headers[key], list):
                headers[key].append(val)
            else:
                headers[key] = [headers[key], val]
        else:
            headers[key] = val
    return headers


def _send_request_head(sock, req, headers):
    lines = [f"{req.method} {req.path}{('?' + req.query) if req.query else ''} HTTP/1.1"]
    for key, value in headers.items():
        if isinstance(value, list):
            for item in value:
                lines.append(f"{key}: {item}")
        else:
            lines.append(f"{key}: {value}")
    raw = ("\r\n".join(lines) + "\r\n\r\n").encode("utf-8")
    sock.sendall(raw)


def _request_headers(req):
    out = {}
    for key, value in (req.headers or {}).items():
        lk = str(key).lower()
        if lk in ("connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade", "expect"):
            continue
        out[str(key)] = value
    # Force one-request connection semantics so the handler closes after reply.
    out["Connection"] = "close"
    if not any(str(k).lower() == "host" for k in out):
        out["Host"] = "127.0.0.1:18787"
    return out


def _read_until_headers(sock):
    buf = bytearray()
    while True:
        if b"\r\n\r\n" in buf:
            head, rest = bytes(buf).split(b"\r\n\r\n", 1)
            return head, rest
        chunk = sock.recv(65536)
        if not chunk:
            if not buf:
                return None, b""
            raise IOError("connection closed before response headers")
        buf.extend(chunk)
        if len(buf) > 1024 * 1024:
            raise IOError("response headers too large")


def _parse_response_head(head_bytes):
    lines = head_bytes.split(b"\r\n")
    if not lines:
        raise IOError("empty response")
    status_line = lines[0].decode("latin-1")
    parts = status_line.split(" ", 2)
    if len(parts) < 2 or not parts[0].startswith("HTTP/"):
        raise IOError("invalid status line: %r" % status_line[:120])
    try:
        status = int(parts[1])
    except ValueError:
        raise IOError("invalid status code: %r" % status_line[:120])
    return status, _parse_headers(lines[1:])


def _handle_chunked(sock, rest, req):
    buf = bytearray(rest)
    while True:
        # read chunk size line
        while b"\r\n" not in buf:
            chunk = sock.recv(65536)
            if not chunk:
                raise IOError("unexpected EOF in chunked response")
            buf.extend(chunk)
        idx = buf.index(b"\r\n")
        line = bytes(buf[:idx])
        del buf[:idx + 2]
        size_part = line.split(b";", 1)[0].strip()
        try:
            size = int(size_part, 16)
        except ValueError:
            raise IOError("invalid chunk size")
        if size == 0:
            # consume trailers until empty line
            while True:
                while b"\r\n" not in buf:
                    chunk = sock.recv(65536)
                    if not chunk:
                        return
                    buf.extend(chunk)
                i = buf.index(b"\r\n")
                trailer = bytes(buf[:i])
                del buf[:i + 2]
                if trailer == b"":
                    return
        need = size + 2
        while len(buf) < need:
            chunk = sock.recv(65536)
            if not chunk:
                raise IOError("unexpected EOF in chunk payload")
            buf.extend(chunk)
        payload = bytes(buf[:size])
        del buf[:need]
        if payload and not req.cancelled:
            req.send_response_data(payload)


def _stream_http_response(sock, req, initial_rest=b""):
    head, rest = _read_until_headers(sock)
    if head is None:
        raise IOError("handler closed connection without response")
    status, headers = _parse_response_head(head)
    # Skip interim 100 Continue responses.
    while status == 100:
        head, rest = _read_until_headers(sock)
        if head is None:
            raise IOError("handler closed after 100 Continue")
        status, headers = _parse_response_head(head)
    te = headers.get("transfer-encoding", "")
    if isinstance(te, list):
        te = ",".join(te)
    chunked = "chunked" in str(te).lower()
    content_length = None
    if not chunked:
        cl = headers.get("content-length")
        if isinstance(cl, list):
            cl = cl[0]
        if cl is not None:
            try:
                content_length = int(str(cl).strip())
            except ValueError:
                content_length = None
    out_headers = {}
    for k, v in headers.items():
        if k in ("transfer-encoding", "connection", "keep-alive"):
            continue
        out_headers[k] = v
    req.send_response_start(status, out_headers)
    if req.method == "HEAD":
        req.send_response_end()
        return
    if chunked:
        _handle_chunked(sock, rest, req)
        req.send_response_end()
        return
    if content_length is not None:
        remaining = content_length
        data = rest
        while remaining > 0:
            if data:
                piece = data[:remaining]
                data = data[len(piece):]
                if piece and not req.cancelled:
                    req.send_response_data(piece)
                remaining -= len(piece)
                if remaining == 0:
                    break
            try:
                chunk = sock.recv(min(65536, max(1, remaining)))
            except OSError:
                if req.cancelled:
                    return
                raise
            if not chunk:
                raise IOError("response ended before Content-Length")
            data = chunk
        req.send_response_end()
        return
    # Close-delimited response (e.g. SSE without length/chunked).
    if rest and not req.cancelled:
        req.send_response_data(rest)
    while not req.cancelled:
        try:
            chunk = sock.recv(65536)
        except OSError:
            if req.cancelled:
                return
            raise
        if not chunk:
            break
        req.send_response_data(chunk)
    if not req.cancelled:
        req.send_response_end()


def make_http_handler(handler_cls, server_obj, log=None):
    def handle(req):
        handler_end, client_end = socket.socketpair()
        closed = {"flag": False}

        def close_sockets():
            if closed["flag"]:
                return
            closed["flag"] = True
            for s in (client_end, handler_end):
                try:
                    s.shutdown(socket.SHUT_RDWR)
                except Exception:
                    pass
                try:
                    s.close()
                except Exception:
                    pass

        def run_handler():
            try:
                handler_cls(handler_end, ("127.0.0.1", 0), server_obj)
            except Exception as exc:
                if not req.cancelled and log is not None:
                    log("handler exception for %s: %s" % (req.id, exc))
            finally:
                try:
                    handler_end.close()
                except Exception:
                    pass

        if os.environ.get("AIGW_MANAGED") == "1":
            trusted = verify_internal_auth(req)
            sanitized = {}
            for key, value in (req.headers or {}).items():
                lk = str(key).lower()
                if lk.startswith("x-aigw-") or lk == "x-panel-token":
                    continue
                sanitized[key] = value
            if trusted:
                sanitized["X-AIGW-Trusted-Admin"] = "1"
            req.headers = sanitized
        headers = _request_headers(req)
        has_content_length = any(str(k).lower() == "content-length" for k in headers)
        prefetched_body = None
        if not has_content_length:
            if req.method in ("POST", "PUT", "PATCH"):
                # Fallback for callers that did not provide Content-Length:
                # buffer within the runtime body bound and send an explicit length
                # so stdlib BaseHTTPRequestHandler can read it.
                prefetched_body = req.read_body()
                headers["Content-Length"] = str(len(prefetched_body))
            else:
                headers["Content-Length"] = "0"
        req.on_cancel(close_sockets)
        hthread = threading.Thread(target=run_handler, name="http-%s" % req.id[:14], daemon=True)
        hthread.start()
        try:
            _send_request_head(client_end, req, headers)
        except OSError as exc:
            if req.cancelled:
                raise RequestCancelled("cancelled")
            raise IOError("failed to send request head: %s" % exc)
        if prefetched_body:
            try:
                client_end.sendall(prefetched_body)
            except OSError:
                if req.cancelled:
                    raise RequestCancelled("cancelled")
                raise

        def write_body():
            try:
                if prefetched_body is not None:
                    try:
                        client_end.shutdown(socket.SHUT_WR)
                    except OSError:
                        pass
                    return
                for chunk in req.iter_body():
                    if req.cancelled:
                        return
                    client_end.sendall(chunk)
                try:
                    client_end.shutdown(socket.SHUT_WR)
                except OSError:
                    pass
            except (RequestCancelled, OSError):
                pass

        bthread = threading.Thread(target=write_body, name="body-%s" % req.id[:14], daemon=True)
        bthread.start()
        try:
            _stream_http_response(client_end, req)
        except (OSError, IOError) as exc:
            if req.cancelled:
                raise RequestCancelled("cancelled")
            raise
        finally:
            try:
                client_end.close()
            except Exception:
                pass
            try:
                handler_end.close()
            except Exception:
                pass
            # Do not block the runtime thread on a handler stuck in upstream I/O.
            hthread.join(timeout=0.2)
            bthread.join(timeout=0.2)

    return handle
