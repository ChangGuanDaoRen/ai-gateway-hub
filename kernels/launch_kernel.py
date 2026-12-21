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
import re
import sys
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, ".."))

#: 内部 HMAC 时间戳允许的偏差（秒）。
HMAC_CLOCK_SKEW_SECONDS = 60
#: nonce 保留窗口：比时钟偏差宽一点，确保同一时间窗口内的重放都能被拒。
HMAC_NONCE_TTL_SECONDS = HMAC_CLOCK_SKEW_SECONDS * 2
#: nonce 长度/字符白名单（与 Node 端 secrets.token_urlsafe 产物兼容）。
_NONCE_RE = re.compile(r"^[A-Za-z0-9_-]{8,128}$")

#: 已使用的 nonce -> 过期时间戳。防重放：同一 nonce 在窗口内只能用一次。
#: 每个内核进程一份（进程隔离），不需要跨进程共享。
_used_nonces = {}
_nonce_lock = threading.Lock()


def _consume_nonce(nonce, now=None):
    """登记 nonce。首次使用返回 True，重放返回 False。

    验证顺序：签名先验（_trusted_admin 里算完才调这里），所以未签名的请求
    不会污染这个表。表大小被 TTL 清理约束，不会无限增长。
    """
    now = time.time() if now is None else now
    with _nonce_lock:
        # 顺手清理过期项：只在写路径做，读路径不扫描，避免每次请求 O(n)。
        expired = [k for k, exp in _used_nonces.items() if exp <= now]
        for k in expired:
            _used_nonces.pop(k, None)
        if nonce in _used_nonces:
            return False
        _used_nonces[nonce] = now + HMAC_NONCE_TTL_SECONDS
        return True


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
    # 同一个 HTTP 请求里，launcher 的 patch 可能多次调用 _panel_ok/_panel_token
    # （qoder/trae 两者都会，workbuddy 是 _panel_ok/_key_ok）：一次请求只能消耗
    # 一次 nonce，否则第二次调用被当重放、面板请求全部 401。handler/RequestAuth
    # 实例是每请求一个，缓存成功结果到实例上即可；跨请求仍会因 nonce 已用被拒。
    cached_header = getattr(handler, "_aigw_trusted_header", None)
    if cached_header == header and getattr(handler, "_aigw_trusted_ok", False):
        return True
    parts = header.split(".")
    if len(parts) != 4 or parts[0] != "v1":
        return False
    _, ts_raw, nonce, signature = parts
    if not ts_raw.isdigit() or len(ts_raw) > 20:
        return False
    if not _NONCE_RE.match(nonce):
        return False
    if len(signature) != 64 or not all(c in "0123456789abcdefABCDEF" for c in signature):
        return False
    try:
        timestamp = int(ts_raw)
    except ValueError:
        return False
    now = int(time.time())
    if abs(now - timestamp) > HMAC_CLOCK_SKEW_SECONDS:
        return False
    method, path, query = _request_parts(handler)
    payload = "\n".join(["v1", worker, method, path, query, ts_raw, nonce]).encode("utf-8")
    expected = hmac.new(key.encode("utf-8"), payload, hashlib.sha256).hexdigest()
    if not hmac.compare_digest(expected, signature.lower()):
        return False
    # 签名通过后才登记 nonce：未通过签名的请求不应占用 nonce 表。
    if not _consume_nonce(nonce, now):
        return False
    try:
        handler._aigw_trusted_header = header
        handler._aigw_trusted_ok = True
    except Exception:
        pass
    return True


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
    # --api-key 仅为向后兼容保留（旧启动脚本可能还在传）。
    # 新路径用 AIGW_KERNEL_API_KEY 环境变量：命令行参数对同用户进程可见，
    # 环境变量不会出现在进程命令行里。两者都给时以环境变量为准。
    ap.add_argument("--api-key", default="")
    args = ap.parse_args()
    api_key = (os.environ.get("AIGW_KERNEL_API_KEY") or "").strip() or args.api_key
    app_dir = os.path.abspath(os.path.join(ROOT, args.app_dir))
    data_dir = os.path.abspath(os.path.join(ROOT, args.data_dir))
    os.makedirs(data_dir, exist_ok=True)
    if args.kernel == "workbuddy":
        _launch_workbuddy(app_dir, data_dir, args.port, api_key)
    elif args.kernel == "qoder":
        _launch_qoder_like("qoder", "qoder_proxy", app_dir, data_dir, args.port, api_key)
    else:
        _launch_qoder_like("trae", "trae_proxy", app_dir, data_dir, args.port, api_key)


if __name__ == "__main__":
    main()
