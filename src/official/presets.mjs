// Built-in official API provider presets (15 providers) + validation/auth helpers.
// Provider records never contain plaintext keys; keys live in data/secrets.json.

export class OfficialError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'OfficialError';
    this.status = status;
    this.code = code;
  }
}

const CHAT_ROUTES = { chat: '/chat/completions', models: '/models' };

export const PROVIDER_PRESETS = Object.freeze({
  openai: {
    id: 'openai', displayName: 'OpenAI 官方',
    description: 'OpenAI 官方 API（Chat Completions / Responses）',
    docsUrl: 'https://developers.openai.com/api/docs',
    baseUrl: 'https://api.openai.com/v1',
    auth: { type: 'bearer' },
    protocols: ['chat.completions', 'responses'],
    optionalProtocols: [],
    routes: { chat: '/chat/completions', responses: '/responses', messages: '/messages', models: '/models' },
    modelDiscovery: { mode: 'api', path: '/models' },
    fields: [],
  },
  anthropic: {
    id: 'anthropic', displayName: 'Anthropic Claude',
    description: 'Anthropic 原生 Messages API；同时提供 Chat Completions 协议转换',
    docsUrl: 'https://platform.claude.com/docs',
    baseUrl: 'https://api.anthropic.com',
    auth: { type: 'x-api-key', extraHeaders: { 'anthropic-version': '2023-06-01' } },
    protocols: ['messages', 'chat.completions'],
    optionalProtocols: [],
    routes: { messages: '/v1/messages', chat: '/v1/messages', models: '/v1/models' },
    modelDiscovery: { mode: 'api', path: '/v1/models' },
    fields: [],
  },
  gemini: {
    id: 'gemini', displayName: 'Google Gemini',
    description: 'Gemini API 的 OpenAI-compatible 入口（chat.completions）',
    docsUrl: 'https://ai.google.dev/gemini-api/docs',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
    auth: { type: 'bearer' },
    protocols: ['chat.completions'],
    optionalProtocols: [],
    routes: { ...CHAT_ROUTES },
    modelDiscovery: { mode: 'api', path: '/models' },
    fields: [],
  },
  deepseek: {
    id: 'deepseek', displayName: 'DeepSeek 官方',
    description: 'DeepSeek 官方 OpenAI-compatible API',
    docsUrl: 'https://api-docs.deepseek.com/',
    baseUrl: 'https://api.deepseek.com',
    auth: { type: 'bearer' },
    protocols: ['chat.completions'],
    optionalProtocols: [],
    routes: { ...CHAT_ROUTES },
    modelDiscovery: { mode: 'api', path: '/models' },
    fields: [],
  },
  dashscope: {
    id: 'dashscope', displayName: '阿里云 DashScope / Qwen',
    description: 'DashScope OpenAI-compatible 模式；区分地域与 Workspace，请勿混用不同地域的 Key 与 Base URL',
    docsUrl: 'https://www.alibabacloud.com/help/en/model-studio/',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    variants: {
      cn: { label: '中国大陆', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' },
      intl: { label: '国际站', baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1' },
    },
    auth: { type: 'bearer' },
    protocols: ['chat.completions'],
    optionalProtocols: [],
    routes: { ...CHAT_ROUTES },
    modelDiscovery: { mode: 'api', path: '/models' },
    fields: [
      { name: 'region', label: '地域', type: 'select', default: 'cn', options: [
        { value: 'cn', label: '中国大陆 (dashscope.aliyuncs.com)' },
        { value: 'intl', label: '国际站 (dashscope-intl.aliyuncs.com)' },
      ], help: '地域决定默认 Base URL；API Key 必须与地域匹配。' },
      { name: 'workspaceId', label: 'Workspace ID（可选）', type: 'text', default: '', placeholder: '例如 ws-xxxx', help: '作为 X-DashScope-WorkSpace 请求头发送；留空使用默认 Workspace。' },
    ],
  },
  zhipu: {
    id: 'zhipu', displayName: '智谱 GLM',
    description: '智谱开放平台 OpenAI-compatible API',
    docsUrl: 'https://docs.bigmodel.cn/',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4/',
    auth: { type: 'bearer' },
    protocols: ['chat.completions'],
    optionalProtocols: [],
    routes: { ...CHAT_ROUTES },
    modelDiscovery: { mode: 'api', path: '/models' },
    fields: [],
  },
  moonshot: {
    id: 'moonshot', displayName: 'Moonshot Kimi',
    description: 'Moonshot / Kimi 官方 OpenAI-compatible API',
    docsUrl: 'https://platform.kimi.ai/docs',
    baseUrl: 'https://api.moonshot.ai/v1',
    auth: { type: 'bearer' },
    protocols: ['chat.completions'],
    optionalProtocols: [],
    routes: { ...CHAT_ROUTES },
    modelDiscovery: { mode: 'api', path: '/models' },
    fields: [],
  },
  minimax: {
    id: 'minimax', displayName: 'MiniMax',
    description: 'MiniMax 开放平台 OpenAI-compatible API（模型列表以实际账号为准，可手动添加模型）',
    docsUrl: 'https://platform.minimax.io/docs',
    baseUrl: 'https://api.minimax.io/v1',
    auth: { type: 'bearer' },
    protocols: ['chat.completions'],
    optionalProtocols: [],
    routes: { ...CHAT_ROUTES },
    modelDiscovery: { mode: 'api', path: '/models' },
    fields: [],
  },
  'azure-openai': {
    id: 'azure-openai', displayName: 'Azure OpenAI',
    description: 'Azure OpenAI：需要 Endpoint、API Version 与 Deployment（默认使用模型 ID 作为 deployment）',
    docsUrl: 'https://learn.microsoft.com/azure/ai-services/openai/',
    baseUrl: '',
    auth: { type: 'api-key' },
    protocols: ['chat.completions'],
    optionalProtocols: ['responses'],
    routes: {
      chat: '/openai/deployments/{deployment}/chat/completions',
      responses: '/openai/deployments/{deployment}/responses',
      models: '/openai/models',
    },
    modelDiscovery: { mode: 'manual', path: '/openai/models' },
    fields: [
      { name: 'endpoint', label: 'Endpoint', type: 'text', required: true, default: '', placeholder: 'https://<resource>.openai.azure.com', help: 'Azure 资源 Endpoint。' },
      { name: 'apiVersion', label: 'API Version', type: 'text', required: true, default: '2024-10-21', placeholder: '2024-10-21' },
      { name: 'deployment', label: '默认 Deployment（可选）', type: 'text', default: '', placeholder: '留空时使用模型 ID 作为 deployment' },
    ],
  },
  'custom-openai': {
    id: 'custom-openai', displayName: '自定义 OpenAI-Compatible',
    description: '接入其他兼容 OpenAI API 的服务（Base URL 由管理员配置，不从请求参数读取）',
    docsUrl: '',
    baseUrl: '',
    auth: { type: 'bearer' },
    protocols: ['chat.completions', 'responses'],
    optionalProtocols: ['messages'],
    routes: { chat: '/chat/completions', responses: '/responses', messages: '/messages', models: '/models' },
    modelDiscovery: { mode: 'api', path: '/models' },
    fields: [
      { name: 'baseUrl', label: 'Base URL', type: 'text', required: true, default: '', placeholder: 'https://example.com/v1' },
    ],
  },
  xai: {
    id: 'xai', displayName: 'xAI Grok',
    description: 'xAI 官方 OpenAI-compatible API',
    docsUrl: 'https://docs.x.ai/docs',
    baseUrl: 'https://api.x.ai/v1',
    auth: { type: 'bearer' },
    protocols: ['chat.completions', 'responses'],
    optionalProtocols: [],
    routes: { chat: '/chat/completions', responses: '/responses', messages: '/messages', models: '/models' },
    modelDiscovery: { mode: 'api', path: '/models' },
    fields: [],
  },
  groq: {
    id: 'groq', displayName: 'Groq',
    description: 'Groq Cloud OpenAI-compatible API',
    docsUrl: 'https://console.groq.com/docs',
    baseUrl: 'https://api.groq.com/openai/v1',
    auth: { type: 'bearer' },
    protocols: ['chat.completions'],
    optionalProtocols: [],
    routes: { ...CHAT_ROUTES },
    modelDiscovery: { mode: 'api', path: '/models' },
    fields: [],
  },
  openrouter: {
    id: 'openrouter', displayName: 'OpenRouter',
    description: 'OpenRouter 聚合 API（OpenAI-compatible）',
    docsUrl: 'https://openrouter.ai/docs',
    baseUrl: 'https://openrouter.ai/api/v1',
    auth: { type: 'bearer' },
    protocols: ['chat.completions'],
    optionalProtocols: [],
    routes: { ...CHAT_ROUTES },
    modelDiscovery: { mode: 'api', path: '/models' },
    fields: [],
  },
  siliconflow: {
    id: 'siliconflow', displayName: '硅基流动 SiliconFlow',
    description: 'SiliconFlow 开放平台 OpenAI-compatible API',
    docsUrl: 'https://docs.siliconflow.cn/',
    baseUrl: 'https://api.siliconflow.cn/v1',
    auth: { type: 'bearer' },
    protocols: ['chat.completions'],
    optionalProtocols: [],
    routes: { ...CHAT_ROUTES },
    modelDiscovery: { mode: 'api', path: '/models' },
    fields: [],
  },
  volcengine: {
    id: 'volcengine', displayName: '火山方舟 Volcengine',
    description: '火山引擎方舟 OpenAI-compatible API（模型列表接口不开放，请手动添加模型/接入点 ID）',
    docsUrl: 'https://www.volcengine.com/docs/82379',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    auth: { type: 'bearer' },
    protocols: ['chat.completions'],
    optionalProtocols: [],
    routes: { ...CHAT_ROUTES },
    modelDiscovery: { mode: 'manual', path: '/models' },
    fields: [],
  },
});

export function getPreset(id) {
  if (typeof id !== 'string' || !id) return null;
  return Object.prototype.hasOwnProperty.call(PROVIDER_PRESETS, id) ? PROVIDER_PRESETS[id] : null;
}

export function listPresets() {
  return Object.values(PROVIDER_PRESETS).map((p) => ({
    id: p.id,
    displayName: p.displayName,
    description: p.description,
    docsUrl: p.docsUrl || '',
    baseUrl: p.baseUrl,
    variants: p.variants || null,
    auth: p.auth,
    protocols: p.protocols,
    optionalProtocols: p.optionalProtocols || [],
    routes: p.routes,
    modelDiscovery: p.modelDiscovery,
    fields: p.fields || [],
  }));
}

export function defaultBaseUrlForPreset(preset, input = {}) {
  if (!preset) return '';
  if (preset.id === 'dashscope') {
    const region = input.region === 'intl' ? 'intl' : 'cn';
    return preset.variants?.[region]?.baseUrl || preset.baseUrl;
  }
  if (preset.id === 'azure-openai') {
    return String(input.endpoint || '').trim().replace(/\/+$/, '');
  }
  if (preset.id === 'custom-openai') {
    return String(input.baseUrl || '').trim().replace(/\/+$/, '');
  }
  const override = typeof input.baseUrl === 'string' ? input.baseUrl.trim() : '';
  return (override || preset.baseUrl || '').replace(/\/+$/, '');
}

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === '127.0.0.1' || h === 'localhost' || h === '::1';
}

export function validateBaseUrl(raw, { label = 'Base URL', required = true } = {}) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) {
    if (required) throw new OfficialError(400, 'VALIDATION_ERROR', `${label} 不能为空`);
    return '';
  }
  let parsed;
  try { parsed = new URL(value); } catch {
    throw new OfficialError(400, 'VALIDATION_ERROR', `${label} 不是合法的 URL`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new OfficialError(400, 'VALIDATION_ERROR', `${label} 仅支持 http/https`);
  }
  if (parsed.username || parsed.password) {
    throw new OfficialError(400, 'VALIDATION_ERROR', `${label} 不能包含用户名或密码`);
  }
  if (parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname)) {
    throw new OfficialError(400, 'VALIDATION_ERROR', `${label} 必须使用 https（仅回环地址允许 http）`);
  }
  parsed.hash = '';
  parsed.search = '';
  return parsed.toString().replace(/\/+$/, '');
}

