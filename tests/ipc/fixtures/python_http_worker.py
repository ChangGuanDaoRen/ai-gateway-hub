#!/usr/bin/env python3
"""P1 fixture: exercise workers/_lib/http_worker.py with a real BaseHTTPRequestHandler."""
import hashlib
import json
import os
import sys
import time
from http.server import BaseHTTPRequestHandler

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", "..", "workers", "_lib")))
from ipc import ProtocolIO, WorkerRuntime, install_signal_handlers  # noqa: E402
from http_worker import FakeServer, make_http_handler  # noqa: E402


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        return

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path == "/json":
            body = json.dumps({"ok": True, "path": self.path, "token": self.headers.get("X-Panel-Token")}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if path == "/stream":
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Connection", "close")
            self.end_headers()
            for i in range(4):
                self.wfile.write(("data: {\"seq\":%d}\n\n" % i).encode())
                self.wfile.flush()
                time.sleep(0.05)
            self.wfile.write(b"data: [DONE]\n\n")
            self.wfile.flush()
            self.close_connection = True
            return
        if path == "/chunked":
            self.send_response(200)
            self.send_header("Content-Type", "text/plain")
            self.send_header("Transfer-Encoding", "chunked")
            self.end_headers()
            for part in (b"abc", b"defg"):
                self.wfile.write(("%x\r\n" % len(part)).encode() + part + b"\r\n")
                self.wfile.flush()
                time.sleep(0.03)
            self.wfile.write(b"0\r\n\r\n")
            self.wfile.flush()
            self.close_connection = True
            return
        if path == "/cancel":
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Connection", "close")
            self.end_headers()
            i = 0
            try:
                while i < 1000:
                    self.wfile.write(("data: tick %d\n\n" % i).encode())
                    self.wfile.flush()
                    i += 1
                    time.sleep(0.03)
            except Exception:
                return
            return
        self.send_response(404)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or "0")
        data = self.rfile.read(length) if length else b""
        body = json.dumps({
            "bytes": len(data),
            "sha256": hashlib.sha256(data).hexdigest(),
            "path": self.path,
            "token": self.headers.get("X-Panel-Token"),
        }).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def main():
    protocol = ProtocolIO()
    server = FakeServer(Handler, address=("127.0.0.1", 18787))
    handler = make_http_handler(Handler, server, log=lambda line: print(line, file=sys.stderr, flush=True))
    runtime = WorkerRuntime(handler, name="python-http-fixture", version="1.0.0",
                            metadata={"protocols": ["test"]}, protocol=protocol)
    install_signal_handlers(runtime)
    runtime.serve()


if __name__ == "__main__":
    main()
