# -*- coding: utf-8 -*-
"""agent-v3 历史回声回读：解析、暂存与流式恢复（全部离线，不联网）。

背景：网关把历史里的工具调用压平成文本写进 prompt
    [Assistant called tool <name> (call_id=..) with arguments: {..}]
长会话里模型会照这个前缀复述进 content，客户端拿不到 tool_calls 就当成正文
显示、本轮调用不执行。这里验证新增的回读路径能把两种真实形态还原成结构化
调用，且不误吞正常散文。
"""
import json
import unittest
from unittest import mock

import trae_proxy as P

ALLOWED = {"bash", "write", "read"}

# 与真实会话里取到的泄漏原文同形。
ECHO_PARAM = (
    '继续执行。先确认几处。\n'
    '[Assistant called tool bash">\n'
    '<parameter name="command">cd /c/tools/proxy && echo hi</\uff5c\uff5cDSML\uff5c\uff5c parameter>\n'
    '</\uff5c\uff5cDSML\uff5c\uff5c invoke>\n'
    '</\uff5c\uff5cDSML\uff5c\uff5c calls>'
)
ECHO_JSON = ('[Assistant called tool bash (call_id=call_x) with arguments: '
             '{"command":"cd /x && ls"}]\n后面还有正文。')


def _sse(*payloads):
    for payload in payloads:
        yield ("data: " + json.dumps(payload, ensure_ascii=False) + "\n\n").encode("utf-8")