export function normalizeManualModels(value) {
  let list = [];
  if (Array.isArray(value)) list = value;
  else if (typeof value === 'string') list = value.split(/[\n,]+/);
  else if (value == null) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const m = String(item ?? '').trim();
    if (!m) continue;
    if (m.length > 200) throw new OfficialError(400, 'VALIDATION_ERROR', '模型 ID 过长（最多 200 字符）');
    if (seen.has(m)) continue;
    seen.add(m);
    out.push(m);
    if (out.length > 300) throw new OfficialError(400, 'VALIDATION_ERROR', '手动模型数量过多（最多 300 个）');
  }
  return out;
}

function normalizeProtocols(preset, raw, fallback) {
  const allowed = new Set([...(preset.protocols || []), ...(preset.optionalProtocols || [])]);
  if (raw == null) return [...(fallback && fallback.length ? fallback : preset.protocols)];
  if (!Array.isArray(raw)) throw new OfficialError(400, 'VALIDATION_ERROR', 'protocols 必须是数组');
  const out = [];
  for (const p of raw) {
    if (!allowed.has(p)) throw new OfficialError(400, 'VALIDATION_ERROR', `该服务商不支持协议: ${p}`);
    if (!out.includes(p)) out.push(p);
  }
  if (out.length === 0) throw new OfficialError(400, 'VALIDATION_ERROR', '至少启用一个协议');
  return out;
}

