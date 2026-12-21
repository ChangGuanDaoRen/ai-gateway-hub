// Anthropic Messages <-> OpenAI Chat Completions bridging helpers.
// /v1/messages requests pass through untouched; /v1/chat/completions requests
// are translated to Anthropic Messages and streamed back as OpenAI chunks.
import { OfficialError } from './presets.mjs';

function contentToAnthropic(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const blocks = [];
  for (const part of content) {
    if (typeof part === 'string') { blocks.push({ type: 'text', text: part }); continue; }
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'text' && typeof part.text === 'string') {
      blocks.push({ type: 'text', text: part.text });
    } else if (part.type === 'image_url' || part.type === 'input_image') {
      throw new OfficialError(400, 'protocol_translation_error', 'chat.completions → Anthropic 转换暂不支持图片内容，请改用 /v1/messages');
    }
  }
  return blocks;
}

const ANTHROPIC_THINKING_BUDGETS = {
  minimal: 1024,
  low: 1024,
  medium: 4096,
  high: 16000,
  max: 32000,
};

export function applyReasoningEffortToAnthropic(payload, effort) {
  if (!payload || typeof payload !== 'object') return payload;
  const raw = typeof effort === 'string' ? effort.trim() : '';
  delete payload.reasoning_effort;
  if (!raw) return payload;
  const key = raw.toLowerCase();
  if (key === 'none' || key === 'off' || key === 'disabled') {
    payload.thinking = { type: 'disabled' };
    return payload;
  }
  let budget = ANTHROPIC_THINKING_BUDGETS[key];
  if (!budget && /^\d+$/.test(key)) budget = Number(key);
  if (!budget || budget < 1024) return payload;
  let maxTokens = Number(payload.max_tokens) || 1024;
  if (maxTokens <= budget) maxTokens = budget + 1024;
  payload.max_tokens = maxTokens;
  payload.thinking = { type: 'enabled', budget_tokens: budget };
  return payload;
}

function pushToolResult(outMessages, block) {
  const last = outMessages[outMessages.length - 1];
  if (last && last.role === 'user' && Array.isArray(last.content)
    && last.content.some((b) => b && b.type === 'tool_result')) {
    last.content.push(block);
  } else {
    outMessages.push({ role: 'user', content: [block] });
  }
}

export function translateChatRequestToAnthropic(request, model, reasoningEffort) {
  const src = request || {};
  const messages = Array.isArray(src.messages) ? src.messages : [];
  const systemParts = [];
  const outMessages = [];
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    const role = msg.role;
    if (role === 'system' || role === 'developer') {
      const text = typeof msg.content === 'string' ? msg.content
        : Array.isArray(msg.content) ? msg.content.filter((p) => p?.type === 'text').map((p) => p.text || '').join('\n') : '';
      if (text) systemParts.push(text);
      continue;
    }
    if (role === 'tool') {
      pushToolResult(outMessages, {
        type: 'tool_result',
        tool_use_id: msg.tool_call_id || '',
        content: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? ''),
      });
      continue;
    }
    if (role !== 'assistant' && role !== 'user') continue;
    if (role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length) {
      const blocks = [];
      const textContent = contentToAnthropic(msg.content);
      if (typeof textContent === 'string' && textContent) blocks.push({ type: 'text', text: textContent });
      else if (Array.isArray(textContent)) blocks.push(...textContent);
      for (const tc of msg.tool_calls) {
        // 非法 arguments 不能静默当成 {}：那会把一个坏的工具调用变成一个
        // 「参数为空」的合法调用，上游会按空参数执行，错得很隐蔽。
        // 这里保留原始字符串以便调用方定位，并显式抛转换错误。
        const rawArgs = tc.function?.arguments;
        let input = {};
        if (rawArgs === undefined || rawArgs === null || rawArgs === '') {
          input = {};
        } else if (typeof rawArgs === 'object') {
          input = rawArgs;
        } else {
          try {
            input = JSON.parse(String(rawArgs));
          } catch {
            const err = new Error(`工具调用 ${tc.function?.name || tc.id || '?'} 的 arguments 不是合法 JSON`);
            err.code = 'PROTOCOL_TRANSLATION_ERROR';
            err.toolName = tc.function?.name || null;
            err.toolCallId = tc.id || null;
            throw err;
          }
          if (input === null || typeof input !== 'object' || Array.isArray(input)) {
            const err = new Error(`工具调用 ${tc.function?.name || tc.id || '?'} 的 arguments 不是 JSON 对象`);
            err.code = 'PROTOCOL_TRANSLATION_ERROR';
            throw err;
          }
        }
        blocks.push({
          type: 'tool_use',
          id: tc.id || `toolu_${Math.random().toString(36).slice(2)}`,
          name: tc.function?.name || 'tool',
          input,
        });
      }
      outMessages.push({ role: 'assistant', content: blocks });
      continue;
    }
    outMessages.push({ role, content: contentToAnthropic(msg.content) });
  }
  const payload = {
    model,
    max_tokens: Number(src.max_tokens ?? src.max_completion_tokens ?? 1024) || 1024,
    messages: outMessages,
  };
  if (systemParts.length) payload.system = systemParts.join('\n\n');
  if (typeof src.temperature === 'number') payload.temperature = src.temperature;
  if (typeof src.top_p === 'number') payload.top_p = src.top_p;
  if (Array.isArray(src.stop)) payload.stop_sequences = src.stop;
  else if (typeof src.stop === 'string' && src.stop) payload.stop_sequences = [src.stop];
  if (Array.isArray(src.tools)) {
    payload.tools = src.tools.map((t) => {
      const fn = t?.function || t || {};
      return {
        name: fn.name || 'tool',
        ...(fn.description ? { description: fn.description } : {}),
        input_schema: fn.parameters || { type: 'object', properties: {} },
      };
    }).filter((t) => t.name);
  }
  if (src.tool_choice) {
    if (src.tool_choice === 'auto') payload.tool_choice = { type: 'auto' };
    else if (src.tool_choice === 'none') payload.tool_choice = { type: 'none' };
    else if (src.tool_choice === 'required' || src.tool_choice === 'any') payload.tool_choice = { type: 'any' };
    else if (typeof src.tool_choice === 'object' && src.tool_choice.function?.name) {
      payload.tool_choice = { type: 'tool', name: src.tool_choice.function.name };
    }
  }
  if (src.stream) payload.stream = true;
  const effort = reasoningEffort !== undefined ? reasoningEffort : src.reasoning_effort;
  return applyReasoningEffortToAnthropic(payload, effort);
}

