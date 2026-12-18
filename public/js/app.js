(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  let authenticated = false;
  let currentLogWorker = null;
  let pollTimer = null;
  let lastStatus = null;
  let workerBusy = new Set();

  function escapeHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function toast(msg, isError = false) {
    const el = $('toast');
    el.textContent = msg;
    el.style.borderColor = isError ? '#6a3a3a' : '#3b4d5e';
    el.classList.remove('hidden');
    clearTimeout(el._timer);
    el._timer = setTimeout(() => el.classList.add('hidden'), 4000);
  }
  async function api(path, opts = {}) {
    const res = await fetch(path, {
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', ...(opts.headers || {}) },
      ...opts,
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
    if (!res.ok) {
      const msg = data?.error?.message || `HTTP ${res.status}`;
      const err = new Error(msg);
      err.status = res.status;
      err.code = data?.error?.code;
      throw err;
    }
    return data;
  }

  function showLogin() {
    $('login-panel').classList.remove('hidden');
    $('main-content').classList.add('hidden');
    $('btn-login-open').classList.add('hidden');
    $('btn-logout').classList.add('hidden');
    $('admin-state').textContent = '未登录管理';
    $('admin-state').className = 'badge';
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  }
  function showMain() {
    $('login-panel').classList.add('hidden');
    $('main-content').classList.remove('hidden');
    $('btn-login-open').classList.add('hidden');
    $('btn-logout').classList.remove('hidden');
    $('admin-state').textContent = '管理已登录';
    $('admin-state').className = 'badge ok';
    if (!pollTimer) pollTimer = setInterval(() => refreshStatus().catch(() => {}), 5000);
  }

  async function checkSession() {
    try {
      const s = await api('/api/gateway/session');
      authenticated = Boolean(s.authenticated);
    } catch { authenticated = false; }
    if (authenticated) { showMain(); await refreshStatus(); }
    else showLogin();
  }

  async function login(ev) {
    ev.preventDefault();
    $('login-error').textContent = '';
    const password = $('login-password').value;
    try {
      await api('/api/gateway/login', { method: 'POST', body: JSON.stringify({ password }) });
      $('login-password').value = '';
      authenticated = true;
      showMain();
      await refreshStatus();
    } catch (err) {
      $('login-error').textContent = err.message;
    }
  }

  async function logout() {
    try { await api('/api/gateway/logout', { method: 'POST', body: '{}' }); } catch {}
    authenticated = false;
    showLogin();
  }

  function stateClass(v) {
    if (v === 'ok' || v === 'running' || v === 'ready' || v === 'available') return 'state-ok';
    if (v === 'error' || v === 'failed' || v === 'stopped' || v === 'unavailable') return v === 'stopped' ? 'state-unknown' : 'state-err';
    if (v === 'starting' || v === 'stopping' || v === 'stale' || v === 'empty') return 'state-warn';
    return 'state-unknown';
  }

  function renderStatus(data) {
    lastStatus = data;
    const g = data.gateway;
    $('stat-gateway').textContent = '运行中';
    $('stat-gateway-sub').textContent = `PID ${g.pid} · ${g.url}`;
    $('stat-api').textContent = g.apiBase || '—';
    $('stat-api-sub').textContent = '统一 Gateway Key · 独立管理员认证';
    $('stat-workers').textContent = `${g.workersOnline} / ${g.workersTotal}`;
    $('stat-workers-sub').textContent = '运行中且 IPC ready 的 Worker';
    $('stat-models').textContent = `${g.modelsCount}`;
    $('stat-models-sub').textContent = `启用 ${g.modelsEnabled} · 过期缓存 ${g.modelsStale}`;
    renderWorkers(data.workers || []);
    renderModels(data.models || {});
    renderEvents([...(data.recentEvents || []), ...(data.events || [])].slice(-120));
    populateProviderFilter(data.workers || []);
  }

  function renderWorkers(workers) {
    const root = $('worker-cards');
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
          </div>
          <div class="inline-actions">
            <a class="btn small primary" href="${escapeHtml(w.adminPrefix)}">管理</a>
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
          <span>健康检查：${w.healthCheckedAt ? escapeHtml(w.healthCheckedAt.replace('T', ' ').slice(0, 19)) : '尚未检查'}</span>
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

  function populateProviderFilter(workers) {
    const sel = $('model-provider');
    const current = sel.value;
    const providers = workers.map((w) => w.id);
    sel.innerHTML = '<option value="">全部来源</option>' + providers.map((p) => `<option value="${escapeHtml(p)}">${escapeHtml(p)}</option>`).join('');
    if (providers.includes(current)) sel.value = current;
  }

  function renderModels(summary) {
    if (!lastStatus) return;
    $('model-summary').textContent = `共 ${summary.total ?? 0} 个模型，启用 ${summary.enabled ?? 0}，过期 ${summary.stale ?? 0}，最近更新：${summary.updatedAt ? summary.updatedAt.replace('T', ' ').slice(0, 19) : '从未'}`;
  }

  async function loadModels() {
    const q = encodeURIComponent($('model-search').value.trim());
    const provider = encodeURIComponent($('model-provider').value);
    const data = await api(`/api/gateway/models?q=${q}&provider=${provider}`);
    renderModels(data.summary || {});
    const rows = $('model-rows');
    if (!data.models.length) {
      rows.innerHTML = '<tr><td colspan="8" class="empty">没有匹配的模型；如果 Worker 账号池为空或尚未同步，请先启动 Worker 并点击“同步模型”。</td></tr>';
      return;
    }
    rows.innerHTML = data.models.map((m) => {
      const caps = Object.entries(m.capabilities || {}).map(([k, v]) => `<span class="cap ${v === true ? 'true' : v === false ? 'false' : ''}">${escapeHtml(k)}:${escapeHtml(v)}</span>`).join('');
      const status = m.stale ? 'stale' : (m.status || 'unknown');
      return `<tr>
        <td class="mono">${escapeHtml(m.publicModelId)}</td>
        <td>${escapeHtml(m.providerId)}</td>
        <td class="mono">${escapeHtml(m.rawModelId)}</td>
        <td>${escapeHtml((m.protocols || []).join(', '))}</td>
        <td><div class="cap-list">${caps}</div></td>
        <td><span class="${stateClass(status)}">${escapeHtml(status)}</span><div class="small muted">${m.lastSeen ? escapeHtml(m.lastSeen.replace('T', ' ').slice(0, 19)) : '—'}</div></td>
        <td>${escapeHtml(m.metadataSource || 'unknown')}</td>
        <td><button class="btn small" data-toggle-model="${escapeHtml(m.publicModelId)}" data-enabled="${m.enabled ? '0' : '1'}">${m.enabled ? '禁用' : '启用'}</button></td>
      </tr>`;
    }).join('');
  }

  function renderEvents(events) {
    const root = $('event-list');
    const unique = [...new Set(events)];
    if (!unique.length) { root.innerHTML = '<div class="empty">暂无事件</div>'; return; }
    root.innerHTML = unique.slice(-80).reverse().map((line) => {
      const m = /^(\[gateway\]|\[api\]|\[admin\]|\[models\]|\[[a-z0-9-]+\])/.exec(line);
      const tag = m ? m[1] : '';
      const rest = m ? line.slice(tag.length).trim() : line;
      return `<div class="event-row"><span class="event-time">${escapeHtml(tag)}</span><span>${escapeHtml(rest)}</span></div>`;
    }).join('');
  }

  async function refreshStatus() {
    if (!authenticated) return;
    const data = await api('/api/gateway/status');
    renderStatus(data);
    await loadModels();
  }

  async function workerAction(id, action, btn) {
    workerBusy.add(id);
    renderWorkers(lastStatus?.workers || []);
    if (btn) btn.disabled = true;
    try {
      const res = await api(`/api/gateway/workers/${encodeURIComponent(id)}/${action}`, { method: 'POST', body: '{}' });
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

  function bindEvents() {
    $('login-form').addEventListener('submit', login);
    $('btn-login-open').addEventListener('click', () => $('login-panel').classList.toggle('hidden'));
    $('btn-logout').addEventListener('click', logout);
    $('btn-refresh-all').addEventListener('click', () => refreshStatus().then(() => toast('状态已刷新')).catch((e) => toast(e.message, true)));
    $('btn-refresh-models').addEventListener('click', async () => {
      const btn = $('btn-refresh-models');
      btn.disabled = true; btn.textContent = '同步中…';
      try {
        const r = await api('/api/gateway/models/refresh', { method: 'POST', body: '{}' });
        toast(`模型同步完成：共 ${r.summary.total} 个，启用 ${r.summary.enabled} 个`);
        await refreshStatus();
      } catch (err) { toast(`模型同步失败：${err.message}`, true); }
      finally { btn.disabled = false; btn.textContent = '同步模型'; }
    });
    $('model-search').addEventListener('input', () => loadModels().catch((e) => toast(e.message, true)));
    $('model-provider').addEventListener('change', () => loadModels().catch((e) => toast(e.message, true)));
    $('worker-cards').addEventListener('click', (ev) => {
      const btn = ev.target.closest('button[data-action]');
      if (!btn) return;
      const id = btn.dataset.id;
      const action = btn.dataset.action;
      if (action === 'logs') openLogs(id);
      else workerAction(id, action, btn);
    });
    $('model-rows').addEventListener('click', async (ev) => {
      const btn = ev.target.closest('button[data-toggle-model]');
      if (!btn) return;
      btn.disabled = true;
      try {
        await api('/api/gateway/models/toggle', {
          method: 'POST',
          body: JSON.stringify({ publicModelId: btn.dataset.toggleModel, enabled: btn.dataset.enabled === '1' }),
        });
        toast(`模型 ${btn.dataset.toggleModel} 已${btn.dataset.enabled === '1' ? '启用' : '禁用'}`);
        await loadModels();
      } catch (err) { toast(err.message, true); btn.disabled = false; }
    });
    $('btn-log-close').addEventListener('click', () => { $('log-drawer').classList.add('hidden'); currentLogWorker = null; });
    $('btn-log-refresh').addEventListener('click', refreshLogs);
  }

  bindEvents();
  checkSession().catch((err) => { $('login-error').textContent = err.message; showLogin(); });
})();
