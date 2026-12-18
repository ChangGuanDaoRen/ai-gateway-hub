(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  let authenticated = false;
  let csrfToken = '';
  let currentLog = null;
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
    models: [],
    editingProvider: null,
    editorKind: 'cloud-api',
    detail: null,
    detailKind: null,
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
  function formatTime(t) {
    return t ? String(t).replace('T', ' ').slice(0, 19) : '—';
  }

  async function api(reqPath, opts = {}) {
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
    const res = await fetch(reqPath, { credentials: 'same-origin', ...opts, method, headers, body });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
    if (!res.ok) {
      const msg = data?.error?.message || `HTTP ${res.status}`;
      const err = new Error(msg);
      err.status = res.status;
      err.code = data?.error?.code;
      if (res.status === 401 && reqPath !== '/api/gateway/session' && reqPath !== '/api/gateway/login') {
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
    if (['ok', 'running', 'ready', 'available', 'connected', 'healthy', true].includes(v)) return 'state-ok';
    if (['error', 'failed', 'unavailable', 'disabled', 'stopped', 'disconnected'].includes(v)) return v === 'stopped' || v === 'disabled' || v === 'disconnected' ? 'state-unknown' : 'state-err';
    if (['starting', 'stopping', 'connecting', 'stale', 'degraded', 'empty', 'unknown'].includes(v)) return 'state-warn';
    return 'state-unknown';
  }
  function statusBadge(label, cls = '') {
    return `<span class="badge ${cls}">${escapeHtml(label)}</span>`;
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

  function showTab(tab) {
    state.detail = null;
    state.detailKind = null;
    document.querySelectorAll('.nav-btn[data-tab]').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.dataset.panel === tab));
    if (tab === 'providers') loadProviders().catch((e) => toast(e.message, true));
    if (tab === 'runtimes') loadRuntimes().catch((e) => toast(e.message, true));
    if (tab === 'models') loadModels().catch((e) => toast(e.message, true));
    if (tab === 'kernels') refreshStatus().catch((e) => toast(e.message, true));
  }

  function activateDetailPanel() {
    document.querySelectorAll('.nav-btn[data-tab]').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.dataset.panel === 'detail'));
  }

  async function initAuthenticatedView() {
    try { await loadPresets(); } catch (e) { toast(`加载预设失败：${e.message}`, true); }
    await refreshStatus().catch((e) => toast(e.message, true));
    await loadModels().catch((e) => toast(e.message, true));
    await applyInitialRoute();
  }

  async function applyInitialRoute() {
    const p = location.pathname;
    let m = /^\/kernels\/([a-z0-9-]+)\/?$/.exec(p);
    if (m) { await openDetail('kernel', m[1]); return; }
    m = /^\/runtimes\/([a-z0-9-]+)\/?$/.exec(p);
    if (m) { await openDetail('runtime', m[1]); return; }
    m = /^\/providers\/([a-z0-9-]+)\/?$/.exec(p);
    if (m) {
      const id = m[1];
      const provider = state.providers.find((x) => x.id === id);
      const runtime = state.runtimes.find((x) => x.id === id);
      if (provider || runtime) { await openDetail(runtime ? 'runtime' : 'cloud', id); return; }
      const preset = state.presets.find((x) => x.id === id);
      if (preset) {
        showTab(preset.kind === 'local-runtime' ? 'runtimes' : 'providers');
        openEditor({ presetId: preset.id, kind: preset.kind });
        return;
      }
      showTab('providers');
      toast(`未找到 Provider 实例：${id}`, true);
      return;
    }
    if (p === '/kernels' || p.startsWith('/kernels/')) { showTab('kernels'); return; }
    if (p === '/runtimes' || p.startsWith('/runtimes/')) { showTab('runtimes'); return; }
    if (p === '/providers' || p.startsWith('/providers/')) { showTab('providers'); return; }
    showTab('overview');
  }

  function navigateTo(path) {
    history.pushState({}, '', path);
    applyInitialRoute().catch((e) => toast(e.message, true));
  }

  async function refreshStatus() {
    if (!authenticated) return;
    const data = await api('/api/gateway/status');
    lastStatus = data;
    state.workers = data.workers || [];
    state.providers = (data.providers || []).filter((p) => p.kind === 'cloud-api');
    state.runtimes = data.runtimes || [];
    renderStatus(data);
    renderWorkers(state.workers);
    const active = document.activeElement;
    const typingInCards = Boolean(active && active.closest && (active.closest('#provider-cards') || active.closest('#runtime-cards') || active.closest('#worker-cards') || active.closest('#provider-editor') || active.closest('#detail-content')));
    if (!typingInCards && providerBusy.size === 0) renderProviders(state.providers);
    if (!typingInCards && runtimeBusy.size === 0) renderRuntimes(state.runtimes);
    populateProviderFilter();
    renderEvents(data);
    renderSettings(data);
  }

  function renderStatus(data) {
    const g = data.gateway || {};
    if ($('brand-url')) $('brand-url').textContent = `${g.host || '127.0.0.1'}:${g.port || 18787}`;
    if ($('stat-gateway')) $('stat-gateway').textContent = '运行中';
    if ($('stat-gateway-sub')) $('stat-gateway-sub').textContent = `PID ${g.pid ?? '—'} · ${g.url || '—'}`;
    if ($('stat-api')) $('stat-api').textContent = g.apiBase || '—';
    if ($('stat-api-sub')) $('stat-api-sub').textContent = '统一 Gateway Key · 独立管理员 Session';
    if ($('stat-workers')) $('stat-workers').textContent = `${g.workersRunning ?? 0} / ${g.workersTotal ?? 0}`;
    if ($('stat-workers-sub')) $('stat-workers-sub').textContent = `stdio IPC · 健康 ${g.workersHealthy ?? 0} · 默认按需启动`;
    if ($('stat-models')) $('stat-models').textContent = `${g.modelsAvailable ?? 0}`;
    if ($('stat-models-sub')) $('stat-models-sub').textContent = `已启用 ${g.modelsEnabled ?? 0} · 不可用 ${g.modelsUnavailable ?? 0} · stale ${g.modelsStale ?? 0}`;
    const models = data.models || {};
    const byType = models.byType || {};
    const ps = data.providerSummary || {};
    const errorCount = (data.recentErrors || []).length;
    const cards = [
      ['内核 Worker', `${g.workersRunning ?? 0} / ${g.workersTotal ?? 0} 运行`, `健康 ${g.workersHealthy ?? 0} · 模型 ${byType['kernel-worker'] || 0}`],
      ['官方 API Provider', `${g.cloudProvidersActive ?? 0} / ${g.cloudProvidersTotal ?? 0} 运行`, `健康 ${g.cloudProvidersHealthy ?? 0} · 可用模型 ${models.available ?? 0}`],
      ['本地 Runtime', `${g.runtimesConnected ?? 0} / ${g.runtimesTotal ?? 0} 已连接`, `模型 ${byType['local-runtime'] || 0} · 仅 loopback`],
      ['统一模型目录', `可用 ${g.modelsAvailable ?? 0} / 共 ${g.modelsCount ?? 0}`, `启用 ${g.modelsEnabled ?? 0} · 不可用 ${g.modelsUnavailable ?? 0} · stale ${g.modelsStale ?? 0}`],
      ['生命周期', '按需启动', `Worker autoStart ${state.workers.filter((w) => w.autoStart).length} · Provider/Runtime autoStart ${(ps.autoStart ?? 0)}`],
      ['最近错误', `${errorCount}`, '仅显示脱敏摘要，详情见日志与诊断'],
    ];
    const root = $('overview-cards');
    if (root) root.innerHTML = cards.map(([k, v, sub]) => `<div class="stat-card"><div class="stat-label">${escapeHtml(k)}</div><div class="stat-value">${escapeHtml(v)}</div><div class="stat-sub">${escapeHtml(sub)}</div></div>`).join('');
    if ($('api-base-url')) $('api-base-url').textContent = g.apiBase || `${location.origin}/v1`;
    if ($('api-root-url')) $('api-root-url').textContent = `${location.origin}/`;
  }

  function renderWorkers(workers) {
    const root = $('worker-cards');
    if (!root) return;
    if (!workers.length) { root.innerHTML = '<div class="empty">配置中没有 Worker</div>'; return; }
    root.innerHTML = workers.map((w) => {
      const busy = workerBusy.has(w.id);
      const modelCount = w.modelsAvailable ?? w.routes?.modelCount ?? 0;
      const accountsText = w.accounts?.count === null || w.accounts?.count === undefined ? (w.accounts?.state || 'unknown') : `${w.accounts.state} (${w.accounts.count})`;
      const apiText = w.api === 'ok' ? '正常' : w.api === 'error' ? '异常' : '未知';
      const procText = ({ running: '运行中', stopped: '已停止', starting: '启动中', stopping: '停止中', failed: '失败' }[w.process] || w.process);
      const ipcText = ({ ready: '正常', connecting: '连接中', disconnected: '未连接', error: '错误' }[w.ipc] || w.ipc);
      return `
      <article class="worker-card" data-worker="${escapeHtml(w.id)}">
        <div class="worker-head">
          <div class="worker-title">
            <h3>${escapeHtml(w.displayName)}</h3>
            <span class="version-pill">v${escapeHtml(w.version)}</span>
            <span class="badge ${w.enabled ? '' : 'err'}">${w.enabled ? '已启用' : '已禁用'}</span>
            <span class="badge ${w.healthy ? 'ok' : ''}">${w.healthy ? '健康' : escapeHtml(w.runtimeState || 'unknown')}</span>
            <span class="badge ok">Gateway SSO</span>
            ${w.autoStart ? '<span class="badge">自动启动</span>' : ''}
          </div>
          <div class="inline-actions">
            <a class="btn small" data-detail href="/kernels/${escapeHtml(w.id)}/">详情</a>
            <a class="btn small primary" href="${escapeHtml(w.adminPrefix)}">管理（免二次登录）</a>
          </div>
        </div>
        <div class="state-row">
          <div class="state-cell"><div class="state-key">进程</div><div class="state-val ${stateClass(w.process)}">${escapeHtml(procText)}</div></div>
          <div class="state-cell"><div class="state-key">IPC</div><div class="state-val ${stateClass(w.ipc)}">${escapeHtml(ipcText)}</div></div>
          <div class="state-cell"><div class="state-key">API 健康</div><div class="state-val ${stateClass(w.api)}">${escapeHtml(apiText)}</div></div>
          <div class="state-cell"><div class="state-key">账号</div><div class="state-val ${stateClass(w.accounts?.state)}">${escapeHtml(accountsText)}</div></div>
          <div class="state-cell"><div class="state-key">可用模型</div><div class="state-val ${stateClass(w.healthy ? 'ok' : 'unknown')}">${modelCount}</div></div>
          <div class="state-cell"><div class="state-key">期望状态</div><div class="state-val">${escapeHtml(w.desiredState || '—')}</div></div>
        </div>
        ${w.lastError ? `<div class="worker-error">最近错误：${escapeHtml(w.lastError)}</div>` : ''}
        <div class="worker-meta">
          <span>PID：${w.pid ?? '—'}</span>
          <span>运行时状态：${escapeHtml(w.runtimeState || w.process)}</span>
          <span>模型：${modelCount}</span>
          <span>协议：${escapeHtml((w.protocols || []).join(', ') || '—')}</span>
          <span>托管模式：${w.gatewayManaged ? 'gateway-managed（stdio IPC）' : 'native'}</span>
          <span>健康检查：${formatTime(w.healthCheckedAt)}</span>
        </div>
        <div class="worker-actions">
          <button class="btn small" data-action="start" data-id="${escapeHtml(w.id)}" ${busy || w.process === 'running' || w.process === 'starting' || !w.enabled ? 'disabled' : ''}>启动</button>
          <button class="btn small" data-action="stop" data-id="${escapeHtml(w.id)}" ${busy || w.process === 'stopped' || w.process === 'stopping' || w.process === 'failed' ? 'disabled' : ''}>停止</button>
          <button class="btn small" data-action="restart" data-id="${escapeHtml(w.id)}" ${busy || !w.enabled ? 'disabled' : ''}>重启</button>
          <button class="btn small" data-action="logs" data-id="${escapeHtml(w.id)}">查看日志</button>
          <label class="small"><input type="checkbox" data-worker-auto data-id="${escapeHtml(w.id)}" ${w.autoStart ? 'checked' : ''} ${busy ? 'disabled' : ''}> 自动启动</label>
          <span class="spacer"></span>
          <span class="worker-progress" data-progress="${escapeHtml(w.id)}">${busy ? '操作进行中…' : ''}</span>
        </div>
      </article>`;
    }).join('');
  }

  function renderProviders(providers) {
    const root = $('provider-cards');
    if (!root) return;
    if (!providers.length) {
      root.innerHTML = '<div class="empty">还没有官方 API Provider。点击“新增官方 API”，选择 OpenAI / Anthropic / Gemini / DeepSeek / DashScope / GLM / Kimi / MiniMax / Azure 或自定义 OpenAI-Compatible；同一厂商可创建多个独立实例。</div>';
      return;
    }
    root.innerHTML = providers.map((p) => {
      const busy = providerBusy.has(p.id);
      const secretText = p.auth?.secretConfigured ? '已配置' : '未配置';
      const lastTest = p.lastTest ? `${p.health?.ok ? '成功' : '失败'} · ${formatTime(p.lastTest)}${p.health?.latencyMs ? ` · ${p.health.latencyMs}ms` : ''}` : '尚未测试';
      const running = ['running', 'starting'].includes(p.runtimeState);
      return `
      <article class="provider-card" data-provider-id="${escapeHtml(p.id)}">
        <div class="provider-head">
          <div>
            <div class="provider-title">
              <h3>${escapeHtml(p.displayName)}</h3>
              <span class="version-pill">${escapeHtml(p.preset)}</span>
              <span class="badge">${escapeHtml(p.kind)}</span>
              <span class="badge ${p.healthy ? 'ok' : (p.runtimeState === 'failed' ? 'err' : '')}">${escapeHtml(p.runtimeState)}</span>
              ${p.autoStart ? '<span class="badge">自动启动</span>' : ''}
              ${p.enabled ? '' : '<span class="badge err">已禁用</span>'}
            </div>
            <div class="provider-sub">ID：${escapeHtml(p.id)} · 厂商：${escapeHtml(p.vendor)} · Base URL：${escapeHtml(p.baseUrl)}</div>
          </div>
          <div class="inline-actions">
            <a class="btn small" data-detail href="/providers/${escapeHtml(p.id)}/">详情</a>
            <button class="btn small" data-provider-action="edit" data-id="${escapeHtml(p.id)}">编辑</button>
            <button class="btn small danger" data-provider-action="delete" data-id="${escapeHtml(p.id)}" ${busy ? 'disabled' : ''}>删除</button>
          </div>
        </div>
        <div class="provider-meta">
          <span>期望：<b>${escapeHtml(p.desiredState)}</b></span>
          <span>运行时：<b>${escapeHtml(p.runtimeState)}</b></span>
          <span>模型可用：<b>${p.modelsAvailable ?? 0}</b> / 发现 ${p.modelCount ?? 0}</span>
          <span>API Key：<b>${escapeHtml(secretText)}</b></span>
          <span>认证：<b>${escapeHtml(p.auth?.type || 'none')}${p.auth?.headerName ? ` (${escapeHtml(p.auth.headerName)})` : ''}</b></span>
          <span>协议：${protocolBadges(p.protocols)}</span>
          <span>最近同步：${formatTime(p.lastSync)}</span>
          <span>最近测试：${escapeHtml(lastTest)}</span>
          ${p.docsUrl ? `<a href="${escapeHtml(p.docsUrl)}" target="_blank" rel="noopener">官方文档</a>` : ''}
        </div>
        ${p.lastError ? `<div class="provider-note error">最近错误：${escapeHtml(p.lastError)}</div>` : ''}
        ${manualModelsHtml(p)}
        <div class="provider-actions">
          <button class="btn small" data-provider-action="${p.enabled ? 'disable' : 'enable'}" data-id="${escapeHtml(p.id)}" ${busy ? 'disabled' : ''}>${p.enabled ? '停用' : '启用'}</button>
          <button class="btn small primary" data-provider-action="${running ? 'stop' : 'start'}" data-id="${escapeHtml(p.id)}" ${busy || !p.enabled ? 'disabled' : ''}>${running ? '停止' : '启动'}</button>
          <button class="btn small" data-provider-action="test" data-id="${escapeHtml(p.id)}" ${busy ? 'disabled' : ''}>测试连接</button>
          <button class="btn small" data-provider-action="refresh" data-id="${escapeHtml(p.id)}" ${busy || p.runtimeState === 'stopped' ? 'disabled' : ''}>同步模型</button>
          <button class="btn small" data-provider-action="add-model" data-id="${escapeHtml(p.id)}" ${busy ? 'disabled' : ''}>添加模型</button>
          <label class="small"><input type="checkbox" data-provider-auto data-id="${escapeHtml(p.id)}" ${p.autoStart ? 'checked' : ''} ${busy ? 'disabled' : ''}> 自动启动</label>
          <span class="small muted">连接测试只使用非计费模型列表/健康接口，不自动发起计费推理。</span>
        </div>
      </article>`;
    }).join('');
  }

  function renderRuntimes(runtimes) {
    const root = $('runtime-cards');
    if (!root) return;
    if (!runtimes.length) {
      root.innerHTML = '<div class="empty">还没有本地模型 Runtime。点击“新增本地 Runtime”，选择 Ollama / LM Studio / vLLM / llama.cpp；可连接已有服务，也可配置 Gateway 托管进程。</div>';
      return;
    }
    root.innerHTML = runtimes.map((r) => {
      const busy = runtimeBusy.has(r.id);
      const connected = r.runtimeConnected === true || r.runtimeState === 'connected';
      const caps = r.capabilities || {};
      const mgmt = caps.modelManagement || {};
      const hosting = r.hosting || {};
      const hostingEnabled = Boolean(hosting.enabled || hosting.managed);
      const tools = [];
      if (mgmt.info) tools.push(`<button class="btn small" data-runtime-model-action="info" data-id="${escapeHtml(r.id)}">模型信息</button>`);
      if (mgmt.load) tools.push(`<button class="btn small" data-runtime-model-action="load" data-id="${escapeHtml(r.id)}">加载模型</button>`);
      if (mgmt.unload) tools.push(`<button class="btn small" data-runtime-model-action="unload" data-id="${escapeHtml(r.id)}">卸载模型</button>`);
      const lastTest = r.lastTest ? `${r.health?.ok ? '成功' : '失败'} · ${formatTime(r.lastTest)}${r.health?.latencyMs ? ` · ${r.health.latencyMs}ms` : ''}` : '尚未测试';
      return `
      <article class="runtime-card" data-runtime-id="${escapeHtml(r.id)}">
        <div class="provider-head">
          <div>
            <div class="provider-title">
              <h3>${escapeHtml(r.displayName)}</h3>
              <span class="version-pill">${escapeHtml(r.preset)}</span>
              <span class="badge ${connected ? 'ok' : ''}">${connected ? '已连接' : escapeHtml(r.runtimeState || '未连接')}</span>
              <span class="badge ${r.healthy ? 'ok' : ''}">${r.healthy ? '健康' : '未健康检查'}</span>
              ${r.autoStart ? '<span class="badge">自动连接</span>' : ''}
              ${r.enabled ? '' : '<span class="badge err">已禁用</span>'}
            </div>
            <div class="provider-sub">ID：${escapeHtml(r.id)} · 地址：${escapeHtml(r.baseUrl)}（仅回环）</div>
          </div>
          <div class="inline-actions">
            <a class="btn small" data-detail href="/runtimes/${escapeHtml(r.id)}/">详情</a>
            <button class="btn small" data-runtime-action="edit" data-id="${escapeHtml(r.id)}">编辑</button>
            <button class="btn small danger" data-runtime-action="delete" data-id="${escapeHtml(r.id)}" ${busy ? 'disabled' : ''}>删除</button>
          </div>
        </div>
        <div class="provider-meta">
          <span>期望：<b>${escapeHtml(r.desiredState)}</b></span>
          <span>运行时：<b>${escapeHtml(r.runtimeState)}</b></span>
          <span>模型可用：<b>${r.modelsAvailable ?? 0}</b> / 发现 ${r.modelCount ?? 0}</span>
          <span>协议：${protocolBadges(r.protocols)}</span>
          <span>最近同步：${formatTime(r.lastSync)}</span>
          <span>最近测试：${escapeHtml(lastTest)}</span>
          <span>模型管理：${escapeHtml(Object.entries(mgmt).filter(([, v]) => v).map(([k]) => k).join(', ') || '无')}</span>
          <span>进程托管：<b>${hostingEnabled ? `${escapeHtml(hosting.state || 'stopped')}${hosting.owned ? ` · 自有 PID ${hosting.pid ?? '—'}` : ' · 未运行'}` : '未配置（仅连接已有服务）'}</b></span>
        </div>
        ${r.lastError ? `<div class="provider-note error">最近错误：${escapeHtml(r.lastError)}</div>` : ''}
        ${manualModelsHtml(r)}
        <div class="provider-actions">
          <button class="btn small primary" data-runtime-action="${connected ? 'disconnect' : 'connect'}" data-id="${escapeHtml(r.id)}" ${busy || !r.enabled ? 'disabled' : ''}>${busy ? '处理中…' : (connected ? '断开' : '连接')}</button>
          <button class="btn small" data-runtime-action="test" data-id="${escapeHtml(r.id)}" ${busy ? 'disabled' : ''}>测试连接</button>
          <button class="btn small" data-runtime-action="refresh" data-id="${escapeHtml(r.id)}" ${busy || !connected ? 'disabled' : ''}>同步模型</button>
          <button class="btn small" data-runtime-action="add-model" data-id="${escapeHtml(r.id)}" ${busy ? 'disabled' : ''}>添加模型</button>
          ${hostingEnabled ? `<button class="btn small" data-runtime-action="host-start" data-id="${escapeHtml(r.id)}" ${busy || connected ? 'disabled' : ''}>启动托管进程</button>
          <button class="btn small" data-runtime-action="host-stop" data-id="${escapeHtml(r.id)}" ${busy || !hosting.owned ? 'disabled' : ''}>停止托管进程</button>` : ''}
          <button class="btn small" data-runtime-action="logs" data-id="${escapeHtml(r.id)}">查看日志</button>
          <label class="small"><input type="checkbox" data-runtime-auto data-id="${escapeHtml(r.id)}" ${r.autoStart ? 'checked' : ''} ${busy ? 'disabled' : ''}> 自动连接</label>
        </div>
        ${tools.length ? `<div class="runtime-model-tools">
          <input class="runtime-model-input" data-runtime-input="${escapeHtml(r.id)}" type="text" placeholder="模型 ID（如 llama3:latest）">
          ${tools.join('')}
          <span class="small muted">仅显示该 Runtime 能力声明支持的操作；不提供下载/显存控制。</span>
        </div>` : '<div class="small muted">该 Runtime 未声明模型加载/卸载/详情管理能力，页面不显示对应按钮。</div>'}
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
    const params = new URLSearchParams();
    const q = $('model-search')?.value.trim() || '';
    const provider = $('model-provider')?.value || '';
    const type = $('model-type')?.value || '';
    const protocol = $('model-protocol')?.value || '';
    const status = $('model-status')?.value || '';
    const capRaw = $('model-capability')?.value || '';
    const [capName, capVal] = capRaw ? capRaw.split(':') : ['', ''];
    if (q) params.set('q', q);
    if (provider) params.set('provider', provider);
    if (type) params.set('type', type);
    if (protocol) params.set('protocol', protocol);
    if (status) params.set('status', status);
    if (capName) { params.set('capability', capName); if (capVal) params.set('value', capVal); }
    const data = await api(`/api/gateway/models?${params.toString()}`);
    const summary = data.summary || {};
    state.models = data.models || [];
    if ($('model-summary')) {
      const byType = summary.byType || {};
      $('model-summary').textContent = `共 ${summary.total ?? 0} 个模型（内核 ${byType['kernel-worker'] || 0} · 官方 API ${byType['cloud-api'] || 0} · 本地 Runtime ${byType['local-runtime'] || 0}），可用 ${summary.available ?? 0}，已启用 ${summary.enabled ?? 0}，不可用 ${summary.unavailable ?? 0}，stale ${summary.stale ?? 0}，最近更新：${formatTime(summary.updatedAt)}`;
    }
    const rows = $('model-rows');
    if (!rows) return;
    if (!data.models.length) {
      rows.innerHTML = '<tr><td colspan="10" class="empty">没有匹配的模型；请确认来源已启动/已连接并同步模型，或检查筛选条件。</td></tr>';
      return;
    }
    rows.innerHTML = data.models.map((m) => {
      const statusText = m.enabled === false ? 'disabled' : (m.available && !m.stale ? 'available' : (m.stale ? 'stale' : 'unavailable'));
      return `<tr>
        <td class="mono">${escapeHtml(m.publicModelId)}</td>
        <td>${m.alias ? escapeHtml(m.alias) : '<span class="muted">—</span>'}</td>
        <td>${escapeHtml(m.providerId)}</td>
        <td>${escapeHtml(m.providerType || 'kernel-worker')}<div class="small muted">${escapeHtml(m.vendor || '—')}</div></td>
        <td class="mono">${escapeHtml(m.rawModelId)}</td>
        <td>${protocolBadges(m.protocols)}</td>
        <td><div class="cap-list">${capabilityBadges(m.capabilities)}</div></td>
        <td><span class="${stateClass(statusText)}">${escapeHtml(statusText)}</span><div class="small muted">${formatTime(m.lastSeen)}</div></td>
        <td>${escapeHtml(m.metadataSource || 'unknown')}</td>
        <td><div class="inline-actions">
          <button class="btn small" data-toggle-model="${escapeHtml(m.publicModelId)}" data-enabled="${m.enabled ? '0' : '1'}">${m.enabled ? '禁用' : '启用'}</button>
          <button class="btn small" data-alias-model="${escapeHtml(m.publicModelId)}">别名</button>
        </div></td>
      </tr>`;
    }).join('');
  }

  function renderEvents(data) {
    const lines = [...(data.recentEvents || []), ...(data.events || [])];
    const unique = [...new Set(lines)];
    const html = !unique.length
      ? '<div class="empty">暂无事件</div>'
      : unique.slice(-140).reverse().map((line) => {
        const m = /^(?:\d{4}-\d\d-\d\dT[^\s]+\s+)?(\[[^\]]+\])/.exec(line);
        const tag = m ? m[1] : '';
        const rest = m ? line.slice(m[0].length).trim() : line;
        return `<div class="event-row"><span class="event-time">${escapeHtml(tag)}</span><span>${escapeHtml(rest)}</span></div>`;
      }).join('');
    for (const id of ['event-list', 'overview-events']) {
      const el = $(id);
      if (el) el.innerHTML = html;
    }
    const errLines = data.recentErrors || [];
    const errHtml = errLines.length
      ? [...errLines].reverse().map((line) => `<div class="event-row"><span class="event-time">error</span><span>${escapeHtml(line)}</span></div>`).join('')
      : '<div class="empty">暂无错误</div>';
    for (const id of ['recent-errors', 'overview-errors']) {
      const el = $(id);
      if (el) el.innerHTML = errHtml;
    }
  }

  function renderSettings(data) {
    const root = $('settings-info');
    if (!root) return;
    const g = data.gateway || {};
    const sec = data.security || {};
    const rows = [
      ['Gateway 版本', g.version || '—'],
      ['监听地址', `${g.host || '127.0.0.1'}:${g.port || 18787}（仅 loopback）`],
      ['统一 API', g.apiBase || '—'],
      ['默认启动策略', 'Gateway 启动时默认只启动自身；Worker / 官方 API / 本地 Runtime 各自 autoStart 持久化策略生效，默认关闭'],
      ['管理认证', '单一管理员 Session Cookie（Path=/ · HttpOnly · SameSite=Strict）'],
      ['CSRF', '写操作要求 X-AIGW-CSRF 会话令牌'],
      ['Provider 密钥存储', sec.providerSecretBackend || '加密密钥库'],
      ['本地 Runtime 监听', 'Runtime 自身 loopback HTTP 监听，属于内部依赖；托管进程仅停止 Gateway 自己创建并验证身份的进程'],
      ['内核 Worker', 'stdio IPC，无 TCP Listener；gateway-managed 内部 HMAC 认证'],
      ['Agent 接入', '一个 Gateway 地址、一个 Gateway API Key；/v1/models 只返回当前可用且启用的模型'],
    ];
    root.innerHTML = `<div class="info-card"><div class="settings-list">${rows.map(([k, v]) => `<div class="settings-row"><span>${escapeHtml(k)}</span><span>${escapeHtml(v)}</span></div>`).join('')}</div></div>`;
  }

  async function openDetail(kind, id) {
    state.detailKind = kind;
    state.detail = { id };
    activateDetailPanel();
    const root = $('detail-content');
    if (!root) return;
    root.innerHTML = '<div class="empty">加载详情中…</div>';
    try {
      if (kind === 'kernel') {
        const data = await api(`/api/gateway/workers/${encodeURIComponent(id)}`);
        state.detail = data;
        renderKernelDetail(data);
      } else if (kind === 'cloud') {
        const [data, logs, models] = await Promise.all([
          api(`/api/gateway/providers/${encodeURIComponent(id)}`),
          api(`/api/gateway/providers/${encodeURIComponent(id)}/logs?lines=100`).catch(() => ({ lines: [] })),
          api(`/api/gateway/models?provider=${encodeURIComponent(id)}`),
        ]);
        state.detail = { provider: data.provider, logs: logs.lines || [], models: models.models || [] };
        renderCloudDetail(state.detail);
      } else {
        const [data, logs, models] = await Promise.all([
          api(`/api/gateway/runtimes/${encodeURIComponent(id)}`),
          api(`/api/gateway/runtimes/${encodeURIComponent(id)}/logs?lines=100`).catch(() => ({ lines: [] })),
          api(`/api/gateway/models?provider=${encodeURIComponent(id)}`),
        ]);
        state.detail = { runtime: data.runtime, logs: logs.lines || [], models: models.models || [] };
        renderRuntimeDetail(state.detail);
      }
    } catch (err) {
      root.innerHTML = `<div class="section-head"><div><h2>未找到管理单元</h2><p class="muted">${escapeHtml(err.message)}</p></div><button class="btn" data-detail-back>返回总览</button></div>`;
      toast(`加载详情失败：${err.message}`, true);
    }
  }

  function modelRowsCompact(models) {
    if (!models || !models.length) return '<div class="empty">暂无模型缓存；启动/连接该来源并同步模型后显示。</div>';
    return `<div class="table-wrap"><table class="data-table"><thead><tr><th>公开模型 ID</th><th>别名</th><th>原始 ID</th><th>状态</th><th>最近同步</th></tr></thead><tbody>${
      models.map((m) => `<tr><td class="mono">${escapeHtml(m.publicModelId)}</td><td>${escapeHtml(m.alias || '—')}</td><td class="mono">${escapeHtml(m.rawModelId)}</td><td class="${stateClass(m.enabled === false ? 'disabled' : (m.available ? 'available' : 'stale'))}">${escapeHtml(m.enabled === false ? 'disabled' : (m.available ? 'available' : (m.stale ? 'stale' : 'unavailable')))}</td><td>${formatTime(m.lastSeen)}</td></tr>`).join('')
    }</tbody></table></div>`;
  }

  function renderKernelDetail(data) {
    const w = data.worker;
    const busy = workerBusy.has(w.id);
    const root = $('detail-content');
    root.innerHTML = `
      <div class="section-head"><div><h2>内核详情 · ${escapeHtml(w.displayName)}</h2><p class="muted">ID：${escapeHtml(w.id)} · stdio IPC Worker（无 TCP Listener）</p></div><div class="inline-actions"><button class="btn" data-detail-back>返回</button><a class="btn primary" href="${escapeHtml(w.adminPrefix)}">打开原管理面板</a></div></div>
      <div class="summary-grid">
        <div class="stat-card"><div class="stat-label">进程 / IPC</div><div class="stat-value">${escapeHtml(w.process)} / ${escapeHtml(w.ipc)}</div><div class="stat-sub">desired=${escapeHtml(w.desiredState)} · runtime=${escapeHtml(w.runtimeState)}</div></div>
        <div class="stat-card"><div class="stat-label">健康 / 账号</div><div class="stat-value">${w.healthy ? '健康' : '异常'}</div><div class="stat-sub">API ${escapeHtml(w.api)} · 账号 ${escapeHtml(w.accounts?.state || 'unknown')} ${w.accounts?.count ?? ''}</div></div>
        <div class="stat-card"><div class="stat-label">模型</div><div class="stat-value">${w.modelsAvailable ?? w.routes?.modelCount ?? 0}</div><div class="stat-sub">最近同步 ${formatTime(w.routes?.lastSync)}</div></div>
        <div class="stat-card"><div class="stat-label">自动启动</div><div class="stat-value">${w.autoStart ? '是' : '否'}</div><div class="stat-sub">策略持久化到 worker-state.json</div></div>
      </div>
      ${w.lastError ? `<div class="worker-error">最近错误：${escapeHtml(w.lastError)}</div>` : ''}
      <div class="worker-actions">
        <button class="btn small" data-action="start" data-id="${escapeHtml(w.id)}" ${busy || !w.enabled || w.process === 'running' ? 'disabled' : ''}>启动</button>
        <button class="btn small" data-action="stop" data-id="${escapeHtml(w.id)}" ${busy || w.process === 'stopped' || w.process === 'failed' ? 'disabled' : ''}>停止</button>
        <button class="btn small" data-action="restart" data-id="${escapeHtml(w.id)}" ${busy || !w.enabled ? 'disabled' : ''}>重启</button>
        <button class="btn small" data-action="refresh-models" data-id="${escapeHtml(w.id)}" ${busy || w.process !== 'running' ? 'disabled' : ''}>同步模型</button>
        <button class="btn small" data-action="logs" data-id="${escapeHtml(w.id)}">查看日志</button>
        <label class="small"><input type="checkbox" data-worker-auto data-id="${escapeHtml(w.id)}" ${w.autoStart ? 'checked' : ''}> 自动启动</label>
      </div>
      <h3>模型</h3>${modelRowsCompact(data.models || [])}
      <h3>诊断信息</h3><pre class="log-content">版本：${escapeHtml(w.version)} · PID：${w.pid ?? '—'}
管理入口：${escapeHtml(w.adminPrefix)}（继续使用 Gateway SSO）
数据目录：${escapeHtml(w.dataDir || '—')}
Worker Key：${w.workerApiKeyConfigured ? '已配置' : '未配置'}
协议：${escapeHtml((w.protocols || []).join(', '))}
最近日志：
${escapeHtml((data.logs || []).join('\n') || '暂无日志')}</pre>`;
  }

  function renderCloudDetail({ provider: p, logs, models }) {
    const busy = providerBusy.has(p.id);
    const running = ['running', 'starting'].includes(p.runtimeState);
    const root = $('detail-content');
    root.innerHTML = `
      <div class="section-head"><div><h2>官方 API Provider 详情 · ${escapeHtml(p.displayName)}</h2><p class="muted">ID：${escapeHtml(p.id)} · 预设 ${escapeHtml(p.preset)} · ${escapeHtml(p.kind)}（Node 主进程内逻辑生命周期，不创建独立 OS 进程）</p></div><div class="inline-actions"><button class="btn" data-detail-back>返回</button><button class="btn small" data-provider-action="edit" data-id="${escapeHtml(p.id)}">编辑</button><button class="btn small danger" data-provider-action="delete" data-id="${escapeHtml(p.id)}">删除</button></div></div>
      <div class="summary-grid">
        <div class="stat-card"><div class="stat-label">逻辑生命周期</div><div class="stat-value">${escapeHtml(p.runtimeState)}</div><div class="stat-sub">enabled=${p.enabled ? '是' : '否'} · desired=${escapeHtml(p.desiredState)} · autoStart=${p.autoStart ? '是' : '否'}</div></div>
        <div class="stat-card"><div class="stat-label">健康</div><div class="stat-value">${p.healthy ? '健康' : '未健康'}</div><div class="stat-sub">最近测试 ${formatTime(p.lastTest)} · ${escapeHtml(p.health?.latencyMs ? `${p.health.latencyMs}ms` : '—')}</div></div>
        <div class="stat-card"><div class="stat-label">模型</div><div class="stat-value">${p.modelsAvailable ?? 0} / ${p.modelCount ?? 0}</div><div class="stat-sub">最近同步 ${formatTime(p.lastSync)}</div></div>
        <div class="stat-card"><div class="stat-label">密钥 / 认证</div><div class="stat-value">${p.auth?.secretConfigured ? '已配置' : '未配置'}</div><div class="stat-sub">${escapeHtml(p.auth?.type || 'none')} ${escapeHtml(p.auth?.headerName || '')} · Base URL ${escapeHtml(p.baseUrl)}</div></div>
      </div>
      ${p.lastError ? `<div class="provider-note error">最近错误：${escapeHtml(p.lastError)}</div>` : ''}
      <div class="provider-actions">
        <button class="btn small" data-provider-action="${p.enabled ? 'disable' : 'enable'}" data-id="${escapeHtml(p.id)}" ${busy ? 'disabled' : ''}>${p.enabled ? '停用' : '启用'}</button>
        <button class="btn small primary" data-provider-action="${running ? 'stop' : 'start'}" data-id="${escapeHtml(p.id)}" ${busy || !p.enabled ? 'disabled' : ''}>${running ? '停止（逻辑）' : '启动（逻辑）'}</button>
        <button class="btn small" data-provider-action="test" data-id="${escapeHtml(p.id)}" ${busy ? 'disabled' : ''}>测试连接</button>
        <button class="btn small" data-provider-action="refresh" data-id="${escapeHtml(p.id)}" ${busy || p.runtimeState === 'stopped' ? 'disabled' : ''}>同步模型</button>
        <button class="btn small" data-provider-action="add-model" data-id="${escapeHtml(p.id)}" ${busy ? 'disabled' : ''}>添加手动模型</button>
        <label class="small"><input type="checkbox" data-provider-auto data-id="${escapeHtml(p.id)}" ${p.autoStart ? 'checked' : ''}> 自动启动</label>
      </div>
      <h3>模型</h3>${modelRowsCompact(models || [])}
      <h3>诊断信息</h3><pre class="log-content">预设：${escapeHtml(p.preset)} · 厂商：${escapeHtml(p.vendor)}
协议：${escapeHtml((p.protocols || []).join(', '))}
模型发现：${escapeHtml(p.modelDiscovery?.mode || '—')} ${escapeHtml(p.modelDiscovery?.path || '')}
最近同步：${formatTime(p.lastSync)}
最近错误：${escapeHtml(p.lastError || '—')}
最近日志：
${escapeHtml((logs || []).join('\n') || '暂无日志')}</pre>`;
  }

  function renderRuntimeDetail({ runtime: r, logs, models }) {
    const busy = runtimeBusy.has(r.id);
    const connected = r.runtimeConnected === true || r.runtimeState === 'connected';
    const hosting = r.hosting || {};
    const root = $('detail-content');
    root.innerHTML = `
      <div class="section-head"><div><h2>本地 Runtime 详情 · ${escapeHtml(r.displayName)}</h2><p class="muted">ID：${escapeHtml(r.id)} · ${escapeHtml(r.preset)} · Base URL ${escapeHtml(r.baseUrl)}（仅 loopback）</p></div><div class="inline-actions"><button class="btn" data-detail-back>返回</button><button class="btn small" data-runtime-action="edit" data-id="${escapeHtml(r.id)}">编辑</button><button class="btn small danger" data-runtime-action="delete" data-id="${escapeHtml(r.id)}">删除</button></div></div>
      <div class="summary-grid">
        <div class="stat-card"><div class="stat-label">连接状态</div><div class="stat-value">${escapeHtml(r.runtimeState)}</div><div class="stat-sub">desired=${escapeHtml(r.desiredState)} · autoStart=${r.autoStart ? '是' : '否'} · enabled=${r.enabled ? '是' : '否'}</div></div>
        <div class="stat-card"><div class="stat-label">健康</div><div class="stat-value">${r.healthy ? '健康' : '未健康'}</div><div class="stat-sub">最近测试 ${formatTime(r.lastTest)}</div></div>
        <div class="stat-card"><div class="stat-label">模型</div><div class="stat-value">${r.modelsAvailable ?? 0} / ${r.modelCount ?? 0}</div><div class="stat-sub">最近同步 ${formatTime(r.lastSync)}</div></div>
        <div class="stat-card"><div class="stat-label">进程托管</div><div class="stat-value">${hosting.enabled ? escapeHtml(hosting.state || 'stopped') : '未配置'}</div><div class="stat-sub">${hosting.owned ? `自有进程 PID ${hosting.pid ?? '—'}` : '仅连接外部/已有服务'} · exit=${escapeHtml(hosting.exitReason || '—')}</div></div>
      </div>
      ${r.lastError ? `<div class="provider-note error">最近错误：${escapeHtml(r.lastError)}</div>` : ''}
      <div class="provider-actions">
        <button class="btn small primary" data-runtime-action="${connected ? 'disconnect' : 'connect'}" data-id="${escapeHtml(r.id)}" ${busy || !r.enabled ? 'disabled' : ''}>${connected ? '断开' : '连接'}</button>
        <button class="btn small" data-runtime-action="test" data-id="${escapeHtml(r.id)}" ${busy ? 'disabled' : ''}>测试连接</button>
        <button class="btn small" data-runtime-action="refresh" data-id="${escapeHtml(r.id)}" ${busy || !connected ? 'disabled' : ''}>同步模型</button>
        <button class="btn small" data-runtime-action="add-model" data-id="${escapeHtml(r.id)}" ${busy ? 'disabled' : ''}>添加手动模型</button>
        ${hosting.enabled ? `<button class="btn small" data-runtime-action="host-start" data-id="${escapeHtml(r.id)}" ${busy || connected ? 'disabled' : ''}>启动托管进程</button><button class="btn small" data-runtime-action="host-stop" data-id="${escapeHtml(r.id)}" ${busy || !hosting.owned ? 'disabled' : ''}>停止托管进程（仅自有）</button>` : ''}
        <button class="btn small" data-runtime-action="logs" data-id="${escapeHtml(r.id)}">查看日志</button>
        <label class="small"><input type="checkbox" data-runtime-auto data-id="${escapeHtml(r.id)}" ${r.autoStart ? 'checked' : ''}> 自动连接</label>
      </div>
      ${hosting.enabled ? `<h3>托管配置（不含密钥值）</h3><pre class="log-content">可执行文件：${escapeHtml(hosting.command || '—')}
参数：${escapeHtml((hosting.args || []).join(' ') || '—')}
工作目录：${escapeHtml(hosting.cwd || '.')}
环境变量引用名：${escapeHtml((hosting.envRefNames || []).join(', ') || '—')}
退出码：${hosting.exitCode ?? '—'} · 退出原因：${escapeHtml(hosting.exitReason || '—')}</pre>` : ''}
      <h3>模型</h3>${modelRowsCompact(models || [])}
      <h3>诊断信息</h3><pre class="log-content">协议：${escapeHtml((r.protocols || []).join(', '))}
模型管理能力：${escapeHtml(JSON.stringify(r.capabilities?.modelManagement || {}))}
最近同步：${formatTime(r.lastSync)}
最近错误：${escapeHtml(r.lastError || '—')}
最近日志：
${escapeHtml((logs || []).join('\n') || '暂无日志')}</pre>`;
  }

  async function workerAction(id, action, btn) {
    if (action === 'logs') { await openLogs('worker', id); return; }
    workerBusy.add(id);
    renderWorkers(state.workers);
    if (btn) btn.disabled = true;
    try {
      const res = await api(`/api/gateway/workers/${encodeURIComponent(id)}/${action}`, { method: 'POST', body: {} });
      const st = res.worker || res.result || {};
      toast(`${id} ${action} 完成${st.process ? `：进程=${st.process}，IPC=${st.ipc}，API=${st.api}` : ''}`);
      if (action === 'stop' || action === 'refresh-models') await loadModels().catch(() => {});
    } catch (err) {
      toast(`${id} ${action} 失败：${err.message}`, true);
    } finally {
      workerBusy.delete(id);
      await refreshStatus().catch((err) => toast(`刷新失败：${err.message}`, true));
      if (state.detailKind === 'kernel' && state.detail?.worker?.id === id) await openDetail('kernel', id);
    }
  }

  async function setWorkerAutoStart(id, value) {
    try {
      await api(`/api/gateway/workers/${encodeURIComponent(id)}/auto-start`, { method: 'POST', body: { autoStart: value } });
      toast(`${id} 自动启动已${value ? '开启' : '关闭'}`);
    } catch (err) { toast(`设置失败：${err.message}`, true); }
    await refreshStatus().catch(() => {});
  }

  async function openLogs(kind, id) {
    currentLog = { kind, id };
    $('log-title').textContent = `${kind === 'worker' ? 'Worker' : 'Runtime'} 日志 · ${id}`;
    $('log-sub').textContent = '只显示最近脱敏日志，最多 500 行';
    $('log-drawer').classList.remove('hidden');
    await refreshLogs();
  }
  async function refreshLogs() {
    if (!currentLog) return;
    try {
      const { kind, id } = currentLog;
      const data = kind === 'worker'
        ? await api(`/api/gateway/workers/${encodeURIComponent(id)}/logs?lines=300`)
        : await api(`/api/gateway/runtimes/${encodeURIComponent(id)}/logs?lines=300`);
      $('log-content').textContent = (data.lines || []).length ? data.lines.join('\n') : '暂无日志';
      if (kind === 'worker' && data.status) {
        $('log-sub').textContent = `进程=${data.status.process} · IPC=${data.status.ipc} · API=${data.status.api}${data.status.lastError ? ` · ${data.status.lastError}` : ''}`;
      } else if (data.hosting) {
        $('log-sub').textContent = `托管状态=${data.hosting.state} · PID=${data.hosting.pid ?? '—'} · owned=${data.hosting.owned}`;
      }
    } catch (err) {
      $('log-content').textContent = `读取日志失败：${err.message}`;
    }
  }

  async function loadPresets() {
    const data = await api('/api/gateway/provider-presets');
    state.presets = data.presets || [];
    state.authTypes = data.authTypes || state.authTypes;
    const sel = $('provider-preset');
    if (!sel) return;
    const cloud = state.presets.filter((p) => p.kind === 'cloud-api');
    const local = state.presets.filter((p) => p.kind === 'local-runtime');
    sel.innerHTML = `<optgroup label="官方 API">${cloud.map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.displayName)}</option>`).join('')}</optgroup>`
      + `<optgroup label="本地模型 Runtime">${local.map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.displayName)}</option>`).join('')}</optgroup>`;
    const authSel = $('provider-auth-type');
    if (authSel) authSel.innerHTML = state.authTypes.map((t) => `<option value="${escapeHtml(t)}">${escapeHtml(t)}</option>`).join('');
  }

  function presetById(id) { return state.presets.find((p) => p.id === id) || null; }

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
      if (provider) value = f.name === 'baseUrl' ? (provider.baseUrl ?? '') : (provider[f.name] ?? '');
      if (value === '' || value === undefined || value === null) value = f.default ?? '';
      if (f.type === 'select') {
        const opts = (f.options || []).map((o) => `<option value="${escapeHtml(o.value)}" ${String(o.value) === String(value) ? 'selected' : ''}>${escapeHtml(o.label)}</option>`).join('');
        return `<label class="field"><span>${escapeHtml(f.label)}${f.required ? ' *' : ''}</span><select id="${id}" data-preset-field="${escapeHtml(f.name)}">${opts}</select>${f.help ? `<span class="hint">${escapeHtml(f.help)}</span>` : ''}</label>`;
      }
      return `<label class="field"><span>${escapeHtml(f.label)}${f.required ? ' *' : ''}</span><input id="${id}" data-preset-field="${escapeHtml(f.name)}" type="${escapeHtml(f.type || 'text')}" value="${escapeHtml(value)}" placeholder="${escapeHtml(f.placeholder || '')}" ${f.required ? 'required' : ''}>${f.help ? `<span class="hint">${escapeHtml(f.help)}</span>` : ''}</label>`;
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

  function renderHostingFields(preset, provider = null) {
    const wrap = $('provider-hosting-fields');
    if (!wrap) return;
    const isLocal = String(preset?.kind || state.editorKind) === 'local-runtime';
    wrap.classList.toggle('hidden', !isLocal);
    if (!isLocal) return;
    const h = provider?.hosting || {};
    if ($('provider-hosting-enabled')) $('provider-hosting-enabled').checked = Boolean(h.enabled);
    if ($('provider-hosting-command')) $('provider-hosting-command').value = h.command || '';
    if ($('provider-hosting-args')) $('provider-hosting-args').value = (h.args || []).join('\n');
    if ($('provider-hosting-cwd')) $('provider-hosting-cwd').value = h.cwd || '.';
    if ($('provider-hosting-env')) {
      const env = h.env && typeof h.env === 'object' ? h.env : {};
      $('provider-hosting-env').value = Object.entries(env).map(([k, v]) => `${k}=${v}`).join('\n');
    }
    if ($('provider-hosting-env-refs')) {
      const refs = h.envRefs && typeof h.envRefs === 'object' ? h.envRefs : {};
      $('provider-hosting-env-refs').value = Object.entries(refs).map(([k, v]) => `${k}=${v}`).join('\n');
    }
  }

  function applyPresetDefaults(preset, provider = null) {
    if (!preset) return;
    renderPresetFields(preset, provider);
    renderProtocolChecks(preset, provider);
    renderHostingFields(preset, provider);
    if ($('provider-auth-type')) $('provider-auth-type').value = provider?.auth?.type || preset.auth?.type || 'none';
    if ($('provider-auth-header')) $('provider-auth-header').value = provider?.auth?.headerName || preset.auth?.headerName || '';
    if ($('provider-discovery-mode')) $('provider-discovery-mode').value = provider?.modelDiscovery?.mode || preset.modelDiscovery?.mode || 'api';
    if ($('provider-discovery-path')) $('provider-discovery-path').value = provider?.modelDiscovery?.path || preset.modelDiscovery?.path || '';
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
    $('editor-title').textContent = provider ? `编辑模型来源 · ${provider.id}` : (state.editorKind === 'local-runtime' ? '新增本地 Runtime' : '新增官方 API Provider');
    $('provider-form-error').textContent = '';
    const presetSelect = $('provider-preset');
    const defaultPreset = provider?.preset || presetId || (state.editorKind === 'local-runtime' ? 'ollama' : 'openai');
    if (presetSelect) presetSelect.value = defaultPreset;
    const preset = presetById(defaultPreset);
    if ($('provider-id')) { $('provider-id').value = provider?.id || ''; $('provider-id').disabled = Boolean(provider); }
    if ($('provider-display-name')) $('provider-display-name').value = provider?.displayName || preset?.displayName || '';
    if ($('provider-enabled')) $('provider-enabled').value = provider?.enabled === false ? '0' : '1';
    if ($('provider-auto-start')) $('provider-auto-start').value = provider?.autoStart ? '1' : '0';
    if ($('provider-api-key')) {
      $('provider-api-key').value = '';
      $('provider-api-key').placeholder = provider?.auth?.secretConfigured ? '已配置（留空保持现有密钥）' : '只发送到本机 Gateway，保存后不回显';
    }
    if ($('provider-clear-key-wrap')) $('provider-clear-key-wrap').classList.toggle('hidden', !provider?.auth?.secretConfigured);
    if ($('provider-clear-key')) $('provider-clear-key').checked = false;
    applyPresetDefaults(preset, provider);
    editor.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function closeEditor() {
    $('provider-editor')?.classList.add('hidden');
    state.editingProvider = null;
  }

  function parseHostingEnv(text, example) {
    const out = {};
    for (const raw of String(text || '').split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      const idx = line.indexOf('=');
      if (idx <= 0) throw new Error(`环境变量格式应为 NAME=value（${example}）：${line}`);
      const name = line.slice(0, idx).trim();
      out[name] = line.slice(idx + 1).trim();
    }
    return out;
  }

  function readProviderForm() {
    const presetId = $('provider-preset')?.value;
    const preset = presetById(presetId);
    if (!preset) throw new Error('请选择预设');
    const payload = {
      preset: presetId,
      displayName: $('provider-display-name')?.value.trim() || preset.displayName,
      enabled: $('provider-enabled')?.value !== '0',
      autoStart: $('provider-auto-start')?.value === '1',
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
    if (preset.kind === 'local-runtime') {
      const existingH = state.editingProvider?.hosting || {};
      payload.hosting = {
        enabled: Boolean($('provider-hosting-enabled')?.checked),
        command: $('provider-hosting-command')?.value.trim() || '',
        args: ($('provider-hosting-args')?.value || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
        cwd: $('provider-hosting-cwd')?.value.trim() || '.',
        env: parseHostingEnv($('provider-hosting-env')?.value || '', '非敏感 value'),
        envRefs: parseHostingEnv($('provider-hosting-env-refs')?.value || '', 'vault:...'),
        readyTimeoutMs: existingH.readyTimeoutMs || 30000,
        stopTimeoutMs: existingH.stopTimeoutMs || 5000,
      };
    }
    const idInput = $('provider-id')?.value.trim();
    if (idInput) payload.id = idInput;
    document.querySelectorAll('#provider-dynamic-fields [data-preset-field]').forEach((el) => {
      payload[el.dataset.presetField] = el.value;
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
      toast(editing ? `实例 ${editing.id} 已更新` : `实例 ${payload.id || payload.preset} 已保存`);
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
    state.providers = (data.providers || []).filter((p) => p.kind === 'cloud-api');
    renderProviders(state.providers);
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
      providerBusy.add(id); renderProviders(state.providers);
      try {
        await api(`/api/gateway/providers/${encodeURIComponent(id)}`, { method: 'DELETE' });
        toast(`Provider ${id} 已删除`);
        await refreshStatus();
        await loadModels().catch(() => {});
        if (state.detailKind === 'cloud') navigateTo('/providers');
      } catch (e) { toast(`删除失败：${e.message}`, true); }
      finally { providerBusy.delete(id); renderProviders(state.providers); }
      return;
    }
    if (action === 'add-model') {
      const modelId = prompt('输入手动模型 ID（原始 ID，可包含 /）：');
      if (!modelId || !modelId.trim()) return;
      providerBusy.add(id);
      try {
        await api(`/api/gateway/providers/${encodeURIComponent(id)}/models`, { method: 'POST', body: { id: modelId.trim() } });
        toast(`已添加模型 ${modelId.trim()}`);
        await refreshStatus();
        await loadModels().catch(() => {});
      } catch (e) { toast(`添加失败：${e.message}`, true); }
      finally { providerBusy.delete(id); }
      return;
    }
    providerBusy.add(id);
    try {
      if (action === 'test') {
        const r = await api(`/api/gateway/providers/${encodeURIComponent(id)}/test`, { method: 'POST', body: {} });
        toast(r.ok ? `${id} 测试连接成功：${r.latencyMs ?? '—'}ms，模型 ${r.modelCount ?? 0} 个` : `${id} 测试连接失败：${r.error?.message || 'unknown'}`, !r.ok);
      } else if (action === 'refresh') {
        const r = await api(`/api/gateway/providers/${encodeURIComponent(id)}/refresh-models`, { method: 'POST', body: {} });
        toast(`${id} 模型同步完成：${r.modelCount ?? 0} 个`);
      } else if (action === 'start' || action === 'stop') {
        const r = await api(`/api/gateway/providers/${encodeURIComponent(id)}/${action}`, { method: 'POST', body: {} });
        if (action === 'start' && r.ok === false) toast(`${id} 启动失败：${r.error?.message || 'unknown'}`, true);
        else toast(`${id} 已${action === 'start' ? '启动' : '停止'}（${r.provider?.runtimeState || ''}）`, r.ok === false);
      } else if (action === 'enable' || action === 'disable') {
        const r = await api(`/api/gateway/providers/${encodeURIComponent(id)}/${action}`, { method: 'POST', body: {} });
        toast(`${id} 已${action === 'enable' ? '启用' : '停用'}（${r.provider?.runtimeState || ''}）`);
      }
    } catch (e) {
      toast(`${action} 失败：${e.message}`, true);
    } finally {
      providerBusy.delete(id);
      await refreshStatus().catch(() => {});
      await loadModels().catch(() => {});
      if (state.detailKind === 'cloud' && state.detail?.provider?.id === id) await openDetail('cloud', id);
    }
  }

  async function setProviderAutoStart(id, value) {
    try {
      await api(`/api/gateway/providers/${encodeURIComponent(id)}/auto-start`, { method: 'POST', body: { autoStart: value } });
      toast(`${id} 自动启动已${value ? '开启' : '关闭'}`);
    } catch (err) { toast(`设置失败：${err.message}`, true); }
    await refreshStatus().catch(() => {});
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
    if (action === 'logs') { await openLogs('runtime', id); return; }
    if (action === 'delete') {
      if (!confirm(`确定删除本地 Runtime「${r.displayName}」(${id})？`)) return;
      runtimeBusy.add(id); renderRuntimes(state.runtimes);
      try {
        await api(`/api/gateway/providers/${encodeURIComponent(id)}`, { method: 'DELETE' });
        toast(`Runtime ${id} 已删除`);
        await refreshStatus();
        await loadModels().catch(() => {});
        if (state.detailKind === 'runtime') navigateTo('/runtimes');
      } catch (e) { toast(`删除失败：${e.message}`, true); }
      finally { runtimeBusy.delete(id); renderRuntimes(state.runtimes); }
      return;
    }
    if (action === 'add-model') {
      const modelId = prompt('输入手动模型 ID（原始 ID，可包含 /）：');
      if (!modelId || !modelId.trim()) return;
      runtimeBusy.add(id);
      try {
        await api(`/api/gateway/providers/${encodeURIComponent(id)}/models`, { method: 'POST', body: { id: modelId.trim() } });
        toast(`已添加模型 ${modelId.trim()}`);
        await refreshStatus();
        await loadModels().catch(() => {});
      } catch (e) { toast(`添加失败：${e.message}`, true); }
      finally { runtimeBusy.delete(id); }
      return;
    }
    runtimeBusy.add(id);
    try {
      if (action === 'connect') {
        const res = await api(`/api/gateway/runtimes/${encodeURIComponent(id)}/connect`, { method: 'POST', body: {} });
        toast(res.ok ? `${id} 已连接，模型 ${res.provider?.modelCount ?? 0} 个` : `${id} 连接失败：${res.error?.code || ''} ${res.error?.message || 'unknown'}`, !res.ok);
      } else if (action === 'disconnect') {
        await api(`/api/gateway/runtimes/${encodeURIComponent(id)}/disconnect`, { method: 'POST', body: {} });
        toast(`${id} 已断开（不终止外部 Runtime 进程）`);
      } else if (action === 'host-start') {
        const res = await api(`/api/gateway/runtimes/${encodeURIComponent(id)}/host/start`, { method: 'POST', body: {} });
        toast(res.ok ? `${id} 托管进程已启动并连接` : `${id} 托管启动失败：${res.error?.code || ''} ${res.error?.message || 'unknown'}`, !res.ok);
      } else if (action === 'host-stop') {
        await api(`/api/gateway/runtimes/${encodeURIComponent(id)}/host/stop`, { method: 'POST', body: {} });
        toast(`${id} 托管进程已安全停止（仅 Gateway 自有进程）`);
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
      if (state.detailKind === 'runtime' && state.detail?.runtime?.id === id) await openDetail('runtime', id);
    }
  }

  async function setRuntimeAutoStart(id, value) {
    try {
      await api(`/api/gateway/providers/${encodeURIComponent(id)}/auto-start`, { method: 'POST', body: { autoStart: value } });
      toast(`${id} 自动连接已${value ? '开启' : '关闭'}`);
    } catch (err) { toast(`设置失败：${err.message}`, true); }
    await refreshStatus().catch(() => {});
  }

  async function runtimeModelAction(action, id) {
    const card = document.querySelector(`.runtime-card[data-runtime-id="${CSS.escape(id)}"]`) || document.querySelector('#detail-content');
    const input = card?.querySelector('.runtime-model-input');
    const model = input?.value.trim() || prompt('输入 Runtime 模型 ID：')?.trim();
    if (!model) { toast('请先输入模型 ID', true); return; }
    runtimeBusy.add(id);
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

  function handleClick(ev) {
    const back = ev.target.closest('[data-detail-back]');
    if (back) { navigateTo('/'); return; }
    const detailLink = ev.target.closest('a[data-detail]');
    if (detailLink) { ev.preventDefault(); navigateTo(detailLink.getAttribute('href')); return; }
    const rm = ev.target.closest('button[data-remove-manual]');
    if (rm) { removeManualModel(rm.dataset.providerId, rm.dataset.modelId); return; }
    const modelBtn = ev.target.closest('button[data-runtime-model-action]');
    if (modelBtn) { runtimeModelAction(modelBtn.dataset.runtimeModelAction, modelBtn.dataset.id); return; }
    const workerBtn = ev.target.closest('button[data-action]');
    if (workerBtn) { workerAction(workerBtn.dataset.id, workerBtn.dataset.action, workerBtn); return; }
    const providerBtn = ev.target.closest('button[data-provider-action]');
    if (providerBtn) { providerAction(providerBtn.dataset.providerAction, providerBtn.dataset.id); return; }
    const runtimeBtn = ev.target.closest('button[data-runtime-action]');
    if (runtimeBtn) { runtimeAction(runtimeBtn.dataset.runtimeAction, runtimeBtn.dataset.id); return; }
    const toggle = ev.target.closest('button[data-toggle-model]');
    if (toggle) {
      toggle.disabled = true;
      api('/api/gateway/models/toggle', {
        method: 'POST', body: { publicModelId: toggle.dataset.toggleModel, enabled: toggle.dataset.enabled === '1' },
      }).then(async () => {
        toast(`模型 ${toggle.dataset.toggleModel} 已${toggle.dataset.enabled === '1' ? '启用' : '禁用'}`);
        await loadModels();
      }).catch((err) => { toast(err.message, true); toggle.disabled = false; });
      return;
    }
    const aliasBtn = ev.target.closest('button[data-alias-model]');
    if (aliasBtn) {
      const cur = state.models.find((m) => m.publicModelId === aliasBtn.dataset.aliasModel)?.alias || '';
      const alias = prompt('输入模型显示别名（留空清除；不改变公开 ID 与原始 ID 映射）', cur);
      if (alias === null) return;
      api('/api/gateway/models/alias', { method: 'POST', body: { publicModelId: aliasBtn.dataset.aliasModel, alias } })
        .then(async () => { toast('模型别名已保存'); await loadModels(); })
        .catch((err) => toast(err.message, true));
    }
  }

  function handleChange(ev) {
    const wa = ev.target.closest('input[data-worker-auto]');
    if (wa) { setWorkerAutoStart(wa.dataset.id, wa.checked); return; }
    const pa = ev.target.closest('input[data-provider-auto]');
    if (pa) { setProviderAutoStart(pa.dataset.id, pa.checked); return; }
    const ra = ev.target.closest('input[data-runtime-auto]');
    if (ra) { setRuntimeAutoStart(ra.dataset.id, ra.checked); return; }
    if (ev.target.id === 'provider-hosting-enabled') return;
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
        toast(`模型同步完成：可用 ${r.summary.available ?? 0} / 共 ${r.summary.total} 个`);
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
    for (const id of ['model-provider', 'model-type', 'model-protocol', 'model-status', 'model-capability']) {
      $(id)?.addEventListener('change', () => loadModels().catch((e) => toast(e.message, true)));
    }
    for (const id of ['worker-cards', 'provider-cards', 'runtime-cards', 'model-rows', 'detail-content']) {
      $(id)?.addEventListener('click', handleClick);
      $(id)?.addEventListener('change', handleChange);
    }
    $('btn-log-close')?.addEventListener('click', () => { $('log-drawer')?.classList.add('hidden'); currentLog = null; });
    $('btn-log-refresh')?.addEventListener('click', refreshLogs);
    window.addEventListener('popstate', () => { applyInitialRoute().catch(() => {}); });
  }

  bindEvents();
  checkSession().catch((err) => { $('login-error').textContent = err.message; showLogin(); });
})();