// Validate user input and return the normalized provider fields.
export function normalizeProviderInput(presetId, input = {}, { existing = null } = {}) {
  const preset = getPreset(presetId);
  if (!preset) throw new OfficialError(400, 'VALIDATION_ERROR', `未知的服务商预设: ${presetId}`);
  const src = input && typeof input === 'object' ? input : {};

  let id = existing?.id;
  if (!existing) {
    id = typeof src.id === 'string' ? src.id.trim().toLowerCase() : '';
    if (id && !/^[a-z0-9][a-z0-9_-]{0,39}$/.test(id)) {
      throw new OfficialError(400, 'VALIDATION_ERROR', '服务商 ID 仅允许小写字母、数字、-、_（1-40 字符，字母或数字开头）');
    }
  }

  const nameRaw = src.name !== undefined ? src.name : existing?.name;
  const name = String(nameRaw ?? '').trim();
  if (!name) throw new OfficialError(400, 'VALIDATION_ERROR', '名称不能为空');
  if (name.length > 60) throw new OfficialError(400, 'VALIDATION_ERROR', '名称最多 60 字符');

  const protocols = normalizeProtocols(preset, src.protocols, existing?.protocols);

  const regionRaw = src.region !== undefined ? src.region : existing?.region;
  let region = undefined;
  if (preset.id === 'dashscope') {
    region = regionRaw === 'intl' ? 'intl' : 'cn';
    if (regionRaw !== undefined && regionRaw !== 'cn' && regionRaw !== 'intl') {
      throw new OfficialError(400, 'VALIDATION_ERROR', 'region 仅支持 cn 或 intl');
    }
  }
  const workspaceIdRaw = src.workspaceId !== undefined ? src.workspaceId : existing?.workspaceId;
  let workspaceId = '';
  if (preset.id === 'dashscope') {
    workspaceId = String(workspaceIdRaw ?? '').trim();
    if (workspaceId && !/^[A-Za-z0-9_-]{1,128}$/.test(workspaceId)) {
      throw new OfficialError(400, 'VALIDATION_ERROR', 'Workspace ID 格式不合法');
    }
  }

  let endpoint = '';
  let apiVersion = '';
  let deployment = '';
  if (preset.id === 'azure-openai') {
    const endpointRaw = src.endpoint !== undefined ? src.endpoint : existing?.endpoint;
    endpoint = validateBaseUrl(endpointRaw, { label: 'Azure Endpoint', required: true });
    apiVersion = String((src.apiVersion !== undefined ? src.apiVersion : existing?.apiVersion) ?? '2024-10-21').trim() || '2024-10-21';
    if (!/^[A-Za-z0-9._-]{1,40}$/.test(apiVersion)) throw new OfficialError(400, 'VALIDATION_ERROR', 'API Version 格式不合法');
    deployment = String((src.deployment !== undefined ? src.deployment : existing?.deployment) ?? '').trim();
    if (deployment && !/^[A-Za-z0-9._-]{1,128}$/.test(deployment)) throw new OfficialError(400, 'VALIDATION_ERROR', 'Deployment 名称格式不合法');
  } else if (preset.id === 'custom-openai') {
    const baseRaw = src.baseUrl !== undefined ? src.baseUrl : existing?.baseUrl;
    validateBaseUrl(baseRaw, { label: 'Base URL', required: true });
  } else if (src.baseUrl !== undefined && src.baseUrl !== null && String(src.baseUrl).trim() !== '') {
    validateBaseUrl(src.baseUrl, { label: 'Base URL 覆盖', required: false });
  }

  const effectiveInput = { ...src, region, endpoint };
  // custom-openai 的 Base URL 由用户填写；编辑时未传 baseUrl 应沿用已保存值，不能当成清空。
  if (existing && preset.id === 'custom-openai' && src.baseUrl === undefined) {
    effectiveInput.baseUrl = existing.baseUrl;
  }
  let baseUrl = defaultBaseUrlForPreset(preset, effectiveInput);
  // On edit, preserve an existing baseUrl override unless the caller explicitly supplies baseUrl or changes region.
  if (existing && preset.id !== 'azure-openai' && preset.id !== 'custom-openai') {
    const baseSupplied = src.baseUrl !== undefined && src.baseUrl !== null;
    const regionChanged = preset.id === 'dashscope' && src.region !== undefined && (src.region === 'intl' ? 'intl' : 'cn') !== existing.region;
    if (!baseSupplied && !regionChanged && existing.baseUrl) {
      baseUrl = existing.baseUrl;
    } else if (baseSupplied && !String(src.baseUrl).trim()) {
      baseUrl = preset.id === 'dashscope'
        ? (preset.variants?.[region]?.baseUrl || preset.baseUrl)
        : preset.baseUrl;
    }
  }
  if (!baseUrl) {
    throw new OfficialError(400, 'VALIDATION_ERROR', 'Base URL 不能为空');
  }
  baseUrl = validateBaseUrl(baseUrl, { label: 'Base URL', required: true });

  const manualModels = src.manualModels !== undefined
    ? normalizeManualModels(src.manualModels)
    : (existing?.manualModels ? [...existing.manualModels] : []);

  return {
    id,
    name,
    presetId: preset.id,
    baseUrl,
    protocols,
    ...(preset.id === 'dashscope' ? { region, workspaceId } : {}),
    ...(preset.id === 'azure-openai' ? { endpoint, apiVersion, deployment } : {}),
    manualModels,
    models: Array.isArray(existing?.models) ? [...existing.models] : [],
    modelsFetchedAt: existing?.modelsFetchedAt || null,
    lastTest: existing?.lastTest || null,
  };
}

