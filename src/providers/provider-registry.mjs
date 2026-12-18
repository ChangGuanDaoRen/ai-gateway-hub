// Built-in provider presets. These describe official cloud APIs and local
// runtimes; actual provider instances live in data/providers.json and never
// contain plaintext credentials (only secret references).
//
// Base URLs and auth styles follow the vendor documentation linked in each
// preset. Some vendors expose an OpenAI-compatible surface; those are marked
// explicitly in the preset description/routes instead of being presented as
// native protocol support.

export const AUTH_TYPES = Object.freeze(['bearer', 'x-api-key', 'api-key', 'header', 'none']);

const CLOUD = 'cloud-api';
const LOCAL = 'local-runtime';

export const PROVIDER_PRESETS = Object.freeze({
  openai: {
    id: 'openai', vendor: 'openai', kind: CLOUD, displayName: 'OpenAI 官方',
    description: 'OpenAI 官方 API（Chat Completions / Responses）',
    docsUrl: 'https://developers.openai.com/api/docs',
    baseUrl: 'https://api.openai.com/v1',
    auth: { type: 'bearer', headerName: 'Authorization' },
    protocols: ['chat.completions', 'responses'],
    optionalProtocols: [],
    routes: { chat: '/chat/completions', responses: '/responses', messages: '/messages', models: '/models' },
    modelDiscovery: { mode: 'api', path: '/models' },
    timeoutMs: 120000,
    fields: [],
  },
  anthropic: {
    id: 'anthropic', vendor: 'anthropic', kind: CLOUD, displayName: 'Anthropic Claude',
    description: 'Anthropic 原生 Messages API；同时提供 Chat Completions 协议转换',
    docsUrl: 'https://platform.claude.com/docs',
    baseUrl: 'https://api.anthropic.com',
    auth: { type: 'x-api-key', headerName: 'x-api-key', extraHeaders: { 'anthropic-version': '2023-06-01' } },
    protocols: ['messages', 'chat.completions'],
    optionalProtocols: [],
    routes: { messages: '/v1/messages', models: '/v1/models' },
    modelDiscovery: { mode: 'api', path: '/v1/models' },
    timeoutMs: 120000,
    fields: [],
  },
  gemini: {
    id: 'gemini', vendor: 'google', kind: CLOUD, displayName: 'Google Gemini',
    description: 'Gemini API 的 OpenAI-compatible 入口（chat.completions）',
    docsUrl: 'https://ai.google.dev/gemini-api/docs',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
    auth: { type: 'bearer', headerName: 'Authorization' },
    protocols: ['chat.completions'],
    optionalProtocols: [],
    routes: { chat: '/chat/completions', models: '/models' },
    modelDiscovery: { mode: 'api', path: '/models' },
    timeoutMs: 120000,
    fields: [],
  },
  deepseek: {
    id: 'deepseek', vendor: 'deepseek', kind: CLOUD, displayName: 'DeepSeek 官方',
    description: 'DeepSeek 官方 OpenAI-compatible API',
    docsUrl: 'https://api-docs.deepseek.com/',
    baseUrl: 'https://api.deepseek.com',
    auth: { type: 'bearer', headerName: 'Authorization' },
    protocols: ['chat.completions'],
    optionalProtocols: [],
    routes: { chat: '/chat/completions', models: '/models' },
    modelDiscovery: { mode: 'api', path: '/models' },
    timeoutMs: 120000,
    fields: [],
  },
  dashscope: {
    id: 'dashscope', vendor: 'alibaba', kind: CLOUD, displayName: '阿里云 DashScope / Qwen',
    description: 'DashScope OpenAI-compatible 模式；区分地域、Workspace 与计费方案，请勿混用不同方案的 Key 与 Base URL',
    docsUrl: 'https://www.alibabacloud.com/help/en/model-studio/',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    variants: {
      cn: { label: '中国大陆', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' },
      intl: { label: '国际站', baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1' },
    },
    auth: { type: 'bearer', headerName: 'Authorization' },
    protocols: ['chat.completions'],
    optionalProtocols: [],
    routes: { chat: '/chat/completions', models: '/models' },
    modelDiscovery: { mode: 'api', path: '/models' },
    timeoutMs: 120000,
    fields: [
      { name: 'region', label: '地域', type: 'select', default: 'cn', options: [
        { value: 'cn', label: '中国大陆 (dashscope.aliyuncs.com)' },
        { value: 'intl', label: '国际站 (dashscope-intl.aliyuncs.com)' },
      ], help: '地域决定 Base URL；API Key 必须与地域/计费方案匹配。' },
      { name: 'workspaceId', label: 'Workspace ID（可选）', type: 'text', default: '', placeholder: '例如 ws-xxxx', help: '填写后作为 X-DashScope-WorkSpace 请求头发送；留空使用默认 Workspace。' },
      { name: 'billingPlan', label: '计费方案', type: 'select', default: 'payg', options: [
        { value: 'payg', label: '按量付费' },
        { value: 'subscription', label: '资源包 / 订阅' },
        { value: 'free', label: '免费额度' },
      ], help: '仅用于记录与提示；请确认 API Key 与所选地域、Workspace、计费方案属于同一账号/方案。' },
    ],
  },
  zhipu: {
    id: 'zhipu', vendor: 'zhipu', kind: CLOUD, displayName: '智谱 GLM',
    description: '智谱开放平台 OpenAI-compatible API',
    docsUrl: 'https://docs.bigmodel.cn/',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4/',
    auth: { type: 'bearer', headerName: 'Authorization' },
    protocols: ['chat.completions'],
    optionalProtocols: [],
    routes: { chat: '/chat/completions', models: '/models' },
    modelDiscovery: { mode: 'api', path: '/models' },
    timeoutMs: 120000,
    fields: [],
  },
  moonshot: {
    id: 'moonshot', vendor: 'moonshot', kind: CLOUD, displayName: 'Moonshot Kimi',
    description: 'Moonshot / Kimi 官方 OpenAI-compatible API',
    docsUrl: 'https://platform.kimi.ai/docs',
    baseUrl: 'https://api.moonshot.ai/v1',
    auth: { type: 'bearer', headerName: 'Authorization' },
    protocols: ['chat.completions'],
    optionalProtocols: [],
    routes: { chat: '/chat/completions', models: '/models' },
    modelDiscovery: { mode: 'api', path: '/models' },
    timeoutMs: 120000,
    fields: [],
  },
  minimax: {
    id: 'minimax', vendor: 'minimax', kind: CLOUD, displayName: 'MiniMax',
    description: 'MiniMax 开放平台 OpenAI-compatible API（模型列表接口以实际账号为准，可手动添加模型）',
    docsUrl: 'https://platform.minimax.io/docs',
    baseUrl: 'https://api.minimax.io/v1',
    auth: { type: 'bearer', headerName: 'Authorization' },
    protocols: ['chat.completions'],
    optionalProtocols: [],
    routes: { chat: '/chat/completions', models: '/models' },
    modelDiscovery: { mode: 'api', path: '/models' },
    timeoutMs: 120000,
    fields: [],
  },
  'azure-openai': {
    id: 'azure-openai', vendor: 'microsoft', kind: CLOUD, displayName: 'Azure OpenAI',
    description: 'Azure OpenAI：需要 Endpoint、API Version，以及 Deployment（可在模型 ID 中指定）',
    docsUrl: 'https://learn.microsoft.com/azure/ai-services/openai/',
    baseUrl: '',
    auth: { type: 'api-key', headerName: 'api-key' },
    protocols: ['chat.completions'],
    optionalProtocols: ['responses'],
    routes: {
      chat: '/openai/deployments/{deployment}/chat/completions',
      responses: '/openai/deployments/{deployment}/responses',
      models: '/openai/models',
    },
    modelDiscovery: { mode: 'manual', path: '/openai/models' },
    timeoutMs: 120000,
    fields: [
      { name: 'endpoint', label: 'Endpoint', type: 'text', required: true, default: '', placeholder: 'https://<resource>.openai.azure.com', help: 'Azure 资源 Endpoint。' },
      { name: 'apiVersion', label: 'API Version', type: 'text', required: true, default: '2024-10-21', placeholder: '2024-10-21' },
      { name: 'deployment', label: '默认 Deployment（可选）', type: 'text', default: '', placeholder: '留空时使用模型 ID 作为 deployment' },
    ],
  },
  'custom-openai': {
    id: 'custom-openai', vendor: 'custom', kind: CLOUD, displayName: '自定义 OpenAI-Compatible',
    description: '接入其他兼容 OpenAI API 的官方或自建服务（Base URL 由管理员配置，不从请求参数读取）',
    docsUrl: '',
    baseUrl: '',
    auth: { type: 'bearer', headerName: 'Authorization' },
    protocols: ['chat.completions', 'responses'],
    optionalProtocols: [],
    routes: { chat: '/chat/completions', responses: '/responses', messages: '/messages', models: '/models' },
    modelDiscovery: { mode: 'api', path: '/models' },
    timeoutMs: 120000,
    fields: [
      { name: 'baseUrl', label: 'Base URL', type: 'text', required: true, default: '', placeholder: 'https://example.com/v1' },
    ],
  },

  // ---- local runtimes (loopback only) ----
  ollama: {
    id: 'ollama', vendor: 'ollama', kind: LOCAL, displayName: 'Ollama',
    description: '本机 Ollama Runtime；默认只允许连接回环地址',
    docsUrl: 'https://docs.ollama.com/api',
    baseUrl: 'http://127.0.0.1:11434',
    auth: { type: 'none', headerName: '' },
    protocols: ['chat.completions'],
    optionalProtocols: [],
    routes: { chat: '/v1/chat/completions', models: '/api/tags' },
    modelDiscovery: { mode: 'api', path: '/api/tags' },
    healthPath: '/api/tags',
    timeoutMs: 120000,
    fields: [
      { name: 'baseUrl', label: '连接地址', type: 'text', required: true, default: 'http://127.0.0.1:11434', help: '只允许 127.0.0.1 / localhost / ::1。' },
    ],
  },
  lmstudio: {
    id: 'lmstudio', vendor: 'lmstudio', kind: LOCAL, displayName: 'LM Studio',
    description: '本机 LM Studio Runtime；OpenAI-compatible API，可选 Anthropic-compatible /v1/messages（需运行时支持）',
    docsUrl: 'https://lmstudio.ai/docs/developer/rest',
    baseUrl: 'http://127.0.0.1:1234',
    auth: { type: 'none', headerName: '' },
    protocols: ['chat.completions'],
    optionalProtocols: ['messages'],
    routes: { chat: '/v1/chat/completions', messages: '/v1/messages', models: '/v1/models' },
    modelDiscovery: { mode: 'api', path: '/v1/models' },
    healthPath: '/v1/models',
    timeoutMs: 120000,
    fields: [
      { name: 'baseUrl', label: '连接地址', type: 'text', required: true, default: 'http://127.0.0.1:1234', help: '只允许回环地址。' },
    ],
  },
  vllm: {
    id: 'vllm', vendor: 'vllm', kind: LOCAL, displayName: 'vLLM',
    description: 'vLLM OpenAI-compatible Server；Windows 可通过 WSL2 / Docker 运行（本机原生可用性未假定）',
    docsUrl: 'https://docs.vllm.ai/',
    baseUrl: 'http://127.0.0.1:8000',
    auth: { type: 'none', headerName: '' },
    protocols: ['chat.completions'],
    optionalProtocols: ['responses'],
    routes: { chat: '/v1/chat/completions', responses: '/v1/responses', models: '/v1/models' },
    modelDiscovery: { mode: 'api', path: '/v1/models' },
    healthPath: '/health',
    timeoutMs: 120000,
    fields: [
      { name: 'baseUrl', label: '连接地址', type: 'text', required: true, default: 'http://127.0.0.1:8000', help: '只允许回环地址；不要把 vLLM 直接暴露到局域网。' },
    ],
  },
  llamacpp: {
    id: 'llamacpp', vendor: 'llamacpp', kind: LOCAL, displayName: 'llama.cpp Server',
    description: 'llama.cpp HTTP Server；支持 Chat Completions，Responses / Messages 需运行时实际支持后手动启用',
    docsUrl: 'https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md',
    baseUrl: 'http://127.0.0.1:8080',
    auth: { type: 'none', headerName: '' },
    protocols: ['chat.completions'],
    optionalProtocols: ['responses', 'messages'],
    routes: { chat: '/v1/chat/completions', responses: '/v1/responses', messages: '/v1/messages', models: '/v1/models' },
    modelDiscovery: { mode: 'api', path: '/v1/models' },
    healthPath: '/health',
    timeoutMs: 120000,
    fields: [
      { name: 'baseUrl', label: '连接地址', type: 'text', required: true, default: 'http://127.0.0.1:8080', help: '只允许回环地址。' },
    ],
  },
});

export function getPreset(id) {
  if (typeof id !== 'string' || !id) return null;
  return PROVIDER_PRESETS[id] || null;
}

export function listPresets({ kind = null } = {}) {
  return Object.values(PROVIDER_PRESETS)
    .filter((p) => !kind || p.kind === kind)
    .map((p) => ({
      id: p.id,
      vendor: p.vendor,
      kind: p.kind,
      displayName: p.displayName,
      description: p.description,
      docsUrl: p.docsUrl,
      baseUrl: p.baseUrl,
      variants: p.variants || null,
      auth: p.auth,
      protocols: p.protocols,
      optionalProtocols: p.optionalProtocols || [],
      routes: p.routes,
      modelDiscovery: p.modelDiscovery,
      timeoutMs: p.timeoutMs,
      fields: p.fields || [],
    }));
}

export function defaultBaseUrlForPreset(preset, config = {}) {
  if (preset.id === 'dashscope') {
    const region = config.region || 'cn';
    return preset.variants?.[region]?.baseUrl || preset.baseUrl;
  }
  if (preset.id === 'azure-openai') {
    const endpoint = String(config.endpoint || '').trim().replace(/\/+$/, '');
    return endpoint;
  }
  return config.baseUrl || preset.baseUrl || '';
}

export function knownBaseUrlsForPreset(preset) {
  if (!preset) return [];
  const urls = [];
  if (preset.baseUrl) urls.push(preset.baseUrl);
  if (preset.variants) for (const v of Object.values(preset.variants)) if (v.baseUrl) urls.push(v.baseUrl);
  return urls;
}
