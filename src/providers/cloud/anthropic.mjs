// Anthropic native Messages adapter plus a tested Chat Completions bridge.
// Native /v1/messages is passed through transparently; /v1/chat/completions
// requests are translated to Anthropic Messages and streamed back as OpenAI
// chat.completion.chunk SSE events.
import { BaseProvider } from '../base-provider.mjs';
import { ProviderError, fetchJson, joinUrl, openUpstreamStream } from '../http-client.mjs';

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
      throw new ProviderError('protocol_translation_error',
        'image content is not supported by the Anthropic chat translation yet', { status: 400 });
    }
  }
  return blocks;
}

function translateChatRequestToAnthropic(request, model) {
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
      outMessages.push({
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: msg.tool_call_id || '', content: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? '') }],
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
        let input = {};
        try { input = tc.function?.arguments ? JSON.parse(tc.function.arguments) : {}; } catch { input = {}; }
        blocks.push({ type: 'tool_use', id: tc.id || `toolu_${Math.random().toString(36).slice(2)}`, name: tc.function?.name || 'tool', input });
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
  return payload;
}

function mapStopReason(reason) {
  if (reason === 'max_tokens') return 'length';
  if (reason === 'tool_use') return 'tool_calls';
  if (reason === 'end_turn' || reason === 'stop_sequence' || !reason) return 'stop';
  return 'stop';
}

