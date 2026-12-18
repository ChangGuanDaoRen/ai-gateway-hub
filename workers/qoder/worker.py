#!/usr/bin/env python3
"""Qoder2API-Hub stdio Worker (reuses original Handler, no TCP listener)."""
import argparse
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, os.path.join(ROOT, "workers", "_lib"))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--app-dir", required=True)
    ap.add_argument("--data-dir", required=True)
    ap.add_argument("--max-concurrent", type=int, default=64)
    args = ap.parse_args()
    app_dir = os.path.abspath(args.app_dir)
    data_dir = os.path.abspath(args.data_dir)
    accounts_dir = os.path.join(data_dir, "accounts")
    usage_dir = os.path.join(data_dir, "usage")
    log_dir = os.path.join(data_dir, "logs")
    os.makedirs(accounts_dir, exist_ok=True)
    os.makedirs(usage_dir, exist_ok=True)
    os.makedirs(log_dir, exist_ok=True)
    os.environ.setdefault("QD_LOG_DIR", log_dir)
    # Redirect stdout to stderr and reserve fd 1 for framed IPC before importing upstream.
    from ipc import ProtocolIO, WorkerRuntime, install_signal_handlers
    protocol = ProtocolIO()
    sys.path.insert(0, app_dir)
    os.chdir(ROOT)
    import qoder_proxy
    from http_worker import FakeServer, make_http_handler

    def _is_trusted_admin(handler):
        if os.environ.get("AIGW_MANAGED") != "1":
            return False
        try:
            return str(handler.headers.get("X-AIGW-Trusted-Admin") or "").strip() == "1"
        except Exception:
            return False

    _orig_panel_ok = qoder_proxy.Handler._panel_ok
    _orig_panel_token = qoder_proxy.Handler._panel_token

    def _panel_ok(self):
        if _is_trusted_admin(self):
            return True
        return _orig_panel_ok(self)

    def _panel_token(self):
        if _is_trusted_admin(self):
            token = _orig_panel_token(self)
            return token or "aigw-managed-session"
        return _orig_panel_token(self)

    qoder_proxy.Handler._panel_ok = _panel_ok
    qoder_proxy.Handler._panel_token = _panel_token

    class IpcServer(FakeServer):
        def __init__(self, server_address, RequestHandlerClass):
            super().__init__(RequestHandlerClass, address=("127.0.0.1", 18787), managed_panel=False)
            self._args = args

        def serve_forever(self, *a, **k):
            log = lambda line: print("[qoder-worker] %s" % line, file=sys.stderr, flush=True)
            handler = make_http_handler(self.RequestHandlerClass, self, log=log)
            runtime = WorkerRuntime(
                handler, name="qoder", version="1.10.8",
                metadata={"protocols": ["chat.completions", "responses", "messages"], "health": "/health"},
                max_concurrent=self._args.max_concurrent,
                protocol=protocol,
            )
            self._runtime = runtime
            install_signal_handlers(runtime)
            runtime.serve()

    qoder_proxy._ExclusiveHTTPServer = IpcServer
    sys.argv = [
        "qoder_proxy.py", "--host", "127.0.0.1", "--port", "0",
        "--accounts-dir", accounts_dir, "--usage-dir", usage_dir,
    ]
    qoder_proxy.main()


if __name__ == "__main__":
    main()
