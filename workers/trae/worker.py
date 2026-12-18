#!/usr/bin/env python3
"""Trae2API-Hub stdio Worker (reuses original Handler, no TCP listener)."""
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
    os.makedirs(accounts_dir, exist_ok=True)
    os.makedirs(usage_dir, exist_ok=True)
    os.environ.setdefault("QODER_DISABLE", "1")
    from ipc import ProtocolIO, WorkerRuntime, install_signal_handlers
    protocol = ProtocolIO()
    sys.path.insert(0, app_dir)
    os.chdir(ROOT)
    import trae_proxy
    from http_worker import FakeServer, make_http_handler

    def _is_trusted_admin(handler):
        if os.environ.get("AIGW_MANAGED") != "1":
            return False
        try:
            return str(handler.headers.get("X-AIGW-Trusted-Admin") or "").strip() == "1"
        except Exception:
            return False

    _orig_panel_ok = trae_proxy.Handler._panel_ok
    _orig_panel_token = trae_proxy.Handler._panel_token

    def _panel_ok(self):
        if _is_trusted_admin(self):
            return True
        return _orig_panel_ok(self)

    def _panel_token(self):
        if _is_trusted_admin(self):
            token = _orig_panel_token(self)
            return token or "aigw-managed-session"
        return _orig_panel_token(self)

    trae_proxy.Handler._panel_ok = _panel_ok
    trae_proxy.Handler._panel_token = _panel_token

    class IpcServer(FakeServer):
        def __init__(self, server_address, RequestHandlerClass):
            super().__init__(RequestHandlerClass, address=("127.0.0.1", 18787), managed_panel=False)
            self._args = args

        def serve_forever(self, *a, **k):
            log = lambda line: print("[trae-worker] %s" % line, file=sys.stderr, flush=True)
            handler = make_http_handler(self.RequestHandlerClass, self, log=log)
            runtime = WorkerRuntime(
                handler, name="trae", version="1.11.0",
                metadata={"protocols": ["chat.completions", "responses", "messages"], "health": "/health"},
                max_concurrent=self._args.max_concurrent,
                protocol=protocol,
            )
            self._runtime = runtime
            install_signal_handlers(runtime)
            runtime.serve()

    trae_proxy.ThreadingHTTPServer = IpcServer
    sys.argv = [
        "trae_proxy.py", "--host", "127.0.0.1", "--port", "0",
        "--accounts-dir", accounts_dir, "--usage-dir", usage_dir,
    ]
    trae_proxy.main()


if __name__ == "__main__":
    main()
