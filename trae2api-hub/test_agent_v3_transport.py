# -*- coding: utf-8 -*-
"""Agent-v3 create_agent_task transport wiring (CN SOLO default)."""
import io
import json
import os
import unittest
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


if __name__ == "__main__":
    unittest.main()
