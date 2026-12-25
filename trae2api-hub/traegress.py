# -*- coding: utf-8 -*-
"""Account-bound HTTP CONNECT / SOCKS5 egress for the Trae gateway."""
import base64
import http.client
import socket
import ssl
import threading
import urllib.parse
import urllib.request


class EgressError(OSError):
    """Explicit account proxy failed; never fall back to direct."""


class _ProxyConnection(http.client.HTTPConnection):
    def __init__(self, host, port, proxy_url, timeout, source_address=None):
        raise RuntimeError("abstract _ProxyConnection")

    def connect(self):
        return _proxy_connect(self)


class _ProxyHTTPSConnection(http.client.HTTPSConnection):
    def __init__(self, host, port, proxy_url, timeout, source_address=None,
                 context=None):
        parsed = urllib.parse.urlsplit(proxy_url)
        proxy_host = parsed.hostname
        proxy_port = parsed.port or (443 if parsed.scheme == "https" else 80)
        super().__init__(proxy_host, port=proxy_port, timeout=timeout,
                         source_address=source_address,
                         context=context or ssl.create_default_context())
        self._tunnel_target = (host, port)
        self._proxy_scheme = parsed.scheme.lower()
        self._proxy_userinfo = (parsed.username, parsed.password)

class _ProxyHTTPConnection(http.client.HTTPConnection):
    def __init__(self, host, port, proxy_url, timeout, source_address=None):
        parsed = urllib.parse.urlsplit(proxy_url)
        proxy_host = parsed.hostname
        proxy_port = parsed.port or (443 if parsed.scheme == "https" else 80)
        super().__init__(proxy_host, port=proxy_port, timeout=timeout,
                         source_address=source_address)
        self._tunnel_target = (host, port)
        self._proxy_scheme = parsed.scheme.lower()
        self._proxy_userinfo = (parsed.username, parsed.password)

_ProxyHTTPSConnection.connect = _ProxyConnection.connect
_ProxyHTTPConnection.connect = _ProxyConnection.connect


def _proxy_connect(self):
        if self._proxy_scheme in ("http", "https"):
            self.sock = socket.create_connection(
                (self.host, self.port), timeout=self.timeout,
                source_address=self.source_address)
            if self._proxy_scheme == "https":
                self.sock = ssl.create_default_context().wrap_socket(
                    self.sock, server_hostname=self.host)
            target = "%s:%d" % self._tunnel_target
            headers = {"Host": target}
            if self._proxy_userinfo[0]:
                raw = ("%s:%s" % (urllib.parse.unquote(self._proxy_userinfo[0] or ""),
                                  urllib.parse.unquote(self._proxy_userinfo[1] or "")))
                creds = base64.b64encode(raw.encode("utf-8")).decode("ascii")
                headers["Proxy-Authorization"] = "Basic " + creds
            self.sock.sendall(
                ("CONNECT %s HTTP/1.1\r\n" % target).encode("ascii")
                + b"".join(("%s: %s\r\n" % (k, v)).encode("latin-1")
                           for k, v in headers.items())
                + b"\r\n")
            response = self.sock.makefile("rb")
            try:
                status_line = response.readline()
                while True:
                    header = response.readline()
                    if not header or header in (b"\r\n", b"\n"):
                        break
                if not status_line or b" 200" not in status_line:
                    raise EgressError("proxy CONNECT failed: %s"
                                      % status_line.decode("latin-1", "replace").strip())
            finally:
                response.close()
            return
        if self._proxy_scheme in ("socks5", "socks5h"):
            host, port = self._tunnel_target
            self.sock = socket.create_connection(
                (self.host, self.port), timeout=self.timeout,
                source_address=self.source_address)
            auth = self._proxy_userinfo[0] is not None
            methods = b"\x05\x02\x00\x02" if auth else b"\x05\x01\x00"
            self.sock.sendall(methods)
            greeting = _recv_exact(self.sock, 2)
            if greeting[0] != 5:
                raise EgressError("SOCKS5 greeting invalid")
            if greeting[1] == 2 and auth:
                username = urllib.parse.unquote(self._proxy_userinfo[0] or "").encode("utf-8")
                password = urllib.parse.unquote(self._proxy_userinfo[1] or "").encode("utf-8")
                self.sock.sendall(b"\x01" + bytes([len(username)]) + username
                                  + bytes([len(password)]) + password)
                auth_reply = _recv_exact(self.sock, 2)
                if auth_reply[1] != 0:
                    raise EgressError("SOCKS5 authentication failed")
            elif greeting[1] != 0:
                raise EgressError("SOCKS5 no acceptable authentication method")
            host_bytes = host.encode("idna") if all(ord(ch) < 128 for ch in host) else host.encode("idna")
            request = b"\x05\x01\x00\x03" + bytes([len(host_bytes)]) + host_bytes + port.to_bytes(2, "big")
            self.sock.sendall(request)
            reply = _recv_exact(self.sock, 4)
            if reply[0] != 5 or reply[1] != 0:
                raise EgressError("SOCKS5 connect failed: status %d" % reply[1])
            if reply[3] == 1:
                _recv_exact(self.sock, 4)
            elif reply[3] == 3:
                length = _recv_exact(self.sock, 1)[0]
                _recv_exact(self.sock, length)
            elif reply[3] == 4:
                _recv_exact(self.sock, 16)
            else:
                raise EgressError("SOCKS5 unsupported bind address type")
            _recv_exact(self.sock, 2)
            return
        raise EgressError("unsupported proxy scheme: %s" % self._proxy_scheme)


