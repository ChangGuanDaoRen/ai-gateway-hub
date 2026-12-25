# -*- coding: utf-8 -*-
"""Account-bound egress tests (offline and live opt-in)."""
import json
import os
import socket
import threading
import unittest
import urllib.parse
import urllib.request

import traegress


class _ConnectProxy:
    def __init__(self, handler):
        self.handler = handler
        self.server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.server.bind(("127.0.0.1", 0))
        self.server.listen(8)
        self.port = self.server.getsockname()[1]
        self.thread = threading.Thread(target=self._serve, daemon=True)
        self.thread.start()

    def _serve(self):
        while True:
            try:
                conn, _ = self.server.accept()
            except OSError:
                return
            threading.Thread(target=self.handler, args=(conn,), daemon=True).start()

    def close(self):
        self.server.close()


class TestAccountEgress(unittest.TestCase):
    def test_proxy_for_account_prefers_own_and_ignores_no_proxy(self):
        os.environ["NO_PROXY"] = "*"
        self.assertEqual(traegress.proxy_for_account(
            {"proxy_own": "http://127.0.0.1:9", "proxy": ""}), "http://127.0.0.1:9")
        self.assertEqual(traegress.proxy_for_account({"proxy": "socks5://127.0.0.1:9"}),
                         "socks5://127.0.0.1:9")
        self.assertIsNotNone(traegress.opener_for_account({"proxy": "http://127.0.0.1:9"}))

    def test_http_connect_is_used_under_no_proxy_star(self):
        os.environ["NO_PROXY"] = "*"
        visited = []

        def handler(conn):
            with conn:
                line = conn.recv(4096).decode("latin-1", "replace")
                visited.append(line.splitlines()[0] if line else "")
                conn.sendall(b"HTTP/1.1 407 Proxy Authentication Required\r\n\r\n")

        proxy = _ConnectProxy(handler)
        try:
            ok, status, detail = traegress.probe_proxy(
                "http://127.0.0.1:%d" % proxy.port, "https://api5-normal.mchost.guru/", timeout=4)
            self.assertFalse(ok)
            self.assertTrue(visited)
            self.assertIn("CONNECT api5-normal.mchost.guru:443", visited[0])
        finally:
            proxy.close()

    def test_socks5_handshake_is_used_under_no_proxy_star(self):
        os.environ["NO_PROXY"] = "*"
        visited = []

        def handler(conn):
            with conn:
                greeting = conn.recv(16)
                visited.append(greeting)
                conn.sendall(b"\x05\x00")
                request = conn.recv(512)
                visited.append(request)
                conn.sendall(b"\x05\x01\x00\x01\x7f\x00\x00\x01\x00\x00")

        proxy = _ConnectProxy(handler)
        try:
            ok, status, detail = traegress.probe_proxy(
                "socks5://127.0.0.1:%d" % proxy.port, "https://api5-normal.mchost.guru/", timeout=4)
            self.assertFalse(ok)
            self.assertEqual(visited[0], b"\x05\x01\x00")
            self.assertIn(b"api5-normal.mchost.guru", visited[1])
        finally:
            proxy.close()

    def test_explicit_proxy_failure_never_falls_back_to_direct(self):
        os.environ["NO_PROXY"] = "*"
        req = urllib.request.Request("https://api5-normal.mchost.guru/",
                                     headers={"User-Agent": "TraeClient/TTNet"})
        with self.assertRaises(Exception):
            traegress.open_url(req, account={"proxy": "http://127.0.0.1:9"}, timeout=3)

    def test_live_free_cn_nodes(self):
        if os.environ.get("TRAE_EGRESS_LIVE_TEST") != "1":
            self.skipTest("live network discovery disabled")
        import traegress_discover
        candidates = traegress_discover.fetch_candidates()[:60]
        urls = []
        for entry in candidates:
            urls.extend([entry if "://" in entry else "http://" + entry,
                         entry if "://" in entry else "socks5://" + entry])
        for url in dict.fromkeys(urls):
            ok, status, detail = traegress.probe_proxy(url, traegress_discover.TARGET, timeout=4)
            if ok and status == 404 and detail == "TLB":
                self.assertIsNotNone(traegress_discover.proxy_ip(url, timeout=4))
                return
        self.skipTest("no live free CN node passed strict probe")


if __name__ == "__main__":
    unittest.main()