export function joinUrl(base, suffix) {
  const b = String(base || '').replace(/\/+$/, '');
  const s = String(suffix || '');
  if (!s) return b;
  return `${b}${s.startsWith('/') ? '' : '/'}${s}`;
}

// Build upstream auth headers. `preset` is the built-in preset, `provider` the stored record.
export function buildAuthHeaders(preset, provider, key) {
  const headers = {};
  if (preset?.auth?.extraHeaders) {
    for (const [k, v] of Object.entries(preset.auth.extraHeaders)) headers[k] = v;
  }
  const type = preset?.auth?.type || 'bearer';
  if (type === 'bearer' && key) headers.Authorization = `Bearer ${key}`;
  else if (type === 'x-api-key' && key) headers['x-api-key'] = key;
  else if (type === 'api-key' && key) headers['api-key'] = key;
  if (preset?.id === 'dashscope' && provider?.workspaceId) headers['X-DashScope-WorkSpace'] = provider.workspaceId;
  return headers;
}

export function resolveBaseUrl(provider) {
  const preset = getPreset(provider.presetId);
  if (!preset) return provider.baseUrl || '';
  if (provider.baseUrl) return provider.baseUrl;
  if (preset.id === 'dashscope') return preset.variants?.[provider.region === 'intl' ? 'intl' : 'cn']?.baseUrl || preset.baseUrl;
  if (preset.id === 'azure-openai') return provider.endpoint || '';
  return preset.baseUrl || '';
}
