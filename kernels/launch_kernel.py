#!/usr/bin/env python3
"""Independent kernel launcher with gateway-managed SSO verification.

Launches one of the Python kernel prototypes as a standalone loopback HTTP
service. When AIGW_MANAGED=1, requests carrying a valid HMAC signature
(X-AIGW-Internal-Auth) signed with AIGW_INTERNAL_KEY for AIGW_WORKER_ID are
treated as authenticated panel/key requests, so the kernel never asks for its
own password inside the unified gateway.
"""
import argparse
import hashlib
import hmac
import os
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, ".."))


def _request_parts(handler):
    raw = getattr(handler, "path", "/") or "/"
    if "?" in raw:
        path, query = raw.split("?", 1)
    else:
        path, query = raw, ""
    if not path.startswith("/"):
        path = "/" + path
    method = str(getattr(handler, "command", "GET") or "GET").upper()
    return method, path, query


def _trusted_admin(handler):
    if os.environ.get("AIGW_MANAGED") != "1":
        return False
    key = os.environ.get("AIGW_INTERNAL_KEY") or ""
    worker = os.environ.get("AIGW_WORKER_ID") or ""
    if not key or not worker:
        return False
    try:
        header = str(handler.headers.get("X-AIGW-Internal-Auth") or "").strip()
    except Exception:
        return False
    parts = header.split(".")
    if len(parts) != 4 or parts[0] != "v1":
        return False
    _, ts_raw, nonce, signature = parts
    if not ts_raw.isdigit() or not nonce or len(signature) != 64:
        return False
    try:
        timestamp = int(ts_raw)
    except ValueError:
        return False
    if abs(int(time.time()) - timestamp) > 60:
        return False
    method, path, query = _request_parts(handler)
    payload = "\n".join(["v1", worker, method, path, query, ts_raw, nonce]).encode("utf-8")
    expected = hmac.new(key.encode("utf-8"), payload, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, signature.lower())


def _prepare_dirs(kernel, data_dir):
    subdirs = {
        "workbuddy": ("accounts", "usage", "catalog", "media", "subbridge-data"),
        "qoder": ("accounts", "usage", "logs"),
        "trae": ("accounts", "usage"),
    }[kernel]
    paths = {}
    for name in subdirs:
        p = os.path.join(data_dir, name)
        os.makedirs(p, exist_ok=True)
        paths[name] = p
    return paths


def _launch_workbuddy(app_dir, data_dir, port, api_key):
    paths = _prepare_dirs("workbuddy", data_dir)
    os.environ["WB_PROXY_CATALOG_DIR"] = paths["catalog"]
    os.environ["WB_MEDIA_DIR"] = paths["media"]
    os.environ["WB_SUBBRIDGE_DATA_DIR"] = paths["subbridge-data"]
    sys.path.insert(0, app_dir)
    os.chdir(ROOT)
    import wb_proxy
    import wb_http_auth

    _orig_panel_ok = wb_http_auth.RequestAuth._panel_ok
    _orig_key_ok = wb_http_auth.RequestAuth._key_ok

    def _panel_ok(self):
        if _trusted_admin(self):
            return True
        return _orig_panel_ok(self)

    def _key_ok(self):
        if _trusted_admin(self):
            return True
        return _orig_key_ok(self)

    wb_http_auth.RequestAuth._panel_ok = _panel_ok
    wb_http_auth.RequestAuth._key_ok = _key_ok

    # Managed standalone process: skip launcher probe / first-run interactive flow.
    wb_proxy._probe_running_instance = lambda args: False
    wb_proxy._report_first_run = lambda args: False

    argv = [
        "wb_proxy.py", "--host", "127.0.0.1", "--port", str(port),
        "--accounts-dir", paths["accounts"], "--usage-dir", paths["usage"],
    ]
    if api_key:
        argv += ["--api-key", api_key]
    sys.argv = argv
    wb_proxy.main()


def _launch_qoder_like(kernel, module_name, app_dir, data_dir, port, api_key):
    paths = _prepare_dirs(kernel, data_dir)
    if kernel == "qoder":
        os.environ.setdefault("QD_LOG_DIR", paths["logs"])
    if kernel == "trae":
        os.environ.setdefault("QODER_DISABLE", "1")
    sys.path.insert(0, app_dir)
    os.chdir(ROOT)
    module = __import__(module_name)
    handler_cls = module.Handler

    _orig_panel_ok = handler_cls._panel_ok
    _orig_panel_token = handler_cls._panel_token

    def _panel_ok(self):
        if _trusted_admin(self):
            return True
        return _orig_panel_ok(self)

    def _panel_token(self):
        if _trusted_admin(self):
            token = _orig_panel_token(self)
            return token or "aigw-managed-session"
        return _orig_panel_token(self)

    handler_cls._panel_ok = _panel_ok
    handler_cls._panel_token = _panel_token

    argv = [
        "%s.py" % module_name, "--host", "127.0.0.1", "--port", str(port),
        "--accounts-dir", paths["accounts"], "--usage-dir", paths["usage"],
    ]
    if api_key:
        argv += ["--api-key", api_key]
    sys.argv = argv
    module.main()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--kernel", required=True, choices=["workbuddy", "qoder", "trae"])
    ap.add_argument("--app-dir", required=True)
    ap.add_argument("--data-dir", required=True)
    ap.add_argument("--port", type=int, required=True)
    ap.add_argument("--api-key", default="")
    args = ap.parse_args()
    app_dir = os.path.abspath(os.path.join(ROOT, args.app_dir))
    data_dir = os.path.abspath(os.path.join(ROOT, args.data_dir))
    os.makedirs(data_dir, exist_ok=True)
    if args.kernel == "workbuddy":
        _launch_workbuddy(app_dir, data_dir, args.port, args.api_key)
    elif args.kernel == "qoder":
        _launch_qoder_like("qoder", "qoder_proxy", app_dir, data_dir, args.port, args.api_key)
    else:
        _launch_qoder_like("trae", "trae_proxy", app_dir, data_dir, args.port, args.api_key)


if __name__ == "__main__":
    main()