def _recv_exact(sock, size):
    chunks = []
    remaining = size
    while remaining > 0:
        part = sock.recv(remaining)
        if not part:
            raise EgressError("proxy closed connection prematurely")
        chunks.append(part)
        remaining -= len(part)
    return b"".join(chunks)


class ExplicitProxyHandler(urllib.request.BaseHandler):
    handler_order = 200
    _debuglevel = 0

    def __init__(self, proxy_url, source_address=None):
        parsed = urllib.parse.urlsplit(proxy_url)
        if parsed.scheme.lower() not in ("http", "https", "socks5", "socks5h") or not parsed.hostname:
            raise EgressError("invalid proxy URL")
        self.handler_order = 100
        self.proxy_url = proxy_url
        self.source_address = source_address

    def http_open(self, req):
        return self._open(req, _ProxyHTTPConnection, http.client.HTTPConnection)

    def https_open(self, req):
        return self._open(req, _ProxyHTTPSConnection, http.client.HTTPSConnection)

    def _open(self, req, proxy_class, direct_class):
        host = req.host
        port = 443 if req.type == "https" else 80
        proxy_url = self.proxy_url
        source_address = self.source_address
        def connection_factory(target_host, **kwargs):
            kwargs.setdefault("timeout", req.timeout)
            kwargs.setdefault("source_address", source_address)
            return proxy_class(target_host, port, proxy_url, **kwargs)
        if req.type == "https":
            return urllib.request.HTTPSHandler.do_open(
                self, connection_factory, req, context=ssl.create_default_context())
        return urllib.request.HTTPHandler.do_open(self, connection_factory, req)


class _StrictHTTPSHandler(urllib.request.HTTPSHandler):
    def __init__(self, source_address=None):
        super().__init__()
        self.source_address = source_address

    def https_open(self, req):
        host, port = req.host, 443
        source_address = self.source_address

        class BoundConnection(http.client.HTTPSConnection):
            def connect(self):
                self.sock = socket.create_connection(
                    (host, port), timeout=self.timeout,
                    source_address=source_address)
                self.sock = ssl.create_default_context().wrap_socket(
                    self.sock, server_hostname=host)

        return self.do_open(BoundConnection, req, context=self._context)


_LOCK = threading.Lock()
_OPENERS = {}


def proxy_for_account(account):
    if account is None:
        return ""
    def read(key):
        try:
            value = account.get(key)
        except Exception:
            try:
                value = getattr(account, key, None)
            except Exception:
                value = None
        return value.strip() if isinstance(value, str) and value.strip() else ""
    for key in ("proxy_own", "proxy", "egress"):
        found = read(key)
        if found:
            return found
    return ""


def opener_for_account(account):
    proxy = proxy_for_account(account)
    source_address = None
    if not proxy:
        source_address = getattr(account, "source_address", None)
        if source_address in (None, ""):
            try:
                source_address = account.get("source_address")
            except Exception:
                source_address = None
        if not source_address:
            return None
    key = (proxy, source_address)
    with _LOCK:
        opener = _OPENERS.get(key)
        if opener is None:
            handlers = ([ExplicitProxyHandler(proxy, source_address=source_address)]
                        if proxy else [_StrictHTTPSHandler(source_address=source_address)])
            opener = urllib.request.build_opener(*handlers)
            _OPENERS[key] = opener
        return opener


def open_url(req, account=None, timeout=None):
    opener = opener_for_account(account)
    if opener is None:
        return urllib.request.urlopen(req, timeout=timeout)
    return opener.open(req, timeout=timeout)


def probe_proxy(proxy_url, target_url, timeout=6):
    """Return (ok, status, detail) for a real CONNECT/SOCKS5 request."""
    req = urllib.request.Request(target_url, headers={"User-Agent": "TraeClient/TTNet"})
    try:
        with open_url(req, account={"proxy": proxy_url}, timeout=timeout) as resp:
            body = resp.read(512).decode("utf-8", "replace")
            return True, resp.status, "TLB" if "<center>TLB</center>" in body else "UNEXPECTED"
    except urllib.error.HTTPError as exc:
        body = exc.read(512).decode("utf-8", "replace")
        return True, exc.code, "TLB" if "<center>TLB</center>" in body else "UNEXPECTED"
    except Exception as exc:
        return False, 0, "%s: %s" % (type(exc).__name__, str(exc)[:120])
