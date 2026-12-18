#!/usr/bin/env python3
"""Python P1 test worker: exercises framing, concurrency, streaming, cancel, crash."""
import argparse
import hashlib
import hmac
import json
import os
import sys
import threading
import time
import urllib.parse

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", "..", "workers", "_lib")))
from ipc import RequestCancelled, WorkerRuntime, install_signal_handlers  # noqa: E402

API_KEY = os.environ.get("API_KEY") or ""
PANEL_TOKENS = set()
AIGW_MANAGED = os.environ.get("AIGW_MANAGED") == "1"
AIGW_WORKER_ID = os.environ.get("AIGW_WORKER_ID") or ""
AIGW_INTERNAL_KEY = os.environ.get("AIGW_INTERNAL_KEY") or ""


def _header(headers, name):
    target = name.lower()
    for k, v in (headers or {}).items():
        if str(k).lower() == target:
            if isinstance(v, list):
                return str(v[0]) if v else ""
            return str(v)
    return ""


def verify_internal_auth(req):
    if not AIGW_MANAGED or not AIGW_INTERNAL_KEY or not AIGW_WORKER_ID:
        return False
    header = _header(req.headers, "x-aigw-internal-auth")
    parts = header.split(".")
    if len(parts) != 4 or parts[0] != "v1" or not parts[1].isdigit() or not parts[2]:
        return False
    if len(parts[3]) != 64:
        return False
    try:
        ts = int(parts[1])
    except ValueError:
        return False
    if abs(int(time.time()) - ts) > 60:
        return False
    payload = "\n".join(["v1", AIGW_WORKER_ID, str(req.method or "GET").upper(),
                         str(req.path or "/"), str(req.query or ""), parts[1], parts[2]])
    expected = hmac.new(AIGW_INTERNAL_KEY.encode("utf-8"), payload.encode("utf-8"), hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, parts[3].lower())
PANEL_HTML = b"""<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>Test Panel</title></head>
<body><h1>Test Worker Panel</h1>
<button id="login">login</button><div id="status">loading</div>
<script>
async function refresh(){ const r=await fetch('/panel/status'); document.getElementById('status').textContent=JSON.stringify(await r.json()); }
refresh();
</script></body></html>"""


def check_v1_auth(req):
    if not API_KEY:
        return True
    auth = req.headers.get("authorization") or req.headers.get("Authorization") or ""
    if auth != "Bearer " + API_KEY:
        req.send_json(401, {"error": {"message": "missing or invalid worker key", "code": "invalid_api_key"}})
        return False
    return True


