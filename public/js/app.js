import { escapeHtml, escapeAttr, formatTime, formatDuration, formatRetry, errorCodeOf, errorIsPartialFailure, errorText, errorHintFor } from './core/formatters.js';
import { createStore } from './core/store.js';
import { EventBus } from './core/event-bus.js';
import { AdaptivePoller } from './core/poller.js';
import { ApiClient } from './core/api-client.js';
import { createToast } from './components/toast.js';
import { getFocusable, setInert } from './components/modal.js';
import { paginate, modelRowHtml, pagerHtml } from './views/models.js';
import { collectAnomalies } from './views/overview.js';
import { OP_ACTION_NAMES, OP_STATUS_LABEL, opActionName, serverOperationToView } from './components/operation-center.js';

  const $ = (id) => document.getElementById(id);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const DEFAULT_THEME = 'light';
  const THEMES = ['light', 'dark', 'classic'];
  const THEME_LABELS = { light: '浅色', dark: '深色', classic: '暖色' };

  const initialAppState = {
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
    lastDetailError: null,
    statusRefreshing: false,
    statusRefreshPromise: null,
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
    modelRequestSeq: 0,
    modelAbortController: null,
    modelDebounceTimer: null,
    modelLoading: false,
    detailRequestSeq: 0,
    detailDirty: false,
    detailDrafts: new Map(),
    detailOpenStates: new Map(),
    detailTrigger: null,
    editorBaseline: '',
    editorLastPresetId: null,
    editorTrigger: null,
    logTrigger: null,
    promptTrigger: null,
    confirmTrigger: null,
    lastClickTrigger: null,
    serverOperations: [],
    serverOpsError: null,
    dismissedOps: new Set(),
    modelPage: 1,
    modelPageSize: 20,
    selectedModels: new Set(),
    commandPaletteIndex: 0,
    commandPaletteResults: [],
  };
  const store = createStore(initialAppState);
  const state = store.state;
  const bus = new EventBus();
  const modalStack = [];
  let mobileSidebarLastFocus = null;

  const toast = createToast(() => $('toast'));
  function showToast(message, isError = false) { toast.show(message, isError); }

  const apiClient = new ApiClient({
    getCsrf: () => state.csrfToken,
    onUnauthorized: () => {
      state.authenticated = false;
      state.csrfToken = '';
      location.href = `/login?returnTo=${encodeURIComponent(location.pathname + location.search)}`;
    },
  });
  const api = (reqPath, opts = {}) => apiClient.request(reqPath, opts);

  function captureOpener(excludeEl = null) {
    const active = document.activeElement;
    if (active && active !== document.body && (!excludeEl || !excludeEl.contains(active))
        && active.getClientRects().length > 0) return active;
    const t = state.lastClickTrigger;
    if (t && t.isConnected && (!excludeEl || !excludeEl.contains(t)) && t.getClientRects().length > 0) return t;
    return null;
  }

  // ---------------- Modal controller / focus management ----------------
  function isMobileSidebarOpen() {
    const shell = $('app-shell');
    return Boolean(shell && window.innerWidth <= 900 && shell.classList.contains('sidebar-open'));
  }
  function syncModalLayers() {
    const shell = $('app-shell');
    if (shell) setInert(shell, modalStack.length > 0);
    const top = modalStack[modalStack.length - 1] || null;
    for (const entry of modalStack) setInert(entry.el, entry !== top);
    document.body.classList.toggle('modal-open', modalStack.length > 0 || isMobileSidebarOpen());
  }
  function focusModalInitial(entry) {
    if (!entry) return;
    let target = null;
    if (typeof entry.initialFocus === 'function') target = entry.initialFocus();
    else if (entry.initialFocus) target = $(entry.initialFocus) || entry.el.querySelector(entry.initialFocus);
    if (!target) target = getFocusable(entry.el)[0] || entry.el;
    if (target && !target.hasAttribute('tabindex') && target === entry.el) target.setAttribute('tabindex', '-1');
    try { target?.focus({ preventScroll: true }); } catch {}
  }
  function showManagedModal({ id, trigger = undefined, initialFocus = null, fallbackFocus = null, onEscape = null, onBackdrop = null }) {
    const el = $(id);
    if (!el) return null;
    const existing = modalStack.find((entry) => entry.el === el);
    if (existing) {
      // Re-focus the current modal without duplicating the stack entry.
      if (modalStack[modalStack.length - 1] === existing) focusModalInitial(existing);
      return existing;
    }
    const active = document.activeElement;
    const resolvedTrigger = trigger !== undefined ? trigger
      : (active && active !== document.body && !el.contains(active) ? active : null);
    const entry = { id, el, trigger: resolvedTrigger, initialFocus, fallbackFocus, onEscape, onBackdrop };
    el.classList.remove('hidden');
    el.setAttribute('aria-modal', 'true');
    if (!el.getAttribute('role')) el.setAttribute('role', 'dialog');
    modalStack.push(entry);
    syncModalLayers();
    focusModalInitial(entry);
    setTimeout(() => {
      if (modalStack[modalStack.length - 1] === entry && !el.contains(document.activeElement)) focusModalInitial(entry);
    }, 0);
    return entry;
  }
  function restoreFocusAfterModal(entry) {
    if (!entry) return;
    let target = entry.trigger;
    const usable = (el) => Boolean(el && el.isConnected && !el.disabled && el.getClientRects().length > 0
      && !el.closest('[inert]'));
    if (!usable(target)) target = null;
    if (!target && entry.fallbackFocus) {
      target = typeof entry.fallbackFocus === 'function' ? entry.fallbackFocus()
        : (typeof entry.fallbackFocus === 'string' ? document.querySelector(entry.fallbackFocus) : entry.fallbackFocus);
    }
    if (!usable(target)) target = null;
    if (!target) {
      const activeView = document.querySelector('.view.active');
      target = activeView?.querySelector('button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled])') || null;
      if (!usable(target) && activeView) {
        activeView.setAttribute('tabindex', '-1');
        target = activeView;
      }
    }
    if (!target) target = $('main-content');
    if (target && !target.hasAttribute('tabindex') && target === $('main-content')) target.setAttribute('tabindex', '-1');
    try { target?.focus({ preventScroll: true }); } catch {}
  }
  function hideManagedModal(id, { restoreFocus = true } = {}) {
    const idx = modalStack.findIndex((entry) => entry.el.id === id);
    if (idx < 0) return;
    const [entry] = modalStack.splice(idx, 1);
    entry.el.classList.add('hidden');
    setInert(entry.el, false);
    syncModalLayers();
    if (restoreFocus) restoreFocusAfterModal(entry);
  }
  function handleModalKeydown(ev) {
    if (!modalStack.length) return false;
    const top = modalStack[modalStack.length - 1];
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      if (typeof top.onEscape === 'function') top.onEscape(ev);
      return true;
    }
    if (ev.key === 'Tab') {
      const focusables = getFocusable(top.el);
      if (!focusables.length) {
        ev.preventDefault();
        focusModalInitial(top);
        return true;
      }
      const active = document.activeElement;
      if (!top.el.contains(active)) {
        ev.preventDefault();
        focusables[ev.shiftKey ? focusables.length - 1 : 0].focus();
        return true;
      }
      const idx = focusables.indexOf(active);
      if (idx === -1) {
        ev.preventDefault();
        focusables[ev.shiftKey ? focusables.length - 1 : 0].focus();
        return true;
      }
      if (ev.shiftKey && idx === 0) {
        ev.preventDefault();
        focusables[focusables.length - 1].focus();
        return true;
      }
      if (!ev.shiftKey && idx === focusables.length - 1) {
        ev.preventDefault();
        focusables[0].focus();
        return true;
      }
    }
    return false;
  }
  function confirmDialog({
    title = '请确认操作', message = '', details = [], confirmLabel = '确认',
    danger = true, recheck = null, fallbackFocus = null,
  } = {}) {
    return new Promise((resolve) => {
      const modal = $('confirm-modal');
      if (!modal) { resolve(window.confirm(message)); return; }
      const finish = (value) => {
        if (!state.confirmActive) return;
        state.confirmActive = false;
        modal._confirmContext = null;
        hideManagedModal('confirm-modal');
        resolve(Boolean(value));
      };
      state.confirmActive = true;
      $('confirm-title').textContent = title;
      $('confirm-message').innerHTML = `<p>${escapeHtml(message)}</p>`
        + (details && details.length ? `<ul class="confirm-impact">${details.map((d) => `<li>${escapeHtml(d)}</li>`).join('')}</ul>` : '');
      const errEl = $('confirm-error');
      if (errEl) errEl.textContent = '';
      const okBtn = $('confirm-ok');
      const cancelBtn = $('confirm-cancel');
      if (okBtn) {
        okBtn.textContent = confirmLabel;
        okBtn.className = `btn ${danger ? 'danger-solid' : 'primary'}`;
        okBtn.disabled = false;
      }
      if (cancelBtn) cancelBtn.disabled = false;
      const trigger = captureOpener(modal);
      modal._confirmContext = { finish, recheck };
      showManagedModal({
        id: 'confirm-modal', trigger, initialFocus: 'confirm-cancel', fallbackFocus,
        onEscape: () => finish(false), onBackdrop: () => finish(false),
      });
    });
  }
  async function approveConfirmModal() {
    const modal = $('confirm-modal');
    const ctx = modal?._confirmContext;
    if (!ctx) return;
    const okBtn = $('confirm-ok');
    const errEl = $('confirm-error');
    if (okBtn?.disabled) return;
    if (errEl) errEl.textContent = '';
    if (okBtn) { okBtn.disabled = true; okBtn.textContent = '正在确认…'; }
    try {
      if (typeof ctx.recheck === 'function') await ctx.recheck();
      ctx.finish(true);
    } catch (err) {
      if (okBtn) { okBtn.disabled = false; okBtn.textContent = '重新确认'; }
      if (errEl) errEl.textContent = errorText(err);
      renderStaleBar();
    }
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
  function setMenuExpanded(open) {
    $('btn-menu')?.setAttribute('aria-expanded', open ? 'true' : 'false');
  }
  function openMobileSidebar() {
    const shell = $('app-shell');
    if (!shell || window.innerWidth > 900) return;
    if (!isMobileSidebarOpen()) {
      mobileSidebarLastFocus = document.activeElement && document.activeElement !== document.body ? document.activeElement : $('btn-menu');
      shell.classList.add('sidebar-open');
      if ($('sidebar-overlay')) $('sidebar-overlay').hidden = false;
      setMenuExpanded(true);
      setInert(document.querySelector('.main-wrap'), true);
      syncModalLayers();
      // Focus into the drawer repeatedly across the slide-in animation. Query
      // the nav item each time (it may be re-rendered), and skip inert nodes.
      const landFocus = () => {
        if (!isMobileSidebarOpen()) return false;
        const first = document.querySelector('#main-nav a.nav-item');
        if (!first || !first.isConnected) return false;
        try { first.focus({ preventScroll: true }); } catch {}
        return document.activeElement === first;
      };
      [0, 60, 160, 300, 600].forEach((ms) => setTimeout(() => {
        if (isMobileSidebarOpen()) landFocus();
      }, ms));
    }
  }
  function closeMobileSidebar({ restoreFocus = true } = {}) {
    const shell = $('app-shell');
    if (!shell) return;
    const wasOpen = shell.classList.contains('sidebar-open');
    shell.classList.remove('sidebar-open');
    if ($('sidebar-overlay')) $('sidebar-overlay').hidden = true;
    setInert(document.querySelector('.main-wrap'), false);
    setMenuExpanded(false);
    syncModalLayers();
    if (wasOpen && restoreFocus) {
      const target = mobileSidebarLastFocus && mobileSidebarLastFocus.isConnected && mobileSidebarLastFocus.getClientRects().length
        ? mobileSidebarLastFocus : $('btn-menu');
      try { target?.focus({ preventScroll: true }); } catch {}
    }
    mobileSidebarLastFocus = null;
  }
  function toggleSidebar(collapsed = null) {
    const shell = $('app-shell');
    if (!shell) return;
    if (window.innerWidth <= 900) {
      const open = collapsed === null ? !isMobileSidebarOpen() : Boolean(collapsed);
      if (open) openMobileSidebar(); else closeMobileSidebar({ restoreFocus: true });
      return;
    }
    const next = collapsed === null ? !shell.classList.contains('sidebar-collapsed') : Boolean(collapsed);
    shell.classList.toggle('sidebar-collapsed', next);
    $('btn-sidebar-collapse')?.setAttribute('aria-expanded', next ? 'false' : 'true');
    try { localStorage.setItem('aigw-sidebar', next ? 'collapsed' : 'open'); } catch {}
  }

  // ---------------- Operation Center ----------------
  function beginOperation({ key, kind, id, action, label, stage = '正在准备操作', cancellable = false, instanceName = '' }) {
    const opKey = key || `${kind}:${id || 'global'}:${action || 'op'}:${++state.opCounter}`;
    const existing = state.operations.get(opKey);
    if (existing && existing.status === 'running') return existing;
    const op = {
      key: opKey,
      kind, id, action, label,
      instanceName: instanceName || '',
      startedAt: Date.now(),
      endedAt: null,
      stage,
      status: 'running',
      error: null,
      errorCode: null,
      hint: null,
      resultText: '',
      cancellable: Boolean(cancellable),
      controller: cancellable ? new AbortController() : null,
      cancelled: false,
    };
    state.operations.set(opKey, op);
    // Keep every running operation plus a bounded recent history.
    const finished = [...state.operations.values()]
      .filter((o) => o.status !== 'running')
      .sort((a, b) => (a.endedAt || 0) - (b.endedAt || 0));
    while (finished.length > 8) {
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
  function finishOperation(op, rawStatus, { error = null, resultText = '' } = {}) {
    if (!op) return;
    const status = rawStatus === 'cancelled' ? 'cancelled_wait' : rawStatus;
    op.status = status;
    op.endedAt = Date.now();
    op.error = error ? errorText(error) : null;
    op.errorCode = error ? errorCodeOf(error) : null;
    op.hint = errorHintFor(op.errorCode);
    op.resultText = resultText || '';
    if (status === 'cancelled_wait') {
      op.stage = '客户端等待已取消';
      op.resultText = resultText || '服务端操作可能仍在完成，正在重新读取实际状态';
      op.hint = '服务端操作并未被取消；请以刷新后的实例状态为准。';
    } else if (status === 'partial_failure') {
      op.stage = '部分完成（存在未回滚或未完成步骤）';
      op.hint = op.hint || '请检查实例实际状态、配置/密钥备份与托管进程 PID，再决定后续操作。';
    }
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
  async function cancelOperation(key) {
    if (String(key).startsWith('server:')) {
      const opId = String(key).slice('server:'.length);
      try {
        const res = await api(`/api/gateway/operations/${encodeURIComponent(opId)}/cancel`, { method: 'POST', body: {} });
        showToast(res?.status === 'cancelling' ? '已向服务端发送取消请求（等待操作确认）' : '取消请求已接受');
      } catch (err) {
        showToast(`无法取消：${errorText(err)}`, true);
      }
      await loadServerOperations().catch(() => {});
      return;
    }
    const op = state.operations.get(key);
    if (!op || op.status !== 'running' || !op.cancellable || !op.controller) return;
    op.cancelled = true;
    op.stage = '正在取消客户端等待（服务端可能继续完成）…';
    try { op.controller.abort(); } catch {}
    renderOperationCenter();
  }
  function dismissOperation(key) {
    if (String(key).startsWith('server:')) {
      state.dismissedOps.add(key);
      renderOperationCenter();
      return;
    }
    const op = state.operations.get(key);
    if (op && op.status !== 'running') {
      state.operations.delete(key);
      renderOperationCenter();
    }
  }
  function operationDetailPath(op) {
    if (!op || !op.id || op.id === 'all' || op.id === 'new') return null;
    if (op.kind === 'worker' || op.kind === 'kernel') return `/kernels/${encodeURIComponent(op.id)}/`;
    if (op.kind === 'provider' || op.kind === 'cloud') return `/providers/${encodeURIComponent(op.id)}/`;
    if (op.kind === 'runtime') return `/runtimes/${encodeURIComponent(op.id)}/`;
    return null;
  }
  function combinedOperations() {
    const local = [...state.operations.values()];
    const seen = new Set(local.map((o) => o.operationId).filter(Boolean));
    const runtimeIds = new Set((state.runtimes || []).map((r) => r.id));
    const server = [];
    for (const raw of state.serverOperations || []) {
      if (seen.has(raw.operationId)) continue;
      const view = serverOperationToView(raw, { runtimeIds });
      if (!view || state.dismissedOps.has(view.key)) continue;
      // Drop finished server records older than 10 minutes to keep the UI bounded.
      if (view.endedAt && Date.now() - view.endedAt > 10 * 60 * 1000 && !view.cancellable) continue;
      server.push(view);
    }
    return [...local, ...server];
  }
  async function loadServerOperations() {
    if (!state.authenticated) return { ok: false, error: null };
    try {
      const data = await api('/api/gateway/operations?limit=80');
      state.serverOperations = data.operations || [];
      state.serverOpsError = null;
      renderOperationCenter();
      return { ok: true, error: null };
    } catch (err) {
      state.serverOpsError = err;
      return { ok: false, error: err };
    }
  }
  function renderOperationCenter() {
    const root = $('operation-center');
    if (!root) return;
    const ops = combinedOperations().sort((a, b) => {
      const ar = a.status === 'running' ? 1 : 0;
      const br = b.status === 'running' ? 1 : 0;
      if (ar !== br) return br - ar;
      return (b.endedAt || b.startedAt) - (a.endedAt || a.startedAt);
    });
    if (!ops.length && !state.serverOpsError) {
      root.hidden = true;
      root.innerHTML = '';
      return;
    }
    const active = ops.filter((o) => o.status === 'running').length;
    root.hidden = false;
    root.innerHTML = `
      <div class="op-head"><span>Operation Center（服务端权威记录）</span><span>${active ? `${active} 个操作进行中 · 实际耗时` : '最近操作结果'} · <button class="btn small" type="button" data-op-refresh>刷新任务</button></span></div>
      ${state.serverOpsError ? `<div class="op-hint">读取服务端操作失败：${escapeHtml(errorText(state.serverOpsError))}</div>` : ''}
      <div class="op-list">${ops.map((op) => {
        const running = op.status === 'running';
        const tone = op.status === 'success' ? 'is-success'
          : op.status === 'failed' ? 'is-failed'
            : op.status === 'partial_failure' ? 'is-partial'
              : op.status === 'cancelled_wait' ? 'is-cancelled'
                : op.status === 'cancelled' ? 'is-cancelled'
                  : op.status === 'pending_confirmation' ? 'is-pending' : 'is-running';
        const statusLabel = OP_STATUS_LABEL[op.status] || op.status;
        const resultLine = running
          ? ''
          : `<div class="op-result">${escapeHtml(op.status === 'success' ? (op.resultText || '成功') : (op.error || op.resultText || statusLabel))}</div>`;
        const hintLine = !running && op.hint ? `<div class="op-hint">建议：${escapeHtml(op.hint)}</div>` : '';
        const path = operationDetailPath(op);
        return `<div class="op-item ${tone}" data-status="${escapeAttr(op.status)}" data-op-key="${escapeAttr(op.key)}"${op.server ? ' data-op-server="1"' : ''}>
          ${running ? '<span class="op-spinner" aria-hidden="true"></span>' : '<span class="op-dot" aria-hidden="true"></span>'}
          <div class="op-main">
            <div class="op-title"><span class="op-name">${escapeHtml(op.label || opActionName(op.action))}</span> <span class="op-tag">${escapeHtml(statusLabel)}</span></div>
            <div class="op-detail">实例：${escapeHtml(op.instanceName || op.id || '系统')}${op.id ? `（${escapeHtml(op.id)}）` : ''} · 操作：${escapeHtml(opActionName(op.action))} · 阶段：${escapeHtml(op.stage || '—')}${op.server ? ` · 服务端状态：${escapeHtml(op.serverStatus || '')}` : ''}</div>
            ${resultLine}${hintLine}
          </div>
          <span class="op-time" data-op-elapsed="${escapeAttr(op.key)}">${formatDuration((op.endedAt || Date.now()) - op.startedAt)}</span>
          <div class="inline-actions op-actions">
            ${running && op.cancellable ? `<button class="btn small" type="button" data-op-cancel="${escapeAttr(op.key)}" title="取消服务端操作（只有操作确认中止才算已取消）">取消</button>` : ''}
            ${path ? `<button class="btn small" type="button" data-op-open="${escapeAttr(path)}" title="打开实例详情">详情</button>` : ''}
            ${!running ? `<button class="icon-btn" type="button" data-op-dismiss="${escapeAttr(op.key)}" title="忽略此结果" aria-label="忽略此结果">✕</button>` : ''}
          </div>
        </div>`;
      }).join('')}</div>`;
    updateOperationElapsed();
  }
  function updateOperationElapsed() {
    const map = new Map(combinedOperations().map((o) => [o.key, o]));
    for (const el of $$('[data-op-elapsed]')) {
      const op = map.get(el.dataset.opElapsed);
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
      const running = [...state.operations.values()].find((o) => o.status === 'running' && o.kind === meta.kind && o.id === meta.id);
      showToast(`该实例正在执行「${opActionName(running?.action)}」，请等待完成`, true);
      return { ok: false, error: new Error('实例正在执行其他操作') };
    }
    const op = beginOperation({ ...meta, key });
    try {
      const value = await task({
        op,
        signal: op.controller?.signal,
        setStage: (stage) => setOperationStage(op, stage),
      });
      if (value && typeof value === 'object' && value.operationId && op) op.operationId = value.operationId;
      bus.emit('operation:updated', { key, stage: 'result' });
      // Some endpoints/adapters may return HTTP 200 with an explicit ok:false.
      if (value && typeof value === 'object' && Object.prototype.hasOwnProperty.call(value, 'ok') && value.ok === false) {
        const err = new Error(value.error?.message || (typeof value.error === 'string' ? value.error : '服务端返回操作失败'));
        err.code = value.error?.code || value.code || 'operation_failed';
        err.status = value.error?.status || 500;
        err.data = value;
        if (errorIsPartialFailure(err, value)) {
          err.partialFailure = true;
          finishOperation(op, 'partial_failure', { error: err });
          return { ok: false, partialFailure: true, error: err, value };
        }
        finishOperation(op, 'failed', { error: err });
        return { ok: false, error: err, value };
      }
      finishOperation(op, 'success', { resultText: meta.successText || '完成' });
      loadServerOperations().catch(() => {});
      return { ok: true, value };
    } catch (err) {
      if (op.cancelled || err?.name === 'AbortError' || err?.code === 'client_cancelled') {
        finishOperation(op, 'cancelled_wait', { resultText: '客户端等待已取消；服务端操作可能仍在完成，已重新读取实际状态' });
        return { ok: false, cancelled: true, cancelledWait: true, error: err };
      }
      const partial = errorIsPartialFailure(err, err?.data);
      if (partial) err.partialFailure = true;
      finishOperation(op, partial ? 'partial_failure' : 'failed', { error: err });
      loadServerOperations().catch(() => {});
      return { ok: false, partialFailure: partial, error: err };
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
    if (!el) return false;
    if (el.tagName === 'INPUT') return !['checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'file'].includes(String(el.type).toLowerCase());
    return el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable;
  }
  function applyStatus(data) {
    store.set({
      status: data,
      gateway: data.gateway || {},
      security: data.security || {},
      providerSummary: data.providerSummary || {},
      configDiagnostics: data.configDiagnostics || null,
      workers: data.workers || [],
      providers: (data.providers || []).filter((p) => p.kind === 'cloud-api'),
      runtimes: data.runtimes || [],
      modelsSummary: data.models || state.modelsSummary,
    });
    bus.emit('status:updated', data);
  }
  async function refreshStatus({ silent = false } = {}) {
    if (!state.authenticated) {
      return { ok: false, skipped: true, reason: 'unauthenticated', error: null };
    }
    if (state.statusRefreshPromise) {
      if (silent) return { ok: false, skipped: true, reason: 'in_flight', error: null };
      const joined = await state.statusRefreshPromise;
      return { ...joined, skipped: true, joined: true };
    }
    state.statusRefreshing = true;
    renderShellStatus();
    const promise = (async () => {
      try {
        const data = await api('/api/gateway/status');
        applyStatus(data);
        state.loaded.status = true;
        state.lastStatusAt = Date.now();
        state.lastStatusError = null;
        renderShellStatus();
        renderAllReadOnlyViews();
        if (!state.editorOpen) renderConfigDiagnostics();
        return { ok: true, skipped: false, error: null };
      } catch (err) {
        if (err.status === 401) return { ok: false, skipped: false, error: err, unauthorized: true };
        state.lastStatusError = err;
        renderShellStatus();
        renderStaleBar();
        if (!silent && !state.loaded.status) renderAllReadOnlyViews();
        return { ok: false, skipped: false, error: err };
      } finally {
        state.statusRefreshPromise = null;
        state.statusRefreshing = false;
        renderShellStatus();
        renderStaleBar();
      }
    })();
    state.statusRefreshPromise = promise;
    return promise;
  }
  async function loadModels({ silent = false, immediate = false } = {}) {
    if (!state.authenticated) return { ok: false, skipped: true, error: null };
    const requestSeq = ++state.modelRequestSeq;
    if (state.modelAbortController) {
      try { state.modelAbortController.abort(); } catch {}
    }
    const controller = new AbortController();
    state.modelAbortController = controller;
    state.modelLoading = true;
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
      const data = await api(`/api/gateway/models?${params.toString()}`, { signal: controller.signal });
      if (requestSeq !== state.modelRequestSeq) return { ok: false, stale: true, error: null };
      state.models = data.models || [];
      state.modelsSummary = data.summary || state.modelsSummary;
      state.modelsLoaded = true;
      state.lastModelsAt = Date.now();
      state.modelsError = null;
      renderModels();
      renderStaleBar();
      return { ok: true, stale: false, error: null };
    } catch (err) {
      if (requestSeq !== state.modelRequestSeq || err?.name === 'AbortError' || err?.code === 'client_cancelled') {
        return { ok: false, stale: true, cancelled: true, error: null };
      }
      if (err.status === 401) return { ok: false, error: err };
      state.modelsError = err;
      renderStaleBar();
      // Keep the last successful rows/summary; only show a full error state
      // when there has never been a successful load.
      if (!silent || !state.modelsLoaded) renderModels();
      return { ok: false, error: err };
    } finally {
      if (requestSeq === state.modelRequestSeq) {
        state.modelLoading = false;
        state.modelAbortController = null;
      }
    }
  }
  function scheduleModelLoad({ delay = 280 } = {}) {
    if (state.modelDebounceTimer) clearTimeout(state.modelDebounceTimer);
    // Invalidate any in-flight query immediately, even while the new query is
    // debouncing, so a late older response cannot overwrite the newer filters.
    state.modelRequestSeq += 1;
    if (state.modelAbortController) {
      try { state.modelAbortController.abort(); } catch {}
      state.modelAbortController = null;
    }
    state.modelLoading = false;
    state.modelPage = 1;
    state.selectedModels.clear();
    state.modelDebounceTimer = setTimeout(() => {
      state.modelDebounceTimer = null;
      loadModels({ silent: state.modelsLoaded }).catch(() => {});
    }, Math.max(0, delay));
  }
  async function manualRefreshData({ statusMessage = '状态已刷新', includeModels = true, includeDetail = true, logs = false } = {}) {
    const result = await refreshStatus({ silent: false });
    if (!result.ok) {
      if (result.skipped && !result.joined) showToast('正在刷新，请稍候', false);
      else if (result.error) showToast(`刷新失败：${errorText(result.error)}`, true);
      else showToast('刷新失败', true);
      return result;
    }
    if (includeModels) {
      const mr = await loadModels({ silent: true });
      if (!mr.ok && !mr.cancelled && !mr.stale) {
        showToast(`状态已刷新，但模型目录读取失败：${errorText(mr.error)}`, true);
        return result;
      }
    }
    if (includeDetail && state.activeView === 'detail' && state.detailKind && state.detailId) {
      await refreshDetailSilent();
    }
    if (logs) renderConfigDiagnostics();
    showToast(result.skipped ? '已完成正在进行的刷新' : statusMessage);
    return result;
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
    const errors = [
      state.lastStatusError ? { label: '状态', err: state.lastStatusError } : null,
      state.modelsError ? { label: '模型目录', err: state.modelsError } : null,
      state.lastDetailError ? { label: '详情', err: state.lastDetailError } : null,
    ].filter(Boolean);
    if (!errors.length) {
      el.classList.add('hidden');
      el.innerHTML = '';
      return;
    }
    const last = Math.max(state.lastStatusAt || 0, state.lastModelsAt || 0) || null;
    const summary = errors.map((x) => `${x.label}：${errorText(x.err)}`).join('；');
    el.classList.remove('hidden');
    el.innerHTML = `<span>数据读取失败（${escapeHtml(summary)}）。页面保留最后一次成功读取的数据${last ? `，最后更新：${escapeHtml(formatTime(new Date(last).toISOString()))}` : ''}。</span>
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
    const anomaliesEl = $('overview-anomalies');
    if (anomaliesEl) {
      const anomalies = collectAnomalies(state, { formatRetry });
      anomaliesEl.innerHTML = anomalies.length
        ? anomalies.map((a) => `<div class="anomaly-row tone-${a.tone}"><span class="badge ${a.tone}">${a.tone === 'danger' ? '异常' : '注意'}</span><span class="anomaly-text">${escapeHtml(a.text)}</span><button class="btn small" type="button" data-nav-path="${escapeAttr(a.path)}">查看</button></div>`).join('')
        : '<div class="empty">当前没有需要处理的异常。</div>';
    }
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
      p.desiredState ? badge(`期望：${p.desiredState}`, 'muted') : '',
      p.reconciliationState && p.reconciliationState !== 'idle' ? badge(`协调：${p.reconciliationState}`, p.reconciliationState === 'retrying' ? 'warn' : 'info', true) : '',
      p.lastOperation?.operationId ? badge(`最近操作：${opActionName(p.lastOperation.action)} · ${p.lastOperation.status}`, 'muted') : '',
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
      r.desiredState ? badge(`期望：${r.desiredState}`, 'muted') : '',
      r.reconciliationState && r.reconciliationState !== 'idle' ? badge(`协调：${r.reconciliationState}`, r.reconciliationState === 'retrying' ? 'warn' : 'info', true) : '',
      r.lastOperation?.operationId ? badge(`最近操作：${opActionName(r.lastOperation.action)} · ${r.lastOperation.status}`, 'muted') : '',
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
    const pager = $('model-pager');
    if (!rows) return;
    populateProviderFilter();
    renderModelSummary();
    if (!state.modelsLoaded && !state.modelsError) {
      rows.innerHTML = '<tr><td colspan="11" class="empty">读取模型目录中…</td></tr>';
      if (pager) pager.innerHTML = '';
      return;
    }
    if (state.modelsError && !state.modelsLoaded) {
      rows.innerHTML = `<tr><td colspan="11" class="empty is-error">读取模型目录失败：${escapeHtml(errorText(state.modelsError))}<div><button class="btn small" type="button" data-retry-models>重试</button></div></td></tr>`;
      if (pager) pager.innerHTML = '';
      return;
    }
    if (!state.models.length) {
      rows.innerHTML = '<tr><td colspan="11" class="empty">没有匹配的模型。请确认来源已启动/连接并同步模型，或调整筛选条件。</td></tr>';
      if (pager) pager.innerHTML = '';
      return;
    }
    const pageSize = state.modelPageSize || 20;
    const pg = paginate(state.models, state.modelPage, pageSize);
    state.modelPage = pg.page;
    const helpers = { escapeHtml, escapeAttr, badge, protocolBadges, capabilityBadges, formatTime };
    rows.innerHTML = pg.items.map((m) => modelRowHtml(m, helpers)).join('');
    if (pager) pager.innerHTML = pagerHtml(pg, helpers);
    const selectAll = $('model-select-all');
    if (selectAll) {
      const eligible = pg.items.filter((m) => m.enabled !== false);
      selectAll.checked = eligible.length > 0 && eligible.every((m) => state.selectedModels.has(m.publicModelId));
      selectAll.indeterminate = eligible.some((m) => state.selectedModels.has(m.publicModelId)) && !selectAll.checked;
    }
    const bulkInfo = $('model-bulk-info');
    if (bulkInfo) bulkInfo.textContent = state.selectedModels.size ? `已选 ${state.selectedModels.size} 个模型` : '未选择模型';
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
      state.detailDirty = false;
      state.lastDetailError = null;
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
    if (window.innerWidth <= 900 && isMobileSidebarOpen()) closeMobileSidebar({ restoreFocus: true });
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
  function detailKey() {
    return `${state.detailKind || ''}:${state.detailId || ''}`;
  }
  function detailDraftKey(name) {
    return `${detailKey()}:${name}`;
  }
  function detailHasActiveEdit() {
    const root = $('detail-content');
    const active = document.activeElement;
    return Boolean(root && active && root.contains(active) && isEditingElement(active));
  }
  function detailHasPendingChanges() {
    return detailHasActiveEdit() || state.detailDirty;
  }
  function applyDetailModelFilter() {
    const root = $('detail-content');
    if (!root) return;
    const q = (root.querySelector('[data-detail-model-search]')?.value || '').trim().toLowerCase();
    const status = root.querySelector('[data-detail-model-status]')?.value || '';
    const rows = $$('tr[data-detail-model-row]', root);
    let visible = 0;
    for (const row of rows) {
      const hay = (row.dataset.search || '').toLowerCase();
      const rowStatus = row.dataset.modelStatus || '';
      const match = (!q || hay.includes(q)) && (!status || rowStatus === status);
      row.classList.toggle('is-filtered', !match);
      if (match) visible += 1;
    }
    const count = root.querySelector('[data-detail-model-count]');
    if (count) count.textContent = `显示 ${visible} / ${rows.length} 个模型`;
  }
  function captureDetailUiState() {
    const root = $('detail-content');
    if (!root) return { scrollY: window.scrollY || 0, opens: {}, logScroll: 0 };
    const opens = {};
    for (const el of $$('[data-detail-collapse]', root)) {
      opens[el.dataset.detailCollapse] = Boolean(el.open);
    }
    for (const el of $$('[data-detail-draft]', root)) {
      state.detailDrafts.set(detailDraftKey(el.dataset.detailDraft), el.value);
    }
    const log = root.querySelector('[data-detail-log]');
    return { scrollY: window.scrollY || 0, opens, logScroll: log ? log.scrollTop : 0 };
  }
  function restoreDetailUiState(saved) {
    const root = $('detail-content');
    if (!root) return;
    for (const el of $$('[data-detail-draft]', root)) {
      const key = detailDraftKey(el.dataset.detailDraft);
      if (state.detailDrafts.has(key)) el.value = state.detailDrafts.get(key);
    }
    for (const el of $$('[data-detail-collapse]', root)) {
      const key = el.dataset.detailCollapse;
      const persisted = state.detailOpenStates.get(`${detailKey()}:${key}`);
      if (Object.prototype.hasOwnProperty.call(saved.opens || {}, key)) el.open = Boolean(saved.opens[key]);
      else if (persisted !== undefined) el.open = Boolean(persisted);
      state.detailOpenStates.set(`${detailKey()}:${key}`, Boolean(el.open));
    }
    applyDetailModelFilter();
    const log = root.querySelector('[data-detail-log]');
    if (log) log.scrollTop = saved.logScroll || 0;
    if (typeof saved.scrollY === 'number') {
      try { window.scrollTo(0, saved.scrollY); } catch {}
    }
  }
  function patchDetailLive(data) {
    const root = $('detail-content');
    if (!root || !data) return;
    const setHtml = (key, html) => { const el = root.querySelector(`[data-detail-live="${key}"]`); if (el) el.innerHTML = html; };
    const setText = (key, text) => { const el = root.querySelector(`[data-detail-live="${key}"]`); if (el) el.textContent = text; };
    const setError = (entity) => {
      const el = root.querySelector('[data-detail-live="error"]');
      if (!el) return;
      if (entity?.lastError) {
        el.classList.remove('hidden');
        el.innerHTML = errorBannerHtml(entity.lastError, entity.lastErrorAt);
      } else {
        el.classList.add('hidden');
        el.innerHTML = '';
      }
    };
    if (state.detailKind === 'kernel' && data.worker) {
      const w = data.worker;
      setHtml('badges', `${enabledBadge(w.enabled)}${stateBadge(w.process)}${stateBadge(w.ipc)}${healthBadge(w)}${w.autoStart ? badge('自动启动', 'info') : badge('手动启动', 'muted')}`);
      setHtml('worker-state', `${escapeHtml(stateLabel(w.process))} / ${escapeHtml(stateLabel(w.ipc))} / ${escapeHtml(stateLabel(w.api))}`);
      setText('worker-pid', w.pid ?? '—');
      setError(w);
    } else if (state.detailKind === 'cloud' && data.provider) {
      const p = data.provider;
      setHtml('badges', providerBadges(p));
      setHtml('provider-state', `${escapeHtml(stateLabel(p.runtimeState))}（期望：${escapeHtml(stateLabel(p.desiredState))}）`);
      setHtml('provider-health', healthBadge(p));
      setHtml('provider-models', `可用 ${p.modelsAvailable ?? 0} / 发现 ${p.modelCount ?? 0}`);
      setHtml('provider-sync', escapeHtml(formatTime(p.lastSync)));
      setHtml('provider-retry', `${escapeHtml(stateLabel(p.circuitState || 'closed'))}${p.nextRetryAt ? ` · ${escapeHtml(formatRetry(p.nextRetryAt))}` : ''} · 连续失败 ${p.consecutiveFailures ?? 0} 次`);
      setError(p);
    } else if (state.detailKind === 'runtime' && data.runtime) {
      const r = data.runtime;
      setHtml('badges', runtimeBadges(r));
      setHtml('runtime-state', `${escapeHtml(stateLabel(r.runtimeState))}（期望：${escapeHtml(stateLabel(r.desiredState))}）`);
      setHtml('runtime-health', `${r.health?.ok === true ? '健康' : r.health?.ok === false ? '异常' : '未检查'}${r.health?.latencyMs != null ? ` · ${r.health.latencyMs}ms` : ''}`);
      setHtml('runtime-models', `可用 ${r.modelsAvailable ?? 0} / 发现 ${r.modelCount ?? 0}`);
      setHtml('runtime-sync', escapeHtml(formatTime(r.lastSync)));
      const h = r.hosting || {};
      setHtml('hosting-state', `${escapeHtml(stateLabel(h.state || 'stopped'))}${h.cleanupPending ? '（清理待完成）' : ''}`);
      setText('hosting-pid', h.pid ?? '—');
      setError(r);
    }
    renderStaleBar();
  }
  async function openDetail(kind, id, { silent = false } = {}) {
    if (silent && (state.detailRefreshing || state.editorOpen || instanceBusy(
      kind === 'kernel' ? 'worker' : kind === 'cloud' ? 'provider' : 'runtime', id,
    ))) return;
    const requestSeq = ++state.detailRequestSeq;
    const isSameDetail = state.detailKind === kind && state.detailId === id;
    state.detailKind = kind;
    state.detailId = id;
    if (!silent) {
      if (!isSameDetail) state.detailDirty = false;
      state.lastDetailError = null;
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
        if (requestSeq !== state.detailRequestSeq || state.detailKind !== kind || state.detailId !== id) return;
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
      if (requestSeq !== state.detailRequestSeq || state.detailKind !== kind || state.detailId !== id) return;
      state.detail = detail;
      state.lastDetailError = null;
      if (state.activeView !== 'error' || !silent) setActiveView('detail');
      if (silent && detailHasPendingChanges()) {
        // Preserve focused/dirty controls and update only live fields. No DOM
        // rebuild, so input values, cursor, selection, scroll and open details
        // stay intact across polls.
        patchDetailLive(detail);
      } else {
        renderDetail();
      }
    } catch (err) {
      if (requestSeq !== state.detailRequestSeq) return;
      if (err.status === 401) return;
      if (!silent || !state.detail) {
        setActiveView('detail');
        renderDetailError(kind, id, err);
      } else {
        state.lastDetailError = err;
        renderStaleBar();
      }
    } finally {
      if (requestSeq === state.detailRequestSeq) state.detailRefreshing = false;
    }
  }
  async function refreshDetailSilent({ force = false } = {}) {
    if (!state.detailKind || !state.detailId || !state.authenticated) return;
    if (state.editorOpen || state.detailRefreshing) return;
    if (modalStack.length) return;
    await openDetail(state.detailKind, state.detailId, { silent: true, force });
  }
  async function refreshDetailLogsOnly() {
    if (!state.detailKind || !state.detailId) return;
    const kind = state.detailKind;
    const id = state.detailId;
    const ep = kind === 'kernel'
      ? `/api/gateway/workers/${encodeURIComponent(id)}/logs?lines=100`
      : kind === 'runtime'
        ? `/api/gateway/runtimes/${encodeURIComponent(id)}/logs?lines=100`
        : `/api/gateway/providers/${encodeURIComponent(id)}/logs?lines=100`;
    try {
      const data = await api(ep);
      if (state.detailKind !== kind || state.detailId !== id) return;
      const lines = data.lines || [];
      if (state.detail) {
        if (kind === 'kernel') state.detail.logs = lines;
        else if (kind === 'runtime') state.detail.logs = lines;
        else state.detail.logs = lines;
      }
      const pre = $('detail-content')?.querySelector('[data-detail-log]');
      if (pre) {
        const top = pre.scrollTop;
        pre.textContent = lines.length ? lines.join('\n') : '暂无日志';
        pre.scrollTop = top;
      }
      showToast('日志已刷新');
    } catch (err) {
      if (err.status !== 401) showToast(`日志刷新失败：${errorText(err)}`, true);
    }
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
  function modelStatusInfo(m) {
    const disabled = m.enabled === false;
    const available = Boolean(m.available && !m.stale && !disabled);
    const key = disabled ? 'disabled' : available ? 'available' : m.stale ? 'stale' : 'unavailable';
    const label = disabled ? '已禁用' : available ? '可用' : m.stale ? '数据过期' : '不可用';
    const tone = disabled ? 'muted' : available ? 'ok' : m.stale ? 'warn' : 'danger';
    return { disabled, available, key, label, tone };
  }
  function errorBannerHtml(message, at) {
    const raw = String(message || '');
    const match = /^([A-Za-z][A-Za-z0-9_]*):/.exec(raw);
    const code = match ? match[1] : null;
    const hint = errorHintFor(code) || '请结合实例状态、日志与配置诊断排查；修复后可重试操作或刷新。';
    return `<div class="source-error detail-error">
      <div class="detail-error-head"><strong>最近错误</strong>${code ? `<code class="error-code">${escapeHtml(code)}</code>` : ''}<span class="detail-error-time">${escapeHtml(formatTime(at))}</span></div>
      <div class="detail-error-msg">${escapeHtml(raw)}</div>
      <div class="detail-error-hint">建议：${escapeHtml(hint)}</div>
    </div>`;
  }
  function detailErrorBlock(entity) {
    return `<div data-detail-live="error" class="detail-error-wrap${entity?.lastError ? '' : ' hidden'}">${entity?.lastError ? errorBannerHtml(entity.lastError, entity.lastErrorAt) : ''}</div>`;
  }
  function detailModelsSection(models) {
    const list = Array.isArray(models) ? models : [];
    const rows = list.map((m) => {
      const info = modelStatusInfo(m);
      const hay = [m.publicModelId, m.alias, m.rawModelId, m.providerId, m.providerType, m.vendor, m.metadataSource].filter(Boolean).join(' ');
      return `<tr data-detail-model-row data-model-status="${escapeAttr(info.key)}" data-search="${escapeAttr(hay)}" class="${info.key === 'available' ? '' : ''}">
        <td class="mono">${escapeHtml(m.publicModelId)}</td>
        <td>${m.alias ? escapeHtml(m.alias) : '<span class="muted">—</span>'}</td>
        <td class="mono">${escapeHtml(m.rawModelId)}</td>
        <td>${protocolBadges(m.protocols)}</td>
        <td>${badge(info.label, info.tone, true)}</td>
        <td>${escapeHtml(formatTime(m.lastSeen))}</td>
        <td><button class="btn small" type="button" data-copy-model="${escapeAttr(m.publicModelId)}" aria-label="复制模型 ${escapeAttr(m.publicModelId)}">复制</button></td>
      </tr>`;
    }).join('');
    return `<section class="card detail-card">
      <div class="detail-section-head"><h2>模型</h2><span class="muted small" data-detail-model-count>显示 ${list.length} / ${list.length} 个模型</span></div>
      <div class="detail-model-tools">
        <label class="filter-field"><span>搜索模型 / 别名 / 原始 ID</span><input type="search" data-detail-draft="model-search" data-detail-model-search placeholder="筛选当前实例模型" aria-label="搜索当前实例模型"></label>
        <label class="filter-field"><span>状态</span><select data-detail-draft="model-status" data-detail-model-status aria-label="按状态筛选当前实例模型">
          <option value="">全部状态</option><option value="available">可用</option><option value="stale">数据过期</option><option value="unavailable">不可用</option><option value="disabled">已禁用</option>
        </select></label>
      </div>
      ${list.length ? `<div class="table-wrap"><table class="data-table detail-model-table"><thead><tr><th>公开模型 ID</th><th>别名</th><th>原始 ID</th><th>协议</th><th>状态</th><th>最近同步</th><th>操作</th></tr></thead><tbody>${rows}</tbody></table></div>` : '<div class="empty">暂无模型缓存；启动/连接该来源并同步模型后显示。</div>'}
    </section>`;
  }
  function detailSection(title, content) {
    return `<section class="card detail-card"><h2>${escapeHtml(title)}</h2>${content}</section>`;
  }
  function detailLogsSection(title, logs) {
    return `<section class="card detail-card detail-logs-card">
      <div class="detail-section-head"><h2>${escapeHtml(title)}</h2><button class="btn small" type="button" data-detail-refresh-logs>刷新日志</button></div>
      <pre class="log-content" data-detail-log tabindex="0">${escapeHtml((logs || []).join('\n') || '暂无日志')}</pre>
    </section>`;
  }
  function diagnosticsSection() {
    const items = diagnosticsViewModel();
    const body = items.length
      ? items.map((i) => `<div class="diagnostic-note ${i.tone === 'danger' ? 'is-danger' : i.tone === 'warn' ? 'is-warn' : ''}">${escapeHtml(i.text)}</div>`).join('')
      : '<div class="empty">暂无配置诊断问题；可结合上方状态、日志与错误信息排查。</div>';
    return `<section class="card detail-card">
      <h2>诊断</h2>
      <details class="diagnostics detail-diagnostics" data-detail-collapse="diagnostics">
        <summary>配置与运行诊断（展开/折叠）</summary>
        <div class="diagnostics-list">${body}</div>
      </details>
    </section>`;
  }
  function kvGrid(items) {
    return `<div class="info-grid">${items.map(([k, v]) => `<div class="info-item"><div class="k">${escapeHtml(k)}</div><div class="v">${v}</div></div>`).join('')}</div>`;
  }
  function runtimeModelToolsHtml(r) {
    const mgmt = r.capabilities?.modelManagement || {};
    const tools = [];
    if (mgmt.info) tools.push(`<button class="btn small" type="button" data-runtime-model-action="info" data-id="${escapeAttr(r.id)}">模型信息</button>`);
    if (mgmt.load) tools.push(`<button class="btn small" type="button" data-runtime-model-action="load" data-id="${escapeAttr(r.id)}">加载模型</button>`);
    if (mgmt.unload) tools.push(`<button class="btn small" type="button" data-runtime-model-action="unload" data-id="${escapeAttr(r.id)}">卸载模型</button>`);
    if (!tools.length) return '<div class="empty">该 Runtime 未声明模型信息/加载/卸载能力；仍可查看/同步模型列表与添加手动模型。</div>';
    return `<div class="inline-actions runtime-model-tools">
      <input class="runtime-model-input" data-runtime-input="${escapeAttr(r.id)}" data-detail-draft="runtime-model" type="text" placeholder="模型 ID（如 llama3:latest）" aria-label="Runtime 模型 ID">
      ${tools.join('')}
    </div>`;
  }
  function renderDetail() {
    const root = $('detail-content');
    if (!root || !state.detail) return;
    const saved = captureDetailUiState();
    if (state.detailKind === 'kernel') renderKernelDetail(root, state.detail);
    else if (state.detailKind === 'cloud') renderCloudDetail(root, state.detail);
    else renderRuntimeDetail(root, state.detail);
    restoreDetailUiState(saved);
  }
  function renderKernelDetail(root, data) {
    const w = data.worker;
    const busy = instanceBusy('worker', w.id);
    root.innerHTML = `
      <div class="detail-head">
        <div><h1 class="page-title">内核详情 · ${escapeHtml(w.displayName)}</h1><p class="page-desc">ID：${escapeHtml(w.id)} · stdio IPC 内核 Worker（无 TCP Listener）</p><div class="source-badges" data-detail-live="badges">${enabledBadge(w.enabled)}${stateBadge(w.process)}${stateBadge(w.ipc)}${healthBadge(w)}${w.autoStart ? badge('自动启动', 'info') : badge('手动启动', 'muted')}</div></div>
        <div class="detail-actions"><button class="btn" type="button" data-detail-back="${escapeAttr(detailBackPath('kernel'))}">返回内核列表</button><a class="btn" href="${escapeAttr(w.adminPrefix)}">打开原管理面板</a><button class="btn small" type="button" data-worker-action="logs" data-id="${escapeAttr(w.id)}">查看日志</button></div>
      </div>
      ${detailErrorBlock(w)}
      <section class="card detail-card"><h2>快捷操作</h2>
        <div class="card-actions">
          <button class="btn small primary" type="button" data-worker-action="start" data-id="${escapeAttr(w.id)}" ${busy || !w.enabled || (w.process === 'running' && w.ipc === 'ready') ? 'disabled' : ''}>启动</button>
          <button class="btn small" type="button" data-worker-action="stop" data-id="${escapeAttr(w.id)}" ${busy || w.process === 'stopped' || w.process === 'stopping' ? 'disabled' : ''}>停止</button>
          <button class="btn small" type="button" data-worker-action="restart" data-id="${escapeAttr(w.id)}" ${busy || !w.enabled ? 'disabled' : ''}>重启</button>
          <button class="btn small" type="button" data-worker-action="refresh-models" data-id="${escapeAttr(w.id)}" ${busy || w.process !== 'running' || w.ipc !== 'ready' ? 'disabled' : ''}>同步模型</button>
          <label class="check-label"><input type="checkbox" data-worker-auto data-id="${escapeAttr(w.id)}" ${w.autoStart ? 'checked' : ''} ${busy ? 'disabled' : ''}> 自动启动</label>
          <span class="hint" style="margin:0">启动成功标准是进程 running 且 IPC ready；停止失败会保留进程与错误状态，不会伪报成功。</span>
        </div>
      </section>
      <section class="card detail-card"><h2>运行状态</h2>${kvGrid([
        ['进程 / IPC / API', `<span data-detail-live="worker-state">${escapeHtml(stateLabel(w.process))} / ${escapeHtml(stateLabel(w.ipc))} / ${escapeHtml(stateLabel(w.api))}</span>`],
        ['期望状态', escapeHtml(stateLabel(w.desiredState))],
        ['PID', `<span class="mono" data-detail-live="worker-pid">${escapeHtml(w.pid ?? '—')}</span>`],
        ['健康检查', escapeHtml(formatTime(w.healthCheckedAt))],
        ['可用模型', String(w.modelsAvailable ?? w.routes?.modelCount ?? 0)],
        ['最近同步', escapeHtml(formatTime(w.routes?.lastSync))],
        ['版本', escapeHtml(w.version || '—')],
        ['账号', escapeHtml(w.accounts?.count != null ? `${w.accounts.count} 个（${w.accounts.state}）` : stateLabel(w.accounts?.state))],
        ['协议', protocolBadges(w.protocols)],
        ['数据目录', `<span class="mono">${escapeHtml(w.dataDir || '—')}</span>`],
        ['托管模式', w.gatewayManaged ? 'Gateway-managed（内部 HMAC）' : '原生独立模式'],
        ['Worker Key', w.workerApiKeyConfigured ? '已配置（不回显）' : '未配置'],
      ])}</section>
      ${detailModelsSection(data.models || [])}
      ${detailLogsSection('最近日志', data.logs || [])}
      ${diagnosticsSection()}
    `;
  }
  function renderCloudDetail(root, { provider: p, diagnostics, logs, models }) {
    const busy = instanceBusy('provider', p.id);
    const running = ['running', 'starting'].includes(p.runtimeState);
    root.innerHTML = `
      <div class="detail-head">
        <div><h1 class="page-title">官方 API 详情 · ${escapeHtml(p.displayName)}</h1><p class="page-desc">ID：${escapeHtml(p.id)} · 预设 ${escapeHtml(p.preset)} · 逻辑生命周期（Node 主进程内，不创建独立 OS 进程）</p><div class="source-badges" data-detail-live="badges">${providerBadges(p)}</div></div>
        <div class="detail-actions"><button class="btn" type="button" data-detail-back="${escapeAttr(detailBackPath('cloud'))}">返回官方 API 列表</button><button class="btn small" type="button" data-provider-action="edit" data-id="${escapeAttr(p.id)}">编辑</button><button class="btn small" type="button" data-provider-action="logs" data-id="${escapeAttr(p.id)}">查看日志</button></div>
      </div>
      ${detailErrorBlock(p)}
      <div class="note-box info" style="margin-bottom:12px">说明：官方 API 不创建独立 OS 进程。“启动”仅表示允许该实例参与模型目录与路由，并在 Node 主进程内执行逻辑刷新；“停止”表示退出路由；测试连接只调用非计费模型列表/健康接口，不自动发起推理。</div>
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
      <section class="card detail-card"><h2>实例状态</h2>${kvGrid([
        ['当前逻辑状态', `<span data-detail-live="provider-state">${escapeHtml(stateLabel(p.runtimeState))}（期望：${escapeHtml(stateLabel(p.desiredState))}）</span>`],
        ['启用 / 自动启动', `${p.enabled ? '已启用' : '已停用'} / ${p.autoStart ? '是' : '否'}`],
        ['健康', `<span data-detail-live="provider-health">${healthBadge(p)}</span>`],
        ['认证 / Key', `${escapeHtml(p.auth?.type || 'none')} · ${p.auth?.secretConfigured ? '密钥已配置（不回显）' : '未配置密钥'}`],
        ['熔断 / 重试', `<span data-detail-live="provider-retry">${escapeHtml(stateLabel(p.circuitState || 'closed'))}${p.nextRetryAt ? ` · ${escapeHtml(formatRetry(p.nextRetryAt))}` : ''} · 连续失败 ${p.consecutiveFailures ?? 0} 次</span>`],
        ['模型', `<span data-detail-live="provider-models">可用 ${p.modelsAvailable ?? 0} / 发现 ${p.modelCount ?? 0}</span>`],
        ['最近同步', `<span data-detail-live="provider-sync">${escapeHtml(formatTime(p.lastSync))}</span>`],
        ['最近尝试', escapeHtml(formatTime(p.lastRefreshAttempt))],
        ['最近测试', p.lastTest ? `${escapeHtml(formatTime(p.lastTest))} · ${p.health?.ok ? '成功' : '失败'}` : '尚未测试'],
        ['厂商 / 预设', `${escapeHtml(p.vendor)} / ${escapeHtml(p.preset)}`],
        ['Base URL', `<span class="mono">${escapeHtml(p.baseUrl)}</span>`],
        ['协议', protocolBadges(p.protocols)],
        ['模型发现', `${escapeHtml(p.modelDiscovery?.mode || 'api')} ${escapeHtml(p.modelDiscovery?.path || '')}`],
        ['超时 / 流式空闲', `${p.timeoutMs ?? '—'}ms / ${p.streamIdleTimeoutMs ?? '—'}ms`],
      ])}</section>
      ${(p.manualModels || []).length ? detailSection('手动模型', manualModelsHtml(p)) : ''}
      ${detailModelsSection(models || [])}
      ${detailLogsSection('操作日志', logs || [])}
      ${diagnosticsSection()}
      <section class="card detail-card danger-zone"><h2>危险操作</h2>
        <p class="hint">删除会移除该 Provider 的配置、加密密钥引用与模型目录映射，不会停止内核 Worker 或外部进程；操作前会再次检查实例当前状态。</p>
        <div class="card-actions"><button class="btn danger" type="button" data-provider-action="delete" data-id="${escapeAttr(p.id)}" ${busy ? 'disabled' : ''}>删除 Provider</button></div>
      </section>
    `;
  }
  function renderRuntimeDetail(root, { runtime: r, diagnostics, logs, models }) {
    const busy = instanceBusy('runtime', r.id);
    const connected = r.runtimeConnected === true || r.runtimeState === 'connected';
    const hosting = r.hosting || {};
    const hostingEnabled = Boolean(hosting.enabled || hosting.managed);
    root.innerHTML = `
      <div class="detail-head">
        <div><h1 class="page-title">本地 Runtime 详情 · ${escapeHtml(r.displayName)}</h1><p class="page-desc">ID：${escapeHtml(r.id)} · 预设 ${escapeHtml(r.preset)} · 回环地址 ${escapeHtml(r.baseUrl)}</p><div class="source-badges" data-detail-live="badges">${runtimeBadges(r)}</div></div>
        <div class="detail-actions"><button class="btn" type="button" data-detail-back="${escapeAttr(detailBackPath('runtime'))}">返回本地模型列表</button><button class="btn small" type="button" data-runtime-action="edit" data-id="${escapeAttr(r.id)}">编辑</button><button class="btn small" type="button" data-runtime-action="logs" data-id="${escapeAttr(r.id)}">查看日志</button></div>
      </div>
      ${detailErrorBlock(r)}
      <div class="note-box info" style="margin-bottom:12px">“断开连接”只让 Gateway 停止路由该 Runtime，不会停止外部或托管进程；“停止托管进程”只会停止 Gateway 自己创建并通过 PID、可执行路径、创建时间验证的进程，不影响用户手动启动的外部 Runtime。</div>
      <section class="card detail-card"><h2>快捷操作</h2>
        <div class="card-actions">
          <button class="btn small primary" type="button" data-runtime-action="${connected ? 'disconnect' : 'connect'}" data-id="${escapeAttr(r.id)}" ${busy || !r.enabled ? 'disabled' : ''}>${connected ? '断开连接（不停止进程）' : '连接'}</button>
          <button class="btn small" type="button" data-runtime-action="test" data-id="${escapeAttr(r.id)}" ${busy ? 'disabled' : ''}>测试连接</button>
          <button class="btn small" type="button" data-runtime-action="refresh" data-id="${escapeAttr(r.id)}" ${busy || !connected ? 'disabled' : ''}>同步模型</button>
          <button class="btn small" type="button" data-runtime-action="add-model" data-id="${escapeAttr(r.id)}" ${busy ? 'disabled' : ''}>添加手动模型</button>
          ${hostingEnabled ? `<button class="btn small" type="button" data-runtime-action="host-start" data-id="${escapeAttr(r.id)}" ${busy || connected || hosting.cleanupPending ? 'disabled' : ''}>启动托管进程</button>` : ''}
          <label class="check-label"><input type="checkbox" data-runtime-auto data-id="${escapeAttr(r.id)}" ${r.autoStart ? 'checked' : ''} ${busy ? 'disabled' : ''}> 自动连接</label>
        </div>
      </section>
      <section class="card detail-card"><h2>模型管理操作</h2>
        <p class="hint" style="margin:0 0 8px">模型信息/加载/卸载按钮只在 Runtime 能力声明支持时显示；输入框内容在后台轮询期间会保留。</p>
        ${runtimeModelToolsHtml(r)}
      </section>
      <section class="card detail-card"><h2>连接状态</h2>${kvGrid([
        ['当前连接状态', `<span data-detail-live="runtime-state">${escapeHtml(stateLabel(r.runtimeState))}（期望：${escapeHtml(stateLabel(r.desiredState))}）</span>`],
        ['启用 / 自动连接', `${r.enabled ? '已启用' : '已停用'} / ${r.autoStart ? '是' : '否'}`],
        ['健康', `<span data-detail-live="runtime-health">${r.health?.ok === true ? '健康' : r.health?.ok === false ? '异常' : '未检查'}${r.health?.latencyMs != null ? ` · ${r.health.latencyMs}ms` : ''}</span>`],
        ['模型', `<span data-detail-live="runtime-models">可用 ${r.modelsAvailable ?? 0} / 发现 ${r.modelCount ?? 0}</span>`],
        ['最近同步', `<span data-detail-live="runtime-sync">${escapeHtml(formatTime(r.lastSync))}</span>`],
        ['最近测试', r.lastTest ? `${escapeHtml(formatTime(r.lastTest))} · ${r.health?.ok ? '成功' : '失败'}` : '尚未测试'],
        ['Base URL', `<span class="mono">${escapeHtml(r.baseUrl)}</span>`],
        ['超时 / 流式空闲', `${r.timeoutMs ?? '—'}ms / ${r.streamIdleTimeoutMs ?? '—'}ms`],
      ])}</section>
      <section class="card detail-card"><h2>进程托管</h2>${hostingEnabled ? kvGrid([
        ['托管配置', '已启用'],
        ['托管状态', `<span data-detail-live="hosting-state">${escapeHtml(stateLabel(hosting.state || 'stopped'))}${hosting.cleanupPending ? '（清理待完成）' : ''}</span>`],
        ['Gateway 自有进程', hosting.owned ? '是' : '否'],
        ['PID', `<span class="mono" data-detail-live="hosting-pid">${escapeHtml(hosting.pid ?? '—')}</span>`],
        ['进程启动时间', escapeHtml(formatTime(hosting.startedAt))],
        ['退出码 / 原因', `${hosting.exitCode ?? '—'} / ${escapeHtml(hosting.exitReason || '—')}`],
        ['可执行文件', `<span class="mono">${escapeHtml(hosting.command || '—')}</span>`],
        ['启动参数', `<span class="mono">${escapeHtml((hosting.args || []).join(' ') || '—')}</span>`],
        ['工作目录', `<span class="mono">${escapeHtml(hosting.cwd || '.')}</span>`],
        ['环境变量名', escapeHtml(Object.keys(hosting.env || {}).join(', ') || '—')],
        ['环境变量引用名', escapeHtml((hosting.envRefNames || Object.keys(hosting.envRefs || {})).join(', ') || '—')],
        ['就绪 / 停止超时', `${hosting.readyTimeoutMs ?? '—'}ms / ${hosting.stopTimeoutMs ?? '—'}ms`],
        ['清理状态', hosting.cleanupPending ? '清理待完成' : '无待清理信息'],
      ]) : '<div class="empty">此 Runtime 未配置进程托管，仅连接已有回环服务。</div>'}
      </section>
      ${(r.manualModels || []).length ? detailSection('手动模型', manualModelsHtml(r)) : ''}
      ${detailModelsSection(models || [])}
      ${detailLogsSection('最近日志', logs || [])}
      ${diagnosticsSection()}
      <section class="card detail-card danger-zone"><h2>危险操作</h2>
        <p class="hint">停止托管进程仅影响 Gateway 启动并验证过身份的自有进程（PID、可执行路径、创建时间）；外部手动启动的 Runtime 永不会被停止。删除会移除实例配置、模型映射与密钥引用。操作前会再次检查对象当前状态。</p>
        <div class="card-actions">
          ${hostingEnabled ? `<button class="btn warn" type="button" data-runtime-action="host-stop" data-id="${escapeAttr(r.id)}" ${busy || !hosting.owned ? 'disabled' : ''}>停止托管进程（仅 Gateway 自有）</button>` : ''}
          <button class="btn danger" type="button" data-runtime-action="delete" data-id="${escapeAttr(r.id)}" ${busy ? 'disabled' : ''}>删除 Runtime</button>
        </div>
      </section>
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
  function editorFormSignature() {
    const form = $('provider-form');
    if (!form) return '';
    return JSON.stringify($$('input, select, textarea', form).filter((el) => !el.disabled).map((el) => ({
      id: el.id || el.getAttribute('data-preset-field') || el.name || '',
      type: el.type || el.tagName,
      value: el.type === 'checkbox' || el.type === 'radio' ? el.checked : el.value,
    })));
  }
  function clearEditorError() {
    const errEl = $('provider-form-error');
    if (errEl) { errEl.textContent = ''; errEl.removeAttribute('data-code'); }
    const form = $('provider-form');
    if (form) {
      for (const el of $$('[aria-invalid="true"]', form)) el.removeAttribute('aria-invalid');
    }
  }
  function showEditorError(err, fieldOverride = null) {
    const errEl = $('provider-form-error');
    const msg = errorText(err);
    if (errEl) errEl.textContent = msg;
    let field = fieldOverride || null;
    if (!field) {
      const text = `${err?.code || ''} ${err?.message || ''}`;
      if (/baseUrl|base url|endpoint|loopback|https?:\/\//i.test(text)) {
        field = $('pf-baseUrl') || $('pf-endpoint') || null;
      } else if (/displayName|display name/i.test(text)) field = $('provider-display-name');
      else if (/timeoutMs|streamIdle|timeout/i.test(text)) field = /streamIdle/i.test(text) ? $('provider-stream-idle-timeout') : $('provider-timeout');
      else if (/hosting\.command|command is required|executable/i.test(text)) field = $('provider-hosting-command');
      else if (/hosting\.cwd|cwd/i.test(text)) field = $('provider-hosting-cwd');
      else if (/hosting\.(env|envRefs)|envRefs|env /i.test(text)) field = $('provider-hosting-env-refs');
      else if (/hosting\.args|args/i.test(text)) field = $('provider-hosting-args');
      else if (/secret|api key|apikey|auth/i.test(text)) field = $('provider-api-key');
      else if (/provider id|\bid\b|already exists|conflict/i.test(text)) field = $('provider-id');
    }
    if (field && typeof field.focus === 'function') {
      field.setAttribute('aria-invalid', 'true');
      try { field.focus({ preventScroll: false }); } catch {}
      setTimeout(() => { try { field.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch {} }, 0);
    }
  }
  function presetFieldMeta(preset) {
    if (!preset) return [];
    const fields = [...(preset.fields || [])];
    if (!fields.some((f) => f.name === 'baseUrl') && preset.id !== 'azure-openai') {
      fields.push({ name: 'baseUrl', default: preset.baseUrl || '' });
    }
    return fields;
  }
  function capturePresetForm(preset) {
    const dynamic = {};
    for (const f of presetFieldMeta(preset)) {
      const el = document.querySelector(`#provider-dynamic-fields [data-preset-field="${CSS.escape(f.name)}"]`);
      if (!el) continue;
      const def = String(f.default ?? '');
      dynamic[f.name] = { value: el.value, modified: el.value !== def };
    }
    const hosting = {};
    for (const id of ['provider-hosting-enabled', 'provider-hosting-command', 'provider-hosting-args', 'provider-hosting-cwd', 'provider-hosting-ready-timeout', 'provider-hosting-stop-timeout', 'provider-hosting-env', 'provider-hosting-env-refs']) {
      const el = $(id);
      if (!el) continue;
      hosting[id] = el.type === 'checkbox' ? el.checked : el.value;
    }
    return {
      id: $('provider-id')?.value || '',
      displayName: $('provider-display-name')?.value || '',
      oldDefaultDisplayName: preset?.displayName || '',
      enabled: $('provider-enabled')?.value || '1',
      autoStart: $('provider-auto-start')?.value || '0',
      timeout: $('provider-timeout')?.value || '',
      timeoutDefault: String(preset?.timeoutMs ?? 120000),
      streamIdle: $('provider-stream-idle-timeout')?.value || '',
      authType: $('provider-auth-type')?.value || '',
      authHeader: $('provider-auth-header')?.value || '',
      defaultAuthType: preset?.auth?.type || 'none',
      defaultAuthHeader: preset?.auth?.headerName || '',
      discoveryMode: $('provider-discovery-mode')?.value || '',
      discoveryPath: $('provider-discovery-path')?.value || '',
      defaultDiscoveryMode: preset?.modelDiscovery?.mode || 'api',
      defaultDiscoveryPath: preset?.modelDiscovery?.path || '',
      protocols: $$('#provider-protocols input[type=checkbox]:checked').map((x) => x.value).sort(),
      defaultProtocols: [...(preset?.protocols || [])].sort(),
      manualModels: $('provider-manual-models')?.value || '',
      hosting,
      oldIsLocal: preset?.kind === 'local-runtime',
      dynamic,
      apiKey: $('provider-api-key')?.value || '',
      clearKey: Boolean($('provider-clear-key')?.checked),
    };
  }
  function restorePresetForm(snapshot, oldPreset, newPreset) {
    const provider = state.editingProvider;
    const setVal = (id, value) => { const el = $(id); if (el) el.value = value; };
    if ($('provider-id')) { $('provider-id').value = provider?.id || snapshot.id; $('provider-id').disabled = Boolean(provider); }
    if (provider || (snapshot.displayName && snapshot.displayName !== snapshot.oldDefaultDisplayName)) {
      setVal('provider-display-name', snapshot.displayName);
    }
    setVal('provider-enabled', snapshot.enabled);
    setVal('provider-auto-start', snapshot.autoStart);
    if (provider || snapshot.timeout !== snapshot.timeoutDefault) setVal('provider-timeout', snapshot.timeout);
    if (snapshot.streamIdle) setVal('provider-stream-idle-timeout', snapshot.streamIdle);
    if (provider || snapshot.authType !== snapshot.defaultAuthType) setVal('provider-auth-type', snapshot.authType);
    if (provider || snapshot.authHeader !== snapshot.defaultAuthHeader) setVal('provider-auth-header', snapshot.authHeader);
    if (provider || snapshot.discoveryMode !== snapshot.defaultDiscoveryMode) setVal('provider-discovery-mode', snapshot.discoveryMode);
    if (provider || snapshot.discoveryPath !== snapshot.defaultDiscoveryPath) setVal('provider-discovery-path', snapshot.discoveryPath);
    const newProtocolInputs = $$('#provider-protocols input[type=checkbox]');
    if (provider || snapshot.protocols.join(',') !== snapshot.defaultProtocols.join(',')) {
      const selected = new Set(snapshot.protocols);
      let count = 0;
      for (const input of newProtocolInputs) {
        input.checked = selected.has(input.value);
        if (input.checked) count += 1;
      }
      if (!count) {
        for (const input of newProtocolInputs) input.checked = (newPreset.protocols || []).includes(input.value);
      }
    }
    if (snapshot.manualModels) setVal('provider-manual-models', snapshot.manualModels);
    if (oldPreset?.kind === 'local-runtime' && newPreset?.kind === 'local-runtime') {
      for (const [id, value] of Object.entries(snapshot.hosting || {})) {
        const el = $(id);
        if (!el) continue;
        if (el.type === 'checkbox') el.checked = Boolean(value);
        else el.value = value;
      }
    }
    for (const [name, info] of Object.entries(snapshot.dynamic || {})) {
      if (!info.modified) continue;
      const el = document.querySelector(`#provider-dynamic-fields [data-preset-field="${CSS.escape(name)}"]`);
      if (el) el.value = info.value;
    }
    if ($('provider-api-key') && !$('provider-api-key').disabled) $('provider-api-key').value = snapshot.apiKey || '';
    if ($('provider-clear-key')) $('provider-clear-key').checked = Boolean(snapshot.clearKey);
    const baseField = document.querySelector('#provider-dynamic-fields [data-preset-field="baseUrl"]');
    if (baseField && !baseField.id) baseField.id = 'pf-baseUrl';
    const endpointField = document.querySelector('#provider-dynamic-fields [data-preset-field="endpoint"]');
    if (endpointField && !endpointField.id) endpointField.id = 'pf-endpoint';
  }
  function openEditor({ presetId = null, provider = null, kind = null } = {}) {
    const modal = $('provider-editor');
    if (!modal) return;
    const wasOpen = modalStack.some((entry) => entry.el === modal);
    if (!wasOpen) {
      state.editorTrigger = captureOpener(modal);
    }
    state.editingProvider = provider || null;
    state.editorKind = provider?.kind || kind || 'cloud-api';
    state.editorOpen = true;
    state.editorSaving = false;
    $('editor-title').textContent = provider ? `编辑模型来源 · ${provider.id}` : (state.editorKind === 'local-runtime' ? '新增本地 Runtime' : '新增官方 API Provider');
    clearEditorError();
    const defPreset = provider?.preset || presetId || (state.editorKind === 'local-runtime' ? 'ollama' : 'openai');
    populatePresetSelect();
    if ($('provider-preset')) $('provider-preset').value = defPreset;
    const preset = presetById(defPreset);
    state.editorLastPresetId = defPreset;
    if ($('provider-id')) { $('provider-id').value = provider?.id || ''; $('provider-id').disabled = Boolean(provider); }
    if ($('provider-display-name')) $('provider-display-name').value = provider?.displayName || preset?.displayName || '';
    if ($('provider-enabled')) $('provider-enabled').value = provider?.enabled === false ? '0' : '1';
    if ($('provider-auto-start')) $('provider-auto-start').value = provider?.autoStart ? '1' : '0';
    if ($('provider-api-key')) {
      $('provider-api-key').value = '';
      $('provider-api-key').disabled = false;
      $('provider-api-key').placeholder = provider?.auth?.secretConfigured ? '已配置（留空保持现有密钥；填写则替换）' : '只发送到本机 Gateway，保存后不回显';
      $('provider-api-key').setAttribute('aria-describedby', 'provider-key-hint');
    }
    if ($('provider-clear-key-wrap')) $('provider-clear-key-wrap').classList.toggle('hidden', !provider?.auth?.secretConfigured);
    if ($('provider-clear-key')) { $('provider-clear-key').checked = false; $('provider-clear-key').disabled = false; }
    applyPresetDefaults(preset, provider);
    if ($('provider-clear-key')) $('provider-clear-key').checked = false;
    // Ensure the dynamic base URL has a concrete id for field error focus/ARIA.
    const baseField = document.querySelector('#provider-dynamic-fields [data-preset-field="baseUrl"]');
    if (baseField && !baseField.id) baseField.id = 'pf-baseUrl';
    const endpointField = document.querySelector('#provider-dynamic-fields [data-preset-field="endpoint"]');
    if (endpointField && !endpointField.id) endpointField.id = 'pf-endpoint';
    state.editorBaseline = editorFormSignature();
    showManagedModal({
      id: 'provider-editor',
      trigger: wasOpen ? undefined : state.editorTrigger,
      initialFocus: 'provider-preset',
      fallbackFocus: () => $('btn-add-provider') || document.querySelector('.view.active'),
      onEscape: () => closeEditor(),
      onBackdrop: () => closeEditor(),
    });
  }
  function closeEditorNow({ refresh = true } = {}) {
    if (!state.editorOpen && !modalStack.some((entry) => entry.el.id === 'provider-editor')) return;
    state.editorOpen = false;
    state.editorSaving = false;
    state.editingProvider = null;
    state.editorBaseline = '';
    state.editorLastPresetId = null;
    state.editorTrigger = null;
    hideManagedModal('provider-editor');
    if (refresh && state.activeView === 'detail' && state.detailKind && state.detailId) refreshDetailSilent({ force: true }).catch(() => {});
  }
  function closeEditor() {
    if (state.editorSaving) return;
    if (state.editorBaseline && state.editorBaseline !== editorFormSignature()) {
      confirmDialog({
        title: '放弃未保存的修改？',
        message: '当前配置表单有尚未保存的修改；关闭后这些输入将丢失。',
        details: ['API Key 输入框中的内容不会被保存或回显。', '选择“继续编辑”可返回表单；选择“放弃修改”将关闭弹窗。'],
        confirmLabel: '放弃修改',
        danger: true,
        fallbackFocus: '#btn-add-provider',
      }).then((ok) => {
        if (ok) closeEditorNow();
      });
      return;
    }
    closeEditorNow();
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
      let hostingEnv;
      let hostingEnvRefs;
      try { hostingEnv = parseKeyValueLines($('provider-hosting-env')?.value || '', '非敏感 value'); } catch (err) {
        const e = new Error(err.message); e.fieldId = 'provider-hosting-env'; e.code = 'PROVIDER_CONFIG_INVALID'; throw e;
      }
      try { hostingEnvRefs = parseKeyValueLines($('provider-hosting-env-refs')?.value || '', 'vault:...'); } catch (err) {
        const e = new Error(err.message); e.fieldId = 'provider-hosting-env-refs'; e.code = 'PROVIDER_CONFIG_INVALID'; throw e;
      }
      payload.hosting = {
        enabled: Boolean($('provider-hosting-enabled')?.checked),
        command: $('provider-hosting-command')?.value.trim() || '',
        args: ($('provider-hosting-args')?.value || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
        cwd: $('provider-hosting-cwd')?.value.trim() || '.',
        env: hostingEnv,
        envRefs: hostingEnvRefs,
        readyTimeoutMs: Number($('provider-hosting-ready-timeout')?.value || existingH.readyTimeoutMs || 30000),
        stopTimeoutMs: Number($('provider-hosting-stop-timeout')?.value || existingH.stopTimeoutMs || 5000),
      };
    }
    const idInput = $('provider-id')?.value.trim();
    if (idInput && !state.editingProvider) payload.id = idInput;
    $$('#provider-dynamic-fields [data-preset-field]').forEach((el) => { payload[el.dataset.presetField] = el.value; });
    const clearKey = Boolean($('provider-clear-key')?.checked);
    const apiKey = $('provider-api-key')?.value;
    if (clearKey) payload.clearApiKey = true;
    else if (apiKey) payload.apiKey = apiKey;
    return payload;
  }
  function validateProviderPayload(payload) {
    const preset = presetById(payload.preset);
    if (!preset) { const e = new Error('请选择有效的预设'); e.fieldId = 'provider-preset'; e.code = 'PROVIDER_CONFIG_INVALID'; throw e; }
    const fields = [...(preset.fields || [])];
    const hasBase = fields.some((f) => f.name === 'baseUrl');
    if (!hasBase && preset.id !== 'azure-openai') fields.push({ name: 'baseUrl', label: 'Base URL', required: true });
    for (const f of fields) {
      if (!f.required) continue;
      const el = document.querySelector(`#provider-dynamic-fields [data-preset-field="${CSS.escape(f.name)}"]`);
      if (!el) continue;
      if (!String(el.value || '').trim()) {
        const e = new Error(`${f.label || f.name} 为必填项`);
        e.code = 'PROVIDER_CONFIG_INVALID';
        e.fieldId = el.id || null;
        e.fieldEl = el;
        throw e;
      }
    }
    if (!payload.displayName || !String(payload.displayName).trim()) {
      const e = new Error('显示名称为必填项'); e.code = 'PROVIDER_CONFIG_INVALID'; e.fieldId = 'provider-display-name'; throw e;
    }
    if (!Number.isFinite(payload.timeoutMs) || payload.timeoutMs < 1000 || payload.timeoutMs > 600000) {
      const e = new Error('超时必须是 1000–600000 之间的有限数字'); e.code = 'PROVIDER_CONFIG_INVALID'; e.fieldId = 'provider-timeout'; throw e;
    }
    if (payload.streamIdleTimeoutMs !== undefined && (!Number.isFinite(payload.streamIdleTimeoutMs) || payload.streamIdleTimeoutMs < 1000 || payload.streamIdleTimeoutMs > 600000)) {
      const e = new Error('流式空闲超时必须是 1000–600000 之间的有限数字'); e.code = 'PROVIDER_CONFIG_INVALID'; e.fieldId = 'provider-stream-idle-timeout'; throw e;
    }
    if (payload.hosting) {
      if (payload.hosting.enabled && !payload.hosting.command) {
        const e = new Error('启用进程托管时必须填写可执行文件路径'); e.code = 'PROVIDER_CONFIG_INVALID'; e.fieldId = 'provider-hosting-command'; throw e;
      }
      if (!Number.isFinite(payload.hosting.readyTimeoutMs) || payload.hosting.readyTimeoutMs < 1000 || payload.hosting.readyTimeoutMs > 600000) {
        const e = new Error('就绪超时必须是 1000–600000 之间的有限数字'); e.code = 'PROVIDER_CONFIG_INVALID'; e.fieldId = 'provider-hosting-ready-timeout'; throw e;
      }
      if (!Number.isFinite(payload.hosting.stopTimeoutMs) || payload.hosting.stopTimeoutMs < 500 || payload.hosting.stopTimeoutMs > 60000) {
        const e = new Error('停止超时必须是 500–60000 之间的有限数字'); e.code = 'PROVIDER_CONFIG_INVALID'; e.fieldId = 'provider-hosting-stop-timeout'; throw e;
      }
    }
    return payload;
  }
  async function saveProvider(ev) {
    ev.preventDefault();
    if (state.editorSaving) return;
    const errEl = $('provider-form-error');
    if (errEl) errEl.textContent = '';
    clearEditorError();
    let payload;
    try {
      payload = validateProviderPayload(readProviderForm());
    } catch (err) {
      showEditorError(err, err.fieldEl || err.fieldId || null);
      if (err.fieldEl && typeof err.fieldEl.focus === 'function') {
        try { err.fieldEl.focus(); } catch {}
      }
      return;
    }
    const editing = state.editingProvider;
    state.editorSaving = true;
    const btn = $('btn-provider-save');
    if (btn) { btn.disabled = true; btn.textContent = '保存中…'; }
    const result = await performOperation({
      key: `editor:${editing ? editing.id : 'new'}`, kind: editing ? (editing.kind === 'local-runtime' ? 'runtime' : 'provider') : 'editor',
      id: editing?.id || 'new', action: 'save', label: editing ? `保存配置 · ${editing.id}` : '新增模型来源',
      instanceName: editing?.displayName || (editing ? editing.id : (payload.displayName || ''))
      , stage: '正在写入配置与加密密钥库',
    }, async ({ setStage, signal }) => {
      setStage('正在验证并写入配置');
      return editing
        ? api(`/api/gateway/providers/${encodeURIComponent(editing.id)}`, { method: 'PUT', body: payload, signal })
        : api('/api/gateway/providers', { method: 'POST', body: payload, signal });
    });
    state.editorSaving = false;
    if (btn) { btn.disabled = false; btn.textContent = '保存配置'; }
    if (!result.ok) {
      if (result.error) showEditorError(result.error);
      const msg = errorText(result.error);
      showToast(`${result.partialFailure ? '部分完成' : '保存失败'}：${msg}`, true);
      // Keep the editor open and all user input untouched on failure.
      return;
    }
    if ($('provider-api-key')) $('provider-api-key').value = '';
    closeEditorNow({ refresh: false });
    showToast(editing ? `实例 ${editing.id} 已更新` : '模型来源已保存');
    await afterMutation({ models: true });
  }
  function promptDialog({ title = '输入', label = '内容', value = '', placeholder = '' } = {}) {
    return new Promise((resolve) => {
      const modal = $('prompt-modal');
      if (!modal) { resolve(window.prompt(label, value)); return; }
      state.promptTrigger = captureOpener(modal);
      state.promptResolver = resolve;
      $('prompt-title').textContent = title;
      $('prompt-label').textContent = label;
      $('prompt-input').placeholder = placeholder;
      $('prompt-input').value = value;
      showManagedModal({
        id: 'prompt-modal', trigger: state.promptTrigger, initialFocus: 'prompt-input',
        fallbackFocus: '#main-content',
        onEscape: () => closePrompt(null),
        onBackdrop: () => closePrompt(null),
      });
      const input = $('prompt-input');
      if (input) setTimeout(() => { try { input.focus(); input.select(); } catch {} }, 0);
    });
  }
  function closePrompt(value) {
    const resolver = state.promptResolver;
    state.promptResolver = null;
    state.promptTrigger = null;
    hideManagedModal('prompt-modal');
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
    return `${map[action] || opActionName(action)} · ${id}`;
  }
  function notifyOperationFailure(result, label) {
    if (!result) return;
    if (result.cancelledWait || result.cancelled) {
      showToast('已取消客户端等待；服务端操作可能仍在完成，实际状态已重新读取', false);
      return;
    }
    const hint = errorHintFor(errorCodeOf(result.error));
    const prefix = result.partialFailure ? '部分完成' : '失败';
    showToast(`${label} ${prefix}：${errorText(result.error)}${hint ? `（${hint}）` : ''}`, true);
  }
  async function afterMutation({ models = false } = {}) {
    await refreshStatus({ silent: true });
    if (models) await loadModels({ silent: true }).catch(() => {});
    if (state.activeView === 'detail' && state.detailKind && state.detailId && !state.editorOpen) {
      await refreshDetailSilent().catch(() => {});
    }
    renderCardsForCurrentView();
  }
  function workerName(id) {
    const w = state.workers.find((x) => x.id === id) || (state.detail?.worker?.id === id ? state.detail.worker : null);
    return w?.displayName || id;
  }
  function providerName(id) {
    const p = state.providers.find((x) => x.id === id) || (state.detail?.provider?.id === id ? state.detail.provider : null);
    return p?.displayName || id;
  }
  function runtimeName(id) {
    const r = state.runtimes.find((x) => x.id === id) || (state.detail?.runtime?.id === id ? state.detail.runtime : null);
    return r?.displayName || id;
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
      key: `worker:${id}:${action}`, kind: 'worker', id, action, instanceName: workerName(id),
      label: actionLabel(action, id), stage: stages[action] || '正在执行 Worker 操作',
      cancellable: action === 'refresh-models',
    }, async ({ signal }) => api(`/api/gateway/workers/${encodeURIComponent(id)}/${action}`, { method: 'POST', body: {}, signal }));
    if (result.ok) {
      const w = result.value?.worker || result.value?.status;
      if (action === 'start' || action === 'restart') {
        const ready = w?.process === 'running' && w?.ipc === 'ready';
        if (ready) showToast(`${workerName(id)} 启动成功：进程运行中 · IPC 就绪`);
        else showToast(`${workerName(id)} 已返回启动结果：进程 ${stateLabel(w?.process)} · IPC ${stateLabel(w?.ipc)}`, false);
      } else if (action === 'stop') {
        showToast(`${workerName(id)} 已停止：进程 ${stateLabel(w?.process || 'stopped')}`);
      } else if (action === 'refresh-models') {
        showToast(`${workerName(id)} 模型同步完成：${result.value?.modelCount ?? result.value?.routes?.modelCount ?? '—'} 个`);
      } else {
        showToast(`${workerName(id)} 操作完成`);
      }
    } else {
      notifyOperationFailure(result, `${workerName(id)} ${opActionName(action)}`);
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
        key: `provider:${id}:add-model`, kind: 'provider', id, action: 'add-model', instanceName: p?.displayName || id,
        label: actionLabel('add-model', id), stage: '正在保存手动模型并同步模型目录',
      }, async ({ signal }) => api(`/api/gateway/providers/${encodeURIComponent(id)}/models`, { method: 'POST', body: { id: modelId.trim() }, signal }));
      if (result.ok) showToast(`已添加模型 ${modelId.trim()}`);
      else notifyOperationFailure(result, `添加模型 ${modelId.trim()}`);
      await afterMutation({ models: true });
      return;
    }
    if (action === 'delete') {
      const current = p || state.providers.find((x) => x.id === id) || state.detail?.provider;
      const displayName = current?.displayName || id;
      const keyManaged = Boolean(current?.auth?.secretConfigured);
      const confirmed = await confirmDialog({
        title: '删除官方 API Provider？',
        message: `确定删除 Provider「${displayName}」(${id})？`,
        details: [
          '将删除该实例在 data/providers.json 中的配置与模型目录映射；正在使用其模型的 Agent 请求可能失败。',
          keyManaged ? '将移除该实例的加密密钥引用/条目；此操作不可撤销。' : '当前未配置密钥；不会删除其他实例的密钥。',
          '官方 API 是 Node 主进程内的逻辑实例，不会停止任何 Worker 或外部 Runtime 进程。',
        ],
        confirmLabel: '删除 Provider',
        danger: true,
        fallbackFocus: () => document.querySelector('#tab-providers.active .page-head button, #tab-providers.active .source-card button') || document.querySelector('#main-content'),
        recheck: async () => {
          const fresh = await api(`/api/gateway/providers/${encodeURIComponent(id)}`);
          if (!fresh?.provider) { const e = new Error('实例已不存在，可能已被删除'); e.code = 'PROVIDER_NOT_FOUND'; throw e; }
        },
      });
      if (!confirmed) return;
      const result = await performOperation({
        key: `provider:${id}:delete`, kind: 'provider', id, action: 'delete', instanceName: displayName,
        label: actionLabel('delete', id), stage: '正在删除实例配置与密钥引用',
      }, async ({ signal }) => api(`/api/gateway/providers/${encodeURIComponent(id)}`, { method: 'DELETE', signal }));
      if (result.ok) {
        showToast(`Provider ${id} 已删除`);
        if (state.detailId === id) navigate('/providers');
      } else {
        notifyOperationFailure(result, `删除 Provider ${id}`);
      }
      await afterMutation({ models: true });
      return;
    }
    const endpointMap = {
      start: 'start', stop: 'stop', enable: 'enable', disable: 'disable',
      test: 'test', refresh: 'refresh-models',
    };
    const ep = endpointMap[action];
    if (!ep) { showToast(`未知 Provider 操作：${action}`, true); return; }
    const stages = {
      start: '正在启动逻辑生命周期并刷新模型目录', stop: '正在停止逻辑生命周期并标记模型不可用',
      enable: '正在启用实例并刷新模型目录', disable: '正在停用实例并标记模型不可用',
      test: '正在测试连接（仅非计费模型列表/健康接口）', refresh: '正在获取模型列表',
    };
    const result = await performOperation({
      key: `provider:${id}:${action}`, kind: 'provider', id, action, instanceName: p?.displayName || id,
      label: actionLabel(action, id), stage: stages[action] || '正在执行 Provider 操作',
      cancellable: action === 'test' || action === 'refresh',
    }, async ({ setStage, signal }) => {
      setStage(stages[action] || '正在执行操作');
      return api(`/api/gateway/providers/${encodeURIComponent(id)}/${ep}`, { method: 'POST', body: {}, signal });
    });
    if (result.ok) {
      const value = result.value || {};
      if (action === 'test') showToast(`${providerName(id)} 测试连接成功：${value.latencyMs ?? '—'}ms，模型 ${value.modelCount ?? 0} 个`);
      else if (action === 'refresh') showToast(`${providerName(id)} 模型同步完成：${value.modelCount ?? 0} 个`);
      else if (action === 'disable') showToast(`${providerName(id)} 已停用`);
      else if (action === 'enable') showToast(`${providerName(id)} 已启用（逻辑状态：${stateLabel(value.provider?.runtimeState || value.status?.runtimeState)}）`);
      else showToast(`${providerName(id)} ${opActionName(action)}完成（逻辑状态：${stateLabel(value.provider?.runtimeState || value.status?.runtimeState)}）`);
    } else {
      notifyOperationFailure(result, `${providerName(id)} ${opActionName(action)}`);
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
        key: `runtime:${id}:add-model`, kind: 'runtime', id, action: 'add-model', instanceName: r?.displayName || id,
        label: actionLabel('add-model', id), stage: '正在保存手动模型并刷新目录',
      }, async ({ signal }) => api(`/api/gateway/providers/${encodeURIComponent(id)}/models`, { method: 'POST', body: { id: modelId.trim() }, signal }));
      if (result.ok) showToast(`已添加模型 ${modelId.trim()}`);
      else notifyOperationFailure(result, `添加模型 ${modelId.trim()}`);
      await afterMutation({ models: true });
      return;
    }
    if (action === 'delete') {
      const current = r || state.runtimes.find((x) => x.id === id) || state.detail?.runtime;
      const displayName = current?.displayName || id;
      const h = current?.hosting || {};
      const details = h.owned
        ? [
          `将先停止 Gateway 自有托管进程 PID ${h.pid ?? '—'}（仅当 PID、可执行路径、创建时间验证通过；停止失败会中止删除，不会静默删除配置）。`,
          '停止成功后删除实例配置、模型目录映射与对应加密密钥引用；此操作不可撤销。',
          '不会停止任何用户手动启动的外部 Runtime 进程。',
        ]
        : [
          '当前没有 Gateway 自有托管进程；不会停止任何外部或手动启动的 Runtime 进程。',
          '将删除实例配置、模型目录映射与对应加密密钥引用；此操作不可撤销。',
        ];
      const confirmed = await confirmDialog({
        title: '删除本地 Runtime？',
        message: `确定删除本地 Runtime「${displayName}」(${id})？`,
        details,
        confirmLabel: '删除 Runtime',
        danger: true,
        fallbackFocus: () => document.querySelector('#tab-runtimes.active .page-head button, #tab-runtimes.active .source-card button') || document.querySelector('#main-content'),
        recheck: async () => {
          const fresh = (await api(`/api/gateway/runtimes/${encodeURIComponent(id)}`)).runtime;
          if (!fresh) { const e = new Error('Runtime 已不存在，可能已被删除'); e.code = 'PROVIDER_NOT_FOUND'; throw e; }
          if (Boolean(fresh.hosting?.owned) !== Boolean(h.owned) || (fresh.hosting?.pid ?? null) !== (h.pid ?? null)) {
            refreshStatus({ silent: true }).catch(() => {});
            const e = new Error('Runtime 的托管状态已变化，请取消并刷新后重新确认'); e.code = 'RUNTIME_STATE_CHANGED'; throw e;
          }
        },
      });
      if (!confirmed) return;
      const result = await performOperation({
        key: `runtime:${id}:delete`, kind: 'runtime', id, action: 'delete', instanceName: displayName,
        label: actionLabel('delete', id), stage: h.owned ? '正在停止 Gateway 自有托管进程并删除配置' : '正在删除实例配置与密钥引用',
      }, async ({ signal }) => api(`/api/gateway/providers/${encodeURIComponent(id)}`, { method: 'DELETE', signal }));
      if (result.ok) {
        showToast(`Runtime ${id} 已删除`);
        if (state.detailId === id) navigate('/runtimes');
      } else {
        notifyOperationFailure(result, `删除 Runtime ${id}`);
      }
      await afterMutation({ models: true });
      return;
    }
    if (action === 'host-stop') {
      const current = r || state.runtimes.find((x) => x.id === id) || state.detail?.runtime;
      const h = current?.hosting || {};
      if (!h.owned) { showToast(`${id} 当前没有 Gateway 自有托管进程，外部进程不会被停止`, true); return; }
      const confirmed = await confirmDialog({
        title: '停止 Gateway 自有托管进程？',
        message: `停止本地 Runtime「${current?.displayName || id}」(${id}) 的自有托管进程？`,
        details: [
          `仅停止 Gateway 启动并验证过 PID、可执行路径、创建时间的进程（当前 PID ${h.pid ?? '—'}）。`,
          '停止后该 Runtime 将断开连接，正在使用它的请求会失败；外部手动启动的 Runtime 不受影响。',
        ],
        confirmLabel: '停止托管进程',
        danger: true,
        fallbackFocus: () => document.querySelector('#detail-content .detail-actions button, #tab-runtimes.active .source-card button') || document.querySelector('#main-content'),
        recheck: async () => {
          const fresh = (await api(`/api/gateway/runtimes/${encodeURIComponent(id)}`)).runtime;
          if (!fresh?.hosting?.owned) { const e = new Error('托管进程已不存在或已不属于 Gateway'); e.code = 'RUNTIME_PROCESS_NOT_OWNED'; throw e; }
          if ((fresh.hosting.pid ?? null) !== (h.pid ?? null)) {
            refreshStatus({ silent: true }).catch(() => {});
            const e = new Error('托管进程 PID 已变化，请取消并刷新后重新确认'); e.code = 'RUNTIME_STATE_CHANGED'; throw e;
          }
        },
      });
      if (!confirmed) return;
    }
    const endpointMap = {
      connect: `/api/gateway/runtimes/${encodeURIComponent(id)}/connect`,
      disconnect: `/api/gateway/runtimes/${encodeURIComponent(id)}/disconnect`,
      'host-start': `/api/gateway/runtimes/${encodeURIComponent(id)}/host/start`,
      'host-stop': `/api/gateway/runtimes/${encodeURIComponent(id)}/host/stop`,
      test: `/api/gateway/providers/${encodeURIComponent(id)}/test`,
      refresh: `/api/gateway/runtimes/${encodeURIComponent(id)}/refresh-models`,
    };
    if (!endpointMap[action]) { showToast(`未知 Runtime 操作：${action}`, true); return; }
    const stages = {
      connect: '正在探测 Runtime 健康状态并同步模型', disconnect: '正在断开路由（不停止进程）',
      'host-start': '正在启动 Gateway 自有托管进程并等待就绪', 'host-stop': '正在停止 Gateway 自有托管进程',
      test: '正在测试 Runtime 健康检查', refresh: '正在获取 Runtime 模型列表',
    };
    const result = await performOperation({
      key: `runtime:${id}:${action}`, kind: 'runtime', id, action, instanceName: r?.displayName || id,
      label: actionLabel(action, id), stage: stages[action] || '正在执行 Runtime 操作',
      cancellable: action === 'test' || action === 'refresh',
    }, async ({ setStage, signal }) => {
      setStage(stages[action] || '正在执行操作');
      return api(endpointMap[action], { method: 'POST', body: action === 'disconnect' ? { stopHosted: false } : {}, signal });
    });
    if (result.ok) {
      const value = result.value || {};
      if (action === 'disconnect') {
        showToast(`${runtimeName(id)} 已断开连接${r?.hosting?.owned ? '；Gateway 自有托管进程保持运行（如需停止请使用“停止托管进程”）' : '；外部 Runtime 进程未被停止'}`);
      } else if (action === 'host-stop') showToast(`${runtimeName(id)} 的 Gateway 自有托管进程已安全停止`);
      else if (action === 'test') showToast(`${runtimeName(id)} 测试连接成功：${value.latencyMs ?? '—'}ms`);
      else if (action === 'refresh') showToast(`${runtimeName(id)} 模型同步完成：${value.modelCount ?? 0} 个`);
      else showToast(`${runtimeName(id)} ${opActionName(action)}完成（状态：${stateLabel(value.provider?.runtimeState || value.status?.runtimeState)}）`);
    } else {
      notifyOperationFailure(result, `${runtimeName(id)} ${opActionName(action)}`);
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
      instanceName: runtimeName(id),
      label: `模型${action === 'info' ? '信息' : action === 'load' ? '加载' : '卸载'} · ${id}`, stage: '正在调用 Runtime 模型管理接口',
    }, async ({ signal }) => api(`/api/gateway/runtimes/${encodeURIComponent(id)}/models/${action}`, { method: 'POST', body: { model }, signal }));
    if (result.ok) {
      const detail = action === 'info' ? result.value?.info : result.value?.result;
      showToast(`${runtimeName(id)} ${model} ${action === 'info' ? '信息' : action === 'load' ? '加载' : '卸载'}成功${detail ? `：${JSON.stringify(detail).slice(0, 220)}` : ''}`);
    } else {
      notifyOperationFailure(result, `${runtimeName(id)} 模型${action === 'info' ? '信息' : action === 'load' ? '加载' : '卸载'} ${model}`);
    }
    await afterMutation({});
  }
  async function setAutoStart(kind, id, value, input) {
    const endpoint = kind === 'worker'
      ? `/api/gateway/workers/${encodeURIComponent(id)}/auto-start`
      : `/api/gateway/providers/${encodeURIComponent(id)}/auto-start`;
    const kindName = kind === 'worker' ? 'worker' : 'provider';
    const name = kind === 'worker' ? workerName(id) : providerName(id);
    const result = await performOperation({
      key: `${kindName}:${id}:auto-start:${value}`, kind: kindName, id, action: 'auto-start', instanceName: name,
      label: `设置${kind === 'worker' ? '自动启动' : '自动连接'} · ${id}`, stage: '正在持久化状态文件',
    }, async ({ signal }) => api(endpoint, { method: 'POST', body: { autoStart: value }, signal }));
    if (result.ok) {
      showToast(`${name} 自动${kind === 'worker' ? '启动' : '启动/连接'}已${value ? '开启' : '关闭'}`);
    } else {
      if (input) input.checked = !value;
      notifyOperationFailure(result, `${name} 设置自动启动/连接`);
    }
    await afterMutation({});
  }
  async function removeManualModel(providerId, modelId) {
    const p = state.providers.find((x) => x.id === providerId) || state.runtimes.find((x) => x.id === providerId) || state.detail?.provider || state.detail?.runtime;
    const confirmed = await confirmDialog({
      title: '移除手动模型？',
      message: `从「${p?.displayName || providerId}」(${providerId}) 移除手动模型 ${modelId}？`,
      details: [
        '将从实例配置的手动模型列表与模型目录映射中移除该模型。',
        '不会删除实例、API Key 或 Worker/Runtime 进程；正在使用该模型的 Agent 请求可能失败。',
      ],
      confirmLabel: '移除模型',
      danger: true,
      fallbackFocus: () => document.querySelector('#detail-content .detail-actions button, #main-content .view.active') || document.querySelector('#main-content'),
      recheck: async () => {
        const fresh = await api(`/api/gateway/providers/${encodeURIComponent(providerId)}`);
        if (!fresh?.provider) { const e = new Error('Provider 已不存在'); e.code = 'PROVIDER_NOT_FOUND'; throw e; }
      },
    });
    if (!confirmed) return;
    const result = await performOperation({
      key: `provider:${providerId}:remove-model:${modelId}`, kind: 'provider', id: providerId, action: 'remove-model',
      instanceName: p?.displayName || providerId,
      label: `移除手动模型 · ${providerId}`, stage: '正在更新配置并刷新模型目录',
    }, async ({ signal }) => api(`/api/gateway/providers/${encodeURIComponent(providerId)}/models?model=${encodeURIComponent(modelId)}`, { method: 'DELETE', signal }));
    if (result.ok) showToast(`已移除 ${modelId}`); else notifyOperationFailure(result, `移除模型 ${modelId}`);
    await afterMutation({ models: true });
  }
  async function toggleModel(publicModelId, enabled) {
    const result = await performOperation({
      key: `model:${publicModelId}:toggle`, kind: 'model', id: publicModelId, action: 'toggle',
      label: `${enabled ? '启用' : '禁用'}模型 · ${publicModelId}`, stage: '正在更新模型目录',
    }, async ({ signal }) => api('/api/gateway/models/toggle', { method: 'POST', body: { publicModelId, enabled }, signal }));
    if (result.ok) showToast(`模型 ${publicModelId} 已${enabled ? '启用' : '禁用'}`);
    else notifyOperationFailure(result, `${enabled ? '启用' : '禁用'}模型 ${publicModelId}`);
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
    if (result.ok) showToast('模型别名已保存'); else notifyOperationFailure(result, `设置模型别名 ${publicModelId}`);
    await afterMutation({ models: true });
  }

  // ---------------- Logs ----------------
  async function openLogs(kind, id) {
    const drawer = $('log-drawer');
    state.logContext = { kind, id };
    state.logTrigger = captureOpener(drawer);
    const titles = { worker: 'Worker 日志', runtime: 'Runtime 日志', provider: 'Provider 日志' };
    $('log-title').textContent = `${titles[kind] || '实例日志'} · ${id}`;
    $('log-sub').textContent = '只显示最近脱敏日志，最多 500 行';
    showManagedModal({
      id: 'log-drawer', trigger: state.logTrigger, initialFocus: 'btn-log-close',
      fallbackFocus: '#main-content', onEscape: closeLogDrawer,
    });
    await refreshLogs();
  }
  function closeLogDrawer() {
    if (!modalStack.some((entry) => entry.el.id === 'log-drawer')) return;
    state.logContext = null;
    state.logTrigger = null;
    hideManagedModal('log-drawer');
  }
  async function refreshLogs() {
    if (!state.logContext) return;
    const { kind, id } = state.logContext;
    const pre = $('log-content');
    const scrollTop = pre ? pre.scrollTop : 0;
    try {
      const ep = kind === 'worker'
        ? `/api/gateway/workers/${encodeURIComponent(id)}/logs?lines=300`
        : kind === 'runtime'
          ? `/api/gateway/runtimes/${encodeURIComponent(id)}/logs?lines=300`
          : `/api/gateway/providers/${encodeURIComponent(id)}/logs?lines=300`;
      const data = await api(ep);
      if (!state.logContext || state.logContext.kind !== kind || state.logContext.id !== id) return;
      pre.textContent = (data.lines || []).length ? data.lines.join('\n') : '暂无日志';
      if (pre) pre.scrollTop = scrollTop;
      if (kind === 'worker' && data.status) {
        $('log-sub').textContent = `进程=${stateLabel(data.status.process)} · IPC=${stateLabel(data.status.ipc)} · API=${stateLabel(data.status.api)}${data.status.lastError ? ` · ${data.status.lastError}` : ''}`;
      } else if (kind === 'runtime' && data.hosting) {
        $('log-sub').textContent = `托管状态=${stateLabel(data.hosting.state)} · PID=${data.hosting.pid ?? '—'} · 自有=${data.hosting.owned ? '是' : '否'}${data.hosting.cleanupPending ? ' · 清理待完成' : ''}`;
      } else if (kind === 'provider' && data.provider) {
        $('log-sub').textContent = `状态=${stateLabel(data.provider.runtimeState)} · 健康=${data.provider.health?.ok === true ? '正常' : data.provider.health?.ok === false ? '异常' : '未检查'}`;
      }
    } catch (err) {
      if (pre) pre.textContent = `读取日志失败：${errorText(err)}`;
    }
  }

  // ---------------- Login / boot / polling ----------------
  let poller = null;
  function stopPolling() {
    if (poller) { poller.stop(); poller = null; }
    if (state.pollingTimer) { clearInterval(state.pollingTimer); state.pollingTimer = null; }
  }
  function showLoginScreen() {
    $('app-shell')?.classList.add('hidden');
    $('login-panel')?.classList.remove('hidden');
    stopPolling();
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
    if (poller) return;
    poller = new AdaptivePoller({
      idleMs: 5000,
      activeMs: 2000,
      maxBackoffMs: 30000,
      isActive: () => [...state.operations.values()].some((o) => o.status === 'running')
        || (state.serverOperations || []).some((o) => ['running', 'accepted', 'queued', 'waiting_upstream', 'reconciling', 'cancelling'].includes(o.status)),
      tick: async () => {
        if (!state.authenticated || state.editorOpen || modalStack.length > 0) return true;
        if ($('provider-editor') && !$('provider-editor').classList.contains('hidden')) return true;
        const statusRes = await refreshStatus({ silent: true });
        if (statusRes && statusRes.ok === false && statusRes.skipped !== true) return false;
        if (state.activeView === 'detail' && state.detailKind && state.detailId) await refreshDetailSilent();
        await loadServerOperations().catch(() => {});
        updateOperationElapsed();
        return true;
      },
    });
    poller.start();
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
    await loadServerOperations().catch(() => {});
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
  function resetEditorForm() {
    openEditor({ presetId: $('provider-preset')?.value, provider: state.editingProvider });
  }
  function handlePresetChange() {
    const newPreset = presetById($('provider-preset')?.value);
    if (!newPreset) return;
    const oldId = state.editorLastPresetId || state.editingProvider?.preset || newPreset.id;
    const oldPreset = presetById(oldId);
    const snapshot = capturePresetForm(oldPreset);
    applyPresetDefaults(newPreset, state.editingProvider && state.editingProvider.preset === newPreset.id ? state.editingProvider : null);
    restorePresetForm(snapshot, oldPreset, newPreset);
    state.editorLastPresetId = newPreset.id;
    clearEditorError();
  }
  // ---------------- Model bulk actions / export ----------------
  async function bulkToggleModels(enable) {
    if (!state.selectedModels.size) { showToast('请先勾选要处理的模型', true); return; }
    const ids = [...state.selectedModels];
    const targets = state.models.filter((m) => state.selectedModels.has(m.publicModelId));
    const confirmed = await confirmDialog({
      title: enable ? '批量启用模型' : '批量禁用模型',
      message: `将修改 ${ids.length} 个模型，影响 /v1 模型列表与推理路由可用性。`,
      details: targets.slice(0, 8).map((m) => m.publicModelId).concat(ids.length > 8 ? [`… 其余 ${ids.length - 8} 个`] : []),
      confirmLabel: enable ? '批量启用' : '批量禁用',
      danger: !enable,
    });
    if (!confirmed) return;
    let okCount = 0; let fail = 0;
    for (const id of ids) {
      try {
        await api('/api/gateway/models/toggle', { method: 'POST', body: { publicModelId: id, enabled: enable } });
        okCount += 1;
      } catch { fail += 1; }
    }
    state.selectedModels.clear();
    showToast(`批量${enable ? '启用' : '禁用'}完成：成功 ${okCount}${fail ? `，失败 ${fail}` : ''}`, fail > 0);
    await loadModels({ silent: true }).catch(() => {});
  }
  function exportFilteredModels() {
    const payload = {
      exportedAt: new Date().toISOString(),
      count: state.models.length,
      models: state.models.map((m) => ({
        publicModelId: m.publicModelId, rawModelId: m.rawModelId, providerId: m.providerId,
        providerType: m.providerType, vendor: m.vendor, protocols: m.protocols,
        capabilities: m.capabilities, enabled: m.enabled !== false, available: m.available,
        stale: m.stale, status: m.status, alias: m.alias || null, metadataSource: m.metadataSource,
      })),
    };
    try {
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `models-export-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast(`已导出 ${payload.count} 个筛选结果`);
    } catch (err) {
      showToast(`导出失败：${errorText(err)}`, true);
    }
  }

  // ---------------- Command palette ----------------
  function commandPaletteItems() {
    const q = ($('command-input')?.value || '').trim().toLowerCase();
    const items = [
      { label: '前往：总览', hint: '/overview', run: () => navigate('/overview') },
      { label: '前往：内核 Worker', hint: '/kernels', run: () => navigate('/kernels') },
      { label: '前往：官方 API', hint: '/providers', run: () => navigate('/providers') },
      { label: '前往：本地 Runtime', hint: '/runtimes', run: () => navigate('/runtimes') },
      { label: '前往：模型目录', hint: '/models', run: () => navigate('/models') },
      { label: '前往：API 接入', hint: '/api', run: () => navigate('/api') },
      { label: '前往：日志与诊断', hint: '/logs', run: () => navigate('/logs') },
      { label: '前往：设置', hint: '/settings', run: () => navigate('/settings') },
      { label: '刷新状态', hint: '操作', run: () => manualRefreshData({ statusMessage: '状态已刷新' }) },
      { label: '刷新服务端操作记录', hint: '操作', run: () => loadServerOperations().catch(() => {}) },
    ];
    for (const w of state.workers || []) items.push({ label: `Worker：${w.displayName || w.id}`, hint: `${w.id} · ${w.runtimeState || w.process}`, run: () => navigate(`/kernels/${encodeURIComponent(w.id)}/`) });
    for (const p of state.providers || []) items.push({ label: `Provider：${p.displayName || p.id}`, hint: `${p.id} · ${p.observedState || p.runtimeState}`, run: () => navigate(`/providers/${encodeURIComponent(p.id)}/`) });
    for (const r of state.runtimes || []) items.push({ label: `Runtime：${r.displayName || r.id}`, hint: `${r.id} · ${r.observedState || r.runtimeState}`, run: () => navigate(`/runtimes/${encodeURIComponent(r.id)}/`) });
    for (const m of state.models || []) {
      const path = m.providerType === 'local-runtime' ? `/runtimes/${encodeURIComponent(m.providerId)}/`
        : m.providerType === 'cloud-api' ? `/providers/${encodeURIComponent(m.providerId)}/`
          : `/kernels/${encodeURIComponent(m.providerId)}/`;
      items.push({ label: `模型：${m.publicModelId}`, hint: m.alias ? `别名 ${m.alias}` : m.providerId, run: () => navigate(path) });
    }
    const filtered = q ? items.filter((it) => `${it.label} ${it.hint}`.toLowerCase().includes(q)) : items;
    return filtered.slice(0, 30);
  }
  function renderCommandPalette() {
    const box = $('command-results');
    if (!box) return;
    const items = commandPaletteItems();
    state.commandPaletteResults = items;
    if (state.commandPaletteIndex >= items.length) state.commandPaletteIndex = Math.max(0, items.length - 1);
    box.innerHTML = items.length
      ? items.map((it, i) => `<button type="button" class="command-item ${i === state.commandPaletteIndex ? 'is-active' : ''}" data-command-item="${i}" role="option" aria-selected="${i === state.commandPaletteIndex}"><span>${escapeHtml(it.label)}</span><span class="muted small">${escapeHtml(it.hint || '')}</span></button>`).join('')
      : '<div class="empty">没有匹配的命令或实例。</div>';
  }
  function openCommandPalette() {
    const modal = $('command-palette');
    if (!modal) return;
    state.commandPaletteIndex = 0;
    showManagedModal({
      id: 'command-palette', trigger: captureOpener(modal), initialFocus: 'command-input',
      fallbackFocus: '#main-content', onEscape: closeCommandPalette, onBackdrop: closeCommandPalette,
    });
    const input = $('command-input');
    if (input) { input.value = ''; setTimeout(() => { try { input.focus(); } catch {} }, 0); }
    renderCommandPalette();
  }
  function closeCommandPalette() { hideManagedModal('command-palette'); }
  function runCommandPaletteItem(idx) {
    const item = state.commandPaletteResults[idx];
    if (!item) return;
    closeCommandPalette();
    try { item.run(); } catch (err) { showToast(errorText(err), true); }
  }

  function bindEvents() {
    document.addEventListener('click', (ev) => {
      const t = ev.target?.closest?.('button, a, [role="button"], summary');
      if (t) state.lastClickTrigger = t;
    }, true);
    $('btn-menu')?.setAttribute('aria-expanded', 'false');
    $('btn-sidebar-collapse')?.setAttribute('aria-expanded', 'true');
    $('login-form')?.addEventListener('submit', login);
    $('btn-logout')?.addEventListener('click', logout);
    $('btn-logout-settings')?.addEventListener('click', logout);
    $('btn-theme')?.addEventListener('click', cycleTheme);
    $('btn-sidebar-collapse')?.addEventListener('click', () => toggleSidebar());
    $('btn-menu')?.addEventListener('click', () => toggleSidebar());
    $('sidebar-overlay')?.addEventListener('click', () => closeMobileSidebar({ restoreFocus: true }));

    $('btn-refresh-title')?.addEventListener('click', () => manualRefreshData({ statusMessage: '状态已刷新' }));
    $('btn-refresh-all')?.addEventListener('click', () => manualRefreshData({ statusMessage: '状态已刷新' }));
    $('btn-refresh-kernels')?.addEventListener('click', () => manualRefreshData({ statusMessage: '内核状态已刷新', includeModels: false }));
    $('btn-refresh-providers')?.addEventListener('click', () => manualRefreshData({ statusMessage: '官方 API 状态已刷新', includeModels: false }));
    $('btn-refresh-runtimes')?.addEventListener('click', () => manualRefreshData({ statusMessage: '本地 Runtime 状态已刷新', includeModels: false }));
    $('btn-refresh-logs')?.addEventListener('click', () => manualRefreshData({ statusMessage: '日志与诊断已刷新', includeModels: false, logs: true }));
    $('btn-refresh-models')?.addEventListener('click', async () => {
      const btn = $('btn-refresh-models');
      if (btn) btn.disabled = true;
      const result = await performOperation({
        key: 'models:refresh-all', kind: 'model', id: 'all', action: 'refresh-all',
        label: '同步全部活动来源模型', stage: '正在刷新当前活动来源的模型目录', cancellable: false,
      }, async ({ signal }) => api('/api/gateway/models/refresh', { method: 'POST', body: {}, signal }));
      if (btn) btn.disabled = false;
      if (result.ok) showToast(`模型同步完成：可用 ${result.value?.summary?.available ?? 0} / 共 ${result.value?.summary?.total ?? 0} 个`);
      else notifyOperationFailure(result, '同步全部模型');
      await afterMutation({ models: true });
    });

    $('btn-add-provider')?.addEventListener('click', () => openEditor({ kind: 'cloud-api', presetId: 'openai' }));
    $('btn-add-runtime')?.addEventListener('click', () => openEditor({ kind: 'local-runtime', presetId: 'ollama' }));
    $('btn-editor-close')?.addEventListener('click', closeEditor);
    $('btn-provider-reset')?.addEventListener('click', resetEditorForm);
    $('provider-form')?.addEventListener('submit', saveProvider);
    $('provider-form')?.addEventListener('input', (ev) => {
      const el = ev.target.closest('[aria-invalid="true"]');
      if (el) el.removeAttribute('aria-invalid');
    });
    $('provider-preset')?.addEventListener('change', handlePresetChange);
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
    $('provider-clear-key')?.addEventListener('change', () => {
      const clear = $('provider-clear-key')?.checked;
      const keyInput = $('provider-api-key');
      if (!keyInput) return;
      if (clear) keyInput.value = '';
      keyInput.disabled = Boolean(clear);
    });
    $('provider-editor')?.addEventListener('click', (ev) => { if (ev.target === $('provider-editor')) closeEditor(); });

    $('prompt-ok')?.addEventListener('click', () => closePrompt($('prompt-input')?.value ?? ''));
    $('prompt-cancel')?.addEventListener('click', () => closePrompt(null));
    $('prompt-input')?.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') { ev.preventDefault(); closePrompt($('prompt-input').value); }
    });
    $('prompt-modal')?.addEventListener('click', (ev) => { if (ev.target === $('prompt-modal')) closePrompt(null); });

    $('confirm-cancel')?.addEventListener('click', () => {
      const ctx = $('confirm-modal')?._confirmContext;
      if (ctx) ctx.finish(false);
    });
    $('confirm-ok')?.addEventListener('click', approveConfirmModal);
    $('confirm-modal')?.addEventListener('click', (ev) => {
      if (ev.target !== $('confirm-modal')) return;
      const ctx = $('confirm-modal')?._confirmContext;
      if (ctx) ctx.finish(false);
    });

    $('btn-log-close')?.addEventListener('click', closeLogDrawer);
    $('btn-log-refresh')?.addEventListener('click', refreshLogs);
    $('log-drawer')?.addEventListener('click', (ev) => { if (ev.target === $('log-drawer')) closeLogDrawer(); });

    // Keep keyboard focus inside the mobile drawer while it is open.
    document.addEventListener('focusin', (ev) => {
      if (!isMobileSidebarOpen() || modalStack.length > 0) return;
      const nav = $('main-nav');
      if (!nav || nav.contains(ev.target)) return;
      // Focus escaped the drawer (often to <body> when the background went
      // inert). Pull it back to the first nav item.
      const first = nav.querySelector('a.nav-item');
      if (first && ev.target !== first) { try { first.focus({ preventScroll: true }); } catch {} }
    });
    document.addEventListener('keydown', (ev) => {
      if ((ev.ctrlKey || ev.metaKey) && String(ev.key).toLowerCase() === 'k') {
        const paletteOpen = modalStack.some((entry) => entry.id === 'command-palette');
        if (!isEditingElement(ev.target) || paletteOpen) {
          ev.preventDefault();
          if (paletteOpen) closeCommandPalette();
          else openCommandPalette();
          return;
        }
      }
      if (handleModalKeydown(ev)) return;
      if (ev.key === 'Escape' && isMobileSidebarOpen()) {
        ev.preventDefault();
        closeMobileSidebar({ restoreFocus: true });
      }
    }, true);
    $('command-input')?.addEventListener('input', () => { state.commandPaletteIndex = 0; renderCommandPalette(); });
    $('command-input')?.addEventListener('keydown', (ev) => {
      if (ev.key === 'ArrowDown') { ev.preventDefault(); state.commandPaletteIndex = Math.min(state.commandPaletteResults.length - 1, state.commandPaletteIndex + 1); renderCommandPalette(); }
      else if (ev.key === 'ArrowUp') { ev.preventDefault(); state.commandPaletteIndex = Math.max(0, state.commandPaletteIndex - 1); renderCommandPalette(); }
      else if (ev.key === 'Enter') { ev.preventDefault(); runCommandPaletteItem(state.commandPaletteIndex); }
    });
    $('command-results')?.addEventListener('click', (ev) => {
      const item = ev.target.closest('[data-command-item]');
      if (item) runCommandPaletteItem(Number(item.dataset.commandItem));
    });

    for (const id of ['model-search', 'model-provider', 'model-type', 'model-protocol', 'model-status', 'model-capability']) {
      const el = $(id);
      if (!el) continue;
      el.addEventListener(id === 'model-search' ? 'input' : 'change', () => scheduleModelLoad({ delay: 280 }));
    }
    $('main-content')?.addEventListener('click', handleMainClick);
    $('main-content')?.addEventListener('change', handleMainChange);
    $('main-content')?.addEventListener('input', handleMainInput);
    $('main-content')?.addEventListener('focusout', handleMainFocusOut);
    $('detail-content')?.addEventListener('toggle', (ev) => {
      const el = ev.target?.closest?.('[data-detail-collapse]');
      if (el) state.detailOpenStates.set(`${detailKey()}:${el.dataset.detailCollapse}`, Boolean(el.open));
    }, true);
    $('operation-center')?.addEventListener('click', (ev) => {
      const c = ev.target.closest('[data-op-cancel]');
      if (c) { cancelOperation(c.dataset.opCancel); return; }
      const d = ev.target.closest('[data-op-dismiss]');
      if (d) { dismissOperation(d.dataset.opDismiss); return; }
      const open = ev.target.closest('[data-op-open]');
      if (open) {
        const path = open.dataset.opOpen;
        if (path) navigate(path);
      }
    });
    $('main-nav')?.addEventListener('click', (ev) => {
      const a = ev.target.closest('a[data-route]');
      if (!a) return;
      ev.preventDefault();
      navigate(a.getAttribute('href'));
      if (isMobileSidebarOpen()) closeMobileSidebar({ restoreFocus: true });
    });
    window.addEventListener('popstate', () => { applyRoute().catch((err) => showToast(errorText(err), true)); });
    window.addEventListener('resize', () => {
      if (window.innerWidth > 900) {
        closeMobileSidebar({ restoreFocus: false });
        if ($('app-shell')) $('app-shell').classList.remove('sidebar-open');
        if ($('sidebar-overlay')) $('sidebar-overlay').hidden = true;
      }
    });
    setInterval(updateOperationElapsed, 1000);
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
    const copyModel = ev.target.closest('[data-copy-model]');
    if (copyModel) { copyText(copyModel.dataset.copyModel, '模型 ID '); return; }
    if (ev.target.closest('[data-detail-refresh-logs]')) { refreshDetailLogsOnly(); return; }
    if (ev.target.closest('[data-retry-status]')) {
      manualRefreshData({ statusMessage: '已重新读取数据' });
      return;
    }
    if (ev.target.closest('[data-retry-models]')) { loadModels({ silent: false }).catch(() => {}); return; }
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
    const pageBtn = ev.target.closest('[data-model-page]');
    if (pageBtn) {
      const p = Number(pageBtn.dataset.modelPage);
      if (Number.isInteger(p) && p >= 1) { state.modelPage = p; renderModels(); }
      return;
    }
    if (ev.target.closest('[data-op-refresh]')) { loadServerOperations().catch(() => {}); return; }
    if (ev.target.closest('[data-model-export]')) { exportFilteredModels(); return; }
    const bulk = ev.target.closest('[data-model-bulk]');
    if (bulk) { bulkToggleModels(bulk.dataset.modelBulk === 'enable'); return; }
    if (ev.target.closest('[data-command-item]')) {
      const idx = Number(ev.target.closest('[data-command-item]').dataset.commandItem);
      runCommandPaletteItem(idx);
      return;
    }
  }
  function handleMainInput(ev) {
    const draft = ev.target.closest('[data-detail-draft]');
    if (!draft || !$('detail-content')?.contains(draft)) return;
    state.detailDirty = true;
    state.detailDrafts.set(detailDraftKey(draft.dataset.detailDraft), draft.value);
    if (draft.matches('[data-detail-model-search]')) applyDetailModelFilter();
  }
  function handleMainChange(ev) {
    if (ev.target.matches?.('[data-model-select]')) {
      if (ev.target.checked) state.selectedModels.add(ev.target.value);
      else state.selectedModels.delete(ev.target.value);
      renderModels();
      return;
    }
    if (ev.target.id === 'model-select-all') {
      const pageSize = state.modelPageSize || 20;
      const pg = paginate(state.models, state.modelPage, pageSize);
      for (const m of pg.items) {
        if (m.enabled === false) continue;
        if (ev.target.checked) state.selectedModels.add(m.publicModelId);
        else state.selectedModels.delete(m.publicModelId);
      }
      renderModels();
      return;
    }
    const draft = ev.target.closest('[data-detail-draft]');
    if (draft && $('detail-content')?.contains(draft)) {
      state.detailDirty = true;
      state.detailDrafts.set(detailDraftKey(draft.dataset.detailDraft), draft.value);
      if (draft.matches('[data-detail-model-search], [data-detail-model-status]')) applyDetailModelFilter();
      return;
    }
    const wa = ev.target.closest('input[data-worker-auto]');
    if (wa) { setAutoStart('worker', wa.dataset.id, wa.checked, wa); return; }
    const pa = ev.target.closest('input[data-provider-auto]');
    if (pa) { setAutoStart('provider', pa.dataset.id, pa.checked, pa); return; }
    const ra = ev.target.closest('input[data-runtime-auto]');
    if (ra) { setAutoStart('runtime', ra.dataset.id, ra.checked, ra); return; }
  }
  function handleMainFocusOut(ev) {
    if (!$('detail-content')?.contains(ev.target)) return;
    if (!isEditingElement(ev.target)) return;
    setTimeout(() => {
      if (!state.detailKind || !state.detailId) return;
      if (detailHasActiveEdit() || modalStack.length > 0) return;
      state.detailDirty = false;
      refreshDetailSilent({ force: true }).catch(() => {});
    }, 300);
  }

  bindEvents();
  applyTheme(currentTheme());
  checkSession().catch((err) => {
    showLoginScreen();
    const el = $('login-error');
    if (el) el.textContent = errorText(err);
  });
