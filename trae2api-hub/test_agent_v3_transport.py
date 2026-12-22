# -*- coding: utf-8 -*-
"""Agent-v3 create_agent_task transport wiring (CN SOLO default)."""
import http.client
import io
import json
import os
import threading
import unittest
import urllib.error
from http.server import ThreadingHTTPServer
from types import SimpleNamespace
from unittest import mock

import trae_proxy as P


class AgentV3TransportTest(unittest.TestCase):
    def setUp(self):
        self._previous = os.environ.pop("TRAE_AGENT_V3_DISABLE", None)

    def tearDown(self):
        if self._previous is None:
            os.environ.pop("TRAE_AGENT_V3_DISABLE", None)
        else:
            os.environ["TRAE_AGENT_V3_DISABLE"] = self._previous

    def test_enabled_for_cn_solo_models_and_can_be_disabled(self):
        for name in ("DeepSeek-V4.1-Flash", "deepseek-v4.1-flash",
                     "GLM-5.3", "Seed-Code-solo", "deepseek-v4.1-flash-1214"):
            self.assertTrue(P._agent_v3_enabled(name), name)
        self.assertFalse(P._agent_v3_enabled("gpt-4o"))
        self.assertFalse(P._agent_v3_enabled(""))
        os.environ["TRAE_AGENT_V3_DISABLE"] = "1"
        self.assertFalse(P._agent_v3_enabled("deepseek-v4.1-flash"))

    def test_solo_chat_routes_to_agent_v3(self):
        account = SimpleNamespace(realm="cn", uid="2635952341396200", token="fixture")
        expected = {"content": "ok", "reasoning": "", "tool_calls": [],
                    "finish_reason": "stop", "usage": {}, "model": "deepseek-v4.1-flash"}
        with mock.patch.object(P.trae_accounts, "ensure_personal_account"), \
                mock.patch.object(P, "_trae_agent_v3_chat", return_value=expected) as chat:
            out = P.trae_solo_chat(account, {
                "model": "DeepSeek-V4.1-Flash",
                "messages": [{"role": "user", "content": "hi"}],
            }, timeout=30)
        self.assertIs(out, expected)
        chat.assert_called_once()
        self.assertEqual(chat.call_args.args[2], "deepseek-v4.1-flash")

    def test_stream_uses_agent_v3_and_normalizes_usage(self):
        def fake_stream(resp, allowed_names=None):
            yield {"content": "hi"}, None, None
            yield None, "stop", {"prompt_tokens": 10, "completion_tokens": 2,
                                 "total_tokens": 12}

        holder = {"solo_model": "deepseek-v4.1-flash",
                  "requested_model": "DeepSeek-V4.1-Flash"}
        with mock.patch.object(P, "_agent_v3_delta_stream", side_effect=fake_stream):
            frames = list(P.iter_inner_sse(io.BytesIO(b""), holder=holder))
        payloads = [json.loads(f.decode("utf-8").split("data: ", 1)[1])
                    for f in frames]
        self.assertEqual(payloads[0]["choices"][0]["delta"]["content"], "hi")
        self.assertEqual(holder["usage"]["prompt_tokens"], 10)
        self.assertEqual(holder["usage"]["completion_tokens"], 2)

    def test_open_task_uses_keyword_timeout(self):
        account = SimpleNamespace(realm="cn", uid="2635952341396200", token="fixture")
        sentinel = object()
        with mock.patch.object(P.trae_agent_v3, "open_task",
                               return_value=sentinel) as open_task:
            out = P._open_agent_v3_task(account, b"{}", timeout=45)
        self.assertIs(out, sentinel)
        self.assertEqual(open_task.call_args.kwargs["timeout"], 45)
        self.assertEqual(open_task.call_args.args[1], b"{}")

    def test_build_body_passes_effort_and_account_view(self):
        account = SimpleNamespace(realm="cn", uid="2635952341396200", token="fixture")
        payload = {"model": "DeepSeek-V4.1-Flash",
                   "messages": [{"role": "user", "content": "hi"}],
                   "reasoning_effort": "high"}
        with mock.patch.object(P.trae_agent_v3, "build_task_body",
                               return_value={"ok": True}) as build:
            body = P._build_agent_v3_body(account, payload, "deepseek-v4.1-flash")
        self.assertEqual(body, {"ok": True})
        self.assertEqual(build.call_args.args[2], "deepseek-v4.1-flash")
        self.assertEqual(build.call_args.kwargs["effort"], "high")

    def test_build_task_body_does_not_duplicate_transcript(self):
        account = {"uid": "2635952341396200", "token": "fixture"}
        prompt = "x" * 20000
        payload = {"messages": [{"role": "user", "content": prompt}],
                   "stream": True}
        body = P.trae_agent_v3.build_task_body(
            account, payload, "deepseek-v4.1-flash-1214", effort="high")
        self.assertNotIn("query", body)
        self.assertNotIn("query", body["user_input"])
        self.assertNotIn("messages", body["user_input"])
        variables = json.loads(body["render_context"]["variables"])
        self.assertEqual(variables["input"], "User: " + prompt)
        self.assertEqual(variables["raw_input"], "")
        raw = json.dumps(body, ensure_ascii=False).encode("utf-8")
        self.assertLess(len(raw), len(prompt) * 1.5)

    def test_build_task_body_keeps_only_current_turn_image_parts(self):
        account = {"uid": "2635952341396200", "token": "fixture"}
        png = ("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42"
               "mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==")
        payload = {"messages": [{"role": "user", "content": [
            {"type": "text", "text": "describe"},
            {"type": "image_url",
             "image_url": {"url": "data:image/png;base64," + png}},
        ]}], "stream": True}
        body = P.trae_agent_v3.build_task_body(
            account, payload, "deepseek-v4.1-flash-1214", effort="high",
            uploader=lambda acc, data, mime: "img-1")
        self.assertEqual(body["user_input"]["messages"],
                         [{"type": "image", "image_id": "img-1"}])
        self.assertNotIn("query", body)
        variables = json.loads(body["render_context"]["variables"])
        self.assertIn("[Image #1]", variables["input"])
        self.assertEqual(variables["raw_input"], "")

    def test_device_identity_normalizes_16_digit_device_id(self):
        import trae_fingerprint as fp
        account = {"uid": "2635952341396200", "token": "fixture",
                   "device_id": "4026392994217010"}
        uid, dev, _mid = P.trae_agent_v3._device_identity(account)
        self.assertEqual(uid, "2635952341396200")
        self.assertTrue(dev.isdigit())
        self.assertLessEqual(len(dev), 15)
        self.assertEqual(dev, fp.trae_data_device_id("2635952341396200", "4026392994217010"))
        self.assertEqual(P.trae_agent_v3.build_headers(account)["X-Device-Id"], dev)
        body = P.trae_agent_v3.build_task_body(
            account, {"messages": [{"role": "user", "content": "hi"}]},
            "deepseek-v4.1-flash-1214", effort="high")
        self.assertEqual(body["device_id"], dev)
        # 已 ≤15 位纯数字的设备号原样保留
        self.assertEqual(P.trae_agent_v3._device_identity(
            {"uid": "u1", "device_id": "123456789012345"})[1], "123456789012345")

    def test_transient_solo_error_classification(self):
        aborted = urllib.error.URLError(
            ConnectionAbortedError(10053, "aborted"))
        self.assertTrue(P._is_transient_solo_error(aborted))
        wrapped = P.UpstreamStatus(502, "SOLO stream interrupted")
        wrapped.__cause__ = ConnectionResetError(10054, "reset")
        self.assertTrue(P._is_transient_solo_error(wrapped))
        self.assertFalse(P._is_transient_solo_error(P.ProviderRateLimit()))
        self.assertFalse(P._is_transient_solo_error(P.UpstreamStatus(400, "bad")))

    def test_streaming_solo_retries_transient_open_failure(self):
        class Upstream:
            def __iter__(self):
                yield b'event: output\n'
                yield b'data: {"response":"ok"}\n'
                yield b'\n'
                yield b'event: turn_completion\n'
                yield (b'data: {"task_completion":true,'
                       b'"finish_reason":"stop"}\n')
                yield b'\n'

            def close(self):
                pass

        calls = []

        def fake_open(account, body, timeout=None):
            calls.append(timeout)
            if len(calls) == 1:
                raise urllib.error.URLError(
                    ConnectionAbortedError(10053, "aborted"))
            return Upstream()

        account = SimpleNamespace(uid="2635952341396200", token="fixture",
                                  realm="cn")
        handler = P.Handler
        with mock.patch.object(P, "POOL", SimpleNamespace(pick=lambda **kw: account)), \
                mock.patch.object(handler, "_model_precheck", return_value=None), \
                mock.patch.object(handler, "_effective_realm", return_value="cn"), \
                mock.patch.object(handler, "_key_id_for_usage", return_value=None), \
                mock.patch.object(P, "enforce_model_context"), \
                mock.patch.object(P.trae_accounts, "ensure_personal_account"), \
                mock.patch.object(P, "_open_agent_v3_task", side_effect=fake_open), \
                mock.patch.object(P.time, "sleep"), \
                mock.patch.object(P, "record_usage"), \
                mock.patch.object(P, "record_error") as error:
            server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            conn = None
            try:
                conn = http.client.HTTPConnection("127.0.0.1", server.server_port,
                                                  timeout=5)
                payload = {"model": "DeepSeek-V4.1-Flash",
                           "messages": [{"role": "user", "content": "hi"}],
                           "stream": True}
                conn.request("POST", "/v1/chat/completions", json.dumps(payload),
                             {"Content-Type": "application/json"})
                response = conn.getresponse()
                body = response.read().decode()
                self.assertEqual(response.status, 200, body)
                self.assertIn('"content": "ok"', body)
                self.assertEqual(len(calls), 2)
                self.assertEqual(calls[0], P.AGENT_V3_OPEN_TIMEOUT)
                error.assert_not_called()
            finally:
                if conn:
                    conn.close()
                server.shutdown()
                server.server_close()
                thread.join()


if __name__ == "__main__":
    unittest.main()
