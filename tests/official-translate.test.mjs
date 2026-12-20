import test from 'node:test';
import assert from 'node:assert/strict';
import {
  translateChatRequestToAnthropic,
  translateAnthropicSse,
  applyReasoningEffortToAnthropic,
} from '../src/official/anthropic-translate.mjs';

test('连续 tool 消息合并为同一条 user tool_result 消息', () => {
  const payload = translateChatRequestToAnthropic({
    messages: [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: null, tool_calls: [
        { id: 'call_1', type: 'function', function: { name: 'a', arguments: '{}' } },
        { id: 'call_2', type: 'function', function: { name: 'b', arguments: '{}' } },
      ] },
      { role: 'tool', tool_call_id: 'call_1', content: 'r1' },
      { role: 'tool', tool_call_id: 'call_2', content: 'r2' },
    ],
  }, 'claude-test');
  const last = payload.messages[payload.messages.length - 1];
  assert.equal(last.role, 'user');
  assert.equal(last.content.length, 2);
  assert.equal(last.content[0].type, 'tool_result');
  assert.equal(last.content[1].tool_use_id, 'call_2');
});

test('reasoning_effort 映射为 Anthropic thinking 并保证 max_tokens 大于预算', () => {
  const payload = translateChatRequestToAnthropic({
    messages: [{ role: 'user', content: 'hi' }],
    max_tokens: 1024,
    reasoning_effort: 'high',
  }, 'claude-test');
  assert.deepEqual(payload.thinking, { type: 'enabled', budget_tokens: 16000 });
  assert.ok(payload.max_tokens > 16000);
  assert.equal(payload.reasoning_effort, undefined);

  const disabled = applyReasoningEffortToAnthropic({ max_tokens: 1024, reasoning_effort: 'none' }, 'none');
  assert.deepEqual(disabled.thinking, { type: 'disabled' });
  assert.equal(disabled.reasoning_effort, undefined);
});

test('Anthropic SSE 工具调用使用连续独立的 tool_calls index', async () => {
  const events = [
    'event: message_start\ndata: {"type":"message_start","message":{"id":"m1","model":"claude-test"}}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":3,"content_block":{"type":"tool_use","id":"t1","name":"a"}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":3,"delta":{"type":"input_json_delta","partial_json":"{}"}}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":5,"content_block":{"type":"tool_use","id":"t2","name":"b"}}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ];
  async function* gen() { for (const e of events) yield e; }
  const chunks = [];
  for await (const out of translateAnthropicSse(gen(), 'claude-test')) chunks.push(out);
  const joined = chunks.join('');
  assert.match(joined, /"tool_calls":\[\{"index":0/);
  assert.match(joined, /"tool_calls":\[\{"index":1/);
  assert.match(joined, /"finish_reason":"tool_calls"/);
  assert.match(joined, /data: \[DONE\]/);
});

test('Anthropic SSE 透传用量到 OpenAI 流式 usage chunk', async () => {
  const events = [
    'event: message_start\ndata: {"type":"message_start","message":{"id":"m2","model":"claude-test","usage":{"input_tokens":12,"output_tokens":0,"cache_read_input_tokens":4}}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ];
  async function* gen() { for (const e of events) yield e; }
  const chunks = [];
  for await (const out of translateAnthropicSse(gen(), 'claude-test')) chunks.push(out);
  const usageChunk = chunks.map((c) => { try { return JSON.parse(String(c).replace(/^data:\s*/, '')); } catch { return null; } }).find((j) => j && j.usage);
  assert.ok(usageChunk, '缺少 usage chunk');
  assert.equal(usageChunk.choices.length, 0);
  assert.deepEqual(usageChunk.usage, {
    prompt_tokens: 12,
    completion_tokens: 5,
    total_tokens: 17,
    prompt_tokens_details: { cached_tokens: 4 },
  });
});
