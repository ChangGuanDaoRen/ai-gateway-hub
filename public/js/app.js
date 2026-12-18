(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const DEFAULT_THEME = 'light';
  const THEMES = ['light', 'dark', 'classic'];
  const THEME_LABELS = { light: '浅色', dark: '深色', classic: '暖色' };

  const state = {
    authenticated: false,
    csrfToken: '',
    presets: [],
    authTypes: ['bearer', 'x-api-key', 'api-key', 'header', 'none'],
    workers: [],
    providers: [],
    runtimes: [],
    models: [],
    modelsSummary: null,
    modelsLoaded: false,
    modelsError: null,
    status: null,
    gateway: null,
    security: null,
    providerSummary: null,
    configDiagnostics: null,
    loaded: { status: false, models: false, presets: false },
    lastStatusAt: null,
    lastModelsAt: null,
    lastStatusError: null,
    statusRefreshing: false,
    pollingTimer: null,
    detailKind: null,
    detailId: null,
    detail: null,
    detailRefreshing: false,
    editingProvider: null,
    editorKind: 'cloud-api',
    editorOpen: false,
    editorSaving: false,
    logContext: null,
    promptResolver: null,
    operations: new Map(),
    opCounter: 0,
    activeView: 'overview',
  };

  function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }
  function escapeAttr(value) { return escapeHtml(value); }

  function formatTime(value) {
    if (!value) return '—';
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return String(value);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }
  function formatDuration(ms) {
    if (!Number.isFinite(ms) || ms < 0) return '0s';
    if (ms < 1000) return `${Math.round(ms)}ms`;
    if (ms < 60000) return `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)}s`;
    const m = Math.floor(ms / 60000);
    const s = Math.round((ms % 60000) / 1000);
    return `${m}m ${s}s`;
  }
  function formatRetry(nextRetryAt) {
    if (!nextRetryAt) return '';
    const t = Date.parse(nextRetryAt);
    if (!Number.isFinite(t)) return '';
    const diff = t - Date.now();
    if (diff <= 0) return '已到达自动重试时间';
    return `约 ${Math.max(1, Math.ceil(diff / 1000))} 秒后`;
  }
  function errorText(err) {
    if (!err) return '未知错误';
    const code = err.code ? `${err.code}：` : '';
    return `${code}${err.message || String(err)}`;
  }

  function showToast(message, isError = false) {
    const el = $('toast');
    if (!el) return;
    el.textContent = message;
    el.classList.toggle('is-error', Boolean(isError));
    el.classList.remove('hidden');
    clearTimeout(el._timer);
    el._timer = setTimeout(() => el.classList.add('hidden'), 4600);
  }

  async function api(reqPath, opts = {}) {
    const method = String(opts.method || 'GET').toUpperCase();
    const headers = { ...(opts.headers || {}) };
    let body = opts.body;
    if (body && typeof body === 'object' && !(body instanceof FormData) && !(body instanceof Blob)) {
      if (!headers['content-type'] && !headers['Content-Type']) headers['content-type'] = 'application/json';
      body = JSON.stringify(body);
    } else if (method === 'POST' && body === undefined) {
      body = '{}';
    }
    if (method !== 'GET' && method !== 'HEAD' && state.csrfToken && !headers['X-AIGW-CSRF']) {
      headers['X-AIGW-CSRF'] = state.csrfToken;
    }
    let res;
    try {
      res = await fetch(reqPath, { ...opts, method, headers, body, credentials: 'same-origin', cache: 'no-store' });
    } catch (err) {
      if (err?.name === 'AbortError') {
        const e = new Error('已取消客户端等待');
        e.code = 'client_cancelled';
        e.cancelled = true;
        throw e;
      }
      const e = new Error('无法连接 Gateway 服务');
      e.code = 'network_error';
      throw e;
    }
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
    if (!res.ok) {
      const msg = data?.error?.message || `HTTP ${res.status}`;
      const err = new Error(msg);
      err.status = res.status;
      err.code = data?.error?.code || 'http_error';
      err.data = data;
      if (res.status === 401 && reqPath !== '/api/gateway/session' && reqPath !== '/api/gateway/login') {
        state.authenticated = false;
        state.csrfToken = '';
        location.href = `/login?returnTo=${encodeURIComponent(location.pathname + location.search)}`;
      }
      throw err;
    }
    return data;
  }

  // ---------------- Theme / shell ----------------
  function currentTheme() {
    const t = document.documentElement.dataset.theme;
    return THEMES.includes(t) ? t : DEFAULT_THEME;
  }
  function applyTheme(theme) {
    const next = THEMES.includes(theme) ? theme : DEFAULT_THEME;
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem('aigw-theme', next); } catch {}
    const btn = $('btn-theme');
    if (btn) {
      btn.title = `当前主题：${THEME_LABELS[next]}（点击切换浅色 / 深色 / 暖色）`;
      btn.setAttribute('aria-label', `切换主题，当前${THEME_LABELS[next]}`);
    }
  }
  function cycleTheme() {
    const idx = THEMES.indexOf(currentTheme());
    applyTheme(THEMES[(idx + 1) % THEMES.length]);
  }
  function toggleSidebar(collapsed = null) {
    const shell = $('app-shell');
    if (!shell) return;
    if (window.innerWidth <= 900) {
      const open = collapsed === null ? !shell.classList.contains('sidebar-open') : Boolean(collapsed);
      shell.classList.toggle('sidebar-open', open);
      $('sidebar-overlay').hidden = !open;
      return;
    }
    const next = collapsed === null ? !shell.classList.contains('sidebar-collapsed') : Boolean(collapsed);
    shell.classList.toggle('sidebar-collapsed', next);
    try { localStorage.setItem('aigw-sidebar', next ? 'collapsed' : 'open'); } catch {}
  }
  function setSidebarOverlay() {
    const shell = $('app-shell');
    if (!shell) return;
    const open = shell.classList.contains('sidebar-open');
    $('sidebar-overlay').hidden = !open;
  }

  // ---------------- Operation Center ----------------
  function beginOperation({ key, kind, id, action, label, cancellable = false, stage = '正在准备操作' }) {
    const opKey = key || `${kind}:${id || 'global'}:${action || 'op'}:${++state.opCounter}`;
    const existing = state.operations.get(opKey);
    if (existing && existing.status === 'running') return existing;
    const op = {
      key: opKey,
      kind, id, action, label,
      startedAt: Date.now(),
      stage,
      status: 'running',
      error: null,
      resultText: '',
      cancellable: Boolean(cancellable),
      controller: cancellable ? new AbortController() : null,
      cancelled: false,
    };
    state.operations.set(opKey, op);
    // Keep a small recent history.
    const finished = [...state.operations.values()].filter((o) => o.status !== 'running');
    while (finished.length > 5) {
      const oldest = finished.shift();
      state.operations.delete(oldest.key);
    }
    renderOperationCenter();
    renderCardsForCurrentView();
    return op;
  }
  function setOperationStage(op, stage) {
    if (!op || op.status !== 'running') return;
    op.stage = stage;
    renderOperationCenter();
  }
  function finishOperation(op, status, { error = null, resultText = '' } = {}) {
    if (!op) return;
    op.status = status;
    op.endedAt = Date.now();
    op.error = error ? errorText(error) : null;
    op.resultText = resultText || '';
    if (status === 'cancelled') op.stage = '等待已取消（服务端可能仍在完成）';
    renderOperationCenter();
    renderCardsForCurrentView();
    if (state.activeView === 'detail' && state.detailKind && state.detailId && !state.editorOpen) refreshDetailSilent();
  }
  function instanceBusy(kind, id) {
    for (const op of state.operations.values()) {
      if (op.status === 'running' && op.kind === kind && op.id === id) return true;
    }
    return false;
  }
  function cancelOperation(key) {
    const op = state.operations.get(key);
    if (!op || op.status !== 'running' || !op.cancellable || !op.controller) return;
    op.cancelled = true;
    op.stage = '正在取消客户端等待…';
    try { op.controller.abort(); } catch {}
    renderOperationCenter();
  }
  function dismissOperation(key) {
    const op = state.operations.get(key);
    if (op && op.status !== 'running') {
      state.operations.delete(key);
      renderOperationCenter();
    }
  }
  function renderOperationCenter() {
    const root = $('operation-center');
    if (!root) return;
    const ops = [...state.operations.values()].sort((a, b) => b.startedAt - a.startedAt);
    if (!ops.length) {
      root.hidden = true;
      root.innerHTML = '';
      return;
    }
    const active = ops.filter((o) => o.status === 'running').length;
    root.hidden = false;
    root.innerHTML = `
      <div class="op-head"><span>Operation Center</span><span>${active ? `${active} 个操作进行中 · 实际耗时` : '最近操作结果'}</span></div>
      <div class="op-list">${ops.map((op) => {
        const running = op.status === 'running';
        const cls = op.status === 'success' ? 'is-success' : op.status === 'failed' ? 'is-failed' : op.status === 'cancelled' ? 'is-cancelled' : '';
        const result = running
          ? ''
          : `<span class="op-result">${op.status === 'success' ? escapeHtml(op.resultText || '成功') : escapeHtml(op.error || op.resultText || '已取消')}</span>`;
        return `<div class="op-item ${cls}" data-op-key="${escapeAttr(op.key)}">
          ${running ? '<span class="op-spinner" aria-hidden="true"></span>' : '<span class="op-dot" aria-hidden="true"></span>'}
          <div><span class="op-name">${escapeHtml(op.label)}</span> <span class="op-detail">${escapeHtml(op.stage || '')}</span>${result}</div>
          <span class="op-time" data-op-elapsed="${escapeAttr(op.key)}">${formatDuration((op.endedAt || Date.now()) - op.startedAt)}</span>
          <div class="inline-actions">
            ${running && op.cancellable ? `<button class="btn small" type="button" data-op-cancel="${escapeAttr(op.key)}" title="取消客户端等待；服务端操作可能继续完成">取消等待</button>` : ''}
            ${!running ? `<button class="icon-btn" type="button" data-op-dismiss="${escapeAttr(op.key)}" title="忽略此结果" aria-label="忽略此结果">✕</button>` : ''}
          </div>
        </div>`;
      }).join('')}</div>`;
    updateOperationElapsed();
  }
  function updateOperationElapsed() {
    for (const el of $$('[data-op-elapsed]')) {
      const op = state.operations.get(el.dataset.opElapsed);
      if (!op) continue;
      el.textContent = formatDuration((op.endedAt || Date.now()) - op.startedAt);
    }
  }
  async function performOperation(meta, task) {
    const key = meta.key || `${meta.kind}:${meta.id || 'global'}:${meta.action}`;
    if (state.operations.get(key)?.status === 'running') {
      showToast('该实例的相同操作正在进行中，请稍候', true);
      return { ok: false, error: new Error('操作正在进行中') };
    }
    if (meta.instanceBusy !== false && meta.kind && meta.id && instanceBusy(meta.kind, meta.id)) {
      showToast('该实例正在执行其他操作，请等待完成', true);
      return { ok: false, error: new Error('实例正在执行其他操作') };
    }
    const op = beginOperation({ ...meta, key });
    try {
      const value = await task({
        op,
        signal: op.controller?.signal,
        setStage: (stage) => setOperationStage(op, stage),
      });
      finishOperation(op, 'success', { resultText: meta.successText || '完成' });
      return { ok: true, value };
    } catch (err) {
      if (op.cancelled || err?.name === 'AbortError' || err?.code === 'client_cancelled') {
        finishOperation(op, 'cancelled', { resultText: '已取消等待' });
        return { ok: false, cancelled: true, error: err };
      }
      finishOperation(op, 'failed', { error: err });
      return { ok: false, error: err };
    }
  }

  // ---------------- Labels / badges ----------------
  const LABELS = {
    running: '运行中', stopped: '已停止', starting: '启动中', stopping: '停止中',
    connected: '已连接', connecting: '连接中', disconnected: '已断开',
    failed: '启动失败', degraded: '降级', disabled: '已停用',
    ok: '正常', error: '异常', unavailable: '不可用', stale: '数据过期',
    healthy: '健康', waiting: '等待重试', open: '熔断中', half_open: '半开探测', closed: '正常',
    cleanup_pending: '待清理进程', available: '可用', unknown: '未知', empty: '暂无账号',
    ready: '就绪', disconnected_ipc: '未连接', starting_cleanup: '清理中',
    stopped_hosted: '托管进程已停止', not_configured: '未配置', external: '外部服务',
  };
  function stateLabel(value) {
    if (value === true) return '是';
    if (value === false) return '否';
    return LABELS[value] || String(value ?? '未知');
  }
  function toneForState(value) {
    if (['ok', 'running', 'connected', 'ready', 'available', 'healthy', 'success'].includes(value)) return 'ok';
    if (['starting', 'stopping', 'connecting', 'stale', 'degraded', 'waiting', 'half_open', 'cleanup_pending', 'unknown'].includes(value)) return 'warn';
    if (['error', 'failed', 'unavailable', 'open'].includes(value)) return 'danger';
    if (['disabled', 'stopped', 'disconnected', 'empty'].includes(value)) return 'muted';
    return 'info';
  }
  function badge(text, tone = 'muted', withDot = false) {
    return `<span class="badge is-${tone}">${withDot ? `<span class="status-dot is-${tone}"></span>` : ''}${escapeHtml(text)}</span>`;
  }
  function stateBadge(value, label = null) {
    const key = typeof value === 'string' ? value : String(value);
    return badge(label || stateLabel(value), toneForState(key), true);
  }
  function healthBadge(entity) {
    if (!entity || !entity.health || entity.health.ok === null || entity.health.ok === undefined) {
      return badge('未检查', 'muted', true);
    }
    return entity.health.ok
      ? badge('健康', 'ok', true)
      : badge('异常', 'danger', true);
  }
  function enabledBadge(enabled) {
    return enabled ? badge('已启用', 'info', true) : badge('已停用', 'muted', true);
  }
  function retryBadge(entity) {
    if (!entity) return '';
    if (entity.circuitState === 'open') return badge('熔断中', 'danger', true);
    if (entity.circuitState === 'half_open') return badge('半开探测', 'warn', true);
    if (entity.nextRetryAt && Date.parse(entity.nextRetryAt) > Date.now()) return badge('等待重试', 'warn', true);
    if (entity.consecutiveFailures > 0) return badge(`连续失败 ${entity.consecutiveFailures} 次`, 'warn', true);
    return '';
  }
  function protocolBadges(protocols) {
    return (protocols || []).map((p) => `<span class="cap">${escapeHtml(p)}</span>`).join('') || '<span class="muted">—</span>';
  }
  function capabilityBadges(caps) {
    return Object.entries(caps || {}).map(([k, v]) => `<span class="cap ${v === true ? 'true' : v === false ? 'false' : ''}">${escapeHtml(k)}:${escapeHtml(v)}</span>`).join('') || '<span class="muted">—</span>';
  }
  function compactList(lines, emptyText = '暂无记录') {
    const items = [...new Set((lines || []).filter(Boolean))];
    if (!items.length) return `<div class="empty">${escapeHtml(emptyText)}</div>`;
    return items.slice(-140).reverse().map((line) => {
      const m = /^(?:\d{4}-\d\d-\d\dT[^\s]+\s+)?(\[[^\]]+\])/.exec(line);
      const tag = m ? m[1] : '';
      const rest = m ? line.slice(m[0].length).trim() : line;
      return `<div class="event-row"><span class="event-time">${escapeHtml(tag)}</span><span>${escapeHtml(rest)}</span></div>`;
    }).join('');
  }
  function manualModelsHtml(provider) {
    const list = provider.manualModels || [];
    if (!list.length) return '';
    return `<div class="manual-models">${list.map((m) => `<span class="manual-model">${escapeHtml(m.id)}<button type="button" data-remove-manual data-provider-id="${escapeAttr(provider.id)}" data-model-id="${escapeAttr(m.id)}" title="移除手动模型 ${escapeAttr(m.id)}" aria-label="移除手动模型 ${escapeAttr(m.id)}">✕</button></span>`).join('')}</div>`;
  }

  // ---------------- Status / data fetch ----------------
  function isEditingElement(el) {
    return Boolean(el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable));
  }
  function applyStatus(data) {
    state.status = data;
    state.gateway = data.gateway || {};
    state.security = data.security || {};
    state.providerSummary = data.providerSummary || {};
    state.configDiagnostics = data.configDiagnostics || null;
    state.workers = data.workers || [];
    state.providers = (data.providers || []).filter((p) => p.kind === 'cloud-api');
    state.runtimes = data.runtimes || [];
    state.modelsSummary = data.models || state.modelsSummary;
  }
  async function refreshStatus({ silent = false } = {}) {
    if (!state.authenticated || state.statusRefreshing) return;
    state.statusRefreshing = true;
    try {
      const data = await api('/api/gateway/status');
      applyStatus(data);
      state.loaded.status = true;
      state.lastStatusAt = Date.now();
      state.lastStatusError = null;
      renderShellStatus();
      renderAllReadOnlyViews();
      if (!state.editorOpen) renderConfigDiagnostics();
    } catch (err) {
      if (err.status === 401) return;
      state.lastStatusError = err;
      renderShellStatus();
      renderStaleBar();
      if (!silent && !state.loaded.status) renderAllReadOnlyViews();
    } finally {
      state.statusRefreshing = false;
      renderStaleBar();
    }
  }
  async function loadModels({ silent = false } = {}) {
    if (!state.authenticated) return;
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
    try {
      const data = await api(`/api/gateway/models?${params.toString()}`);
      state.models = data.models || [];
      state.modelsSummary = data.summary || state.modelsSummary;
      state.modelsLoaded = true;
      state.lastModelsAt = Date.now();
      state.modelsError = null;
      renderModels();
      renderStaleBar();
    } catch (err) {
      if (err.status === 401) return;
      state.modelsError = err;
      renderStaleBar();
      if (!silent || !state.modelsLoaded) renderModels();
    }
  }
  async function loadPresets() {
    const data = await api('/api/gateway/provider-presets');
    state.presets = data.presets || [];
    state.authTypes = data.authTypes || state.authTypes;
    state.loaded.presets = true;
    populatePresetSelect();
  }
  function populatePresetSelect() {
    const sel = $('provider-preset');
    if (!sel) return;
    const current = sel.value;
    const cloud = state.presets.filter((p) => p.kind === 'cloud-api');
    const local = state.presets.filter((p) => p.kind === 'local-runtime');
    sel.innerHTML = `<optgroup label="官方 API">${cloud.map((p) => `<option value="${escapeAttr(p.id)}">${escapeHtml(p.displayName)}</option>`).join('')}</optgroup>`
      + `<optgroup label="本地模型 Runtime">${local.map((p) => `<option value="${escapeAttr(p.id)}">${escapeHtml(p.displayName)}</option>`).join('')}</optgroup>`;
    if (current) sel.value = current;
    const authSel = $('provider-auth-type');
    if (authSel && !authSel.options.length) {
      authSel.innerHTML = state.authTypes.map((t) => `<option value="${escapeAttr(t)}">${escapeHtml(t)}</option>`).join('');
    }
  }

  // ---------------- Shell / diagnostics ----------------
  function renderShellStatus() {
    const g = state.gateway || {};
    const hostPort = `${g.host || '127.0.0.1'}:${g.port || 18787}`;
    if ($('brand-sub')) $('brand-sub').textContent = hostPort;
    if ($('top-url')) $('top-url').textContent = hostPort;
    if ($('api-base-url')) $('api-base-url').textContent = g.apiBase || `${location.origin}/v1`;
    if ($('api-root-url')) $('api-root-url').textContent = `${location.origin}/`;
    if ($('admin-state')) $('admin-state').textContent = state.authenticated ? '管理已登录 · 全局 SSO' : '未登录';
    const error = state.lastStatusError;
    const text = error && !state.loaded.status ? '状态读取失败' : 'Gateway 运行中';
    if ($('top-status-text')) $('top-status-text').textContent = text;
    if ($('side-status-text')) $('side-status-text').textContent = text;
    const tone = error ? 'danger' : 'ok';
    const topDot = $('top-status-dot');
    const sideDot = $('side-status-dot');
    if (topDot) topDot.className = `status-dot is-${tone}`;
    if (sideDot) sideDot.className = `status-dot is-${tone}`;
    const pill = $('top-status-pill');
    if (pill) pill.title = error ? `最近读取失败：${errorText(error)}` : `Gateway 运行中，PID ${g.pid ?? '—'}`;
    const btn = $('btn-refresh-title');
    if (btn) btn.disabled = state.statusRefreshing;
    renderStaleBar();
  }
  function renderStaleBar() {
    const el = $('stale-bar');
    if (!el) return;
    const err = state.lastStatusError || state.modelsError;
    if (!err) {
      el.classList.add('hidden');
      el.innerHTML = '';
      return;
    }
    const last = state.lastStatusAt || state.lastModelsAt;
    el.classList.remove('hidden');
    el.innerHTML = `<span>数据读取失败（${escapeHtml(errorText(err))}）。页面保留最后一次成功读取的数据${last ? `，最后更新：${escapeHtml(formatTime(new Date(last).toISOString()))}` : ''}。</span>
      <button class="btn small" type="button" data-retry-status>重试读取</button>`;
  }
  function diagnosticsViewModel() {
    const diag = state.configDiagnostics || {};
    const items = [];
    const pc = diag.providerConfig;
    if (pc) {
      if (pc.state === 'unreadable') {
        items.push({ tone: 'danger', text: `Provider 配置文件不可读（${pc.file || 'data/providers.json'}）：${pc.error?.message || 'JSON 解析或读取失败'}。已保留原文件并禁止后续写入覆盖，请先修复配置文件后重启 Gateway。` });
      } else if (pc.state === 'record_errors') {
        items.push({ tone: 'warn', text: `Provider 配置有 ${pc.invalidRecords ?? pc.errors?.length ?? 0} 条无法解析的记录；这些记录已保留在文件中，保存其他实例时不会静默丢失。` });
        for (const e of pc.errors || []) {
          items.push({ tone: 'warn', text: `Provider 记录 #${e.index ?? '?'}${e.id ? `（${e.id}）` : ''}：${e.code} ${e.message}` });
        }
      } else {
        items.push({ tone: '', text: `Provider 配置状态：${pc.state === 'missing' ? '尚未创建（空配置）' : '正常'}。` });
      }
    }
    const ws = diag.workerState;
    if (ws) {
      if (ws.state === 'unreadable') {
        items.push({ tone: 'danger', text: `Worker 自动启动状态文件不可读（${ws.file || 'data/worker-state.json'}）：${ws.error?.message || '解析失败'}。已保留原文件并禁止写入覆盖；当前按配置默认值运行，请修复文件后重启 Gateway。` });
      } else {
        items.push({ tone: '', text: `Worker 自动启动状态文件：${ws.state === 'missing' ? '尚未创建（使用配置默认值）' : '正常'}。` });
      }
    }
    return items;
  }
  function renderConfigDiagnostics() {
    const items = diagnosticsViewModel();
    const errors = items.filter((i) => i.tone === 'danger' || i.tone === 'warn');
    const banner = $('config-error-banner');
    if (banner) {
      if (!errors.length) {
        banner.classList.add('hidden');
        banner.innerHTML = '';
      } else {
        banner.classList.remove('hidden');
        banner.innerHTML = `<div>${errors.map((i) => `<div>${escapeHtml(i.text)}</div>`).join('')}</div><button class="btn small" type="button" data-retry-status>重新读取状态</button>`;
      }
    }
    const logs = $('logs-diagnostics');
    if (logs) {
      logs.innerHTML = items.length
        ? items.map((i) => `<div class="diagnostic-note ${i.tone === 'danger' ? 'is-danger' : i.tone === 'warn' ? 'is-warn' : ''}">${escapeHtml(i.text)}</div>`).join('')
        : '<div class="empty">暂无配置诊断信息</div>';
    }
    renderSettings();
  }

  function renderAllReadOnlyViews() {
    renderOverview();
    if (!containerHasFocus($('worker-cards'))) renderWorkers();
    if (!containerHasFocus($('provider-cards'))) renderProviders();
    if (!containerHasFocus($('runtime-cards'))) renderRuntimes();
    renderEvents();
    renderSettings();
    renderModelSummary();
  }
  function initialLoadMessage() {
    if (!state.lastStatusError) return '<div class="empty">读取状态中…</div>';
    return `<div class="empty is-error">读取状态失败：${escapeHtml(errorText(state.lastStatusError))}<div><button class="btn small" type="button" data-retry-status>重试</button></div></div>`;
  }
  function containerHasFocus(container) {
    if (!container) return false;
    const active = document.activeElement;
    return Boolean(active && container.contains(active) && isEditingElement(active));
  }
  function renderCardsForCurrentView() {
    renderOverview();
    if (!containerHasFocus($('worker-cards'))) renderWorkers();
    if (!containerHasFocus($('provider-cards'))) renderProviders();
    if (!containerHasFocus($('runtime-cards'))) renderRuntimes();
  }

  // ---------------- Overview ----------------
  function renderOverview() {
    const stats = $('overview-stats');
    const sources = $('overview-sources');
    if (!stats || !sources) return;
    if (!state.loaded.status) {
      stats.innerHTML = '';
      const msg = state.lastStatusError ? errorText(state.lastStatusError) : '正在读取 Gateway 状态…';
      sources.innerHTML = `<div class="card" style="grid-column:1/-1"><div class="empty ${state.lastStatusError ? 'is-error' : ''}">${escapeHtml(msg)}${state.lastStatusError ? '<div><button class="btn small" type="button" data-retry-status>重试</button></div>' : ''}</div></div>`;
      return;
    }
    const g = state.gateway || {};
    const ms = state.modelsSummary || {};
    const ps = state.providerSummary || {};
    const workersRunning = state.workers.filter((w) => w.process === 'running' && w.ipc === 'ready').length;
    const workersHealthy = state.workers.filter((w) => w.healthy).length;
    const workersEnabled = state.workers.filter((w) => w.enabled).length;
    const cloudActive = state.providers.filter((p) => ['running', 'starting', 'degraded'].includes(p.runtimeState)).length;
    const cloudEnabled = state.providers.filter((p) => p.enabled).length;
    const cloudHealthy = state.providers.filter((p) => p.healthy).length;
    const runtimesConnected = state.runtimes.filter((r) => r.runtimeConnected).length;
    const diagErrors = diagnosticsViewModel().filter((i) => i.tone).length;
    const unhealthySources = [
      ...state.workers.filter((w) => w.enabled && !w.healthy),
      ...state.providers.filter((p) => p.enabled && !p.healthy),
      ...state.runtimes.filter((r) => r.enabled && !r.healthy),
    ].length;
    const kpis = [
      ['Gateway', '运行中', `监听 ${g.url || `${g.host}:${g.port}`} · PID ${g.pid ?? '—'} · 运行 ${formatDuration(g.uptimeMs || 0)}`, 'ok'],
      [`内核 Worker`, `${workersRunning} / ${workersEnabled}`, `运行中/已启用 · 健康 ${workersHealthy} · 共 ${state.workers.length} 个`, workersRunning === workersEnabled && workersHealthy === workersRunning ? 'ok' : 'warn'],
      ['官方 API', `${cloudActive} / ${cloudEnabled}`, `逻辑运行中/已启用 · 健康 ${cloudHealthy} · 共 ${state.providers.length} 个`, cloudActive === cloudEnabled && cloudHealthy === cloudActive ? 'ok' : 'warn'],
      ['本地 Runtime', `${runtimesConnected} / ${state.runtimes.length}`, '已连接 / 总实例 · 仅回环地址', runtimesConnected === state.runtimes.length ? 'ok' : 'warn'],
      ['可用模型', `${ms.available ?? 0}`, `目录 ${ms.total ?? 0} · 已启用 ${ms.enabled ?? 0} · stale ${ms.stale ?? 0}`, (ms.available ?? 0) > 0 ? 'ok' : 'warn'],
      ['异常来源 / 配置问题', `${unhealthySources + diagErrors}`, `不健康来源 ${unhealthySources} · 配置诊断 ${diagErrors} · 熔断 ${ps.circuitOpen ?? 0}`, unhealthySources + diagErrors ? 'danger' : 'ok'],
    ];
    stats.innerHTML = kpis.map(([label, value, sub, tone]) => `<div class="kpi tone-${tone}"><div class="label">${escapeHtml(label)}</div><div class="value">${escapeHtml(value)}</div><div class="sub">${escapeHtml(sub)}</div></div>`).join('');
    const cards = [
      ...state.workers.map((w) => sourceOverviewCard('kernel', w)),
      ...state.providers.map((p) => sourceOverviewCard('cloud', p)),
      ...state.runtimes.map((r) => sourceOverviewCard('runtime', r)),
    ];
    sources.innerHTML = cards.length ? cards.join('') : '<div class="card" style="grid-column:1/-1"><div class="empty">尚未配置任何 Worker、官方 API 或本地 Runtime。</div></div>';
  }
  function sourceOverviewCard(kind, entity) {
    const isWorker = kind === 'kernel';
    const isCloud = kind === 'cloud';
    const detailPath = isWorker ? `/kernels/${entity.id}/` : isCloud ? `/providers/${entity.id}/` : `/runtimes/${entity.id}/`;
    const typeLabel = isWorker ? '内核 Worker（stdio IPC）' : isCloud ? `官方 API（${entity.vendor || entity.preset}）` : `本地 Runtime（${entity.vendor || entity.preset}）`;
    const badges = [
      enabledBadge(entity.enabled),
      isWorker ? stateBadge(entity.runtimeState || entity.process) : stateBadge(entity.runtimeState, isWorker ? null : (entity.runtimeState === 'connected' ? '已连接' : null)),
      healthBadge(entity),
      retryBadge(entity),
      entity.autoStart ? badge(isCloud ? '自动启动' : '自动连接', 'info') : badge('手动启动', 'muted'),
    ].filter(Boolean).join('');
    const modelCount = entity.modelsAvailable ?? entity.modelCount ?? 0;
    const sync = formatTime(entity.lastSync || entity.lastRefreshAttempt);
    const err = entity.lastError ? `<div class="source-error">${escapeHtml(entity.lastError)}</div>` : '';
    const quick = isWorker
      ? `<button class="btn small" type="button" data-worker-action="${entity.enabled && entity.process !== 'running' ? 'start' : 'stop'}" data-id="${escapeAttr(entity.id)}" ${instanceBusy('worker', entity.id) || !entity.enabled ? 'disabled' : ''}>${entity.process === 'running' ? '停止' : '启动'}</button>`
      : isCloud
        ? `<button class="btn small" type="button" data-provider-action="${entity.enabled ? (['running', 'starting'].includes(entity.runtimeState) ? 'stop' : 'start') : 'enable'}" data-id="${escapeAttr(entity.id)}" ${instanceBusy('provider', entity.id) ? 'disabled' : ''}>${!entity.enabled ? '启用' : (['running', 'starting'].includes(entity.runtimeState) ? '停止' : '启动')}</button>`
        : `<button class="btn small" type="button" data-runtime-action="${entity.runtimeConnected ? 'disconnect' : 'connect'}" data-id="${escapeAttr(entity.id)}" ${instanceBusy('runtime', entity.id) || !entity.enabled ? 'disabled' : ''}>${entity.runtimeConnected ? '断开连接' : '连接'}</button>`;
    return `<article class="source-card">
      <div class="source-head">
        <div>
          <div class="source-title"><h3>${escapeHtml(entity.displayName || entity.id)}</h3><span class="version-pill">${escapeHtml(entity.id)}</span></div>
          <div class="source-sub">${escapeHtml(typeLabel)}</div>
          <div class="source-badges">${badges}</div>
        </div>
        <a class="btn small" data-detail href="${detailPath}">详情</a>
      </div>
      <div class="source-meta">
        <div class="row"><span class="k">模型</span><span class="v">可用 ${modelCount} / 发现 ${entity.modelCount ?? 0}</span></div>
        <div class="row"><span class="k">自动</span><span class="v">${entity.autoStart ? '已开启' : '已关闭'}</span></div>
        <div class="row"><span class="k">最近同步</span><span class="v">${escapeHtml(sync)}</span></div>
        <div class="row"><span class="k">健康</span><span class="v">${entity.health?.ok === true ? '正常' : entity.health?.ok === false ? '异常' : '未检查'}</span></div>
      </div>
      ${isWorker ? `<div class="source-meta"><div class="row"><span class="k">进程 / IPC</span><span class="v">${escapeHtml(stateLabel(entity.process))} / ${escapeHtml(stateLabel(entity.ipc))}</span></div><div class="row"><span class="k">账号</span><span class="v">${escapeHtml(entity.accounts?.count != null ? `${entity.accounts.count} 个（${entity.accounts.state}）` : stateLabel(entity.accounts?.state))}</span></div></div>` : ''}
      ${!isWorker ? `<div class="source-meta"><div class="row"><span class="k">期望状态</span><span class="v">${escapeHtml(stateLabel(entity.desiredState))}</span></div><div class="row"><span class="k">${isCloud ? '密钥' : '托管进程'}</span><span class="v">${isCloud ? (entity.auth?.secretConfigured ? '已配置' : '未配置') : (entity.hosting?.enabled ? `${stateLabel(entity.hosting.state)}${entity.hosting.owned ? ` · PID ${entity.hosting.pid ?? '—'}` : ''}` : '未配置')}</span></div></div>` : ''}
      ${err}
      <div class="card-actions">${quick}<a class="btn small" data-detail href="${detailPath}">打开详情</a>${isWorker ? `<a class="btn small" href="${escapeAttr(entity.adminPrefix)}">原管理面板</a>` : ''}</div>
    </article>`;
  }

  // ---------------- Workers ----------------
  function renderWorkers() {
    const root = $('worker-cards');
    if (!root) return;
    if (!state.loaded.status) { root.innerHTML = initialLoadMessage(); return; }
    if (!state.workers.length) { root.innerHTML = '<div class="empty">配置中没有内核 Worker。</div>'; return; }
    root.innerHTML = state.workers.map((w) => {
      const busy = instanceBusy('worker', w.id);
      const running = w.process === 'running' && w.ipc === 'ready';
      const accountsText = w.accounts?.count != null ? `${w.accounts.count} 个账号（${w.accounts.state}）` : stateLabel(w.accounts?.state || 'unknown');
      const models = w.modelsAvailable ?? w.routes?.modelCount ?? 0;
      return `<article class="source-card ${busy ? 'is-busy' : ''}" data-worker-card="${escapeAttr(w.id)}">
        <div class="source-head">
          <div>
            <div class="source-title"><h3>${escapeHtml(w.displayName)}</h3><span class="version-pill">${escapeHtml(w.id)}</span><span class="version-pill">v${escapeHtml(w.version || '—')}</span></div>
            <div class="source-sub">stdio IPC 内核 Worker · 不开放 TCP 端口 · Gateway 托管 ${w.gatewayManaged ? '是' : '否'}</div>
            <div class="source-badges">${enabledBadge(w.enabled)}${stateBadge(w.process)}${w.ipc !== 'disconnected' ? stateBadge(w.ipc) : ''}${healthBadge(w)}${w.autoStart ? badge('自动启动', 'info') : badge('手动启动', 'muted')}</div>
          </div>
          <a class="btn small" data-detail href="/kernels/${escapeAttr(w.id)}/">详情</a>
        </div>
        <div class="source-meta">
          <div class="row"><span class="k">进程 / IPC</span><span class="v">${escapeHtml(stateLabel(w.process))} / ${escapeHtml(stateLabel(w.ipc))}</span></div>
          <div class="row"><span class="k">API 健康</span><span class="v">${escapeHtml(stateLabel(w.api))}</span></div>
          <div class="row"><span class="k">PID</span><span class="v mono">${w.pid ?? '—'}</span></div>
          <div class="row"><span class="k">可用模型</span><span class="v">${models}</span></div>
          <div class="row"><span class="k">账号</span><span class="v">${escapeHtml(accountsText)}</span></div>
          <div class="row"><span class="k">最近同步</span><span class="v">${escapeHtml(formatTime(w.routes?.lastSync))}</span></div>
          <div class="row"><span class="k">期望状态</span><span class="v">${escapeHtml(stateLabel(w.desiredState))}</span></div>
          <div class="row"><span class="k">协议</span><span class="v">${protocolBadges(w.protocols)}</span></div>
        </div>
        ${w.lastError ? `<div class="source-error">最近错误：${escapeHtml(w.lastError)}</div>` : ''}
        <div class="card-actions">
          <button class="btn small primary" type="button" data-worker-action="start" data-id="${escapeAttr(w.id)}" ${busy || !w.enabled || running ? 'disabled' : ''} title="启动该 Worker 并等待 IPC ready">启动</button>
          <button class="btn small" type="button" data-worker-action="stop" data-id="${escapeAttr(w.id)}" ${busy || w.process === 'stopped' || w.process === 'stopping' ? 'disabled' : ''}>停止</button>
          <button class="btn small" type="button" data-worker-action="restart" data-id="${escapeAttr(w.id)}" ${busy || !w.enabled ? 'disabled' : ''}>重启</button>
          <button class="btn small" type="button" data-worker-action="refresh-models" data-id="${escapeAttr(w.id)}" ${busy || !running ? 'disabled' : ''}>同步模型</button>
          <button class="btn small" type="button" data-worker-action="logs" data-id="${escapeAttr(w.id)}">查看日志</button>
          <a class="btn small" href="${escapeAttr(w.adminPrefix)}">原管理面板</a>
          <label class="check-label"><input type="checkbox" data-worker-auto data-id="${escapeAttr(w.id)}" ${w.autoStart ? 'checked' : ''} ${busy ? 'disabled' : ''}> 自动启动</label>
        </div>
      </article>`;
    }).join('');
  }

  // ---------------- Providers ----------------
  function renderProviders() {
    const root = $('provider-cards');
    if (!root) return;
    if (!state.loaded.status) { root.innerHTML = initialLoadMessage(); return; }
    if (!state.providers.length) {
      root.innerHTML = '<div class="empty">还没有官方 API Provider。点击“新增官方 API”创建 OpenAI / Anthropic / Gemini / DeepSeek / DashScope / GLM / Kimi / MiniMax / Azure 或自定义 OpenAI-Compatible 实例；同一厂商可创建多个独立实例。</div>';
      return;
    }
    root.innerHTML = state.providers.map((p) => providerCardHtml(p)).join('');
  }
  function providerBadges(p) {
    const running = ['running', 'starting'].includes(p.runtimeState);
    return [
      enabledBadge(p.enabled),
      stateBadge(p.runtimeState, p.runtimeState === 'running' ? '逻辑运行中' : p.runtimeState === 'starting' ? '逻辑启动中' : p.runtimeState === 'stopped' ? '逻辑已停止' : null),
      healthBadge(p),
      retryBadge(p),
      p.autoStart ? badge('自动启动', 'info') : badge('手动启动', 'muted'),
    ].filter(Boolean).join('') + (running ? '' : '');
  }
  function providerCardHtml(p) {
    const busy = instanceBusy('provider', p.id);
    const running = ['running', 'starting'].includes(p.runtimeState);
    const retry = p.nextRetryAt && p.consecutiveFailures > 0
      ? `<div class="note-box warn">自动重试：${escapeHtml(formatRetry(p.nextRetryAt))}（冷却到期后最多每实例有限探测；失败 ${p.consecutiveFailures} 次${p.circuitState === 'open' ? '，已熔断' : ''}）。手动“测试连接/同步模型”可立即执行。</div>` : '';
    return `<article class="source-card ${busy ? 'is-busy' : ''}" data-provider-card="${escapeAttr(p.id)}">
      <div class="source-head">
        <div>
          <div class="source-title"><h3>${escapeHtml(p.displayName)}</h3><span class="version-pill">${escapeHtml(p.id)}</span><span class="version-pill">${escapeHtml(p.preset)}</span></div>
          <div class="source-sub">${escapeHtml(p.vendor)} · 逻辑生命周期（Node 进程内，无独立 OS 进程）</div>
          <div class="source-badges">${providerBadges(p)}</div>
        </div>
        <a class="btn small" data-detail href="/providers/${escapeAttr(p.id)}/">详情</a>
      </div>
      <div class="source-meta">
        <div class="row"><span class="k">Base URL</span><span class="v mono">${escapeHtml(p.baseUrl)}</span></div>
        <div class="row"><span class="k">认证 / Key</span><span class="v">${escapeHtml(p.auth?.type || 'none')} · ${p.auth?.secretConfigured ? '已配置' : '未配置'}</span></div>
        <div class="row"><span class="k">模型</span><span class="v">可用 ${p.modelsAvailable ?? 0} / 发现 ${p.modelCount ?? 0}</span></div>
        <div class="row"><span class="k">期望状态</span><span class="v">${escapeHtml(stateLabel(p.desiredState))}</span></div>
        <div class="row"><span class="k">最近同步</span><span class="v">${escapeHtml(formatTime(p.lastSync))}</span></div>
        <div class="row"><span class="k">最近测试</span><span class="v">${p.lastTest ? `${escapeHtml(formatTime(p.lastTest))} · ${p.health?.ok ? '成功' : '失败'}` : '尚未测试'}</span></div>
        <div class="row"><span class="k">协议</span><span class="v">${protocolBadges(p.protocols)}</span></div>
        <div class="row"><span class="k">最近尝试</span><span class="v">${escapeHtml(formatTime(p.lastRefreshAttempt))}</span></div>
      </div>
      ${p.lastError ? `<div class="source-error">最近错误：${escapeHtml(p.lastError)}</div>` : ''}
      ${retry}
      ${manualModelsHtml(p)}
      <div class="card-actions">
        <button class="btn small" type="button" data-provider-action="${p.enabled ? 'disable' : 'enable'}" data-id="${escapeAttr(p.id)}" ${busy ? 'disabled' : ''}>${p.enabled ? '停用' : '启用'}</button>
        <button class="btn small primary" type="button" data-provider-action="${running ? 'stop' : 'start'}" data-id="${escapeAttr(p.id)}" ${busy || !p.enabled ? 'disabled' : ''}>${running ? '停止（逻辑）' : '启动（逻辑）'}</button>
        <button class="btn small" type="button" data-provider-action="test" data-id="${escapeAttr(p.id)}" ${busy ? 'disabled' : ''}>测试连接</button>
        <button class="btn small" type="button" data-provider-action="refresh" data-id="${escapeAttr(p.id)}" ${busy || !p.enabled || p.runtimeState === 'stopped' ? 'disabled' : ''}>同步模型</button>
        <button class="btn small" type="button" data-provider-action="add-model" data-id="${escapeAttr(p.id)}" ${busy ? 'disabled' : ''}>添加模型</button>
        <button class="btn small" type="button" data-provider-action="edit" data-id="${escapeAttr(p.id)}" ${busy ? 'disabled' : ''}>编辑</button>
        <button class="btn small danger" type="button" data-provider-action="delete" data-id="${escapeAttr(p.id)}" ${busy ? 'disabled' : ''}>删除</button>
        <label class="check-label"><input type="checkbox" data-provider-auto data-id="${escapeAttr(p.id)}" ${p.autoStart ? 'checked' : ''} ${busy ? 'disabled' : ''}> 自动启动</label>
      </div>
    </article>`;
  }

  // ---------------- Runtimes ----------------
  function renderRuntimes() {
    const root = $('runtime-cards');
    if (!root) return;
    if (!state.loaded.status) { root.innerHTML = initialLoadMessage(); return; }
    if (!state.runtimes.length) {
      root.innerHTML = '<div class="empty">还没有本地模型 Runtime。点击“新增本地 Runtime”选择 Ollama / LM Studio / vLLM / llama.cpp；可连接已有服务，也可配置 Gateway 托管进程。</div>';
      return;
    }
    root.innerHTML = state.runtimes.map((r) => runtimeCardHtml(r)).join('');
  }
  function runtimeBadges(r) {
    const connected = r.runtimeConnected === true || r.runtimeState === 'connected';
    return [
      enabledBadge(r.enabled),
      stateBadge(r.runtimeState, connected ? '已连接' : r.runtimeState === 'disconnected' ? '已断开' : null),
      healthBadge(r),
      retryBadge(r),
      r.autoStart ? badge('自动连接', 'info') : badge('手动连接', 'muted'),
      r.hosting?.enabled ? badge(`托管：${stateLabel(r.hosting.state || (r.hosting.owned ? 'running' : 'stopped'))}`, r.hosting.owned ? 'info' : 'muted', true) : badge('托管未配置', 'muted'),
    ].filter(Boolean).join('');
  }
  function runtimeCardHtml(r) {
    const busy = instanceBusy('runtime', r.id);
    const connected = r.runtimeConnected === true || r.runtimeState === 'connected';
    const caps = r.capabilities || {};
    const mgmt = caps.modelManagement || {};
    const hosting = r.hosting || {};
    const hostingEnabled = Boolean(hosting.enabled || hosting.managed);
    const tools = [];
    if (mgmt.info) tools.push(`<button class="btn small" type="button" data-runtime-model-action="info" data-id="${escapeAttr(r.id)}" ${busy ? 'disabled' : ''}>模型信息</button>`);
    if (mgmt.load) tools.push(`<button class="btn small" type="button" data-runtime-model-action="load" data-id="${escapeAttr(r.id)}" ${busy ? 'disabled' : ''}>加载模型</button>`);
    if (mgmt.unload) tools.push(`<button class="btn small" type="button" data-runtime-model-action="unload" data-id="${escapeAttr(r.id)}" ${busy ? 'disabled' : ''}>卸载模型</button>`);
    return `<article class="source-card ${busy ? 'is-busy' : ''}" data-runtime-card="${escapeAttr(r.id)}">
      <div class="source-head">
        <div>
          <div class="source-title"><h3>${escapeHtml(r.displayName)}</h3><span class="version-pill">${escapeHtml(r.id)}</span><span class="version-pill">${escapeHtml(r.preset)}</span></div>
          <div class="source-sub">${escapeHtml(r.vendor)} · 回环地址 ${escapeHtml(r.baseUrl)}</div>
          <div class="source-badges">${runtimeBadges(r)}</div>
        </div>
        <a class="btn small" data-detail href="/runtimes/${escapeAttr(r.id)}/">详情</a>
      </div>
      <div class="source-meta">
        <div class="row"><span class="k">模型</span><span class="v">可用 ${r.modelsAvailable ?? 0} / 发现 ${r.modelCount ?? 0}</span></div>
        <div class="row"><span class="k">期望状态</span><span class="v">${escapeHtml(stateLabel(r.desiredState))}</span></div>
        <div class="row"><span class="k">最近同步</span><span class="v">${escapeHtml(formatTime(r.lastSync))}</span></div>
        <div class="row"><span class="k">最近测试</span><span class="v">${r.lastTest ? `${escapeHtml(formatTime(r.lastTest))} · ${r.health?.ok ? '成功' : '失败'}` : '尚未测试'}</span></div>
        <div class="row"><span class="k">进程托管</span><span class="v">${hostingEnabled ? `${stateLabel(hosting.state || 'stopped')}${hosting.owned ? ` · 自有进程 PID ${hosting.pid ?? '—'}` : ' · 非 Gateway 自有'}${hosting.cleanupPending ? ' · 清理待完成' : ''}` : '未配置（仅连接已有服务）'}</span></div>
        <div class="row"><span class="k">退出原因</span><span class="v">${escapeHtml(hosting.exitReason || '—')}</span></div>
        <div class="row"><span class="k">协议</span><span class="v">${protocolBadges(r.protocols)}</span></div>
        <div class="row"><span class="k">模型管理</span><span class="v">${escapeHtml(Object.entries(mgmt).filter(([, v]) => v).map(([k]) => k).join(', ') || '无')}</span></div>
      </div>
      ${r.lastError ? `<div class="source-error">最近错误：${escapeHtml(r.lastError)}</div>` : ''}
      ${r.nextRetryAt && r.consecutiveFailures > 0 ? `<div class="note-box warn">自动重试：${escapeHtml(formatRetry(r.nextRetryAt))}（失败 ${r.consecutiveFailures} 次${r.circuitState === 'open' ? '，已熔断' : ''}）</div>` : ''}
      ${manualModelsHtml(r)}
      <div class="card-actions">
        <button class="btn small primary" type="button" data-runtime-action="${connected ? 'disconnect' : 'connect'}" data-id="${escapeAttr(r.id)}" ${busy || !r.enabled ? 'disabled' : ''} title="${connected ? '断开连接不会停止外部或托管 Runtime 进程' : '连接现有服务或启动并连接托管进程'}">${connected ? '断开连接' : '连接'}</button>
        <button class="btn small" type="button" data-runtime-action="test" data-id="${escapeAttr(r.id)}" ${busy ? 'disabled' : ''}>测试连接</button>
        <button class="btn small" type="button" data-runtime-action="refresh" data-id="${escapeAttr(r.id)}" ${busy || !connected ? 'disabled' : ''}>同步模型</button>
        <button class="btn small" type="button" data-runtime-action="add-model" data-id="${escapeAttr(r.id)}" ${busy ? 'disabled' : ''}>添加模型</button>
        ${hostingEnabled ? `<button class="btn small" type="button" data-runtime-action="host-start" data-id="${escapeAttr(r.id)}" ${busy || connected || hosting.cleanupPending ? 'disabled' : ''} title="启动 Gateway 自有的托管 Runtime 进程">启动托管进程</button>
        <button class="btn small warn" type="button" data-runtime-action="host-stop" data-id="${escapeAttr(r.id)}" ${busy || !hosting.owned ? 'disabled' : ''} title="仅停止 Gateway 创建并验证身份的进程，不影响外部 Runtime">停止托管进程</button>` : ''}
        <button class="btn small" type="button" data-runtime-action="edit" data-id="${escapeAttr(r.id)}" ${busy ? 'disabled' : ''}>编辑</button>
        <button class="btn small danger" type="button" data-runtime-action="delete" data-id="${escapeAttr(r.id)}" ${busy ? 'disabled' : ''}>删除</button>
        <button class="btn small" type="button" data-runtime-action="logs" data-id="${escapeAttr(r.id)}">查看日志</button>
        <label class="check-label"><input type="checkbox" data-runtime-auto data-id="${escapeAttr(r.id)}" ${r.autoStart ? 'checked' : ''} ${busy ? 'disabled' : ''}> 自动连接</label>
      </div>
      ${tools.length ? `<div class="inline-actions"><input class="runtime-model-input" data-runtime-input="${escapeAttr(r.id)}" type="text" placeholder="模型 ID（如 llama3:latest）" style="flex:1;min-width:160px;padding:6px 8px;border:1px solid var(--line);border-radius:8px;background:var(--panel)">${tools.join('')}</div>` : '<div class="hint">该 Runtime 未声明模型信息/加载/卸载能力。</div>'}
    </article>`;
  }

  // ---------------- Models table ----------------
  function populateProviderFilter() {
    const sel = $('model-provider');
    if (!sel || document.activeElement === sel) return;
    const current = sel.value;
    const sources = [];
    for (const w of state.workers) sources.push({ id: w.id, label: `${w.displayName} (${w.id})` });
    for (const p of state.providers) sources.push({ id: p.id, label: `${p.displayName} (${p.id})` });
    for (const r of state.runtimes) sources.push({ id: r.id, label: `${r.displayName} (${r.id})` });
    sel.innerHTML = '<option value="">全部来源</option>' + sources.map((s) => `<option value="${escapeAttr(s.id)}">${escapeHtml(s.label)}</option>`).join('');
    if (sources.some((s) => s.id === current)) sel.value = current;
  }
  function renderModelSummary() {
    const summary = state.modelsSummary || {};
    if ($('model-summary')) {
      const byType = summary.byType || {};
      $('model-summary').textContent = `共 ${summary.total ?? 0} 个模型（内核 ${byType['kernel-worker'] || 0} · 官方 API ${byType['cloud-api'] || 0} · 本地 Runtime ${byType['local-runtime'] || 0}），可用 ${summary.available ?? 0}，已启用 ${summary.enabled ?? 0}，不可用 ${summary.unavailable ?? 0}，stale ${summary.stale ?? 0}，最近更新：${formatTime(summary.updatedAt)}`;
    }
  }
  function renderModels() {
    const rows = $('model-rows');
    if (!rows) return;
    populateProviderFilter();
    renderModelSummary();
    if (!state.modelsLoaded && !state.modelsError) {
      rows.innerHTML = '<tr><td colspan="10" class="empty">读取模型目录中…</td></tr>';
      return;
    }
    if (state.modelsError && !state.modelsLoaded) {
      rows.innerHTML = `<tr><td colspan="10" class="empty is-error">读取模型目录失败：${escapeHtml(errorText(state.modelsError))}<div><button class="btn small" type="button" data-retry-models>重试</button></div></td></tr>`;
      return;
    }
    if (!state.models.length) {
      rows.innerHTML = '<tr><td colspan="10" class="empty">没有匹配的模型。请确认来源已启动/连接并同步模型，或调整筛选条件。</td></tr>';
      return;
    }
    rows.innerHTML = state.models.map((m) => {
      const disabled = m.enabled === false;
      const available = m.available && !m.stale && !disabled;
      const label = disabled ? '已禁用' : available ? '可用' : m.stale ? '数据过期' : '不可用';
      const tone = disabled ? 'muted' : available ? 'ok' : m.stale ? 'warn' : 'danger';
      return `<tr>
        <td class="mono">${escapeHtml(m.publicModelId)}</td>
        <td>${m.alias ? escapeHtml(m.alias) : '<span class="muted">—</span>'}</td>
        <td>${escapeHtml(m.providerId)}</td>
        <td>${escapeHtml(m.providerType || 'kernel-worker')}<div class="small muted">${escapeHtml(m.vendor || '—')}</div></td>
        <td class="mono">${escapeHtml(m.rawModelId)}</td>
        <td>${protocolBadges(m.protocols)}</td>
        <td><div class="cap-list">${capabilityBadges(m.capabilities)}</div></td>
        <td>${badge(label, tone, true)}<div class="small muted">${escapeHtml(formatTime(m.lastSeen))}</div></td>
        <td>${escapeHtml(m.metadataSource || 'unknown')}</td>
        <td><div class="inline-actions">
          <button class="btn small" type="button" data-toggle-model="${escapeAttr(m.publicModelId)}" data-enabled="${m.enabled ? '0' : '1'}">${m.enabled ? '禁用' : '启用'}</button>
          <button class="btn small" type="button" data-alias-model="${escapeAttr(m.publicModelId)}">别名</button>
        </div></td>
      </tr>`;
    }).join('');
  }

  // ---------------- Events / settings ----------------
  function renderEvents() {
    const data = state.status || {};
    const lines = [...(data.recentEvents || []), ...(data.events || [])];
    const eventsHtml = compactList(lines, '暂无事件');
    const errHtml = compactList(data.recentErrors || [], '暂无错误');
    for (const id of ['event-list', 'overview-events']) {
      const el = $(id);
      if (el) el.innerHTML = eventsHtml;
    }
    for (const id of ['recent-errors', 'overview-errors']) {
      const el = $(id);
      if (el) el.innerHTML = errHtml;
    }
  }
  function renderSettings() {
    const root = $('settings-info');
    if (!root) return;
    const g = state.gateway || {};
    const sec = state.security || {};
    const diag = diagnosticsViewModel();
    const rows = [
      ['Gateway 版本', g.version || '—'],
      ['监听地址', `${g.host || '127.0.0.1'}:${g.port || 18787}（仅回环）`],
      ['统一 API', g.apiBase || '—'],
      ['默认启动策略', 'Gateway 默认只启动自身；Worker / 官方 API / 本地 Runtime 的 autoStart 独立持久化，默认关闭'],
      ['管理认证', '单一管理员 Session Cookie（Path=/ · HttpOnly · SameSite=Strict）+ 登录限速'],
      ['CSRF', '管理写操作要求 X-AIGW-CSRF 会话令牌'],
      ['Provider 密钥存储', sec.providerSecretBackend || '加密密钥库'],
      ['本地 Runtime 监听', 'Runtime 自身 loopback HTTP 是内部依赖；只停止 Gateway 创建并验证身份的托管进程'],
      ['内核 Worker', 'stdio IPC，无 TCP Listener；gateway-managed 内部 HMAC 认证'],
      ['Agent 接入', '一个 Gateway Base URL、一个 Gateway API Key；/v1/models 只返回当前实际可用且启用的模型'],
      ['默认管理员凭据风险', '首次安装默认管理员密码为 admin；请在 data/secrets.json 修改后重启 Gateway，并注意本机访问安全'],
    ];
    root.innerHTML = rows.map(([k, v]) => `<div class="settings-row"><span>${escapeHtml(k)}</span><span>${escapeHtml(v)}</span></div>`).join('')
      + (diag.length ? `<div class="diagnostics-list" style="margin-top:10px">${diag.map((i) => `<div class="diagnostic-note ${i.tone === 'danger' ? 'is-danger' : i.tone === 'warn' ? 'is-warn' : ''}">${escapeHtml(i.text)}</div>`).join('')}</div>` : '');
  }

  // ---------------- Routing / detail ----------------
  const VIEW_ROUTES = {
    overview: '/', kernels: '/kernels', providers: '/providers', runtimes: '/runtimes',
    models: '/models', api: '/api', logs: '/logs', settings: '/settings',
  };
  const VIEW_TITLES = {
    overview: '总览', kernels: '内核管理', providers: '官方 API', runtimes: '本地模型',
    models: '模型目录', api: 'API 接入', logs: '日志与诊断', settings: '系统设置', detail: '详情', error: '页面错误',
  };
  function setActiveView(view) {
    state.activeView = view;
    if (view !== 'detail') {
      state.detailKind = null;
      state.detailId = null;
      state.detail = null;
    }
    $$('.view').forEach((el) => el.classList.toggle('active', el.dataset.panel === view));
    let navKey = view;
    if (view === 'detail') {
      if (state.detailKind === 'kernel') navKey = 'kernels';
      else if (state.detailKind === 'cloud') navKey = 'providers';
      else if (state.detailKind === 'runtime') navKey = 'runtimes';
    }
    $$('#main-nav .nav-item').forEach((a) => {
      const active = a.dataset.tab === navKey;
      a.classList.toggle('active', active);
      if (active) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
    });
    if ($('crumb-current')) {
      if (view === 'detail') {
        const name = state.detail?.worker?.displayName || state.detail?.provider?.displayName || state.detail?.runtime?.displayName || state.detailId || '详情';
        $('crumb-current').textContent = `${VIEW_TITLES[navKey] || '详情'} / ${name}`;
      } else {
        $('crumb-current').textContent = VIEW_TITLES[view] || '总览';
      }
    }
    document.title = `${VIEW_TITLES[view] || '控制台'} · AI Gateway Hub`;
    if (window.innerWidth <= 900) {
      $('app-shell')?.classList.remove('sidebar-open');
      if ($('sidebar-overlay')) $('sidebar-overlay').hidden = true;
    }
  }
  function navigate(path, { replace = false } = {}) {
    if (location.pathname === path) {
      applyRoute();
      return;
    }
    if (replace) history.replaceState({}, '', path); else history.pushState({}, '', path);
    applyRoute();
  }
  function renderRouteError(title, message, fallbackPath = '/', fallbackLabel = '返回总览') {
    setActiveView('error');
    const root = $('route-error');
    if (root) {
      root.innerHTML = `<div class="detail-head"><div><h2>${escapeHtml(title)}</h2><p class="page-desc">${escapeHtml(message)}</p></div><div class="detail-actions"><button class="btn primary" type="button" data-nav-path="${escapeAttr(fallbackPath)}">${escapeHtml(fallbackLabel)}</button><button class="btn" type="button" data-nav-path="/">返回总览</button></div></div>`;
    }
  }
  async function applyRoute() {
    if (!state.authenticated) return;
    const path = location.pathname;
    let m;
    if (path === '/' || path === '/index.html') { setActiveView('overview'); await refreshStatus({ silent: false }); return; }
    if ((m = /^\/kernels\/([a-z0-9-]+)\/?$/.exec(path))) {
      await openDetail('kernel', m[1]);
      return;
    }
    if ((m = /^\/runtimes\/([a-z0-9-]+)\/?$/.exec(path))) {
      await openDetail('runtime', m[1]);
      return;
    }
    if ((m = /^\/providers\/([a-z0-9-]+)\/?$/.exec(path))) {
      const id = m[1];
      const knownProvider = state.providers.some((p) => p.id === id);
      const knownRuntime = state.runtimes.some((r) => r.id === id);
      if (knownProvider) { await openDetail('cloud', id); return; }
      if (knownRuntime) { await openDetail('runtime', id); return; }
      const preset = state.presets.find((p) => p.id === id);
      if (preset) {
        setActiveView(preset.kind === 'local-runtime' ? 'runtimes' : 'providers');
        openEditor({ presetId: preset.id, kind: preset.kind });
        return;
      }
      // Could still be a configured provider not loaded yet; attempt detail.
      await openDetail('cloud', id);
      return;
    }
    const pathToList = {
      '/kernels': 'kernels', '/providers': 'providers', '/runtimes': 'runtimes',
      '/models': 'models', '/api': 'api', '/logs': 'logs', '/settings': 'settings',
    };
    if (pathToList[path]) {
      const view = pathToList[path];
      setActiveView(view);
      if (view === 'models') loadModels().catch(() => {});
      if (view === 'logs') renderConfigDiagnostics();
      if (view === 'providers' || view === 'runtimes' || view === 'kernels') refreshStatus({ silent: true });
      return;
    }
    if (path === '/' || path === '') { setActiveView('overview'); return; }
    renderRouteError('页面不存在', `未找到路径：${path}`, '/', '返回总览');
  }
  async function openDetail(kind, id, { silent = false } = {}) {
    if (silent && (state.detailRefreshing || state.editorOpen || instanceBusy(kind === 'kernel' ? 'worker' : kind === 'cloud' ? 'provider' : 'runtime', id))) return;
    state.detailKind = kind;
    state.detailId = id;
    if (!silent) {
      setActiveView('detail');
      const root = $('detail-content');
      if (root) root.innerHTML = '<div class="card"><div class="empty">加载详情中…</div></div>';
    }
    state.detailRefreshing = true;
    try {
      let detail;
      if (kind === 'kernel') {
        const data = await api(`/api/gateway/workers/${encodeURIComponent(id)}`);
        detail = { worker: data.worker, logs: data.logs || [], models: data.models || [], providerSummary: data.providerSummary || null };
      } else if (kind === 'cloud') {
        const [data, logs, models] = await Promise.all([
          api(`/api/gateway/providers/${encodeURIComponent(id)}`),
          api(`/api/gateway/providers/${encodeURIComponent(id)}/logs?lines=100`).catch(() => ({ lines: [] })),
          api(`/api/gateway/models?provider=${encodeURIComponent(id)}`).catch(() => ({ models: [] })),
        ]);
        if (data.provider?.kind === 'local-runtime') {
          state.detailRefreshing = false;
          return openDetail('runtime', id, { silent });
        }
        detail = { provider: data.provider, diagnostics: data.diagnostics || null, logs: logs.lines || [], models: models.models || [] };
      } else {
        const [data, logs, models] = await Promise.all([
          api(`/api/gateway/runtimes/${encodeURIComponent(id)}`),
          api(`/api/gateway/runtimes/${encodeURIComponent(id)}/logs?lines=100`).catch(() => ({ lines: [] })),
          api(`/api/gateway/models?provider=${encodeURIComponent(id)}`).catch(() => ({ models: [] })),
        ]);
        detail = { runtime: data.runtime, diagnostics: data.diagnostics || null, logs: logs.lines || [], models: models.models || [] };
      }
      state.detail = detail;
      if (state.activeView !== 'error' || !silent) setActiveView('detail');
      renderDetail();
    } catch (err) {
      if (err.status === 401) return;
      if (!silent || !state.detail) {
        setActiveView('detail');
        renderDetailError(kind, id, err);
      } else {
        state.lastStatusError = err;
        renderStaleBar();
      }
    } finally {
      state.detailRefreshing = false;
    }
  }
  async function refreshDetailSilent() {
    if (!state.detailKind || !state.detailId || !state.authenticated) return;
    if (state.editorOpen || state.detailRefreshing) return;
    await openDetail(state.detailKind, state.detailId, { silent: true });
  }
  function detailBackPath(kind = state.detailKind) {
    if (kind === 'kernel') return '/kernels';
    if (kind === 'runtime') return '/runtimes';
    return '/providers';
  }
  function renderDetailError(kind, id, err) {
    const root = $('detail-content');
    if (!root) return;
    const back = detailBackPath(kind);
    root.innerHTML = `<div class="card"><div class="detail-head">
      <div><h2>无法加载详情</h2><p class="page-desc">${escapeHtml(id)}：${escapeHtml(errorText(err))}</p></div>
      <div class="detail-actions"><button class="btn" type="button" data-detail-back="${escapeAttr(back)}">返回来源列表</button><button class="btn primary" type="button" data-detail-retry="${escapeAttr(kind)}:${escapeAttr(id)}">重试</button></div>
    </div></div>`;
    if (state.activeView === 'detail' && $('crumb-current')) $('crumb-current').textContent = `加载失败 / ${id}`;
  }
  function modelRowsCompact(models) {
    if (!models || !models.length) return '<div class="empty">暂无模型缓存；启动/连接该来源并同步模型后显示。</div>';
    return `<div class="table-wrap"><table class="data-table" style="min-width:620px"><thead><tr><th>公开模型 ID</th><th>别名</th><th>原始 ID</th><th>协议</th><th>状态</th><th>最近同步</th></tr></thead><tbody>${
      models.map((m) => {
        const disabled = m.enabled === false;
        const available = m.available && !m.stale && !disabled;
        const label = disabled ? '已禁用' : available ? '可用' : m.stale ? '数据过期' : '不可用';
        const tone = disabled ? 'muted' : available ? 'ok' : m.stale ? 'warn' : 'danger';
        return `<tr><td class="mono">${escapeHtml(m.publicModelId)}</td><td>${escapeHtml(m.alias || '—')}</td><td class="mono">${escapeHtml(m.rawModelId)}</td><td>${protocolBadges(m.protocols)}</td><td>${badge(label, tone, true)}</td><td>${escapeHtml(formatTime(m.lastSeen))}</td></tr>`;
      }).join('')
    }</tbody></table></div>`;
  }
  function detailSection(title, content) {
    return `<section class="card detail-card"><h2>${escapeHtml(title)}</h2>${content}</section>`;
  }
  function renderDetail() {
    const root = $('detail-content');
    if (!root || !state.detail) return;
    if (state.detailKind === 'kernel') return renderKernelDetail(root, state.detail);
    if (state.detailKind === 'cloud') return renderCloudDetail(root, state.detail);
    return renderRuntimeDetail(root, state.detail);
  }
  function kvGrid(items) {
    return `<div class="info-grid">${items.map(([k, v]) => `<div class="info-item"><div class="k">${escapeHtml(k)}</div><div class="v">${v}</div></div>`).join('')}</div>`;
  }
  function renderKernelDetail(root, data) {
    const w = data.worker;
    const busy = instanceBusy('worker', w.id);
    root.innerHTML = `
      <div class="detail-head">
        <div><h1 class="page-title">内核详情 · ${escapeHtml(w.displayName)}</h1><p class="page-desc">ID：${escapeHtml(w.id)} · stdio IPC 内核 Worker（无 TCP Listener）</p><div class="source-badges">${enabledBadge(w.enabled)}${stateBadge(w.process)}${stateBadge(w.ipc)}${healthBadge(w)}${w.autoStart ? badge('自动启动', 'info') : badge('手动启动', 'muted')}</div></div>
        <div class="detail-actions"><button class="btn" type="button" data-detail-back="${escapeAttr(detailBackPath('kernel'))}">返回内核列表</button><a class="btn" href="${escapeAttr(w.adminPrefix)}">打开原管理面板</a><button class="btn small" type="button" data-worker-action="logs" data-id="${escapeAttr(w.id)}">查看日志</button></div>
      </div>
      ${w.lastError ? `<div class="source-error" style="margin-bottom:12px">最近错误：${escapeHtml(w.lastError)}</div>` : ''}
      <section class="card detail-card"><h2>快捷操作</h2>
        <div class="card-actions">
          <button class="btn small primary" type="button" data-worker-action="start" data-id="${escapeAttr(w.id)}" ${busy || !w.enabled || (w.process === 'running' && w.ipc === 'ready') ? 'disabled' : ''}>启动</button>
          <button class="btn small" type="button" data-worker-action="stop" data-id="${escapeAttr(w.id)}" ${busy || w.process === 'stopped' || w.process === 'stopping' ? 'disabled' : ''}>停止</button>
          <button class="btn small" type="button" data-worker-action="restart" data-id="${escapeAttr(w.id)}" ${busy || !w.enabled ? 'disabled' : ''}>重启</button>
          <button class="btn small" type="button" data-worker-action="refresh-models" data-id="${escapeAttr(w.id)}" ${busy || w.process !== 'running' || w.ipc !== 'ready' ? 'disabled' : ''}>同步模型</button>
          <label class="check-label"><input type="checkbox" data-worker-auto data-id="${escapeAttr(w.id)}" ${w.autoStart ? 'checked' : ''} ${busy ? 'disabled' : ''}> 自动启动</label>
          <span class="hint" style="margin:0">启动成功的标准是进程 running 且 IPC ready；停止失败会保留进程与错误状态，不会伪报成功。</span>
        </div>
      </section>
      <section class="card detail-card"><h2>运行状态</h2>${kvGrid([
        ['版本', escapeHtml(w.version || '—')], ['PID', `<span class="mono">${w.pid ?? '—'}</span>`],
        ['进程 / IPC / API', `${escapeHtml(stateLabel(w.process))} / ${escapeHtml(stateLabel(w.ipc))} / ${escapeHtml(stateLabel(w.api))}`],
        ['期望 / 运行时状态', `${escapeHtml(stateLabel(w.desiredState))} / ${escapeHtml(stateLabel(w.runtimeState))}`],
        ['账号', escapeHtml(w.accounts?.count != null ? `${w.accounts.count} 个（${w.accounts.state}）` : stateLabel(w.accounts?.state))],
        ['可用模型', String(w.modelsAvailable ?? w.routes?.modelCount ?? 0)],
        ['最近同步', escapeHtml(formatTime(w.routes?.lastSync))],
        ['协议', protocolBadges(w.protocols)],
        ['数据目录', `<span class="mono">${escapeHtml(w.dataDir || '—')}</span>`],
        ['托管模式', w.gatewayManaged ? 'Gateway-managed（内部 HMAC）' : '原生独立模式'],
        ['Worker Key', w.workerApiKeyConfigured ? '已配置（不回显）' : '未配置'],
        ['健康检查', escapeHtml(formatTime(w.healthCheckedAt))],
      ])}</section>
      ${detailSection('模型', modelRowsCompact(data.models || []))}
      ${detailSection('最近日志', `<pre class="log-content">${escapeHtml((data.logs || []).join('\n') || '暂无日志')}</pre>`)}
    `;
  }
  function renderCloudDetail(root, { provider: p, logs, models }) {
    const busy = instanceBusy('provider', p.id);
    const running = ['running', 'starting'].includes(p.runtimeState);
    root.innerHTML = `
      <div class="detail-head">
        <div><h1 class="page-title">官方 API 详情 · ${escapeHtml(p.displayName)}</h1><p class="page-desc">ID：${escapeHtml(p.id)} · 预设 ${escapeHtml(p.preset)} · 逻辑生命周期（Node 主进程内，不创建独立 OS 进程）</p><div class="source-badges">${providerBadges(p)}</div></div>
        <div class="detail-actions"><button class="btn" type="button" data-detail-back="${escapeAttr(detailBackPath('cloud'))}">返回官方 API 列表</button><button class="btn small" type="button" data-provider-action="edit" data-id="${escapeAttr(p.id)}">编辑</button><button class="btn small danger" type="button" data-provider-action="delete" data-id="${escapeAttr(p.id)}">删除</button></div>
      </div>
      <div class="note-box info" style="margin-bottom:12px">说明：官方 API 不创建独立 OS 进程。“启动”仅表示允许该实例参与模型目录与路由，并在 Node 主进程内执行逻辑刷新；“停止”表示退出路由；测试连接只调用非计费模型列表/健康接口，不自动发起推理。</div>
      ${p.lastError ? `<div class="source-error" style="margin-bottom:12px">最近错误：${escapeHtml(p.lastError)}</div>` : ''}
      <section class="card detail-card"><h2>快捷操作</h2>
        <div class="card-actions">
          <button class="btn small" type="button" data-provider-action="${p.enabled ? 'disable' : 'enable'}" data-id="${escapeAttr(p.id)}" ${busy ? 'disabled' : ''}>${p.enabled ? '停用' : '启用'}</button>
          <button class="btn small primary" type="button" data-provider-action="${running ? 'stop' : 'start'}" data-id="${escapeAttr(p.id)}" ${busy || !p.enabled ? 'disabled' : ''}>${running ? '停止（逻辑）' : '启动（逻辑）'}</button>
          <button class="btn small" type="button" data-provider-action="test" data-id="${escapeAttr(p.id)}" ${busy ? 'disabled' : ''}>测试连接</button>
          <button class="btn small" type="button" data-provider-action="refresh" data-id="${escapeAttr(p.id)}" ${busy || !p.enabled || p.runtimeState === 'stopped' ? 'disabled' : ''}>同步模型</button>
          <button class="btn small" type="button" data-provider-action="add-model" data-id="${escapeAttr(p.id)}" ${busy ? 'disabled' : ''}>添加手动模型</button>
          <label class="check-label"><input type="checkbox" data-provider-auto data-id="${escapeAttr(p.id)}" ${p.autoStart ? 'checked' : ''} ${busy ? 'disabled' : ''}> 自动启动</label>
        </div>
      </section>
      <section class="card detail-card"><h2>实例信息</h2>${kvGrid([
        ['厂商 / 预设', `${escapeHtml(p.vendor)} / ${escapeHtml(p.preset)}`],
        ['Base URL', `<span class="mono">${escapeHtml(p.baseUrl)}</span>`],
        ['认证 / Key', `${escapeHtml(p.auth?.type || 'none')} · ${p.auth?.secretConfigured ? '密钥已配置（不回显）' : '未配置密钥'}`],
        ['启用状态', p.enabled ? '已启用' : '已停用'],
        ['逻辑状态', `${escapeHtml(stateLabel(p.runtimeState))}（期望：${escapeHtml(stateLabel(p.desiredState))}）`],
        ['健康', healthBadge(p).replace(/class="[^"]*"/, 'class="state-line"')],
        ['自动启动', p.autoStart ? '是' : '否'],
        ['熔断 / 重试', `${escapeHtml(stateLabel(p.circuitState || 'closed'))}${p.nextRetryAt ? ` · ${escapeHtml(formatRetry(p.nextRetryAt))}` : ''} · 连续失败 ${p.consecutiveFailures ?? 0} 次`],
        ['模型', `可用 ${p.modelsAvailable ?? 0} / 发现 ${p.modelCount ?? 0}`],
        ['最近同步', escapeHtml(formatTime(p.lastSync))],
        ['最近尝试', escapeHtml(formatTime(p.lastRefreshAttempt))],
        ['最近测试', p.lastTest ? `${escapeHtml(formatTime(p.lastTest))} · ${p.health?.ok ? '成功' : '失败'}` : '尚未测试'],
        ['协议', protocolBadges(p.protocols)],
        ['模型发现', `${escapeHtml(p.modelDiscovery?.mode || 'api')} ${escapeHtml(p.modelDiscovery?.path || '')}`],
        ['超时 / 流式空闲', `${p.timeoutMs ?? '—'}ms / ${p.streamIdleTimeoutMs ?? '—'}ms`],
      ])}</section>
      ${manualModelsHtml(p)}
      ${detailSection('模型', modelRowsCompact(models || []))}
      ${detailSection('操作日志', `<pre class="log-content">${escapeHtml((logs || []).join('\n') || '暂无日志')}</pre>`)}
    `;
  }
  function renderRuntimeDetail(root, { runtime: r, logs, models }) {
    const busy = instanceBusy('runtime', r.id);
    const connected = r.runtimeConnected === true || r.runtimeState === 'connected';
    const hosting = r.hosting || {};
    const hostingEnabled = Boolean(hosting.enabled || hosting.managed);
    const mgmt = r.capabilities?.modelManagement || {};
    const tools = [];
    if (mgmt.info) tools.push(`<button class="btn small" type="button" data-runtime-model-action="info" data-id="${escapeAttr(r.id)}" ${busy ? 'disabled' : ''}>模型信息</button>`);
    if (mgmt.load) tools.push(`<button class="btn small" type="button" data-runtime-model-action="load" data-id="${escapeAttr(r.id)}" ${busy ? 'disabled' : ''}>加载模型</button>`);
    if (mgmt.unload) tools.push(`<button class="btn small" type="button" data-runtime-model-action="unload" data-id="${escapeAttr(r.id)}" ${busy ? 'disabled' : ''}>卸载模型</button>`);
    root.innerHTML = `
      <div class="detail-head">
        <div><h1 class="page-title">本地 Runtime 详情 · ${escapeHtml(r.displayName)}</h1><p class="page-desc">ID：${escapeHtml(r.id)} · 预设 ${escapeHtml(r.preset)} · 回环地址 ${escapeHtml(r.baseUrl)}</p><div class="source-badges">${runtimeBadges(r)}</div></div>
        <div class="detail-actions"><button class="btn" type="button" data-detail-back="${escapeAttr(detailBackPath('runtime'))}">返回本地模型列表</button><button class="btn small" type="button" data-runtime-action="edit" data-id="${escapeAttr(r.id)}">编辑</button><button class="btn small danger" type="button" data-runtime-action="delete" data-id="${escapeAttr(r.id)}">删除</button></div>
      </div>
      ${r.lastError ? `<div class="source-error" style="margin-bottom:12px">最近错误：${escapeHtml(r.lastError)}</div>` : ''}
      <div class="note-box info" style="margin-bottom:12px">“断开连接”只让 Gateway 停止路由该 Runtime，不会停止外部或托管进程；“停止托管进程”只会停止 Gateway 自己创建并通过 PID、可执行路径、创建时间验证的进程，不影响用户手动启动的外部 Runtime。</div>
      <section class="card detail-card"><h2>快捷操作</h2>
        <div class="card-actions">
          <button class="btn small primary" type="button" data-runtime-action="${connected ? 'disconnect' : 'connect'}" data-id="${escapeAttr(r.id)}" ${busy || !r.enabled ? 'disabled' : ''}>${connected ? '断开连接（不停止进程）' : '连接'}</button>
          <button class="btn small" type="button" data-runtime-action="test" data-id="${escapeAttr(r.id)}" ${busy ? 'disabled' : ''}>测试连接</button>
          <button class="btn small" type="button" data-runtime-action="refresh" data-id="${escapeAttr(r.id)}" ${busy || !connected ? 'disabled' : ''}>同步模型</button>
          <button class="btn small" type="button" data-runtime-action="add-model" data-id="${escapeAttr(r.id)}" ${busy ? 'disabled' : ''}>添加手动模型</button>
          ${hostingEnabled ? `<button class="btn small" type="button" data-runtime-action="host-start" data-id="${escapeAttr(r.id)}" ${busy || connected || hosting.cleanupPending ? 'disabled' : ''}>启动托管进程</button><button class="btn small warn" type="button" data-runtime-action="host-stop" data-id="${escapeAttr(r.id)}" ${busy || !hosting.owned ? 'disabled' : ''}>停止托管进程（仅自有）</button>` : ''}
          <button class="btn small" type="button" data-runtime-action="logs" data-id="${escapeAttr(r.id)}">查看日志</button>
          <label class="check-label"><input type="checkbox" data-runtime-auto data-id="${escapeAttr(r.id)}" ${r.autoStart ? 'checked' : ''} ${busy ? 'disabled' : ''}> 自动连接</label>
        </div>
        ${tools.length ? `<div class="inline-actions" style="margin-top:10px"><input class="runtime-model-input" data-runtime-input="${escapeAttr(r.id)}" type="text" placeholder="模型 ID（如 llama3:latest）" style="flex:1;min-width:180px;padding:6px 8px;border:1px solid var(--line);border-radius:8px;background:var(--panel)">${tools.join('')}</div>` : ''}
      </section>
      <section class="card detail-card"><h2>连接与托管</h2>${kvGrid([
        ['Base URL', `<span class="mono">${escapeHtml(r.baseUrl)}</span>`],
        ['启用 / 自动连接', `${r.enabled ? '已启用' : '已停用'} / ${r.autoStart ? '是' : '否'}`],
        ['状态', `${escapeHtml(stateLabel(r.runtimeState))}（期望：${escapeHtml(stateLabel(r.desiredState))}）`],
        ['健康', `${r.health?.ok === true ? '健康' : r.health?.ok === false ? '异常' : '未检查'}${r.health?.latencyMs != null ? ` · ${r.health.latencyMs}ms` : ''}`],
        ['模型', `可用 ${r.modelsAvailable ?? 0} / 发现 ${r.modelCount ?? 0}`],
        ['最近同步', escapeHtml(formatTime(r.lastSync))],
        ['最近测试', r.lastTest ? `${escapeHtml(formatTime(r.lastTest))} · ${r.health?.ok ? '成功' : '失败'}` : '尚未测试'],
        ['超时 / 流式空闲', `${r.timeoutMs ?? '—'}ms / ${r.streamIdleTimeoutMs ?? '—'}ms`],
      ])}</section>
      <section class="card detail-card"><h2>进程托管</h2>${hostingEnabled ? kvGrid([
        ['托管配置', '已启用'],
        ['托管状态', `${escapeHtml(stateLabel(hosting.state || 'stopped'))}${hosting.cleanupPending ? '（清理待完成）' : ''}`],
        ['Gateway 自有进程', hosting.owned ? '是' : '否'],
        ['PID', `<span class="mono">${hosting.pid ?? '—'}</span>`],
        ['进程启动时间', escapeHtml(formatTime(hosting.startedAt))],
        ['退出码 / 原因', `${hosting.exitCode ?? '—'} / ${escapeHtml(hosting.exitReason || '—')}`],
        ['可执行文件', `<span class="mono">${escapeHtml(hosting.command || '—')}</span>`],
        ['启动参数', `<span class="mono">${escapeHtml((hosting.args || []).join(' ') || '—')}</span>`],
        ['工作目录', `<span class="mono">${escapeHtml(hosting.cwd || '.')}</span>`],
        ['环境变量引用名', escapeHtml((hosting.envRefNames || []).join(', ') || '—')],
        ['就绪 / 停止超时', `${hosting.readyTimeoutMs ?? '—'}ms / ${hosting.stopTimeoutMs ?? '—'}ms`],
      ]) : '<div class="empty">此 Runtime 未配置进程托管，仅连接已有回环服务。</div>'}
      </section>
      ${manualModelsHtml(r)}
      ${detailSection('模型', modelRowsCompact(models || []))}
      ${detailSection('最近日志', `<pre class="log-content">${escapeHtml((logs || []).join('\n') || '暂无日志')}</pre>`)}
    `;
  }

  // ---------------- Editor ----------------
  function presetById(id) { return state.presets.find((p) => p.id === id) || null; }
  function renderPresetFields(preset, provider = null) {
    const root = $('provider-dynamic-fields');
    if (!root || !preset) return;
    const fields = [...(preset.fields || [])];
    const hasBase = fields.some((f) => f.name === 'baseUrl');
    if (!hasBase && preset.id !== 'azure-openai') {
      fields.push({ name: 'baseUrl', label: 'Base URL', type: 'text', required: true, default: preset.baseUrl || '', help: preset.id === 'dashscope' ? '随地域自动填充；手动覆盖时不得与地域冲突。' : '默认已按官方文档预填，可按需修改。' });
    }
    root.innerHTML = fields.map((f) => {
      const id = `pf-${f.name}`;
      let value = '';
      if (provider) value = f.name === 'baseUrl' ? (provider.baseUrl ?? '') : (provider[f.name] ?? '');
      if (value === '' || value === undefined || value === null) value = f.default ?? '';
      if (f.type === 'select') {
        const opts = (f.options || []).map((o) => `<option value="${escapeAttr(o.value)}" ${String(o.value) === String(value) ? 'selected' : ''}>${escapeHtml(o.label)}</option>`).join('');
        return `<label class="field"><span>${escapeHtml(f.label)}${f.required ? ' *' : ''}</span><select id="${id}" data-preset-field="${escapeAttr(f.name)}">${opts}</select>${f.help ? `<span class="hint">${escapeHtml(f.help)}</span>` : ''}</label>`;
      }
      return `<label class="field"><span>${escapeHtml(f.label)}${f.required ? ' *' : ''}</span><input id="${id}" data-preset-field="${escapeAttr(f.name)}" type="${escapeAttr(f.type || 'text')}" value="${escapeAttr(value)}" placeholder="${escapeAttr(f.placeholder || '')}" ${f.required ? 'required' : ''}>${f.help ? `<span class="hint">${escapeHtml(f.help)}</span>` : ''}</label>`;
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
    root.innerHTML = all.map((p) => `<label><input type="checkbox" value="${escapeAttr(p)}" ${selected.has(p) ? 'checked' : ''}> ${escapeHtml(p)}${optional.has(p) ? ' <span class="muted">(可选)</span>' : ''}</label>`).join('');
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
    if ($('provider-hosting-ready-timeout')) $('provider-hosting-ready-timeout').value = h.readyTimeoutMs || 30000;
    if ($('provider-hosting-stop-timeout')) $('provider-hosting-stop-timeout').value = h.stopTimeoutMs || 5000;
    if ($('provider-hosting-env')) $('provider-hosting-env').value = Object.entries(h.env && typeof h.env === 'object' ? h.env : {}).map(([k, v]) => `${k}=${v}`).join('\n');
    if ($('provider-hosting-env-refs')) $('provider-hosting-env-refs').value = Object.entries(h.envRefs && typeof h.envRefs === 'object' ? h.envRefs : {}).map(([k, v]) => `${k}=${v}`).join('\n');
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
    if ($('provider-stream-idle-timeout')) $('provider-stream-idle-timeout').value = provider?.streamIdleTimeoutMs || '';
    if ($('provider-manual-models')) $('provider-manual-models').value = (provider?.manualModels || []).map((m) => m.id).join('\n');
    if ($('provider-display-name') && !provider) $('provider-display-name').value = preset.displayName || '';
    if ($('provider-id')) $('provider-id').disabled = Boolean(provider);
  }
  function openEditor({ presetId = null, provider = null, kind = null } = {}) {
    const modal = $('provider-editor');
    if (!modal) return;
    state.editingProvider = provider || null;
    state.editorKind = provider?.kind || kind || 'cloud-api';
    state.editorOpen = true;
    modal.classList.remove('hidden');
    $('editor-title').textContent = provider ? `编辑模型来源 · ${provider.id}` : (state.editorKind === 'local-runtime' ? '新增本地 Runtime' : '新增官方 API Provider');
    $('provider-form-error').textContent = '';
    const defPreset = provider?.preset || presetId || (state.editorKind === 'local-runtime' ? 'ollama' : 'openai');
    populatePresetSelect();
    if ($('provider-preset')) $('provider-preset').value = defPreset;
    const preset = presetById(defPreset);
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
    setTimeout(() => $('provider-preset')?.focus(), 20);
  }
  function closeEditor() {
    if (state.editorSaving) return;
    $('provider-editor')?.classList.add('hidden');
    state.editingProvider = null;
    state.editorOpen = false;
  }
  function parseKeyValueLines(text, example) {
    const out = {};
    for (const raw of String(text || '').split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      const idx = line.indexOf('=');
      if (idx <= 0) throw new Error(`格式应为 NAME=value（${example}）：${line}`);
      const name = line.slice(0, idx).trim();
      out[name] = line.slice(idx + 1).trim();
    }
    return out;
  }
  function readProviderForm() {
    const presetId = $('provider-preset')?.value;
    const preset = presetById(presetId);
    if (!preset) throw new Error('请选择预设');
    const timeoutMs = Number($('provider-timeout')?.value);
    const idleRaw = $('provider-stream-idle-timeout')?.value.trim();
    const payload = {
      preset: presetId,
      displayName: $('provider-display-name')?.value.trim() || preset.displayName,
      enabled: $('provider-enabled')?.value !== '0',
      autoStart: $('provider-auto-start')?.value === '1',
      auth: {
        type: $('provider-auth-type')?.value || preset.auth?.type || 'none',
        headerName: $('provider-auth-header')?.value.trim() || '',
      },
      protocols: $$('#provider-protocols input[type=checkbox]:checked').map((x) => x.value),
      modelDiscovery: {
        mode: $('provider-discovery-mode')?.value || 'api',
        path: $('provider-discovery-path')?.value.trim() || '',
      },
      timeoutMs,
      manualModels: ($('provider-manual-models')?.value || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
        .map((id) => {
          const existing = state.editingProvider?.manualModels?.find((m) => m.id === id);
          return existing ? { id, protocols: existing.protocols, capabilities: existing.capabilities } : { id };
        }),
    };
    if (idleRaw) payload.streamIdleTimeoutMs = Number(idleRaw);
    if (preset.kind === 'local-runtime') {
      const existingH = state.editingProvider?.hosting || {};
      payload.hosting = {
        enabled: Boolean($('provider-hosting-enabled')?.checked),
        command: $('provider-hosting-command')?.value.trim() || '',
        args: ($('provider-hosting-args')?.value || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
        cwd: $('provider-hosting-cwd')?.value.trim() || '.',
        env: parseKeyValueLines($('provider-hosting-env')?.value || '', '非敏感 value'),
        envRefs: parseKeyValueLines($('provider-hosting-env-refs')?.value || '', 'vault:...'),
        readyTimeoutMs: Number($('provider-hosting-ready-timeout')?.value || existingH.readyTimeoutMs || 30000),
        stopTimeoutMs: Number($('provider-hosting-stop-timeout')?.value || existingH.stopTimeoutMs || 5000),
      };
    }
    const idInput = $('provider-id')?.value.trim();
    if (idInput && !state.editingProvider) payload.id = idInput;
    $$('#provider-dynamic-fields [data-preset-field]').forEach((el) => { payload[el.dataset.presetField] = el.value; });
    const apiKey = $('provider-api-key')?.value;
    if (apiKey) payload.apiKey = apiKey;
    if ($('provider-clear-key')?.checked) payload.clearApiKey = true;
    return payload;
  }
  async function saveProvider(ev) {
    ev.preventDefault();
    if (state.editorSaving) return;
    const errEl = $('provider-form-error');
    if (errEl) errEl.textContent = '';
    let payload;
    try { payload = readProviderForm(); } catch (err) { if (errEl) errEl.textContent = err.message; return; }
    const editing = state.editingProvider;
    state.editorSaving = true;
    const btn = $('btn-provider-save');
    if (btn) { btn.disabled = true; btn.textContent = '保存中…'; }
    const result = await performOperation({
      key: `editor:${editing ? editing.id : 'new'}`, kind: editing ? (editing.kind === 'local-runtime' ? 'runtime' : 'provider') : 'editor',
      id: editing?.id || 'new', action: 'save', label: editing ? `保存配置 · ${editing.id}` : '新增模型来源', stage: '正在写入配置与加密密钥库',
    }, async ({ setStage, signal }) => {
      setStage('正在验证并写入配置');
      return editing
        ? api(`/api/gateway/providers/${encodeURIComponent(editing.id)}`, { method: 'PUT', body: payload, signal })
        : api('/api/gateway/providers', { method: 'POST', body: payload, signal });
    });
    state.editorSaving = false;
    if (btn) { btn.disabled = false; btn.textContent = '保存配置'; }
    if (!result.ok) {
      const msg = errorText(result.error);
      if (errEl) errEl.textContent = msg;
      showToast(`保存失败：${msg}`, true);
      return;
    }
    if ($('provider-api-key')) $('provider-api-key').value = '';
    showToast(editing ? `实例 ${editing.id} 已更新` : '模型来源已保存');
    closeEditor();
    await refreshStatus({ silent: true });
    await loadModels({ silent: true }).catch(() => {});
    if (state.detailId && !state.editorOpen) refreshDetailSilent();
  }
  function promptDialog({ title = '输入', label = '内容', value = '', placeholder = '' } = {}) {
    return new Promise((resolve) => {
      const modal = $('prompt-modal');
      if (!modal) { resolve(window.prompt(label, value)); return; }
      state.promptResolver = resolve;
      $('prompt-title').textContent = title;
      $('prompt-label').textContent = label;
      $('prompt-input').placeholder = placeholder;
      $('prompt-input').value = value;
      modal.classList.remove('hidden');
      setTimeout(() => { $('prompt-input')?.focus(); $('prompt-input')?.select(); }, 20);
    });
  }
  function closePrompt(value) {
    $('prompt-modal')?.classList.add('hidden');
    const resolver = state.promptResolver;
    state.promptResolver = null;
    if (resolver) resolver(value);
  }

  // ---------------- Actions ----------------
  function actionLabel(action, id) {
    const map = {
      start: '启动', stop: '停止', restart: '重启', 'refresh-models': '同步模型',
      refresh: '同步模型', test: '测试连接', enable: '启用', disable: '停用',
      connect: '连接', disconnect: '断开连接', 'host-start': '启动托管进程', 'host-stop': '停止托管进程',
      'auto-start': '设置自动启动', delete: '删除实例', 'add-model': '添加手动模型',
    };
    return `${map[action] || action} · ${id}`;
  }
  async function afterMutation({ models = false } = {}) {
    await refreshStatus({ silent: true });
    if (models) await loadModels({ silent: true }).catch(() => {});
    if (state.activeView === 'detail' && state.detailKind && state.detailId && !state.editorOpen) await refreshDetailSilent();
    renderCardsForCurrentView();
  }
  async function workerAction(action, id) {
    if (action === 'logs') { await openLogs('worker', id); return; }
    const stages = {
      start: '正在启动 Worker 进程并等待 IPC ready',
      stop: '正在安全停止 Worker 并确认进程退出',
      restart: '正在重启 Worker 并等待 IPC ready',
      'refresh-models': '正在读取 Worker 模型列表',
    };
    const result = await performOperation({
      key: `worker:${id}:${action}`, kind: 'worker', id, action,
      label: actionLabel(action, id), stage: stages[action] || '正在执行 Worker 操作',
      cancellable: action === 'refresh-models',
    }, async ({ signal }) => api(`/api/gateway/workers/${encodeURIComponent(id)}/${action}`, { method: 'POST', body: {}, signal }));
    if (result.ok) {
      const w = result.value?.worker || result.value?.status;
      showToast(`${id} ${action} 成功${w?.process ? `：进程 ${stateLabel(w.process)} · IPC ${stateLabel(w.ipc)}` : ''}`);
    } else if (!result.cancelled) {
      showToast(`${id} ${action === 'refresh-models' ? '同步模型' : action} 失败：${errorText(result.error)}`, true);
    } else {
      showToast('已取消客户端等待；服务端操作可能仍在完成');
    }
    await afterMutation({ models: true });
  }
  async function providerAction(action, id) {
    const p = state.providers.find((x) => x.id === id) || (state.detail?.provider?.id === id ? state.detail.provider : null);
    if (!p && action !== 'delete' && action !== 'save') { showToast(`未找到 Provider ${id}`, true); return; }
    if (action === 'edit') { openEditor({ provider: p }); return; }
    if (action === 'logs') { await openLogs('provider', id); return; }
    if (action === 'add-model') {
      const modelId = await promptDialog({ title: '添加手动模型', label: '原始模型 ID（可包含 /）', placeholder: '例如 deepseek-chat' });
      if (modelId === null || !modelId.trim()) return;
      const result = await performOperation({
        key: `provider:${id}:add-model`, kind: 'provider', id, action: 'add-model',
        label: actionLabel('add-model', id), stage: '正在保存手动模型并同步模型目录',
      }, async ({ signal }) => api(`/api/gateway/providers/${encodeURIComponent(id)}/models`, { method: 'POST', body: { id: modelId.trim() }, signal }));
      if (result.ok) showToast(`已添加模型 ${modelId.trim()}`); else if (!result.cancelled) showToast(`添加失败：${errorText(result.error)}`, true);
      await afterMutation({ models: true });
      return;
    }
    if (action === 'delete') {
      if (!confirm(`确定删除 Provider「${p?.displayName || id}」(${id})？其配置、加密存储的 API Key 引用和模型目录映射将被移除。`)) return;
      const result = await performOperation({
        key: `provider:${id}:delete`, kind: 'provider', id, action: 'delete',
        label: actionLabel('delete', id), stage: '正在删除实例配置与密钥引用',
      }, async ({ signal }) => api(`/api/gateway/providers/${encodeURIComponent(id)}`, { method: 'DELETE', signal }));
      if (result.ok) {
        showToast(`Provider ${id} 已删除`);
        if (state.detailId === id) navigate('/providers');
      } else if (!result.cancelled) showToast(`删除失败：${errorText(result.error)}`, true);
      await afterMutation({ models: true });
      return;
    }
    const endpointMap = {
      start: 'start', stop: 'stop', enable: 'enable', disable: 'disable',
      test: 'test', refresh: 'refresh-models', 'auto-start': 'auto-start',
    };
    const ep = endpointMap[action] || action;
    const stages = {
      start: '正在启动逻辑生命周期并刷新模型目录', stop: '正在停止逻辑生命周期并标记模型不可用',
      enable: '正在启用实例并刷新模型目录', disable: '正在停用实例并标记模型不可用',
      test: '正在测试连接（仅非计费模型列表/健康接口）', refresh: '正在获取模型列表',
    };
    const result = await performOperation({
      key: `provider:${id}:${action}`, kind: 'provider', id, action,
      label: actionLabel(action, id), stage: stages[action] || '正在执行 Provider 操作',
      cancellable: action === 'test' || action === 'refresh',
    }, async ({ setStage, signal }) => {
      const body = action === 'auto-start' ? { autoStart: true } : {};
      if (action === 'auto-start') throw new Error('内部错误：auto-start 由勾选框处理');
      setStage(stages[action] || '正在执行操作');
      return api(`/api/gateway/providers/${encodeURIComponent(id)}/${ep}`, { method: 'POST', body, signal });
    });
    if (result.ok) {
      const value = result.value || {};
      if (action === 'test') showToast(`${id} 测试连接成功：${value.latencyMs ?? '—'}ms，模型 ${value.modelCount ?? 0} 个`);
      else if (action === 'refresh') showToast(`${id} 模型同步完成：${value.modelCount ?? 0} 个`);
      else showToast(`${id} ${actionLabel(action, id)} 成功（${stateLabel(value.provider?.runtimeState || value.status?.runtimeState)}）`);
    } else if (!result.cancelled) {
      showToast(`${id} ${actionLabel(action, id)} 失败：${errorText(result.error)}`, true);
    } else {
      showToast('已取消客户端等待；服务端操作可能仍在完成');
    }
    await afterMutation({ models: true });
  }
  async function runtimeAction(action, id) {
    const r = state.runtimes.find((x) => x.id === id) || (state.detail?.runtime?.id === id ? state.detail.runtime : null);
    if (!r && action !== 'delete') { showToast(`未找到 Runtime ${id}`, true); return; }
    if (action === 'edit') { openEditor({ provider: r }); return; }
    if (action === 'logs') { await openLogs('runtime', id); return; }
    if (action === 'add-model') {
      const modelId = await promptDialog({ title: '添加手动模型', label: '原始模型 ID（可包含 /）', placeholder: '例如 llama3:latest' });
      if (modelId === null || !modelId.trim()) return;
      const result = await performOperation({
        key: `runtime:${id}:add-model`, kind: 'runtime', id, action: 'add-model',
        label: actionLabel('add-model', id), stage: '正在保存手动模型并刷新目录',
      }, async ({ signal }) => api(`/api/gateway/providers/${encodeURIComponent(id)}/models`, { method: 'POST', body: { id: modelId.trim() }, signal }));
      if (result.ok) showToast(`已添加模型 ${modelId.trim()}`); else if (!result.cancelled) showToast(`添加失败：${errorText(result.error)}`, true);
      await afterMutation({ models: true });
      return;
    }
    if (action === 'delete') {
      const h = r?.hosting || {};
      const ownMsg = h.owned ? `该 Runtime 当前有 Gateway 自有托管进程 PID ${h.pid ?? '—'}。删除会先尝试安全停止该自有进程；不会影响外部手动启动的 Runtime。` : '当前没有 Gateway 自有托管进程；删除不会结束任何外部 Runtime 进程。';
      if (!confirm(`确定删除本地 Runtime「${r?.displayName || id}」(${id})？\n${ownMsg}\n删除后配置与密钥引用将被移除。`)) return;
      const result = await performOperation({
        key: `runtime:${id}:delete`, kind: 'runtime', id, action: 'delete',
        label: actionLabel('delete', id), stage: h.owned ? '正在停止 Gateway 自有托管进程并删除配置' : '正在删除实例配置与密钥引用',
      }, async ({ signal }) => api(`/api/gateway/providers/${encodeURIComponent(id)}`, { method: 'DELETE', signal }));
      if (result.ok) {
        showToast(`Runtime ${id} 已删除`);
        if (state.detailId === id) navigate('/runtimes');
      } else if (!result.cancelled) showToast(`删除失败：${errorText(result.error)}`, true);
      await afterMutation({ models: true });
      return;
    }
    if (action === 'host-stop') {
      const h = r?.hosting || {};
      if (!confirm(`确认停止 Gateway 自有托管进程 PID ${h.pid ?? '—'}？\n只会停止 Gateway 启动并通过 PID、可执行路径、创建时间验证的进程；外部 Runtime 不受影响。`)) return;
    }
    const endpointMap = {
      connect: `/api/gateway/runtimes/${encodeURIComponent(id)}/connect`,
      disconnect: `/api/gateway/runtimes/${encodeURIComponent(id)}/disconnect`,
      'host-start': `/api/gateway/runtimes/${encodeURIComponent(id)}/host/start`,
      'host-stop': `/api/gateway/runtimes/${encodeURIComponent(id)}/host/stop`,
      test: `/api/gateway/providers/${encodeURIComponent(id)}/test`,
      refresh: `/api/gateway/runtimes/${encodeURIComponent(id)}/refresh-models`,
    };
    const stages = {
      connect: '正在探测 Runtime 健康状态并同步模型', disconnect: '正在断开路由（不停止进程）',
      'host-start': '正在启动 Gateway 自有托管进程并等待就绪', 'host-stop': '正在停止 Gateway 自有托管进程',
      test: '正在测试 Runtime 健康检查', refresh: '正在获取 Runtime 模型列表',
    };
    const result = await performOperation({
      key: `runtime:${id}:${action}`, kind: 'runtime', id, action,
      label: actionLabel(action, id), stage: stages[action] || '正在执行 Runtime 操作',
      cancellable: action === 'test' || action === 'refresh',
    }, async ({ setStage, signal }) => {
      setStage(stages[action] || '正在执行操作');
      return api(endpointMap[action], { method: 'POST', body: action === 'disconnect' ? { stopHosted: false } : {}, signal });
    });
    if (result.ok) {
      const value = result.value || {};
      if (action === 'disconnect') {
        showToast(`${id} 已断开连接${r?.hosting?.owned ? '；Gateway 自有托管进程保持运行（如需停止请使用“停止托管进程”）' : '；外部 Runtime 进程未被停止'}`);
      } else if (action === 'host-stop') showToast(`${id} 的 Gateway 自有托管进程已安全停止`);
      else if (action === 'test') showToast(`${id} 测试连接成功：${value.latencyMs ?? '—'}ms`);
      else if (action === 'refresh') showToast(`${id} 模型同步完成：${value.modelCount ?? 0} 个`);
      else showToast(`${id} ${actionLabel(action, id)} 成功（${stateLabel(value.provider?.runtimeState || value.status?.runtimeState)}）`);
    } else if (!result.cancelled) {
      showToast(`${id} ${actionLabel(action, id)} 失败：${errorText(result.error)}`, true);
    } else {
      showToast('已取消客户端等待；服务端操作可能仍在完成');
    }
    await afterMutation({ models: true });
  }
  async function runtimeModelAction(action, id) {
    const container = document.querySelector(`[data-runtime-card="${CSS.escape(id)}"]`) || $('detail-content');
    const input = container?.querySelector('.runtime-model-input');
    let model = input?.value.trim();
    if (!model) {
      model = await promptDialog({ title: `${action === 'info' ? '模型信息' : action === 'load' ? '加载模型' : '卸载模型'}`, label: '模型 ID', placeholder: '例如 llama3:latest' });
      if (model === null) return;
      model = model.trim();
    }
    if (!model) { showToast('请先输入模型 ID', true); return; }
    const result = await performOperation({
      key: `runtime:${id}:model-${action}:${model}`, kind: 'runtime', id, action: `model-${action}`,
      label: `模型${action === 'info' ? '信息' : action === 'load' ? '加载' : '卸载'} · ${id}`, stage: '正在调用 Runtime 模型管理接口',
    }, async ({ signal }) => api(`/api/gateway/runtimes/${encodeURIComponent(id)}/models/${action}`, { method: 'POST', body: { model }, signal }));
    if (result.ok) {
      const detail = action === 'info' ? result.value?.info : result.value?.result;
      showToast(`${id} ${model} ${action === 'info' ? '信息' : action === 'load' ? '加载' : '卸载'}成功${detail ? `：${JSON.stringify(detail).slice(0, 220)}` : ''}`);
    } else if (!result.cancelled) showToast(`${id} 模型操作失败：${errorText(result.error)}`, true);
    await afterMutation({});
  }
  async function setAutoStart(kind, id, value, input) {
    const endpoint = kind === 'worker'
      ? `/api/gateway/workers/${encodeURIComponent(id)}/auto-start`
      : `/api/gateway/providers/${encodeURIComponent(id)}/auto-start`;
    const kindName = kind === 'worker' ? 'worker' : kind === 'provider' ? 'provider' : 'runtime';
    const result = await performOperation({
      key: `${kindName}:${id}:auto-start:${value}`, kind: kindName, id, action: 'auto-start',
      label: `设置${kind === 'worker' ? '自动启动' : '自动连接'} · ${id}`, stage: '正在持久化状态文件',
    }, async ({ signal }) => api(endpoint, { method: 'POST', body: { autoStart: value }, signal }));
    if (result.ok) {
      showToast(`${id} 自动${kind === 'worker' ? '启动' : '启动/连接'}已${value ? '开启' : '关闭'}`);
    } else if (!result.cancelled) {
      if (input) input.checked = !value;
      showToast(`设置失败：${errorText(result.error)}`, true);
    }
    await afterMutation({});
  }
  async function removeManualModel(providerId, modelId) {
    if (!confirm(`移除手动模型 ${modelId}？`)) return;
    const result = await performOperation({
      key: `provider:${providerId}:remove-model:${modelId}`, kind: 'provider', id: providerId, action: 'remove-model',
      label: `移除手动模型 · ${providerId}`, stage: '正在更新配置并刷新模型目录',
    }, async ({ signal }) => api(`/api/gateway/providers/${encodeURIComponent(providerId)}/models?model=${encodeURIComponent(modelId)}`, { method: 'DELETE', signal }));
    if (result.ok) showToast(`已移除 ${modelId}`); else if (!result.cancelled) showToast(`移除失败：${errorText(result.error)}`, true);
    await afterMutation({ models: true });
  }
  async function toggleModel(publicModelId, enabled) {
    const result = await performOperation({
      key: `model:${publicModelId}:toggle`, kind: 'model', id: publicModelId, action: 'toggle',
      label: `${enabled ? '启用' : '禁用'}模型 · ${publicModelId}`, stage: '正在更新模型目录',
    }, async ({ signal }) => api('/api/gateway/models/toggle', { method: 'POST', body: { publicModelId, enabled }, signal }));
    if (result.ok) showToast(`模型 ${publicModelId} 已${enabled ? '启用' : '禁用'}`);
    else if (!result.cancelled) showToast(`操作失败：${errorText(result.error)}`, true);
    await afterMutation({ models: true });
  }
  async function setModelAlias(publicModelId) {
    const cur = state.models.find((m) => m.publicModelId === publicModelId)?.alias || '';
    const alias = await promptDialog({ title: '模型显示别名', label: '别名（留空清除；不改变公开 ID 与原始 ID 映射）', value: cur, placeholder: '可选显示别名' });
    if (alias === null) return;
    const result = await performOperation({
      key: `model:${publicModelId}:alias`, kind: 'model', id: publicModelId, action: 'alias',
      label: `设置模型别名 · ${publicModelId}`, stage: '正在更新模型目录',
    }, async ({ signal }) => api('/api/gateway/models/alias', { method: 'POST', body: { publicModelId, alias }, signal }));
    if (result.ok) showToast('模型别名已保存'); else if (!result.cancelled) showToast(`保存失败：${errorText(result.error)}`, true);
    await afterMutation({ models: true });
  }

  // ---------------- Logs ----------------
  async function openLogs(kind, id) {
    state.logContext = { kind, id };
    const titles = { worker: 'Worker 日志', runtime: 'Runtime 日志', provider: 'Provider 日志' };
    $('log-title').textContent = `${titles[kind] || '实例日志'} · ${id}`;
    $('log-sub').textContent = '只显示最近脱敏日志，最多 500 行';
    $('log-drawer').classList.remove('hidden');
    await refreshLogs();
  }
  async function refreshLogs() {
    if (!state.logContext) return;
    const { kind, id } = state.logContext;
    try {
      const ep = kind === 'worker'
        ? `/api/gateway/workers/${encodeURIComponent(id)}/logs?lines=300`
        : kind === 'runtime'
          ? `/api/gateway/runtimes/${encodeURIComponent(id)}/logs?lines=300`
          : `/api/gateway/providers/${encodeURIComponent(id)}/logs?lines=300`;
      const data = await api(ep);
      $('log-content').textContent = (data.lines || []).length ? data.lines.join('\n') : '暂无日志';
      if (kind === 'worker' && data.status) {
        $('log-sub').textContent = `进程=${stateLabel(data.status.process)} · IPC=${stateLabel(data.status.ipc)} · API=${stateLabel(data.status.api)}${data.status.lastError ? ` · ${data.status.lastError}` : ''}`;
      } else if (kind === 'runtime' && data.hosting) {
        $('log-sub').textContent = `托管状态=${stateLabel(data.hosting.state)} · PID=${data.hosting.pid ?? '—'} · 自有=${data.hosting.owned ? '是' : '否'}${data.hosting.cleanupPending ? ' · 清理待完成' : ''}`;
      } else if (kind === 'provider' && data.provider) {
        $('log-sub').textContent = `状态=${stateLabel(data.provider.runtimeState)} · 健康=${data.provider.health?.ok === true ? '正常' : data.provider.health?.ok === false ? '异常' : '未检查'}`;
      }
    } catch (err) {
      $('log-content').textContent = `读取日志失败：${errorText(err)}`;
    }
  }

  // ---------------- Login / boot / polling ----------------
  function showLoginScreen() {
    $('app-shell')?.classList.add('hidden');
    $('login-panel')?.classList.remove('hidden');
    if (state.pollingTimer) { clearInterval(state.pollingTimer); state.pollingTimer = null; }
  }
  function showApp() {
    $('login-panel')?.classList.add('hidden');
    $('app-shell')?.classList.remove('hidden');
    $('btn-logout')?.classList.remove('hidden');
    if ($('admin-state')) $('admin-state').textContent = '管理已登录 · 全局 SSO';
    try { if (localStorage.getItem('aigw-sidebar') === 'collapsed' && window.innerWidth > 900) $('app-shell')?.classList.add('sidebar-collapsed'); } catch {}
    startPolling();
  }
  function startPolling() {
    if (state.pollingTimer) return;
    state.pollingTimer = setInterval(async () => {
      if (!state.authenticated || document.hidden || state.editorOpen) return;
      if ($('provider-editor') && !$('provider-editor').classList.contains('hidden')) return;
      await refreshStatus({ silent: true });
      if (state.activeView === 'detail' && state.detailKind && state.detailId) await refreshDetailSilent();
      updateOperationElapsed();
    }, 5000);
  }
  async function checkSession() {
    try {
      const s = await api('/api/gateway/session');
      state.authenticated = Boolean(s.authenticated);
      state.csrfToken = s.csrfToken || '';
    } catch { state.authenticated = false; state.csrfToken = ''; }
    if (!state.authenticated) {
      showLoginScreen();
      return;
    }
    showApp();
    await initAuthenticated();
  }
  async function initAuthenticated() {
    try { await loadPresets(); } catch (err) { showToast(`加载预设失败：${errorText(err)}`, true); }
    await refreshStatus({ silent: false });
    await loadModels({ silent: true }).catch(() => {});
    await applyRoute();
  }
  async function login(ev) {
    ev.preventDefault();
    const errEl = $('login-error');
    if (errEl) errEl.textContent = '';
    const passwordInput = $('login-password');
    const btn = $('btn-login-submit');
    if (btn) btn.disabled = true;
    try {
      const session = await api('/api/gateway/login', { method: 'POST', body: { password: passwordInput.value } });
      state.csrfToken = session.csrfToken || '';
      state.authenticated = true;
      passwordInput.value = '';
      showApp();
      await initAuthenticated();
    } catch (err) {
      if (errEl) errEl.textContent = err.status === 429 ? '登录尝试过于频繁，请稍后再试' : err.message;
    } finally {
      if (btn) btn.disabled = false;
    }
  }
  async function logout() {
    try { await api('/api/gateway/logout', { method: 'POST', body: {} }); } catch {}
    state.authenticated = false;
    state.csrfToken = '';
    location.replace('/login');
  }
  async function copyText(text, label) {
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text);
      else throw new Error('clipboard unavailable');
      showToast(`${label}已复制`);
    } catch {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
        showToast(`${label}已复制`);
      } catch {
        showToast(`无法自动复制，请手动选择 ${label}`, true);
      }
    }
  }

  // ---------------- Event binding ----------------
  function bindEvents() {
    $('login-form')?.addEventListener('submit', login);
    $('btn-logout')?.addEventListener('click', logout);
    $('btn-logout-settings')?.addEventListener('click', logout);
    $('btn-theme')?.addEventListener('click', cycleTheme);
    $('btn-sidebar-collapse')?.addEventListener('click', () => toggleSidebar());
    $('btn-menu')?.addEventListener('click', () => toggleSidebar());
    $('sidebar-overlay')?.addEventListener('click', () => toggleSidebar(false));
    $('btn-refresh-title')?.addEventListener('click', async () => {
      const ok = await refreshStatus({ silent: false });
      await loadModels({ silent: true }).catch(() => {});
      if (state.lastStatusError) showToast(`刷新失败：${errorText(state.lastStatusError)}`, true); else showToast('状态已刷新');
    });
    $('btn-refresh-all')?.addEventListener('click', async () => {
      await refreshStatus({ silent: false });
      await loadModels({ silent: true }).catch(() => {});
      if (state.lastStatusError) showToast(`刷新失败：${errorText(state.lastStatusError)}`, true); else showToast('状态已刷新');
    });
    $('btn-refresh-kernels')?.addEventListener('click', () => refreshStatus({ silent: false }).then(() => showToast('内核状态已刷新')));
    $('btn-refresh-providers')?.addEventListener('click', () => refreshStatus({ silent: false }).then(() => showToast('官方 API 状态已刷新')));
    $('btn-refresh-runtimes')?.addEventListener('click', () => refreshStatus({ silent: false }).then(() => showToast('本地 Runtime 状态已刷新')));
    $('btn-refresh-logs')?.addEventListener('click', () => refreshStatus({ silent: false }).then(() => { renderConfigDiagnostics(); showToast('日志已刷新'); }));
    $('btn-refresh-models')?.addEventListener('click', async () => {
      const btn = $('btn-refresh-models');
      if (btn) { btn.disabled = true; }
      const result = await performOperation({
        key: 'models:refresh-all', kind: 'model', id: 'all', action: 'refresh-all',
        label: '同步全部活动来源模型', stage: '正在刷新当前活动来源的模型目录', cancellable: false,
      }, async ({ signal }) => api('/api/gateway/models/refresh', { method: 'POST', body: {}, signal }));
      if (btn) btn.disabled = false;
      if (result.ok) showToast(`模型同步完成：可用 ${result.value?.summary?.available ?? 0} / 共 ${result.value?.summary?.total ?? 0} 个`);
      else if (!result.cancelled) showToast(`模型同步失败：${errorText(result.error)}`, true);
      await afterMutation({ models: true });
    });
    $('btn-add-provider')?.addEventListener('click', () => openEditor({ kind: 'cloud-api', presetId: 'openai' }));
    $('btn-add-runtime')?.addEventListener('click', () => openEditor({ kind: 'local-runtime', presetId: 'ollama' }));
    $('btn-editor-close')?.addEventListener('click', closeEditor);
    $('btn-provider-reset')?.addEventListener('click', () => openEditor({ presetId: $('provider-preset')?.value, provider: state.editingProvider }));
    $('provider-form')?.addEventListener('submit', saveProvider);
    $('provider-preset')?.addEventListener('change', () => {
      const preset = presetById($('provider-preset').value);
      if (preset) {
        if (!state.editingProvider && $('provider-display-name')) $('provider-display-name').value = preset.displayName || '';
        applyPresetDefaults(preset, state.editingProvider && state.editingProvider.preset === preset.id ? state.editingProvider : null);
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
    $('provider-editor')?.addEventListener('click', (ev) => { if (ev.target === $('provider-editor')) closeEditor(); });
    $('prompt-ok')?.addEventListener('click', () => closePrompt($('prompt-input')?.value ?? ''));
    $('prompt-cancel')?.addEventListener('click', () => closePrompt(null));
    $('prompt-input')?.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') { ev.preventDefault(); closePrompt($('prompt-input').value); }
    });
    $('prompt-modal')?.addEventListener('click', (ev) => { if (ev.target === $('prompt-modal')) closePrompt(null); });
    $('btn-log-close')?.addEventListener('click', () => { $('log-drawer')?.classList.add('hidden'); state.logContext = null; });
    $('btn-log-refresh')?.addEventListener('click', refreshLogs);
    document.addEventListener('keydown', (ev) => {
      if (ev.key !== 'Escape') return;
      if (!$('prompt-modal')?.classList.contains('hidden')) { closePrompt(null); return; }
      if (!$('log-drawer')?.classList.contains('hidden')) { $('log-drawer').classList.add('hidden'); state.logContext = null; return; }
      if (!$('provider-editor')?.classList.contains('hidden')) closeEditor();
    });
    for (const id of ['model-search', 'model-provider', 'model-type', 'model-protocol', 'model-status', 'model-capability']) {
      const el = $(id);
      if (!el) continue;
      el.addEventListener(id === 'model-search' ? 'input' : 'change', () => loadModels().catch((err) => showToast(errorText(err), true)));
    }
    $('main-content')?.addEventListener('click', handleMainClick);
    $('main-content')?.addEventListener('change', handleMainChange);
    $('operation-center')?.addEventListener('click', (ev) => {
      const c = ev.target.closest('[data-op-cancel]');
      if (c) { cancelOperation(c.dataset.opCancel); return; }
      const d = ev.target.closest('[data-op-dismiss]');
      if (d) dismissOperation(d.dataset.opDismiss);
    });
    $('main-nav')?.addEventListener('click', (ev) => {
      const a = ev.target.closest('a[data-route]');
      if (!a) return;
      ev.preventDefault();
      navigate(a.getAttribute('href'));
    });
    window.addEventListener('popstate', () => { applyRoute().catch((err) => showToast(errorText(err), true)); });
    window.addEventListener('resize', () => {
      if (window.innerWidth > 900) {
        $('app-shell')?.classList.remove('sidebar-open');
        if ($('sidebar-overlay')) $('sidebar-overlay').hidden = true;
      }
    });
    setInterval(updateOperationElapsed, 250);
  }

  function handleMainClick(ev) {
    const navPath = ev.target.closest('[data-nav-path]');
    if (navPath) { navigate(navPath.dataset.navPath); return; }
    const routeLink = ev.target.closest('a[data-route]');
    if (routeLink) { ev.preventDefault(); navigate(routeLink.getAttribute('href')); return; }
    const detailLink = ev.target.closest('a[data-detail]');
    if (detailLink) { ev.preventDefault(); navigate(detailLink.getAttribute('href')); return; }
    const back = ev.target.closest('[data-detail-back]');
    if (back) { navigate(back.dataset.detailBack || detailBackPath()); return; }
    const retryDetail = ev.target.closest('[data-detail-retry]');
    if (retryDetail) {
      const [kind, id] = retryDetail.dataset.detailRetry.split(':');
      openDetail(kind, id);
      return;
    }
    if (ev.target.closest('[data-retry-status]')) {
      refreshStatus({ silent: false }).then(() => loadModels({ silent: true })).then(() => showToast('已重新读取数据'));
      return;
    }
    if (ev.target.closest('[data-retry-models]')) { loadModels().catch(() => {}); return; }
    const copyBtn = ev.target.closest('[data-copy-target]');
    if (copyBtn) {
      const el = $(copyBtn.dataset.copyTarget);
      if (el) copyText(el.textContent.trim(), copyBtn.dataset.copyTarget === 'api-base-url' ? 'Base URL ' : '地址');
      return;
    }
    const workerBtn = ev.target.closest('button[data-worker-action]');
    if (workerBtn) { workerAction(workerBtn.dataset.workerAction, workerBtn.dataset.id); return; }
    const providerBtn = ev.target.closest('button[data-provider-action]');
    if (providerBtn) { providerAction(providerBtn.dataset.providerAction, providerBtn.dataset.id); return; }
    const runtimeBtn = ev.target.closest('button[data-runtime-action]');
    if (runtimeBtn) { runtimeAction(runtimeBtn.dataset.runtimeAction, runtimeBtn.dataset.id); return; }
    const modelActionBtn = ev.target.closest('button[data-runtime-model-action]');
    if (modelActionBtn) { runtimeModelAction(modelActionBtn.dataset.runtimeModelAction, modelActionBtn.dataset.id); return; }
    const removeManual = ev.target.closest('button[data-remove-manual]');
    if (removeManual) { removeManualModel(removeManual.dataset.providerId, removeManual.dataset.modelId); return; }
    const toggleBtn = ev.target.closest('button[data-toggle-model]');
    if (toggleBtn) { toggleModel(toggleBtn.dataset.toggleModel, toggleBtn.dataset.enabled === '1'); return; }
    const aliasBtn = ev.target.closest('button[data-alias-model]');
    if (aliasBtn) { setModelAlias(aliasBtn.dataset.aliasModel); return; }
  }
  function handleMainChange(ev) {
    const wa = ev.target.closest('input[data-worker-auto]');
    if (wa) { setAutoStart('worker', wa.dataset.id, wa.checked, wa); return; }
    const pa = ev.target.closest('input[data-provider-auto]');
    if (pa) { setAutoStart('provider', pa.dataset.id, pa.checked, pa); return; }
    const ra = ev.target.closest('input[data-runtime-auto]');
    if (ra) { setAutoStart('runtime', ra.dataset.id, ra.checked, ra); return; }
  }

  bindEvents();
  applyTheme(currentTheme());
  checkSession().catch((err) => {
    showLoginScreen();
    const el = $('login-error');
    if (el) el.textContent = errorText(err);
  });
})();