def _content_frames(text, size=1):
    payloads = [{"id": "chatcmpl-x", "model": "m",
                 "choices": [{"index": 0, "delta": {"content": text[i:i + size]},
                               "finish_reason": None}]}
                for i in range(0, len(text), size)]
    payloads.append({"id": "chatcmpl-x", "model": "m",
                     "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]})
    return payloads


def _recover(payloads, allowed=ALLOWED):
    frames = list(P.recover_leaked_tool_calls(_sse(*payloads), allowed_names=allowed))
    out = []
    for frame in frames:
        text = frame.decode("utf-8").strip()
        if not text.startswith("data: "):
            continue
        data = text[len("data: "):].strip()
        if data and data != "[DONE]":
            out.append(json.loads(data))
    return out


def _text_of(chunks):
    return "".join(c["choices"][0]["delta"].get("content") or "" for c in chunks)


def _calls_of(chunks):
    calls = []
    for chunk in chunks:
        for tc in chunk["choices"][0]["delta"].get("tool_calls") or []:
            calls.append(tc)
    return calls


class ParseAgentCallEchoTest(unittest.TestCase):
    def test_gateway_history_format_is_restored(self):
        calls, clean = P.parse_agent_call_echo(ECHO_JSON, ALLOWED)
        self.assertIsNotNone(calls)
        self.assertEqual(calls[0]["function"]["name"], "bash")
        self.assertEqual(json.loads(calls[0]["function"]["arguments"]),
                         {"command": "cd /x && ls"})
        # 块之后的正文必须原样保留（不能连着吞）
        self.assertEqual(clean, "后面还有正文。")

    def test_parameter_form_with_dsml_tail_is_restored(self):
        calls, clean = P.parse_agent_call_echo(ECHO_PARAM, ALLOWED)
        self.assertIsNotNone(calls)
        self.assertEqual(calls[0]["function"]["name"], "bash")
        self.assertIn("cd /c/tools/proxy", json.loads(calls[0]["function"]["arguments"])["command"])
        self.assertEqual(clean, "继续执行。先确认几处。\n")

    def test_multiple_parameters(self):
        text = ('[Assistant called tool write">\n'
                '<parameter name="path">C:\\a\\b.txt</parameter>\n'
                '<parameter name="content">hello</parameter>')
        calls, _ = P.parse_agent_call_echo(text, ALLOWED)
        self.assertEqual(sorted(json.loads(calls[0]["function"]["arguments"]).keys()),
                         ["content", "path"])

    def test_undeclared_tool_is_not_restored(self):
        text = '[Assistant called tool unknown_tool">\n<parameter name="a">1</parameter>'
        self.assertIsNone(P.parse_agent_call_echo(text, ALLOWED)[0])

    def test_no_tools_declared_means_no_synthetic_call(self):
        # 没有声明 tools 的请求里，同形文本只是模型在讨论格式，绝不能凭空造调用
        self.assertIsNone(P.parse_agent_call_echo(ECHO_JSON, None)[0])
        self.assertFalse(P._agent_call_prefix_hold(ECHO_PARAM, None))

    def test_truncated_echo_is_dropped_not_shown(self):
        text = '[Assistant called tool bash">\n<parameter name="command">cd /c/tools/proxy'
        self.assertIsNone(P.parse_agent_call_echo(text, ALLOWED)[0])
        self.assertTrue(P._agent_call_droppable(text, ALLOWED))

    def test_prose_is_untouched(self):
        prose = "这是一段普通说明，讲的是 bash 命令怎么写。"
        self.assertIsNone(P.parse_agent_call_echo(prose, ALLOWED)[0])
        self.assertFalse(P._agent_call_prefix_hold(prose, ALLOWED))
        self.assertFalse(P._agent_call_droppable(prose, ALLOWED))
        # 标记后跟散文（切不出工具名）同样视为证伪，立即放行
        self.assertFalse(P._agent_call_prefix_hold("[Assistant called tool 是一种格式", ALLOWED))

    def test_boundary_state_still_holds(self):
        self.assertTrue(P._agent_call_prefix_hold("[Assistant cal", ALLOWED))
        self.assertTrue(P._agent_call_prefix_hold("[Assistant called tool ", ALLOWED))
        # 流式链路先用 _find_marker_split 切出散文，只压标记起的那一段；
        # 带前导散文的整段不进 hold（否则会把正常散文也一起延迟）。
        head, block = P._find_marker_split(ECHO_PARAM, allow_prefix=False)
        self.assertEqual(head, "继续执行。先确认几处。\n")
        self.assertTrue(block.startswith(P.AGENT_CALL_MARKER))
        self.assertTrue(P._agent_call_prefix_hold(block, ALLOWED))
        self.assertTrue(P._echo_hold_candidate(block, ALLOWED))
        self.assertTrue(P._marker_starts_at("[Assistant called tool bash"))


class StreamingRecoveryTest(unittest.TestCase):
    def test_one_char_per_frame_recovers_to_tool_calls(self):
        chunks = _recover(_content_frames(ECHO_PARAM, size=1))
        calls = _calls_of(chunks)
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0]["function"]["name"], "bash")
        self.assertTrue(calls[0].get("id"))
        self.assertIn("cd /c/tools/proxy", json.loads(calls[0]["function"]["arguments"])["command"])
        self.assertEqual(_text_of(chunks), "继续执行。先确认几处。\n")
        finish = [c["choices"][0]["finish_reason"] for c in chunks if c["choices"][0]["finish_reason"]]
        self.assertEqual(finish[-1], "tool_calls")

    def test_gateway_json_form_recovers(self):
        chunks = _recover(_content_frames(ECHO_JSON, size=7))
        calls = _calls_of(chunks)
        self.assertEqual(len(calls), 1)
        self.assertEqual(_text_of(chunks), "后面还有正文。")

    def test_truncated_echo_is_swallowed(self):
        text = '[Assistant called tool bash">\n<parameter name="command">cd /c/tools/proxy'
        chunks = _recover(_content_frames(text, size=3))
        self.assertEqual(_calls_of(chunks), [])
        self.assertEqual(_text_of(chunks), "")

    def test_plain_prose_streams_through(self):
        prose = "这是一段普通说明，讲的是 bash 命令怎么写，没有工具调用。" * 3
        chunks = _recover(_content_frames(prose, size=5))
        self.assertEqual(_text_of(chunks), prose)
        self.assertEqual(_calls_of(chunks), [])


class SwitchTest(unittest.TestCase):
    def test_switch_off_restores_old_behavior(self):
        with mock.patch.object(P, "AGENT_ECHO_RECOVER", False):
            self.assertIsNone(P.parse_agent_call_echo(ECHO_PARAM, ALLOWED)[0])
            self.assertFalse(P._agent_call_prefix_hold(ECHO_PARAM, ALLOWED))
            self.assertFalse(P._agent_call_droppable(ECHO_PARAM, ALLOWED))
            head, block = P._find_marker_split(ECHO_PARAM, allow_prefix=False)
            self.assertEqual((head, block), (ECHO_PARAM, ""))


if __name__ == "__main__":
    unittest.main()