function mapStopReason(reason) {
  if (reason === 'max_tokens') return 'length';
  if (reason === 'tool_use') return 'tool_calls';
  return 'stop';
}

export function translateAnthropicResponse(json, model) {
  const content = Array.isArray(json?.content) ? json.content : [];
  const text = content.filter((c) => c?.type === 'text').map((c) => c.text || '').join('');
  const toolCalls = content.filter((c) => c?.type === 'tool_use').map((c) => ({
    id: c.id || `call_${Math.random().toString(36).slice(2)}`,
    type: 'function',
    function: { name: c.name || 'tool', arguments: JSON.stringify(c.input ?? {}) },
  }));
  const message = { role: 'assistant', content: text || null };
  if (toolCalls.length) message.tool_calls = toolCalls;
  const usage = json?.usage || {};
  const promptTokens = Number(usage.input_tokens ?? 0) || 0;
  const completionTokens = Number(usage.output_tokens ?? 0) || 0;
  return {
    id: json?.id || `chatcmpl-${Date.now().toString(36)}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: json?.model || model,
    choices: [{
      index: 0,
      message,
      finish_reason: mapStopReason(json?.stop_reason),
    }],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    },
  };
}

/**
 * 把 Anthropic SSE 流转成 OpenAI 兼容 SSE。
 *
 * 返回的迭代器带 `sawMessageStop` 属性：调用方据此判断上游是否真的发了
 * 终止事件。上游正常 EOF 但没有 message_stop 时消息并不完整，不能当成功。
 */
export function translateAnthropicSse(bodyIterable, model) {
  const state = { sawMessageStop: false };
  const gen = runAnthropicSse(bodyIterable, model, state);
  Object.defineProperty(gen, 'sawMessageStop', { get: () => state.sawMessageStop });
  return gen;
}

async function* runAnthropicSse(bodyIterable, model, state) {
  const decoder = new TextDecoder();
  let buffer = '';
  let eventName = '';
  let dataLines = [];
  let messageId = `chatcmpl-${Date.now().toString(36)}`;
  let responseModel = model;
  let finishReason = 'stop';
  let emittedRole = false;
  let nextToolIndex = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  const toolIndexByBlock = new Map();
  const created = Math.floor(Date.now() / 1000);
  const chunk = (delta, finish = null) => `data: ${JSON.stringify({
    id: messageId,
    object: 'chat.completion.chunk',
    created,
    model: responseModel,
    choices: [{ index: 0, delta, finish_reason: finish }],
  })}\n\n`;

  async function* processEvent(name, dataText) {
    if (!dataText || dataText === '[DONE]') return;
    let evt;
    try { evt = JSON.parse(dataText); } catch { return; }
    const type = evt.type || name;
    if (type === 'message_start') {
      if (evt.message?.id) messageId = evt.message.id;
      if (evt.message?.model) responseModel = evt.message.model;
      const usage = evt.message?.usage;
      if (usage && typeof usage === 'object') {
        inputTokens = Number(usage.input_tokens) || inputTokens;
        outputTokens = Number(usage.output_tokens) || outputTokens;
        cacheReadTokens = Number(usage.cache_read_input_tokens) || cacheReadTokens;
      }
      if (!emittedRole) {
        emittedRole = true;
        yield chunk({ role: 'assistant', content: '' });
      }
      return;
    }
    if (type === 'content_block_start') {
      const block = evt.content_block;
      if (block?.type === 'tool_use') {
        const blockIndex = evt.index ?? 0;
        const toolIndex = nextToolIndex++;
        toolIndexByBlock.set(blockIndex, toolIndex);
        yield chunk({
          tool_calls: [{
            index: toolIndex,
            id: block.id || `call_${Math.random().toString(36).slice(2)}`,
            type: 'function',
            function: { name: block.name || 'tool', arguments: '' },
          }],
        });
      }
      return;
    }
    if (type === 'content_block_delta') {
      const delta = evt.delta || {};
      if (delta.type === 'text_delta' && typeof delta.text === 'string') {
        if (!emittedRole) { emittedRole = true; yield chunk({ role: 'assistant', content: delta.text }); }
        else yield chunk({ content: delta.text });
      } else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
        const blockIndex = evt.index ?? 0;
        const toolIndex = toolIndexByBlock.has(blockIndex) ? toolIndexByBlock.get(blockIndex) : 0;
        yield chunk({
          tool_calls: [{
            index: toolIndex,
            function: { arguments: delta.partial_json },
          }],
        });
      }
      return;
    }
    if (type === 'message_delta') {
      if (evt.delta?.stop_reason) finishReason = mapStopReason(evt.delta.stop_reason);
      const usage = evt.usage;
      if (usage && typeof usage === 'object') {
        if (usage.input_tokens != null) inputTokens = Number(usage.input_tokens) || inputTokens;
        if (usage.output_tokens != null) outputTokens = Number(usage.output_tokens) || outputTokens;
        if (usage.cache_read_input_tokens != null) cacheReadTokens = Number(usage.cache_read_input_tokens) || cacheReadTokens;
      }
      return;
    }
    if (type === 'message_stop') {
      state.sawMessageStop = true;
      if (!emittedRole) { emittedRole = true; yield chunk({ role: 'assistant', content: '' }); }
      yield chunk({}, finishReason);
      if (inputTokens > 0 || outputTokens > 0) {
        const usage = { prompt_tokens: inputTokens, completion_tokens: outputTokens, total_tokens: inputTokens + outputTokens };
        if (cacheReadTokens > 0) usage.prompt_tokens_details = { cached_tokens: cacheReadTokens };
        yield `data: ${JSON.stringify({ id: messageId, object: 'chat.completion.chunk', created, model: responseModel, choices: [], usage })}\n\n`;
      }
      yield 'data: [DONE]\n\n';
      return;
    }
    if (type === 'error') {
      const msg = evt.error?.message || 'upstream Anthropic stream error';
      yield `data: ${JSON.stringify({ error: { message: msg, type: 'upstream_error', code: 'provider_upstream_error' } })}\n\n`;
    }
  }

  for await (const rawChunk of bodyIterable) {
    buffer += typeof rawChunk === 'string' ? rawChunk : decoder.decode(rawChunk, { stream: true });
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      let line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (line === '') {
        if (dataLines.length) yield* processEvent(eventName, dataLines.join('\n'));
        eventName = '';
        dataLines = [];
        // 已经收到终止事件：不再继续消费上游，避免等待后续数据。
        if (state.sawMessageStop) return;
        continue;
      }
      if (line.startsWith(':')) continue;
      if (line.startsWith('event:')) eventName = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
    }
  }
  buffer += decoder.decode();
  if (buffer.length) {
    let line = buffer;
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
    else if (line.startsWith('event:')) eventName = line.slice(6).trim();
  }
  if (dataLines.length) yield* processEvent(eventName, dataLines.join('\n'));
}
