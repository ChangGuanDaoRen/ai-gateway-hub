(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  let authenticated = false;
  let csrfToken = '';
  let currentLogWorker = null;
  let pollTimer = null;
  let lastStatus = null;
  const workerBusy = new Set();
  const providerBusy = new Set();
  const runtimeBusy = new Set();
  const state = {
    presets: [],
    authTypes: ['bearer', 'x-api-key', 'api-key', 'header', 'none'],
    providers: [],
    runtimes: [],
    workers: [],
    editingProvider: null,
    editorKind: 'cloud-api',
  };

  function escapeHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function toast(msg, isError = false) {
    const el = $('toast');
    if (!el) return;
    el.textContent = msg;
    el.style.borderColor = isError ? '#6a3a3a' : '#3b4d5e';
    el.classList.remove('hidden');
    clearTimeout(el._timer);
    el._timer = setTimeout(() => el.classList.add('hidden'), 4500);
  }

  async function api(path, opts = {}) {
    const method = String(opts.method || 'GET').toUpperCase();
    const headers = { ...(opts.headers || {}) };
    let body = opts.body;
    if (body && typeof body === 'object' && !(body instanceof FormData)) {
      if (!headers['content-type'] && !headers['Content-Type']) headers['content-type'] = 'application/json';
      body = JSON.stringify(body);
    } else if (method === 'POST' && body === undefined) {
      body = '{}';
    }
    if (method !== 'GET' && method !== 'HEAD' && csrfToken && !headers['X-AIGW-CSRF']) {
      headers['X-AIGW-CSRF'] = csrfToken;
    }
    const res = await fetch(path, {
      credentials: 'same-origin',
      ...opts,
      method,
      headers,
      body,
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
    if (!res.ok) {
      const msg = data?.error?.message || `HTTP ${res.status}`;
      const err = new Error(msg);
      err.status = res.status;
      err.code = data?.error?.code;
      if (res.status === 401 && path !== '/api/gateway/session' && path !== '/api/gateway/login') {
        authenticated = false;
        csrfToken = '';
        location.href = `/login?returnTo=${encodeURIComponent(location.pathname + location.search)}`;
      }
      throw err;
    }
    return data;
  }

  function showLogin() {
    $('login-panel')?.classList.remove('hidden');
    $('main-content')?.classList.add('hidden');
    $('btn-login-open')?.classList.add('hidden');
    $('btn-logout')?.classList.add('hidden');
    $('provider-editor')?.classList.add('hidden');
    if ($('admin-state')) {
      $('admin-state').textContent = '未登录管理';
      $('admin-state').className = 'badge';
    }
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  }
  function showMain() {
    $('login-panel')?.classList.add('hidden');
    $('main-content')?.classList.remove('hidden');
    $('btn-login-open')?.classList.add('hidden');
    $('btn-logout')?.classList.remove('hidden');
    if ($('admin-state')) {
      $('admin-state').textContent = '管理已登录 · 全局 SSO';
      $('admin-state').className = 'badge ok';
    }
    if (!pollTimer) pollTimer = setInterval(() => refreshStatus().catch(() => {}), 5000);
  }

  async function checkSession() {
    try {
      const s = await api('/api/gateway/session');
      authenticated = Boolean(s.authenticated);
      csrfToken = s.csrfToken || '';
    } catch { authenticated = false; csrfToken = ''; }
    if (authenticated) {
      showMain();
      await initAuthenticatedView();
    } else {
      showLogin();
    }
  }

  async function login(ev) {
    ev.preventDefault();
    $('login-error').textContent = '';
    const password = $('login-password').value;
    try {
      const session = await api('/api/gateway/login', { method: 'POST', body: { password } });
      csrfToken = session.csrfToken || '';
      $('login-password').value = '';
      authenticated = true;
      showMain();
      await initAuthenticatedView();
    } catch (err) {
      $('login-error').textContent = err.message;
    }
  }

  async function logout() {
    try { await api('/api/gateway/logout', { method: 'POST', body: {} }); } catch {}
    authenticated = false;
    csrfToken = '';
    location.replace('/login');
  }

  function stateClass(v) {
    if (v === 'ok' || v === 'running' || v === 'ready' || v === 'available' || v === true) return 'state-ok';
    if (v === 'error' || v === 'failed' || v === 'stopped' || v === 'unavailable' || v === 'disconnected' || v === 'disabled') return v === 'stopped' || v === 'disabled' ? 'state-unknown' : 'state-err';
    if (v === 'starting' || v === 'stopping' || v === 'stale' || v === 'empty' || v === 'unknown') return 'state-warn';
    return 'state-unknown';
  }
  function providerStatusBadge(p) {
    const s = p.status || 'unknown';
    const cls = s === 'ok' ? 'ok' : (s === 'error' ? 'err' : '');
    return `<span class="badge ${cls}">${escapeHtml(s)}</span>`;
  }
  function formatTime(t) {
    return t ? String(t).replace('T', ' ').slice(0, 19) : '—';
  }

  function showTab(tab) {
    document.querySelectorAll('.nav-btn[data-tab]').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.dataset.panel === tab));
    if (tab === 'providers') loadProviders().catch((e) => toast(e.message, true));
    if (tab === 'runtimes') loadRuntimes().catch((e) => toast(e.message, true));
    if (tab === 'models') loadModels().catch((e) => toast(e.message, true));
  }

  async function initAuthenticatedView() {
    try {
      await loadPresets();
    } catch (e) { toast(`加载预设失败：${e.message}`, true); }
    await refreshStatus().catch((e) => toast(e.message, true));
    await loadModels().catch((e) => toast(e.message, true));
    applyInitialRoute();
  }

  function applyInitialRoute() {
    const m = /^\/providers\/([a-z0-9-]+)\/?$/.exec(location.pathname);
    if (m) {
      const preset = state.presets.find((p) => p.id === m[1]);
      if (preset) {
        showTab(preset.kind === 'local-runtime' ? 'runtimes' : 'providers');
        openEditor({ presetId: preset.id, kind: preset.kind });
        return;
      }
      showTab('providers');
      return;
    }
    if (location.pathname.startsWith('/providers')) showTab('providers');
  }

  async function refreshStatus() {
    if (!authenticated) return;
    const data = await api('/api/gateway/status');
    lastStatus = data;
    state.workers = data.workers || [];
    state.providers = data.providers || [];
    state.runtimes = data.runtimes || [];
    renderStatus(data);
    renderWorkers(state.workers);
    const active = document.activeElement;
    const typingInCards = Boolean(active && active.closest && (active.closest('#provider-cards') || active.closest('#runtime-cards') || active.closest('#provider-editor')));
    if (!typingInCards && providerBusy.size === 0) renderProviders(state.providers.filter((p) => p.kind === 'cloud-api'));
    if (!typingInCards && runtimeBusy.size === 0) renderRuntimes(state.runtimes);
    populateProviderFilter();
    renderEvents(data);
    renderSettings(data);
  }

  function renderStatus(data) {
    const g = data.gateway || {};
    if ($('brand-url')) $('brand-url').textContent = `${g.host || '127.0.0.1'}:${g.port || 8788}`;
    if ($('stat-gateway')) $('stat-gateway').textContent = '运行中';
    if ($('stat-gateway-sub')) $('stat-gateway-sub').textContent = `PID ${g.pid ?? '—'} · ${g.url || '—'}`;
    if ($('stat-api')) $('stat-api').textContent = g.apiBase || '—';
    if ($('stat-api-sub')) $('stat-api-sub').textContent = '统一 Gateway Key · 独立管理员 Session';
    if ($('stat-workers')) $('stat-workers').textContent = `${g.workersOnline ?? 0} / ${g.workersTotal ?? 0}`;
    if ($('stat-workers-sub')) $('stat-workers-sub').textContent = 'stdio IPC · 无独立 TCP Listener';
    if ($('stat-models')) $('stat-models').textContent = `${g.modelsCount ?? 0}`;
    if ($('stat-models-sub')) $('stat-models-sub').textContent = `启用 ${g.modelsEnabled ?? 0} · 过期 ${g.modelsStale ?? 0} · 来源 ${g.providersCount ?? 0} + ${g.runtimesCount ?? 0}`;
    const models = data.models || {};
    const byType = models.byType || {};
    const providers = state.providers.filter((p) => p.kind === 'cloud-api');
    const runtimes = state.runtimes;
    const onlineProviders = providers.filter((p) => p.status === 'ok').length;
    const connectedRuntimes = runtimes.filter((r) => r.runtimeConnected).length;
    const cards = [
      ['内核 Worker', `${g.workersOnline ?? 0} / ${g.workersTotal ?? 0}`, 'WorkBuddy · Qoder · Trae · CodeArts'],
      ['官方厂商 API', `${providers.length}`, `正常 ${onlineProviders} · 模型 ${byType['cloud-api'] || 0}`],
      ['本地 Runtime', `${runtimes.length}`, `已连接 ${connectedRuntimes} · 模型 ${byType['local-runtime'] || 0}`],
      ['统一模型目录', `${models.total ?? 0}`, `启用 ${models.enabled ?? 0} · 过期 ${models.stale ?? 0}`],
    ];
    const root = $('overview-cards');
    if (root) {
      root.innerHTML = cards.map(([k, v, sub]) => `<div class="stat-card"><div class="stat-label">${escapeHtml(k)}</div><div class="stat-value">${escapeHtml(v)}</div><div class="stat-sub">${escapeHtml(sub)}</div></div>`).join('');
    }
    if ($('api-base-url')) $('api-base-url').textContent = g.apiBase || `${location.origin}/v1`;
    if ($('api-root-url')) $('api-root-url').textContent = `${location.origin}/`;
  }

  function renderWorkers(workers) {
    const root = $('worker-cards');
    if (!root) return;
    if (!workers.length) { root.innerHTML = '<div class="empty">配置中没有 Worker</div>'; return; }
    root.innerHTML = workers.map((w) => {
      const busy = workerBusy.has(w.id);
      const modelCount = w.routes?.modelCount ?? 0;
      const accountsText = w.accounts?.count === null || w.accounts?.count === undefined ? w.accounts?.state || 'unknown' : `${w.accounts.state} (${w.accounts.count})`;
      const apiText = w.api === 'ok' ? '正常' : w.api === 'error' ? '异常' : '未知';
      const routeText = w.routes?.state === 'ok' ? `可用 (${modelCount})` : w.routes?.state === 'error' ? '不可用' : '未知';
      const procText = ({ running: '运行中', stopped: '已停止', starting: '启动中', stopping: '停止中', failed: '失败' }[w.process] || w.process);
      const ipcText = ({ ready: '正常', connecting: '连接中', disconnected: '未连接', error: '错误' }[w.ipc] || w.ipc);
      const recentLogs = (w._logs || []).join('\n');
      return `
      <article class="worker-card" data-worker="${escapeHtml(w.id)}">
        <div class="worker-head">
          <div class="worker-title">
            <h3>${escapeHtml(w.displayName)}</h3>
            <span class="version-pill">v${escapeHtml(w.version)}</span>
            <span class="badge ${w.enabled ? '' : 'err'}">${w.enabled ? '已启用' : '已禁用'}</span>
            <span class="badge ok">Gateway SSO</span>
          </div>
          <div class="inline-actions">
            <a class="btn small primary" href="${escapeHtml(w.adminPrefix)}">管理（免二次登录）</a>
          </div>
        </div>
        <div class="state-row">
          <div class="state-cell"><div class="state-key">进程</div><div class="state-val ${stateClass(w.process)}">${escapeHtml(procText)}</div></div>
          <div class="state-cell"><div class="state-key">IPC</div><div class="state-val ${stateClass(w.ipc)}">${escapeHtml(ipcText)}</div></div>
          <div class="state-cell"><div class="state-key">API 健康</div><div class="state-val ${stateClass(w.api)}">${escapeHtml(apiText)}</div></div>
          <div class="state-cell"><div class="state-key">账号</div><div class="state-val ${stateClass(w.accounts?.state)}">${escapeHtml(accountsText)}</div></div>
          <div class="state-cell"><div class="state-key">模型路由</div><div class="state-val ${stateClass(w.routes?.state)}">${escapeHtml(routeText)}</div></div>
        </div>
        ${w.lastError ? `<div class="worker-error">最近错误：${escapeHtml(w.lastError)}</div>` : ''}
        <div class="worker-meta">
          <span>PID：${w.pid ?? '—'}</span>
          <span>模型：${modelCount}</span>
          <span>协议：${escapeHtml((w.protocols || []).join(', ') || '—')}</span>
          <span>托管模式：${w.gatewayManaged ? 'gateway-managed（stdio IPC）' : 'native'}</span>
          <span>健康检查：${formatTime(w.healthCheckedAt)}</span>
        </div>
        <div class="worker-actions">
          <button class="btn small" data-action="start" data-id="${escapeHtml(w.id)}" ${busy || w.process === 'running' || w.process === 'starting' ? 'disabled' : ''}>启动</button>
          <button class="btn small" data-action="stop" data-id="${escapeHtml(w.id)}" ${busy || w.process === 'stopped' || w.process === 'stopping' ? 'disabled' : ''}>停止</button>
          <button class="btn small" data-action="restart" data-id="${escapeHtml(w.id)}" ${busy || !w.enabled ? 'disabled' : ''}>重启</button>
          <button class="btn small" data-action="logs" data-id="${escapeHtml(w.id)}">查看日志</button>
          <span class="spacer"></span>
          <span class="worker-progress" data-progress="${escapeHtml(w.id)}">${busy ? '操作进行中…' : ''}</span>
        </div>
        <details class="diagnostics">
          <summary>诊断信息（入口、数据目录、最近日志）</summary>
          <pre>入口：${escapeHtml(w.adminPrefix)}
数据目录：${escapeHtml(w.dataDir || '—')}
Worker Key：${w.workerApiKeyConfigured ? '已配置' : '未配置'}
最近日志：\n${escapeHtml(recentLogs || '（点击“查看日志”加载）')}</pre>
        </details>
      </article>`;
    }).join('');
  }

  function protocolBadges(protocols) {
    return (protocols || []).map((p) => `<span class="cap">${escapeHtml(p)}</span>`).join('') || '<span class="muted">—</span>';
  }
  function capabilityBadges(caps) {
    return Object.entries(caps || {}).map(([k, v]) => `<span class="cap ${v === true ? 'true' : v === false ? 'false' : ''}">${escapeHtml(k)}:${escapeHtml(v)}</span>`).join('') || '<span class="muted">—</span>';
  }

  function manualModelsHtml(provider) {
    const list = provider.manualModels || [];
    if (!list.length) return '';
    return `<div class="manual-model-list">${list.map((m) => `<span class="manual-model">${escapeHtml(m.id)}<button type="button" data-remove-manual data-provider-id="${escapeHtml(provider.id)}" data-model-id="${escapeHtml(m.id)}" title="移除此手动模型">×</button></span>`).join('')}</div>`;
  }

  function renderProviders(providers) {
    const root = $('provider-cards');
    if (!root) return;
    if (!providers.length) {
      root.innerHTML = '<div class="empty">还没有官方厂商 Provider。点击“新增官方厂商”，选择 OpenAI / Anthropic / Gemini / DeepSeek / DashScope / GLM / Kimi / MiniMax / Azure 或自定义 OpenAI-Compatible。</div>';
      return;
    }
    root.innerHTML = providers.map((p) => {
      const busy = providerBusy.has(p.id);
      const secretText = p.auth?.secretConfigured ? '已配置' : '未配置';
      const lastTest = p.lastTest ? `${p.health?.ok ? '成功' : '失败'} · ${formatTime(p.lastTest)}${p.health?.latencyMs ? ` · ${p.health.latencyMs}ms` : ''}` : '尚未测试';
      return `
      <article class="provider-card" data-provider-id="${escapeHtml(p.id)}">
        <div class="provider-head">
          <div>
            <div class="provider-title">
              <h3>${escapeHtml(p.displayName)}</h3>
              <span class="version-pill">${escapeHtml(p.preset)}</span>
              <span class="badge">${escapeHtml(p.kind)}</span>
              ${providerStatusBadge(p)}
              ${p.enabled ? '' : '<span class="badge err">已禁用</span>'}
            </div>
            <div class="provider-sub">ID：${escapeHtml(p.id)} · 厂商：${escapeHtml(p.vendor)} · Base URL：${escapeHtml(p.baseUrl)}</div>
          </div>
          <div class="inline-actions">
            <button class="btn small" data-provider-action="edit" data-id="${escapeHtml(p.id)}">编辑</button>
            <button class="btn small danger" data-provider-action="delete" data-id="${escapeHtml(p.id)}" ${busy ? 'disabled' : ''}>删除</button>
          </div>
        </div>
        <div class="provider-meta">
          <span>API Key：<b>${escapeHtml(secretText)}</b></span>
          <span>认证：<b>${escapeHtml(p.auth?.type || 'none')}${p.auth?.headerName ? ` (${escapeHtml(p.auth.headerName)})` : ''}</b></span>
          <span>协议：${protocolBadges(p.protocols)}</span>
          <span>模型发现：<b>${escapeHtml(p.modelDiscovery?.mode || '—')}</b> ${escapeHtml(p.modelDiscovery?.path || '')}</span>
          <span>模型：<b>${p.modelCount ?? 0}</b></span>
          <span>最近同步：${formatTime(p.lastSync)}</span>
          <span>最近测试：${escapeHtml(lastTest)}</span>
          ${p.docsUrl ? `<a href="${escapeHtml(p.docsUrl)}" target="_blank" rel="noopener">官方文档</a>` : ''}
        </div>
        ${p.lastError ? `<div class="provider-note error">最近错误：${escapeHtml(p.lastError)}</div>` : ''}
        ${manualModelsHtml(p)}
        <div class="provider-actions">
          <button class="btn small" data-provider-action="test" data-id="${escapeHtml(p.id)}" ${busy ? 'disabled' : ''}>${busy ? '处理中…' : '测试连接'}</button>
          <button class="btn small" data-provider-action="refresh" data-id="${escapeHtml(p.id)}" ${busy ? 'disabled' : ''}>同步模型</button>
          <button class="btn small" data-provider-action="add-model" data-id="${escapeHtml(p.id)}" ${busy ? 'disabled' : ''}>添加模型</button>
          <span class="small muted">只使用非计费的模型列表/健康接口测试连接，不自动发起推理。</span>
        </div>
        <details class="diagnostics">
          <summary>诊断信息</summary>
          <pre>Provider：${escapeHtml(p.id)} (${escapeHtml(p.preset)})
Base URL：${escapeHtml(p.baseUrl)}
认证：${escapeHtml(p.auth?.type || 'none')} / Key ${escapeHtml(secretText)}
协议：${escapeHtml((p.protocols || []).join(', '))}
可选协议：${escapeHtml((p.optionalProtocols || []).join(', ') || '—')}
模型发现：${escapeHtml(p.modelDiscovery?.mode || '—')} ${escapeHtml(p.modelDiscovery?.path || '')}
最近测试：${escapeHtml(lastTest)}</pre>
        </details>
      </article>`;
    }).join('');
  }

  function renderRuntimes(runtimes) {
    const root = $('runtime-cards');
    if (!root) return;
    if (!runtimes.length) {
      root.innerHTML = '<div class="empty">还没有本地模型 Runtime。点击“新增本地 Runtime”，选择 Ollama / LM Studio / vLLM / llama.cpp。</div>';
      return;
    }
    root.innerHTML = runtimes.map((r) => {
      const busy = runtimeBusy.has(r.id);
      const connected = r.runtimeConnected === true;
      const caps = r.capabilities || {};
      const mgmt = caps.modelManagement || {};
      const tools = [];
      if (mgmt.info) tools.push('<button class="btn small" data-runtime-model-action="info" data-id="' + escapeHtml(r.id) + '">模型信息</button>');
      if (mgmt.load) tools.push('<button class="btn small" data-runtime-model-action="load" data-id="' + escapeHtml(r.id) + '">加载模型</button>');
      if (mgmt.unload) tools.push('<button class="btn small" data-runtime-model-action="unload" data-id="' + escapeHtml(r.id) + '">卸载模型</button>');
      const lastTest = r.lastTest ? `${r.health?.ok ? '成功' : '失败'} · ${formatTime(r.lastTest)}${r.health?.latencyMs ? ` · ${r.health.latencyMs}ms` : ''}` : '尚未测试';
      return `
      <article class="runtime-card" data-runtime-id="${escapeHtml(r.id)}">
        <div class="provider-head">
          <div>
            <div class="provider-title">
              <h3>${escapeHtml(r.displayName)}</h3>
              <span class="version-pill">${escapeHtml(r.preset)}</span>
              <span class="badge ${connected ? 'ok' : ''}">${connected ? '已连接' : '未连接'}</span>
              ${providerStatusBadge(r)}
              ${r.enabled ? '' : '<span class="badge err">已禁用</span>'}
            </div>
            <div class="provider-sub">ID：${escapeHtml(r.id)} · 地址：${escapeHtml(r.baseUrl)}（仅回环）</div>
          </div>
          <div class="inline-actions">
            <button class="btn small" data-runtime-action="edit" data-id="${escapeHtml(r.id)}">编辑</button>
            <button class="btn small danger" data-runtime-action="delete" data-id="${escapeHtml(r.id)}" ${busy ? 'disabled' : ''}>删除</button>
          </div>
        </div>
        <div class="provider-meta">
          <span>协议：${protocolBadges(r.protocols)}</span>
          <span>模型：<b>${r.modelCount ?? 0}</b></span>
          <span>最近同步：${formatTime(r.lastSync)}</span>
          <span>最近测试：${escapeHtml(lastTest)}</span>
          <span>模型管理：${escapeHtml(Object.entries(mgmt).filter(([, v]) => v).map(([k]) => k).join(', ') || '无')}</span>
          ${r.docsUrl ? `<a href="${escapeHtml(r.docsUrl)}" target="_blank" rel="noopener">官方文档</a>` : ''}
        </div>
        ${r.lastError ? `<div class="provider-note error">最近错误：${escapeHtml(r.lastError)}</div>` : ''}
        ${manualModelsHtml(r)}
        <div class="provider-actions">
          <button class="btn small primary" data-runtime-action="${connected ? 'disconnect' : 'connect'}" data-id="${escapeHtml(r.id)}" ${busy ? 'disabled' : ''}>${busy ? '处理中…' : (connected ? '断开' : '连接')}</button>
          <button class="btn small" data-runtime-action="test" data-id="${escapeHtml(r.id)}" ${busy ? 'disabled' : ''}>测试连接</button>
          <button class="btn small" data-runtime-action="refresh" data-id="${escapeHtml(r.id)}" ${busy ? 'disabled' : ''}>同步模型</button>
          <button class="btn small" data-runtime-action="add-model" data-id="${escapeHtml(r.id)}" ${busy ? 'disabled' : ''}>添加模型</button>
        </div>
        ${tools.length ? `<div class="runtime-model-tools">
          <input class="runtime-model-input" data-runtime-input="${escapeHtml(r.id)}" type="text" placeholder="模型 ID（如 llama3:latest）">
          ${tools.join('')}
          <span class="small muted">仅显示该 Runtime 能力声明支持的操作；不提供下载/显存控制。</span>
        </div>` : '<div class="small muted">该 Runtime 未声明模型加载/卸载/详情管理能力，页面不显示对应按钮。</div>'}
        <details class="diagnostics">
          <summary>诊断信息</summary>
          <pre>Runtime：${escapeHtml(r.id)} (${escapeHtml(r.preset)})
连接地址：${escapeHtml(r.baseUrl)}（loopback 内部依赖，不是 Agent 入口）
连接状态：${connected ? '已连接' : '未连接'} / ${escapeHtml(r.status || 'unknown')}
协议：${escapeHtml((r.protocols || []).join(', '))}
模型管理能力：${escapeHtml(JSON.stringify(mgmt))}
最近测试：${escapeHtml(lastTest)}</pre>
        </details>
      </article>`;
    }).join('');
  }

  function populateProviderFilter() {
    const sel = $('model-provider');
    if (!sel) return;
    const current = sel.value;
    const sources = [];
    for (const w of state.workers) sources.push({ id: w.id, label: `${w.displayName} (${w.id})` });
    for (const p of state.providers) sources.push({ id: p.id, label: `${p.displayName} (${p.id})` });
    for (const r of state.runtimes) sources.push({ id: r.id, label: `${r.displayName} (${r.id})` });
    sel.innerHTML = '<option value="">全部来源</option>' + sources.map((s) => `<option value="${escapeHtml(s.id)}">${escapeHtml(s.label)}</option>`).join('');
    if (sources.some((s) => s.id === current)) sel.value = current;
  }

  async function loadModels() {
    if (!authenticated) return;
    const q = encodeURIComponent($('model-search')?.value.trim() || '');
    const provider = encodeURIComponent($('model-provider')?.value || '');
    const type = encodeURIComponent($('model-type')?.value || '');
    const protocol = encodeURIComponent($('model-protocol')?.value || '');
    const capRaw = $('model-capability')?.value || '';
    const [capName, capVal] = capRaw ? capRaw.split(':') : ['', ''];
    const params = new URLSearchParams();
    if (q) params.set('q', decodeURIComponent(q));
    if (provider) params.set('provider', decodeURIComponent(provider));
    if (type) params.set('type', decodeURIComponent(type));
    if (protocol) params.set('protocol', decodeURIComponent(protocol));
    if (capName) { params.set('capability', capName); if (capVal) params.set('value', capVal); }
    const data = await api(`/api/gateway/models?${params.toString()}`);
    const summary = data.summary || {};
    if ($('model-summary')) {
      const byType = summary.byType || {};
      $('model-summary').textContent = `共 ${summary.total ?? 0} 个模型（内核 ${byType['kernel-worker'] || 0} · 官方 API ${byType['cloud-api'] || 0} · 本地 Runtime ${byType['local-runtime'] || 0}），启用 ${summary.enabled ?? 0}，过期 ${summary.stale ?? 0}，最近更新：${formatTime(summary.updatedAt)}`;
    }
    const rows = $('model-rows');
    if (!rows) return;
    if (!data.models.length) {
      rows.innerHTML = '<tr><td colspan="9" class="empty">没有匹配的模型；请确认来源已启动/已连接并同步模型，或检查筛选条件。</td></tr>';
      return;
    }
    rows.innerHTML = data.models.map((m) => {
      const status = m.stale ? 'stale' : (m.status || 'unknown');
      return `<tr>
        <td class="mono">${escapeHtml(m.publicModelId)}</td>
        <td>${escapeHtml(m.providerId)}</td>
        <td>${escapeHtml(m.providerType || 'kernel-worker')}<div class="small muted">${escapeHtml(m.vendor || '—')}</div></td>
        <td class="mono">${escapeHtml(m.rawModelId)}</td>
        <td>${protocolBadges(m.protocols)}</td>
        <td><div class="cap-list">${capabilityBadges(m.capabilities)}</div></td>
        <td><span class="${stateClass(status)}">${escapeHtml(status)}</span><div class="small muted">${formatTime(m.lastSeen)}</div></td>
        <td>${escapeHtml(m.metadataSource || 'unknown')}</td>
        <td><button class="btn small" data-toggle-model="${escapeHtml(m.publicModelId)}" data-enabled="${m.enabled ? '0' : '1'}">${m.enabled ? '禁用' : '启用'}</button></td>
      </tr>`;
    }).join('');
  }

  function renderEvents(data) {
    const lines = [...(data.recentEvents || []), ...(data.events || [])];
    const unique = [...new Set(lines)];
    const html = !unique.length
      ? '<div class="empty">暂无事件</div>'
      : unique.slice(-120).reverse().map((line) => {
        const m = /^(\[gateway\]|\[api\]|\[admin\]|\[models\]|\[providers\]|\[admin-auth\]|\[[a-z0-9-]+\])/.exec(line);
        const tag = m ? m[1] : '';
        const rest = m ? line.slice(tag.length).trim() : line;
        return `<div class="event-row"><span class="event-time">${escapeHtml(tag)}</span><span>${escapeHtml(rest)}</span></div>`;
      }).join('');
    for (const id of ['event-list', 'overview-events']) {
      const el = $(id);
      if (el) el.innerHTML = html;
    }
  }

  function renderSettings(data) {
    const root = $('settings-info');
    if (!root) return;
    const g = data.gateway || {};
    const sec = data.security || {};
    const rows = [
      ['Gateway 版本', g.version || '—'],
      ['监听地址', `${g.host || '127.0.0.1'}:${g.port || 8788}（仅 loopback）`],
      ['统一 API', g.apiBase || '—'],
      ['管理认证', '单一管理员 Session Cookie（Path=/ · HttpOnly · SameSite=Strict）'],
      ['CSRF', '写操作要求 X-AIGW-CSRF 会话令牌'],
      ['Provider 密钥存储', sec.providerSecretBackend || (navigator.platform.toLowerCase().includes('win') ? 'Windows DPAPI（当前用户）' : 'AES-256-GCM（环境主密钥）')],
      ['本地 Runtime 监听', 'Runtime 自身 loopback HTTP 监听，属于外部内部依赖；Agent 仍只访问 Gateway /v1'],
      ['内核 Worker', 'stdio IPC，无 TCP Listener；gateway-managed 内部 HMAC 认证'],
    ];
    root.innerHTML = `<div class="info-card"><div class="settings-list">${rows.map(([k, v]) => `<div class="settings-row"><span>${escapeHtml(k)}</span><span>${escapeHtml(v)}</span></div>`).join('')}</div></div>`;
  }

  async function workerAction(id, action, btn) {
    workerBusy.add(id);
    renderWorkers(state.workers);
    if (btn) btn.disabled = true;
    try {
      const res = await api(`/api/gateway/workers/${encodeURIComponent(id)}/${action}`, { method: 'POST', body: {} });
      const st = res.worker;
      toast(`${id} ${action} 完成：进程=${st.process}，IPC=${st.ipc}，API=${st.api}`);
    } catch (err) {
      toast(`${id} ${action} 失败：${err.message}`, true);
    } finally {
      workerBusy.delete(id);
      await refreshStatus().catch((err) => toast(`刷新失败：${err.message}`, true));
    }
  }

  async function openLogs(id) {
    currentLogWorker = id;
    $('log-title').textContent = `Worker 日志 · ${id}`;
    $('log-sub').textContent = '只显示最近脱敏日志，最多 500 行';
    $('log-drawer').classList.remove('hidden');
    await refreshLogs();
  }
  async function refreshLogs() {
    if (!currentLogWorker) return;
    try {
      const data = await api(`/api/gateway/workers/${encodeURIComponent(currentLogWorker)}/logs?lines=300`);
      $('log-content').textContent = data.lines.length ? data.lines.join('\n') : '暂无日志';
      $('log-sub').textContent = `进程=${data.status.process} · IPC=${data.status.ipc} · API=${data.status.api}${data.status.lastError ? ` · ${data.status.lastError}` : ''}`;
    } catch (err) {
      $('log-content').textContent = `读取日志失败：${err.message}`;
    }
  }

  // ---- provider / runtime presets & editor ----
  async function loadPresets() {
    const data = await api('/api/gateway/provider-presets');
    state.presets = data.presets || [];
    state.authTypes = data.authTypes || state.authTypes;
    const sel = $('provider-preset');
    if (!sel) return;
    const cloud = state.presets.filter((p) => p.kind === 'cloud-api');
    const local = state.presets.filter((p) => p.kind === 'local-runtime');
    sel.innerHTML = `<optgroup label="官方厂商 API">${cloud.map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.displayName)}</option>`).join('')}</optgroup>`
      + `<optgroup label="本地模型 Runtime">${local.map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.displayName)}</option>`).join('')}</optgroup>`;
    const authSel = $('provider-auth-type');
    if (authSel) authSel.innerHTML = state.authTypes.map((t) => `<option value="${escapeHtml(t)}">${escapeHtml(t)}</option>`).join('');
  }

  function presetById(id) {
    return state.presets.find((p) => p.id === id) || null;
  }

  function renderPresetFields(preset, provider = null) {
    const root = $('provider-dynamic-fields');
    if (!root || !preset) return;
    const fields = [...(preset.fields || [])];
    const hasBase = fields.some((f) => f.name === 'baseUrl');
    if (!hasBase && preset.id !== 'azure-openai') {
      fields.push({
        name: 'baseUrl', label: 'Base URL', type: 'text', required: true,
        default: preset.baseUrl || '', help: preset.id === 'dashscope' ? '随地域自动填充；手动覆盖时不得与地域冲突。' : '默认已按官方文档预填，可按需修改。',
      });
    }
    root.innerHTML = fields.map((f) => {
      const id = `pf-${f.name}`;
      let value = '';
      if (provider) {
        if (f.name === 'baseUrl') value = provider.baseUrl ?? '';
        else value = provider[f.name] ?? '';
      }
      if (value === '' || value === undefined || value === null) value = f.default ?? '';
      const req = f.required ? 'required' : '';
      if (f.type === 'select') {
        const opts = (f.options || []).map((o) => `<option value="${escapeHtml(o.value)}" ${String(o.value) === String(value) ? 'selected' : ''}>${escapeHtml(o.label)}</option>`).join('');
        return `<label class="field"><span>${escapeHtml(f.label)}${f.required ? ' *' : ''}</span><select id="${id}" data-preset-field="${escapeHtml(f.name)}">${opts}</select>${f.help ? `<span class="hint">${escapeHtml(f.help)}</span>` : ''}</label>`;
      }
      return `<label class="field"><span>${escapeHtml(f.label)}${f.required ? ' *' : ''}</span><input id="${id}" data-preset-field="${escapeHtml(f.name)}" type="${escapeHtml(f.type || 'text')}" value="${escapeHtml(value)}" placeholder="${escapeHtml(f.placeholder || '')}" ${req}>${f.help ? `<span class="hint">${escapeHtml(f.help)}</span>` : ''}</label>`;
    }).join('');
    if (preset.id === 'dashscope') {
      const regionSel = root.querySelector('[data-preset-field="region"]');
      regionSel?.addEventListener('change', () => {
        const v = preset.variants?.[regionSel.value];
        const baseInput = root.querySelector('[data-preset-field="baseUrl"]');
        if (v && baseInput) baseInput.value = v.baseUrl;
      });
    }
    const desc = $('provider-preset-description');
    if (desc) desc.textContent = preset.description || '';
  }

  function renderProtocolChecks(preset, provider = null) {
    const root = $('provider-protocols');
    if (!root || !preset) return;
    const all = [...new Set([...(preset.protocols || []), ...(preset.optionalProtocols || [])])];
    const selected = new Set(provider ? (provider.protocols || []) : (preset.protocols || []));
    const optional = new Set(preset.optionalProtocols || []);
    root.innerHTML = all.map((p) => `<label><input type="checkbox" value="${escapeHtml(p)}" ${selected.has(p) ? 'checked' : ''}> ${escapeHtml(p)}${optional.has(p) ? ' <span class="muted">(可选)</span>' : ''}</label>`).join('');
  }

  function applyPresetDefaults(preset, provider = null) {
    if (!preset) return;
    renderPresetFields(preset, provider);
    renderProtocolChecks(preset, provider);
    const authType = $('provider-auth-type');
    const authHeader = $('provider-auth-header');
    if (authType) authType.value = provider?.auth?.type || preset.auth?.type || 'none';
    if (authHeader) authHeader.value = provider?.auth?.headerName || preset.auth?.headerName || '';
    const discMode = $('provider-discovery-mode');
    const discPath = $('provider-discovery-path');
    if (discMode) discMode.value = provider?.modelDiscovery?.mode || preset.modelDiscovery?.mode || 'api';
    if (discPath) discPath.value = provider?.modelDiscovery?.path || preset.modelDiscovery?.path || '';
    if ($('provider-timeout')) $('provider-timeout').value = provider?.timeoutMs || preset.timeoutMs || 120000;
    if ($('provider-manual-models')) $('provider-manual-models').value = (provider?.manualModels || []).map((m) => m.id).join('\n');
    if ($('provider-display-name') && !provider) $('provider-display-name').value = preset.displayName || '';
    if ($('provider-id')) $('provider-id').disabled = Boolean(provider);
  }

  function openEditor({ presetId = null, provider = null, kind = null } = {}) {
    const editor = $('provider-editor');
    if (!editor) return;
    state.editingProvider = provider || null;
    state.editorKind = provider?.kind || kind || 'cloud-api';
    editor.classList.remove('hidden');
    $('editor-title').textContent = provider ? `编辑模型来源 · ${provider.id}` : (state.editorKind === 'local-runtime' ? '新增本地模型 Runtime' : '新增官方厂商 Provider');
    $('provider-form-error').textContent = '';
    const presetSelect = $('provider-preset');
    const defaultPreset = provider?.preset || presetId || (state.editorKind === 'local-runtime' ? 'ollama' : 'openai');
    if (presetSelect) presetSelect.value = defaultPreset;
    const preset = presetById(defaultPreset);
    if ($('provider-id')) { $('provider-id').value = provider?.id || ''; $('provider-id').disabled = Boolean(provider); }
    if ($('provider-display-name')) $('provider-display-name').value = provider?.displayName || preset?.displayName || '';
    if ($('provider-enabled')) $('provider-enabled').value = provider?.enabled === false ? '0' : '1';
    if ($('provider-api-key')) { $('provider-api-key').value = ''; $('provider-api-key').placeholder = provider?.auth?.secretConfigured ? '已配置（留空保持现有密钥）' : '只发送到本机 Gateway，保存后不回显'; }
    if ($('provider-clear-key-wrap')) $('provider-clear-key-wrap').classList.toggle('hidden', !provider?.auth?.secretConfigured);
    if ($('provider-clear-key')) $('provider-clear-key').checked = false;
    applyPresetDefaults(preset, provider);
    editor.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function closeEditor() {
    $('provider-editor')?.classList.add('hidden');
    state.editingProvider = null;
  }

  function readProviderForm() {
    const presetId = $('provider-preset')?.value;
    const preset = presetById(presetId);
    if (!preset) throw new Error('请选择预设');
    const payload = {
      preset: presetId,
      displayName: $('provider-display-name')?.value.trim() || preset.displayName,
      enabled: $('provider-enabled')?.value !== '0',
      auth: {
        type: $('provider-auth-type')?.value || preset.auth?.type || 'none',
        headerName: $('provider-auth-header')?.value.trim() || '',
      },
      protocols: [...document.querySelectorAll('#provider-protocols input[type=checkbox]:checked')].map((x) => x.value),
      modelDiscovery: {
        mode: $('provider-discovery-mode')?.value || 'api',
        path: $('provider-discovery-path')?.value.trim() || '',
      },
      timeoutMs: Number($('provider-timeout')?.value || 120000),
      manualModels: ($('provider-manual-models')?.value || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
        .map((id) => {
          const existing = state.editingProvider?.manualModels?.find((m) => m.id === id);
          return existing ? { id, protocols: existing.protocols, capabilities: existing.capabilities } : { id };
        }),
    };
    const idInput = $('provider-id')?.value.trim();
    if (idInput) payload.id = idInput;
    document.querySelectorAll('#provider-dynamic-fields [data-preset-field]').forEach((el) => {
      const name = el.dataset.presetField;
      payload[name] = el.value;
    });
    const apiKey = $('provider-api-key')?.value;
    if (apiKey) payload.apiKey = apiKey;
    if ($('provider-clear-key')?.checked) payload.clearApiKey = true;
    return payload;
  }

  async function saveProvider(ev) {
    ev.preventDefault();
    const errEl = $('provider-form-error');
    if (errEl) errEl.textContent = '';
    const btn = $('btn-provider-save');
    if (btn) { btn.disabled = true; btn.textContent = '保存中…'; }
    try {
      const payload = readProviderForm();
      const editing = state.editingProvider;
      if (editing) await api(`/api/gateway/providers/${encodeURIComponent(editing.id)}`, { method: 'PUT', body: payload });
      else await api('/api/gateway/providers', { method: 'POST', body: payload });
      if ($('provider-api-key')) $('provider-api-key').value = '';
      toast(editing ? `Provider ${editing.id} 已更新` : `Provider ${payload.id || payload.preset} 已保存`);
      closeEditor();
      await refreshStatus();
      await loadModels().catch(() => {});
    } catch (err) {
      if (errEl) errEl.textContent = err.message;
      toast(`保存失败：${err.message}`, true);
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '保存配置'; }
    }
  }

  async function loadProviders() {
    if (!authenticated) return;
    const data = await api('/api/gateway/providers');
    state.providers = data.providers || [];
    renderProviders(state.providers.filter((p) => p.kind === 'cloud-api'));
    populateProviderFilter();
  }
  async function loadRuntimes() {
    if (!authenticated) return;
    const data = await api('/api/gateway/runtimes');
    state.runtimes = data.runtimes || [];
    renderRuntimes(state.runtimes);
    populateProviderFilter();
  }

  async function providerAction(action, id) {
    const p = state.providers.find((x) => x.id === id);
    if (!p) return;
    if (action === 'edit') { openEditor({ provider: p }); return; }
    if (action === 'delete') {
      if (!confirm(`确定删除 Provider「${p.displayName}」(${id})？其配置与加密存储的 API Key 将一并移除，模型目录中的对应模型也会移除。`)) return;
      providerBusy.add(id); renderProviders(state.providers.filter((x) => x.kind === 'cloud-api'));
      try {
        await api(`/api/gateway/providers/${encodeURIComponent(id)}`, { method: 'DELETE' });
        toast(`Provider ${id} 已删除`);
        await refreshStatus();
        await loadModels().catch(() => {});
      } catch (e) { toast(`删除失败：${e.message}`, true); }
      finally { providerBusy.delete(id); renderProviders(state.providers.filter((x) => x.kind === 'cloud-api')); }
      return;
    }
    if (action === 'add-model') {
      const modelId = prompt('输入手动模型 ID（原始 ID，可包含 /）：');
      if (!modelId || !modelId.trim()) return;
      providerBusy.add(id); renderProviders(state.providers.filter((x) => x.kind === 'cloud-api'));
      try {
        await api(`/api/gateway/providers/${encodeURIComponent(id)}/models`, { method: 'POST', body: { id: modelId.trim() } });
        toast(`已添加模型 ${modelId.trim()}`);
        await refreshStatus();
        await loadModels().catch(() => {});
      } catch (e) { toast(`添加失败：${e.message}`, true); }
      finally { providerBusy.delete(id); renderProviders(state.providers.filter((x) => x.kind === 'cloud-api')); }
      return;
    }
    providerBusy.add(id);
    renderProviders(state.providers.filter((x) => x.kind === 'cloud-api'));
    try {
      if (action === 'test') {
        const r = await api(`/api/gateway/providers/${encodeURIComponent(id)}/test`, { method: 'POST', body: {} });
        toast(r.ok ? `${id} 测试连接成功：${r.latencyMs ?? '—'}ms，模型 ${r.modelCount ?? 0} 个` : `${id} 测试连接失败：${r.error?.message || 'unknown'}`, !r.ok);
      } else if (action === 'refresh') {
        const r = await api(`/api/gateway/providers/${encodeURIComponent(id)}/refresh-models`, { method: 'POST', body: {} });
        toast(`${id} 模型同步完成：${r.modelCount ?? 0} 个`);
      }
    } catch (e) {
      toast(`${action} 失败：${e.message}`, true);
    } finally {
      providerBusy.delete(id);
      await refreshStatus().catch(() => {});
      await loadModels().catch(() => {});
    }
  }

  async function removeManualModel(providerId, modelId) {
    if (!confirm(`移除手动模型 ${modelId}？`)) return;
    try {
      await api(`/api/gateway/providers/${encodeURIComponent(providerId)}/models?model=${encodeURIComponent(modelId)}`, { method: 'DELETE' });
      toast(`已移除 ${modelId}`);
      await refreshStatus();
      await loadModels().catch(() => {});
    } catch (e) { toast(`移除失败：${e.message}`, true); }
  }

  async function runtimeAction(action, id) {
    const r = state.runtimes.find((x) => x.id === id);
    if (!r) return;
    if (action === 'edit') { openEditor({ provider: r }); return; }
    if (action === 'delete') {
      if (!confirm(`确定删除本地 Runtime「${r.displayName}」(${id})？`)) return;
      runtimeBusy.add(id); renderRuntimes(state.runtimes);
      try {
        await api(`/api/gateway/providers/${encodeURIComponent(id)}`, { method: 'DELETE' });
        toast(`Runtime ${id} 已删除`);
        await refreshStatus();
        await loadModels().catch(() => {});
      } catch (e) { toast(`删除失败：${e.message}`, true); }
      finally { runtimeBusy.delete(id); renderRuntimes(state.runtimes); }
      return;
    }
    if (action === 'add-model') {
      const modelId = prompt('输入手动模型 ID（原始 ID，可包含 /）：');
      if (!modelId || !modelId.trim()) return;
      runtimeBusy.add(id); renderRuntimes(state.runtimes);
      try {
        await api(`/api/gateway/providers/${encodeURIComponent(id)}/models`, { method: 'POST', body: { id: modelId.trim() } });
        toast(`已添加模型 ${modelId.trim()}`);
        await refreshStatus();
        await loadModels().catch(() => {});
      } catch (e) { toast(`添加失败：${e.message}`, true); }
      finally { runtimeBusy.delete(id); renderRuntimes(state.runtimes); }
      return;
    }
    runtimeBusy.add(id);
    renderRuntimes(state.runtimes);
    try {
      if (action === 'connect') {
        const res = await api(`/api/gateway/runtimes/${encodeURIComponent(id)}/connect`, { method: 'POST', body: {} });
        toast(res.ok ? `${id} 已连接，模型 ${res.provider?.modelCount ?? 0} 个` : `${id} 连接失败：${res.error?.message || 'unknown'}`, !res.ok);
      } else if (action === 'disconnect') {
        await api(`/api/gateway/runtimes/${encodeURIComponent(id)}/disconnect`, { method: 'POST', body: {} });
        toast(`${id} 已断开（不终止外部 Runtime 进程）`);
      } else if (action === 'test') {
        const res = await api(`/api/gateway/providers/${encodeURIComponent(id)}/test`, { method: 'POST', body: {} });
        toast(res.ok ? `${id} 健康检查成功：${res.latencyMs ?? '—'}ms` : `${id} 健康检查失败：${res.error?.message || 'unknown'}`, !res.ok);
      } else if (action === 'refresh') {
        const res = await api(`/api/gateway/runtimes/${encodeURIComponent(id)}/refresh-models`, { method: 'POST', body: {} });
        toast(`${id} 模型同步完成：${res.modelCount ?? 0} 个`);
      }
    } catch (e) {
      toast(`${action} 失败：${e.message}`, true);
    } finally {
      runtimeBusy.delete(id);
      await refreshStatus().catch(() => {});
      await loadModels().catch(() => {});
    }
  }

  async function runtimeModelAction(action, id) {
    const card = document.querySelector(`.runtime-card[data-runtime-id="${CSS.escape(id)}"]`);
    const input = card?.querySelector('.runtime-model-input');
    const model = input?.value.trim();
    if (!model) { toast('请先输入模型 ID', true); return; }
    runtimeBusy.add(id);
    renderRuntimes(state.runtimes);
    try {
      const res = await api(`/api/gateway/runtimes/${encodeURIComponent(id)}/models/${action}`, { method: 'POST', body: { model } });
      const detail = action === 'info' ? JSON.stringify(res.info).slice(0, 300) : JSON.stringify(res.result ?? {}).slice(0, 300);
      toast(`${id} ${action} ${model} 完成：${detail}`);
    } catch (e) {
      toast(`${action} 失败：${e.message}`, true);
    } finally {
      runtimeBusy.delete(id);
      await refreshStatus().catch(() => {});
    }
  }

  function bindEvents() {
    $('login-form')?.addEventListener('submit', login);
    $('btn-login-open')?.addEventListener('click', () => $('login-panel')?.classList.toggle('hidden'));
    $('btn-logout')?.addEventListener('click', logout);
    $('btn-logout-settings')?.addEventListener('click', logout);
    $('btn-refresh-all')?.addEventListener('click', () => refreshStatus().then(() => toast('状态已刷新')).catch((e) => toast(e.message, true)));
    $('btn-refresh-logs')?.addEventListener('click', () => refreshStatus().then(() => toast('日志已刷新')).catch((e) => toast(e.message, true)));
    $('btn-refresh-models')?.addEventListener('click', async () => {
      const btn = $('btn-refresh-models');
      btn.disabled = true; btn.textContent = '同步中…';
      try {
        const r = await api('/api/gateway/models/refresh', { method: 'POST', body: {} });
        toast(`模型同步完成：共 ${r.summary.total} 个，启用 ${r.summary.enabled} 个`);
        await refreshStatus();
        await loadModels();
      } catch (err) { toast(`模型同步失败：${err.message}`, true); }
      finally { btn.disabled = false; btn.textContent = '同步全部模型'; }
    });
    $('btn-refresh-providers')?.addEventListener('click', () => refreshStatus().then(() => toast('Provider 状态已刷新')).catch((e) => toast(e.message, true)));
    $('btn-refresh-runtimes')?.addEventListener('click', () => refreshStatus().then(() => toast('Runtime 状态已刷新')).catch((e) => toast(e.message, true)));
    $('btn-add-provider')?.addEventListener('click', () => openEditor({ kind: 'cloud-api' }));
    $('btn-add-runtime')?.addEventListener('click', () => openEditor({ kind: 'local-runtime' }));
    $('btn-editor-close')?.addEventListener('click', closeEditor);
    $('btn-provider-reset')?.addEventListener('click', () => openEditor({ presetId: $('provider-preset')?.value, provider: state.editingProvider }));
    $('provider-form')?.addEventListener('submit', saveProvider);
    $('provider-preset')?.addEventListener('change', () => {
      const preset = presetById($('provider-preset').value);
      if (preset) {
        if (!state.editingProvider && $('provider-display-name')) $('provider-display-name').value = preset.displayName || '';
        applyPresetDefaults(preset, null);
      }
    });
    $('provider-auth-type')?.addEventListener('change', () => {
      const type = $('provider-auth-type').value;
      const preset = presetById($('provider-preset')?.value);
      const h = $('provider-auth-header');
      if (!h) return;
      if (type === 'bearer') h.value = 'Authorization';
      else if (type === 'x-api-key') h.value = 'x-api-key';
      else if (type === 'api-key') h.value = 'api-key';
      else if (type === 'none') h.value = '';
      else if (!h.value && preset?.auth?.headerName) h.value = preset.auth.headerName;
    });
    $('main-nav')?.addEventListener('click', (ev) => {
      const btn = ev.target.closest('button[data-tab]');
      if (btn) showTab(btn.dataset.tab);
    });
    $('model-search')?.addEventListener('input', () => loadModels().catch((e) => toast(e.message, true)));
    for (const id of ['model-provider', 'model-type', 'model-protocol', 'model-capability']) {
      $(id)?.addEventListener('change', () => loadModels().catch((e) => toast(e.message, true)));
    }
    $('worker-cards')?.addEventListener('click', (ev) => {
      const btn = ev.target.closest('button[data-action]');
      if (!btn) return;
      const id = btn.dataset.id;
      const action = btn.dataset.action;
      if (action === 'logs') openLogs(id);
      else workerAction(id, action, btn);
    });
    $('provider-cards')?.addEventListener('click', (ev) => {
      const rm = ev.target.closest('button[data-remove-manual]');
      if (rm) { removeManualModel(rm.dataset.providerId, rm.dataset.modelId); return; }
      const btn = ev.target.closest('button[data-provider-action]');
      if (btn) providerAction(btn.dataset.providerAction, btn.dataset.id);
    });
    $('runtime-cards')?.addEventListener('click', (ev) => {
      const rm = ev.target.closest('button[data-remove-manual]');
      if (rm) { removeManualModel(rm.dataset.providerId, rm.dataset.modelId); return; }
      const modelBtn = ev.target.closest('button[data-runtime-model-action]');
      if (modelBtn) { runtimeModelAction(modelBtn.dataset.runtimeModelAction, modelBtn.dataset.id); return; }
      const btn = ev.target.closest('button[data-runtime-action]');
      if (btn) runtimeAction(btn.dataset.runtimeAction, btn.dataset.id);
    });
    $('model-rows')?.addEventListener('click', async (ev) => {
      const btn = ev.target.closest('button[data-toggle-model]');
      if (!btn) return;
      btn.disabled = true;
      try {
        await api('/api/gateway/models/toggle', {
          method: 'POST',
          body: { publicModelId: btn.dataset.toggleModel, enabled: btn.dataset.enabled === '1' },
        });
        toast(`模型 ${btn.dataset.toggleModel} 已${btn.dataset.enabled === '1' ? '启用' : '禁用'}`);
        await loadModels();
      } catch (err) { toast(err.message, true); btn.disabled = false; }
    });
    $('btn-log-close')?.addEventListener('click', () => { $('log-drawer')?.classList.add('hidden'); currentLogWorker = null; });
    $('btn-log-refresh')?.addEventListener('click', refreshLogs);
  }

  bindEvents();
  checkSession().catch((err) => { $('login-error').textContent = err.message; showLogin(); });
})();
