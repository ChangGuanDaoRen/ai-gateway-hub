#!/usr/bin/env python3
"""WorkBuddy2API-Hub stdio Worker (Python classic kernel, original Handler)."""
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
    catalog_dir = os.path.join(data_dir, "catalog")
    media_dir = os.path.join(data_dir, "media")
    subbridge_dir = os.path.join(data_dir, "subbridge-data")
    for d in (accounts_dir, usage_dir, catalog_dir, media_dir, subbridge_dir):
        os.makedirs(d, exist_ok=True)
    os.environ["WB_PROXY_CATALOG_DIR"] = catalog_dir
    os.environ["WB_MEDIA_DIR"] = media_dir
    os.environ["WB_SUBBRIDGE_DATA_DIR"] = subbridge_dir
    from ipc import ProtocolIO, WorkerRuntime, install_signal_handlers
    protocol = ProtocolIO()
    sys.path.insert(0, app_dir)
    os.chdir(ROOT)
    import wb_proxy
    import wb_http_auth
    from http_worker import FakeServer, make_http_handler

    def _is_trusted_admin(handler):
        if os.environ.get("AIGW_MANAGED") != "1":
            return False
        try:
            return str(handler.headers.get("X-AIGW-Trusted-Admin") or "").strip() == "1"
        except Exception:
            return False

    _orig_panel_ok = wb_http_auth.RequestAuth._panel_ok
    _orig_key_ok = wb_http_auth.RequestAuth._key_ok

    def _panel_ok(self):
        if _is_trusted_admin(self):
            return True
        return _orig_panel_ok(self)

    def _key_ok(self):
        if _is_trusted_admin(self):
            return True
        return _orig_key_ok(self)

    wb_http_auth.RequestAuth._panel_ok = _panel_ok
    wb_http_auth.RequestAuth._key_ok = _key_ok

    class IpcServer(FakeServer):
        def __init__(self, handler_cls):
            super().__init__(handler_cls, address=("127.0.0.1", 18787), managed_panel=False)

        def serve_forever(self, *a, **k):
            log = lambda line: print("[workbuddy-worker] %s" % line, file=sys.stderr, flush=True)
            handler = make_http_handler(self.RequestHandlerClass, self, log=log)
            runtime = WorkerRuntime(
                handler, name="workbuddy", version=wb_proxy.running_version(),
                metadata={"protocols": ["chat.completions", "responses", "messages"], "health": "/health"},
                max_concurrent=args.max_concurrent,
                protocol=protocol,
            )
            self._runtime = runtime
            install_signal_handlers(runtime)
            runtime.serve()

    def fake_serve_forever(parsed_args):
        server = IpcServer(wb_proxy.Handler)
        server.serve_forever()

    wb_proxy._probe_running_instance = lambda parsed_args: False
    wb_proxy._report_first_run = lambda parsed_args: False
    wb_proxy._serve_forever = fake_serve_forever
    sys.argv = [
        "wb_proxy.py", "--host", "127.0.0.1", "--port", "18787",
        "--accounts-dir", accounts_dir, "--usage-dir", usage_dir,
    ]
    wb_proxy.main()


if __name__ == "__main__":
    main()