function translateAnthropicResponse(json, model) {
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

async function* translateAnthropicSse(bodyIterable, model) {
  let buffer = '';
  let eventName = '';
  let dataLines = [];
  let messageId = `chatcmpl-${Date.now().toString(36)}`;
  let responseModel = model;
  let finishReason = 'stop';
  let emittedRole = false;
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
      if (!emittedRole) {
        emittedRole = true;
        yield chunk({ role: 'assistant', content: '' });
      }
      return;
    }
    if (type === 'content_block_start') {
      const block = evt.content_block;
      if (block?.type === 'tool_use') {
        yield chunk({
          tool_calls: [{
            index: evt.index ?? 0,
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
        yield chunk({
          tool_calls: [{
            index: evt.index ?? 0,
            function: { arguments: delta.partial_json },
          }],
        });
      }
      return;
    }
    if (type === 'message_delta') {
      if (evt.delta?.stop_reason) finishReason = mapStopReason(evt.delta.stop_reason);
      return;
    }
    if (type === 'message_stop') {
      if (!emittedRole) { emittedRole = true; yield chunk({ role: 'assistant', content: '' }); }
      yield chunk({}, finishReason);
      yield 'data: [DONE]\n\n';
      return;
    }
    if (type === 'error') {
      const msg = evt.error?.message || 'upstream Anthropic stream error';
      yield `data: ${JSON.stringify({ error: { message: msg, type: 'upstream_error', code: 'provider_upstream_error' } })}\n\n`;
    }
  }

  for await (const rawChunk of bodyIterable) {
    buffer += Buffer.from(rawChunk).toString('utf8');
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      let line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (line === '') {
        if (dataLines.length) {
          yield* processEvent(eventName, dataLines.join('\n'));
        }
        eventName = '';
        dataLines = [];
        continue;
      }
      if (line.startsWith(':')) continue;
      if (line.startsWith('event:')) eventName = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
    }
  }
  if (dataLines.length) yield* processEvent(eventName, dataLines.join('\n'));
}

export class AnthropicProvider extends BaseProvider {
  _headers({ json = false, stream = false } = {}) {
    const headers = {
      accept: stream ? 'text/event-stream' : 'application/json',
      'accept-encoding': 'identity',
      ...(json ? { 'content-type': 'application/json' } : {}),
      ...this.authHeaders({ required: true }),
    };
    if (!headers['anthropic-version']) headers['anthropic-version'] = '2023-06-01';
    return headers;
  }

  _protocols() {
    return this.config.protocols || this.preset.protocols || [];
  }

  _assertProtocol(protocol) {
    if (!this._protocols().includes(protocol)) {
      throw new ProviderError('protocol_not_supported',
        `provider ${this.id} does not support protocol ${protocol}`, { status: 400, providerId: this.id });
    }
  }

  async listModels() {
    const mode = this.config.modelDiscovery?.mode || 'api';
    if (mode === 'manual' || mode === 'static') {
      const source = mode === 'static' ? 'static-catalog' : 'manual';
      return this.mergeManualModels([], { protocols: this._protocols() })
        .map((m) => ({ ...m, metadataSource: source }));
    }
    const path = this.config.modelDiscovery?.path || '/v1/models';
    const res = await fetchJson(joinUrl(this.config.baseUrl, path), {
      method: 'GET',
      headers: this._headers(),
      timeoutMs: this.config.timeoutMs || this.preset.timeoutMs || 120000,
      providerId: this.id,
    });
    const list = Array.isArray(res.json?.data) ? res.json.data
      : Array.isArray(res.json?.models) ? res.json.models : [];
    const normalized = list.map((item) => typeof item === 'string' ? { id: item } : {
      id: item?.id ?? item?.name,
      owned_by: item?.owned_by || item?.type || this.vendor,
    }).filter((m) => typeof m.id === 'string' && m.id.trim());
    return this.mergeManualModels(normalized, { protocols: this._protocols() });
  }

  async invoke({ protocol, model, request, signal } = {}) {
    this._assertProtocol(protocol);
    const baseUrl = this.config.baseUrl;
    const timeoutMs = this.config.timeoutMs || this.preset.timeoutMs || 120000;
    if (protocol === 'messages') {
      const payload = { ...(request || {}), model };
      const body = Buffer.from(JSON.stringify(payload), 'utf8');
      const headers = this._headers({ json: true, stream: Boolean(request?.stream) });
      headers['content-length'] = String(body.length);
      return openUpstreamStream(joinUrl(baseUrl, '/v1/messages'), {
        method: 'POST', headers, body, timeoutMs,
        streamIdleTimeoutMs: this.config.streamIdleTimeoutMs || timeoutMs,
        signal, providerId: this.id,
      });
    }
    if (protocol === 'chat.completions') {
      const payload = translateChatRequestToAnthropic(request, model);
      const body = Buffer.from(JSON.stringify(payload), 'utf8');
      const headers = this._headers({ json: true, stream: Boolean(payload.stream) });
      headers['content-length'] = String(body.length);
      const url = joinUrl(baseUrl, '/v1/messages');
      if (!payload.stream) {
        const res = await fetchJson(url, {
          method: 'POST', headers, body, timeoutMs, signal, providerId: this.id,
        });
        const translated = translateAnthropicResponse(res.json, model);
        const out = Buffer.from(JSON.stringify(translated), 'utf8');
        return {
          statusCode: 200,
          headers: { 'content-type': 'application/json; charset=utf-8', 'content-length': String(out.length) },
          body: (async function* () { yield out; })(),
          cancel() {},
        };
      }
      const upstream = await openUpstreamStream(url, {
        method: 'POST', headers, body, timeoutMs,
        streamIdleTimeoutMs: this.config.streamIdleTimeoutMs || timeoutMs,
        signal, providerId: this.id,
      });
      const contentType = String(upstream.headers['content-type'] || '');
      if (!contentType.toLowerCase().includes('text/event-stream')) {
        // Some compatible gateways ignore stream=true; translate JSON once.
        const chunks = [];
        for await (const c of upstream.body) chunks.push(c);
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
        const translated = translateAnthropicResponse(json || {}, model);
        const out = Buffer.from(JSON.stringify(translated), 'utf8');
        return {
          statusCode: 200,
          headers: { 'content-type': 'application/json; charset=utf-8', 'content-length': String(out.length) },
          body: (async function* () { yield out; })(),
          cancel() {},
        };
      }
      const outHeaders = {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
      };
      const iter = translateAnthropicSse(upstream.body, model);
      return {
        statusCode: 200,
        headers: outHeaders,
        body: (async function* () {
          try { yield* iter; } finally { try { upstream.cancel('stream ended'); } catch {} }
        })(),
        cancel(reason = 'cancelled') { try { upstream.cancel(reason); } catch {} },
      };
    }
    throw new ProviderError('protocol_not_supported',
      `provider ${this.id} does not support protocol ${protocol}`, { status: 400, providerId: this.id });
  }
}