def handler(req):
    if AIGW_MANAGED:
        trusted = verify_internal_auth(req)
        sanitized = {}
        for k, v in (req.headers or {}).items():
            lk = str(k).lower()
            if lk.startswith("x-aigw-") or lk == "x-panel-token":
                continue
            sanitized[k] = v
        req.headers = sanitized
        req.aigw_trusted_admin = trusted
    else:
        req.aigw_trusted_admin = False
    parsed = urllib.parse.urlsplit(req.path)
    path = parsed.path
    query = urllib.parse.parse_qs(parsed.query)
    if path == "/health":
        req.send_json(200, {"ok": True, "worker": "python-fixture", "pid": os.getpid()})
        return
    if path == "/v1/models":
        if not check_v1_auth(req):
            return
        req.send_json(200, {"object": "list", "data": [
            {"id": "test-model", "object": "model", "owned_by": "test"},
            {"id": "ns/model-x", "object": "model", "owned_by": "test"},
        ]})
        return
    if path in ("/v1/chat/completions", "/v1/responses", "/v1/messages"):
        if not check_v1_auth(req):
            return
        raw = req.read_body()
        try:
            payload = json.loads(raw.decode("utf-8"))
        except Exception:
            req.send_json(400, {"error": {"message": "bad json", "code": "invalid_json"}})
            return
        model = payload.get("model")
        if payload.get("stream") and path == "/v1/chat/completions":
            req.send_response_start(200, {"content-type": "text/event-stream", "cache-control": "no-store"})
            for i in range(3):
                req.send_response_data(("data: " + json.dumps({"seq": i, "model": model}) + "\n\n").encode("utf-8"))
                time.sleep(0.03)
            req.send_response_data(b"data: [DONE]\n\n")
            req.send_response_end()
            return
        req.send_json(200, {"ok": True, "path": path, "model": model, "authOk": bool(API_KEY), "stream": bool(payload.get("stream"))})
        return
    if path in ("/", "/panel", "/panel/"):
        req.send_response_start(200, {"content-type": "text/html; charset=utf-8", "content-length": str(len(PANEL_HTML))})
        req.send_response_data(PANEL_HTML)
        req.send_response_end()
        return
    if path == "/panel/status":
        req.send_json(200, {
            "ok": True, "panel": "test", "pid": os.getpid(),
            "authenticated": bool(getattr(req, "aigw_trusted_admin", False)),
            "managed": AIGW_MANAGED,
        })
        return
    if path == "/panel/login":
        raw = req.read_body()
        try:
            payload = json.loads(raw.decode("utf-8"))
        except Exception:
            payload = {}
        if payload.get("password") == "testpass":
            token = "tok-" + os.urandom(8).hex()
            PANEL_TOKENS.add(token)
            req.send_json(200, {"ok": True, "token": token})
        else:
            req.send_json(401, {"error": {"message": "bad password", "code": "invalid_password"}})
        return
    if path == "/panel/protected":
        token = req.headers.get("x-panel-token") or req.headers.get("X-Panel-Token") or ""
        if not getattr(req, "aigw_trusted_admin", False) and token not in PANEL_TOKENS:
            req.send_json(401, {"error": {"message": "panel token required", "code": "unauthorized"}})
            return
        req.send_json(200, {"ok": True, "secret": "protected-data", "trusted": bool(getattr(req, "aigw_trusted_admin", False))})
        return
    if path == "/panel/cookie":
        body = b"cookie-ok"
        req.send_response_start(200, {
            "content-type": "text/plain; charset=utf-8",
            "content-length": str(len(body)),
            "set-cookie": ["sid=abc; Path=/; HttpOnly; SameSite=Lax", "other=1; Path=/panel; Domain=127.0.0.1"],
        })
        req.send_response_data(body)
        req.send_response_end()
        return
    if path == "/redirect":
        req.send_response_start(302, {"location": "/panel/status", "content-length": "0"})
        req.send_response_end()
        return
    if path == "/redirect-local":
        req.send_response_start(302, {"location": "http://127.0.0.1:9999/panel/status", "content-length": "0"})
        req.send_response_end()
        return
    if path == "/headers":
        body = b""
        if req.method == "POST":
            body = req.read_body()
        req.send_json(200, {
            "method": req.method, "path": req.path, "query": req.query,
            "headers": req.headers, "bodyLength": len(body),
        })
        return
    if path == "/echo":
        chunks = []
        total = 0
        max_chunk = 0
        count = 0
        for chunk in req.iter_body():
            chunks.append(chunk)
            total += len(chunk)
            max_chunk = max(max_chunk, len(chunk))
            count += 1
        data = b"".join(chunks)
        req.send_json(200, {
            "bytes": total, "chunks": count, "maxChunk": max_chunk,
            "sha256": hashlib.sha256(data).hexdigest(), "method": req.method,
        })
        return
    if path == "/stream":
        n = int(query.get("chunks", ["5"])[0])
        delay = float(query.get("delay", ["0.02"])[0])
        req.send_response_start(200, {"content-type": "text/event-stream", "cache-control": "no-store"})
        for i in range(n):
            if req.cancelled:
                raise RequestCancelled("cancelled")
            req.send_response_data(("data: {\"seq\":%d}\n\n" % i).encode("utf-8"))
            if delay > 0:
                time.sleep(delay)
        req.send_response_data(b"data: [DONE]\n\n")
        req.send_response_end()
        return
    if path == "/big":
        size = int(query.get("size", ["1048576"])[0])
        chunk_size = int(query.get("chunk", ["65536"])[0])
        req.send_response_start(200, {"content-type": "application/octet-stream", "content-length": str(size)})
        sent = 0
        block = bytes(range(256))
        while sent < size:
            n = min(chunk_size, size - sent)
            piece = (block * ((n // 256) + 1))[:n]
            req.send_response_data(piece)
            sent += n
        req.send_response_end()
        return
    if path == "/upload":
        # Consume slowly to exercise body chunking / bounded queues.
        delay = float(query.get("delay", ["0"])[0])
        h = hashlib.sha256()
        total = 0
        chunks = 0
        for chunk in req.iter_body():
            h.update(chunk)
            total += len(chunk)
            chunks += 1
            if delay > 0:
                time.sleep(delay)
        req.send_json(200, {"bytes": total, "chunks": chunks, "sha256": h.hexdigest()})
        return
    if path == "/cancel":
        req.send_response_start(200, {"content-type": "text/event-stream"})
        i = 0
        while not req.cancelled:
            req.send_response_data(("data: tick %d\n\n" % i).encode("utf-8"))
            i += 1
            time.sleep(0.03)
        raise RequestCancelled("client cancelled")
    if path == "/crash":
        os._exit(7)
    if path == "/crash-stream":
        req.send_response_start(200, {"content-type": "text/event-stream"})
        req.send_response_data(b"data: before-crash\n\n")
        time.sleep(0.05)
        os._exit(8)
    if path == "/delay":
        ms = int(query.get("ms", ["50"])[0])
        time.sleep(ms / 1000.0)
        req.send_json(200, {"sleptMs": ms})
        return
    req.send_json(404, {"error": "not found", "path": path})


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--name", default="python-fixture")
    ap.add_argument("--max-concurrent", type=int, default=64)
    ap.add_argument("--max-body-buffer", type=int, default=8 * 1024 * 1024)
    args = ap.parse_args()
    runtime = WorkerRuntime(
        handler, name=args.name, version="1.0.0",
        metadata={"protocols": ["test"], "fixture": "python"},
        max_concurrent=args.max_concurrent,
        max_body_buffer_bytes=args.max_body_buffer,
    )
    install_signal_handlers(runtime)
    runtime.serve()


if __name__ == "__main__":
    main()
