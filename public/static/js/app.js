(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };

  var state = {
    csrf: null,
    status: null,
    view: 'overview',
    presets: null,
    presetsPromise: null,
    official: null,
    officialLoading: false,
    officialPending: false,
    providerBusy: {},
    lastPresetId: null,
    es: null,
    pollTimer: null,
    reconnectTimer: null,
  };

  var pf = { mode: 'create', providerId: null, presetId: null, saving: false, hasKey: false };

  // ---------------- helpers ----------------

  function escapeHtml(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function fmtTime(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso);
    try {
      return d.toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    } catch (e) {
      return d.toISOString();
    }
  }

  function presetById(id) {
    var list = state.presets || [];
    for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i];
    return null;
  }

  function findProvider(id) {
    var list = (state.official && state.official.providers) || [];
    for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i];
    return null;
  }

  function showError(msg) {
    var box = $('error-banner');
    if (!box) return;
    $('error-text').textContent = msg || '操作失败';
    box.hidden = false;
    clearTimeout(showError._t);
    showError._t = setTimeout(hideError, 12000);
  }

  function hideError() {
    var box = $('error-banner');
    if (box) box.hidden = true;
  }

  function toastButton(btn, text) {
    var span = btn.querySelector('span');
    if (!span) return;
    var old = span.textContent;
    span.textContent = text;
    clearTimeout(btn._t);
    btn._t = setTimeout(function () { span.textContent = old; }, 1400);
  }

  // ---------------- API ----------------

  function api(path, opts) {
    opts = opts || {};
    var method = opts.method || 'GET';
    var headers = {};
    if (method !== 'GET' && method !== 'HEAD') {
      headers['X-AIGW-CSRF'] = state.csrf || '';
      if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    }
    var timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 15000;
    var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = controller ? setTimeout(function () { controller.abort(); }, timeoutMs) : null;
    return fetch(path, {
      method: method,
      credentials: 'same-origin',
      cache: 'no-store',
      headers: headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: controller ? controller.signal : undefined,
    }).then(function (res) {
      return res.json().catch(function () { return null; }).then(function (data) {
        if (res.status === 401) {
          location.replace('/login');
          var e401 = new Error((data && data.error && data.error.message) || '登录已过期');
          e401.code = 'UNAUTHENTICATED';
          throw e401;
        }
        if (!res.ok) {
          var err = new Error((data && data.error && data.error.message) || ('请求失败（HTTP ' + res.status + '）'));
          err.code = data && data.error && data.error.code;
          err.status = res.status;
          throw err;
        }
        return data;
      });
    }).catch(function (err) {
      if (err && err.name === 'AbortError') {
        var te = new Error('请求超时，请稍后重试');
        te.code = 'TIMEOUT';
        throw te;
      }
      throw err;
    }).finally(function () {
      if (timer) clearTimeout(timer);
    });
  }

  // ---------------- status / kernel cards ----------------

  function refreshStatus() {
    return api('/api/gateway/status').then(function (data) {
      applyStatus(data);
      return data;
    }).catch(function (err) {
      if (err && err.code === 'UNAUTHENTICATED') return null;
      showError('无法连接网关：' + (err.message || '未知错误'));
      return null;
    });
  }

  function applyStatus(data) {
    if (!data) return;
    state.status = Object.assign({}, state.status || {}, data);
    renderKernelCards();
    var sideDot = $('side-status-dot');
    var sideText = $('side-status-text');
    if (sideDot && sideText && Array.isArray(data.kernels)) {
      var abnormal = data.kernels.filter(function (k) { return k.status !== 'running'; }).length;
      sideDot.className = 'status-dot ' + (abnormal ? 'warn' : 'ok');
      sideText.textContent = abnormal ? ('部分内核未就绪（' + abnormal + '）') : '网关在线';
    }
  }

  function renderKernelCards() {
    var wrap = $('kernel-cards');
    var st = state.status;
    if (!wrap) return;
    var list = (st && Array.isArray(st.kernels)) ? st.kernels : [];
    if (!list.length) {
      wrap.innerHTML = '<div class="provider-empty">正在读取内核状态…</div>';
      return;
    }
    var ICON_TEXT = { workbuddy: 'WB', qoder: 'QD', trae: 'TR', codearts: 'CA', official: 'API' };
    var frag = document.createDocumentFragment();
    list.forEach(function (k) {
      var virtual = Boolean(k.virtual || k.id === 'official');
      var running = k.status === 'running';
      var badgeClass = running ? 'ok' : k.status === 'error' ? 'bad' : (k.status === 'starting' || k.status === 'stopping') ? 'warn' : '';
      var badgeText = running ? '运行中' : (k.status === 'error' ? (k.retrying ? '异常 · 重试中' : '异常退出') : k.status === 'starting' ? '启动中' : k.status === 'stopping' ? '停止中' : '未运行');
      var letter = ICON_TEXT[k.id] || String(k.name || k.id).slice(0, 2).toUpperCase();
      var metaTags = [virtual ? '常驻可用' : '随网关常驻'];
      if (virtual) {
        metaTags.push('服务商 ' + ((k.official && k.official.providerCount) || 0));
      }
      (k.protocols || []).forEach(function (p) { metaTags.push(p); });

      var errorHtml = (k.lastError && !running)
        ? '<div class="kc-error" style="font-size:12px;color:var(--bad);white-space:pre-wrap;word-break:break-word;">' + escapeHtml(k.lastError) + '</div>'
        : '';

      var card = document.createElement('div');
      card.className = 'kernel-card' + (running ? ' active' : '');
      card.tabIndex = 0;
      card.setAttribute('role', 'button');
      card.dataset.kernel = k.id;
      card.setAttribute('aria-label', '进入 ' + k.name + ' 管理页面');
      card.title = '点击进入 ' + k.name + ' 管理页面';
      card.innerHTML =
        '<div class="kc-head">' +
          '<div class="kc-icon" style="background:' + escapeHtml(k.color || '#0b6bcb') + '">' + escapeHtml(letter) + '</div>' +
          '<div class="kc-title">' +
            '<div class="kc-name"><span>' + escapeHtml(k.name) + '</span><span class="pill ' + badgeClass + '">' + escapeHtml(badgeText) + '</span></div>' +
            '<div class="kc-sub">' + escapeHtml(k.subtitle || k.id) + '</div>' +
          '</div>' +
        '</div>' +
        '<p class="kc-desc">' + escapeHtml(k.description || '') + '</p>' +
        '<div class="kc-meta">' + metaTags.map(function (t) { return '<span class="tag">' + escapeHtml(t) + '</span>'; }).join('') + '</div>' +
        errorHtml;

      var activate = function () {
        if (virtual) { showOfficial(); return; }
        if (!running) {
          showError((k.name || k.id) + ' 内核当前不可用，后台正在自动恢复，请稍后再试');
          return;
        }
        location.assign(k.panelUrl || ('/admin/' + encodeURIComponent(k.id) + '/'));
      };
      card.addEventListener('click', activate);
      card.addEventListener('keydown', function (ev) {
        if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); activate(); }
      });
      frag.appendChild(card);
    });
    wrap.innerHTML = '';
    wrap.appendChild(frag);
  }

  // ---------------- official API providers ----------------

  function ensurePresets() {
    if (state.presets) return Promise.resolve(state.presets);
    if (state.presetsPromise) return state.presetsPromise;
    state.presetsPromise = api('/api/gateway/official/presets').then(function (data) {
      state.presets = (data && data.presets) || [];
      state.presetsPromise = null;
      return state.presets;
    }).catch(function (err) {
      state.presetsPromise = null;
      throw err;
    });
    return state.presetsPromise;
  }

  function refreshOfficial() {
    if (state.officialLoading) { state.officialPending = true; return Promise.resolve(); }
    state.officialLoading = true;
    return api('/api/gateway/official/providers').then(function (data) {
      state.official = data;
      if (state.view === 'official') renderOfficialView();
    }).catch(function (err) {
      if (err && err.code === 'UNAUTHENTICATED') return;
      if (state.view === 'official') showError(err.message || '加载官方 API 配置失败');
    }).finally(function () {
      state.officialLoading = false;
      if (state.officialPending) { state.officialPending = false; refreshOfficial(); }
    });
  }

  function providerCardHtml(p) {
    var preset = presetById(p.presetId);
    var busy = state.providerBusy[p.id];
    var manual = Boolean(preset && preset.modelDiscovery && preset.modelDiscovery.mode === 'manual');
    var models = p.models || [];
    var test = p.lastTest;
    var actionBusy = Boolean(busy);
    var noKey = !p.hasKey;

    var badges = p.hasKey
      ? '<span class="pill ok">已配置 Key</span>'
      : '<span class="pill warn">未配置 Key</span>';

    var meta = [];
    meta.push('<span class="tag">provider: ' + escapeHtml(p.id) + '</span>');
    meta.push('<span class="tag">' + escapeHtml(p.presetName || p.presetId) + '</span>');
    (p.protocols || []).forEach(function (pr) { meta.push('<span class="tag">' + escapeHtml(pr) + '</span>'); });
    if (p.presetId === 'dashscope') {
      meta.push('<span class="tag">' + escapeHtml(p.region === 'intl' ? '国际站' : '中国大陆') + '</span>');
      if (p.workspaceId) meta.push('<span class="tag">Workspace</span>');
    }
    if (p.presetId === 'azure-openai') {
      if (p.apiVersion) meta.push('<span class="tag">api-version ' + escapeHtml(p.apiVersion) + '</span>');
      if (p.deployment) meta.push('<span class="tag">deployment ' + escapeHtml(p.deployment) + '</span>');
    }
    meta.push('<span class="tag">' + models.length + ' 个模型</span>');
    if (manual) meta.push('<span class="tag">手动模型列表</span>');

    var testHtml = '';
    if (test && test.at) {
      testHtml = '<div class="pv-test ' + (test.ok ? 'ok' : 'bad') + '">' +
        (test.ok ? '✓ 连接测试通过' : '✕ 连接测试失败') +
        ' · ' + escapeHtml(fmtTime(test.at)) +
        (test.latencyMs != null ? ' · ' + escapeHtml(String(test.latencyMs)) + 'ms' : '') +
        ' · ' + escapeHtml(test.message || '') +
        '</div>';
    }

    var testBtn = '<button class="btn ghost sm" data-act="test" type="button"' + (actionBusy || noKey ? ' disabled' : '') + ' title="' + (noKey ? '请先编辑填写 API Key' : '调用模型列表接口测试连通性与鉴权') + '"><span>' + (busy === 'test' ? '测试中…' : '测试连接') + '</span></button>';
    var refreshBtn = manual ? '' : '<button class="btn ghost sm" data-act="refresh" type="button"' + (actionBusy || noKey ? ' disabled' : '') + ' title="' + (noKey ? '请先编辑填写 API Key' : '重新拉取模型列表') + '"><span>' + (busy === 'refresh' ? '刷新中…' : '刷新模型') + '</span></button>';
    var editBtn = '<button class="btn ghost sm" data-act="edit" type="button"' + (busy === 'delete' ? ' disabled' : '') + '><span>编辑</span></button>';
    var deleteBtn = '<button class="btn danger-soft sm" data-act="delete" type="button"' + (actionBusy ? ' disabled' : '') + '><span>' + (busy === 'delete' ? '删除中…' : '删除') + '</span></button>';

    var shown = models.slice(0, 80);
    var modelHtml;
    if (models.length) {
      modelHtml = '<div class="model-tags">' +
        shown.map(function (m) { return '<code class="model-tag">' + escapeHtml(m) + '</code>'; }).join('') +
        (models.length > shown.length ? '<span class="model-more">… 其余 ' + (models.length - shown.length) + ' 个未显示</span>' : '') +
        '</div>';
    } else {
      modelHtml = '<div class="provider-help">暂无模型。' + (manual ? '可在「编辑」中填写手动模型列表。' : '可点击「刷新模型」拉取，或编辑手动添加。') + '</div>';
    }
    var fetchedNote = (!manual && p.modelsFetchedAt) ? ' · 更新于 ' + escapeHtml(fmtTime(p.modelsFetchedAt)) : '';

    return '<div class="provider-card" data-provider="' + escapeHtml(p.id) + '">' +
      '<div class="pv-head">' +
        '<div class="pv-name">' + escapeHtml(p.name) + '</div>' +
        '<div class="pv-badges">' + badges + '</div>' +
      '</div>' +
      '<div class="pv-url"><code>' + escapeHtml(p.baseUrl || '') + '</code></div>' +
      '<div class="pv-meta">' + meta.join('') + '</div>' +
      testHtml +
      '<div class="pv-actions">' + testBtn + refreshBtn + editBtn + deleteBtn + '</div>' +
      '<details class="provider-models">' +
        '<summary>模型列表 <span class="count">' + models.length + '</span>' + (manual ? '<span class="tag">手动</span>' : '') + (fetchedNote ? '<span class="pvm-note">' + fetchedNote.replace(/^ · /, '') + '</span>' : '') + '</summary>' +
        modelHtml +
      '</details>' +
    '</div>';
  }

  function renderOfficialView() {
    if (state.view !== 'official' || !$('view-official')) return;
    var list = $('provider-list');
    var hint = $('official-provider-hint');
    if (!list) return;
    if (!state.official) {
      if (hint) hint.textContent = '正在加载服务商列表…';
      return;
    }
    var providers = state.official.providers || [];
    if (hint) {
      hint.textContent = providers.length
        ? '共 ' + providers.length + ' 个服务商；请求使用 provider 字段显式指定服务商。API Key 仅保存于 data/secrets.json，不会回显。'
        : '添加官方服务商并配置 API Key；请求使用 provider 字段显式指定服务商。';
    }
    if (!providers.length) {
      list.innerHTML = '<div class="provider-empty"><p>还没有配置任何官方 API 服务商。</p><button class="btn primary sm" data-act="add-provider" type="button"><span>+ 添加第一个服务商</span></button></div>';
      return;
    }
    list.innerHTML = providers.map(providerCardHtml).join('');
  }

  function providerAction(id, action) {
    if (state.providerBusy[id]) return;
    var p = findProvider(id);
    if (!p) return;
    if (action === 'edit') { openProviderModal('edit', id); return; }
    if (action === 'delete') {
      if (!window.confirm('确认删除服务商「' + p.name + '」？其保存的 API Key 也会一并删除。')) return;
    }
    hideError();
    state.providerBusy[id] = action;
    renderOfficialView();
    var actionPath = action === 'refresh' ? 'refresh-models' : action;
    var path = '/api/gateway/official/providers/' + encodeURIComponent(id) + (action === 'delete' ? '' : '/' + actionPath);
    var opts = action === 'delete'
      ? { method: 'DELETE' }
      : { method: 'POST', timeoutMs: action === 'test' || action === 'refresh' ? 35000 : 15000 };
    api(path, opts).then(function (data) {
      delete state.providerBusy[id];
      if (data && Array.isArray(data.providers)) state.official = data;
      renderOfficialView();
    }).catch(function (err) {
      delete state.providerBusy[id];
      if (err && err.code === 'UNAUTHENTICATED') return;
      showError(err.message || '操作失败');
      renderOfficialView();
      refreshOfficial();
    });
  }

  // ---------------- provider modal ----------------

  function showPfError(msg) {
    var el = $('pf-error');
    el.textContent = msg || '保存失败';
    el.hidden = false;
  }

  function fieldControlHtml(field, value) {
    var id = 'pf-field-' + field.name;
    var html = '<label class="field-label" for="' + id + '">' + escapeHtml(field.label) + (field.required ? ' <span class="req">*</span>' : '') + '</label>';
    if (field.type === 'select') {
      html += '<select class="input" id="' + id + '" data-field="' + escapeHtml(field.name) + '">';
      (field.options || []).forEach(function (o) {
        html += '<option value="' + escapeHtml(o.value) + '"' + (String(value) === String(o.value) ? ' selected' : '') + '>' + escapeHtml(o.label) + '</option>';
      });
      html += '</select>';
    } else {
      html += '<input class="input" id="' + id + '" data-field="' + escapeHtml(field.name) + '" type="text" value="' + escapeHtml(value == null ? '' : value) + '" placeholder="' + escapeHtml(field.placeholder || '') + '">';
    }
    if (field.help) html += '<div class="pf-help">' + escapeHtml(field.help) + '</div>';
    return html;
  }

  function renderModalDynamic() {
    var preset = presetById(pf.presetId);
    if (!preset) return;
    var provider = pf.mode === 'edit' && pf.providerId ? findProvider(pf.providerId) : null;

    $('pf-preset-help').innerHTML = escapeHtml(preset.description || '') +
      (preset.docsUrl ? ' <a href="' + escapeHtml(preset.docsUrl) + '" target="_blank" rel="noopener">官方文档 ↗</a>' : '');

    var html = '';
    (preset.fields || []).forEach(function (field) {
      var value = provider && provider[field.name] != null ? provider[field.name] : (field.default != null ? field.default : '');
      html += '<div class="pf-row">' + fieldControlHtml(field, value) + '</div>';
    });
    if (preset.id !== 'dashscope' && preset.id !== 'azure-openai' && preset.id !== 'custom-openai') {
      var overrideVal = '';
      var defUrl = String(preset.baseUrl || '').replace(/\/+$/, '');
      if (provider && provider.baseUrl && String(provider.baseUrl).replace(/\/+$/, '') !== defUrl) overrideVal = provider.baseUrl;
      html += '<div class="pf-row">' +
        '<label class="field-label" for="pf-base-override">Base URL 覆盖（可选）</label>' +
        '<input class="input" id="pf-base-override" data-field="baseUrl" type="text" value="' + escapeHtml(overrideVal) + '" placeholder="' + escapeHtml(preset.baseUrl || '') + '">' +
        '<div class="pf-help">留空使用预设默认地址；自建或兼容服务可在此覆盖（非回环地址必须使用 https）。</div>' +
      '</div>';
    }
    $('pf-dynamic').innerHTML = html;

    var allowed = (preset.protocols || []).concat(preset.optionalProtocols || []);
    var selected = provider ? (provider.protocols || []) : (preset.protocols || []);
    var protoHtml = '<div class="field-label">启用协议</div><div class="check-row">';
    allowed.forEach(function (pr) {
      var optional = (preset.protocols || []).indexOf(pr) < 0;
      protoHtml += '<label class="check"><input type="checkbox" name="pf-protocol" value="' + escapeHtml(pr) + '"' + (selected.indexOf(pr) >= 0 ? ' checked' : '') + '> <span>' + escapeHtml(pr) + '</span>' + (optional ? ' <span class="tag">可选</span>' : '') + '</label>';
    });
    protoHtml += '</div>';
    $('pf-protocols').innerHTML = protoHtml;
  }

  function openProviderModal(mode, providerId) {
    hideError();
    ensurePresets().then(function (presets) {
      var provider = mode === 'edit' ? findProvider(providerId) : null;
      if (mode === 'edit' && !provider) { showError('服务商不存在'); return; }
      if (!presets.length) { showError('未加载到服务商预设'); return; }
      pf.mode = mode;
      pf.providerId = mode === 'edit' ? providerId : null;
      pf.saving = false;
      pf.presetId = provider
        ? provider.presetId
        : ((state.lastPresetId && presetById(state.lastPresetId)) ? state.lastPresetId : presets[0].id);
      pf.hasKey = Boolean(provider && provider.hasKey);
      state.lastPresetId = pf.presetId;

      $('pf-title').textContent = mode === 'edit' ? '编辑服务商' : '添加官方服务商';
      var sel = $('pf-preset');
      sel.innerHTML = presets.map(function (p) {
        return '<option value="' + escapeHtml(p.id) + '">' + escapeHtml(p.displayName) + '</option>';
      }).join('');
      sel.value = pf.presetId;
      sel.disabled = mode === 'edit';

      var preset = presetById(pf.presetId);
      $('pf-name').value = provider ? provider.name : (preset ? preset.displayName : '');
      $('pf-apikey').value = '';
      $('pf-apikey').placeholder = (mode === 'edit' && pf.hasKey) ? '已保存（留空表示保持不变）' : '输入 API Key（可稍后填写）';
      $('pf-clear-key').checked = false;
      $('pf-clear-key-row').hidden = !(mode === 'edit' && pf.hasKey);
      $('pf-apikey').disabled = false;
      $('pf-manual-models').value = provider ? (provider.manualModels || []).join('\n') : '';
      $('pf-error').hidden = true;
      $('pf-save').disabled = false;
      $('pf-save').textContent = '保存';

      renderModalDynamic();
      $('provider-modal').hidden = false;
      document.body.classList.add('modal-open');
      setTimeout(function () { try { $('pf-name').focus(); } catch (e) {} }, 30);
    }).catch(function (err) {
      if (err && err.code === 'UNAUTHENTICATED') return;
      showError(err.message || '加载服务商预设失败');
    });
  }

  function closeProviderModal() {
    $('provider-modal').hidden = true;
    document.body.classList.remove('modal-open');
    pf.saving = false;
  }

  function submitProviderForm(ev) {
    ev.preventDefault();
    if (pf.saving) return;
    var preset = presetById(pf.presetId);
    if (!preset) return;
    var payload = {
      name: $('pf-name').value.trim(),
      manualModels: $('pf-manual-models').value,
    };
    var protocols = [];
    Array.prototype.forEach.call(document.querySelectorAll('#pf-protocols input[name="pf-protocol"]:checked'), function (el) {
      protocols.push(el.value);
    });
    payload.protocols = protocols;
    Array.prototype.forEach.call(document.querySelectorAll('#pf-dynamic [data-field]'), function (el) {
      payload[el.dataset.field] = el.value;
    });
    var keyVal = $('pf-apikey').value.trim();
    var clearKey = $('pf-clear-key').checked && !$('pf-clear-key-row').hidden;
    if (pf.mode === 'edit' && clearKey) payload.clearKey = true;
    else if (keyVal) payload.apiKey = keyVal;
    if (!payload.name) { showPfError('请填写显示名称'); return; }
    if (pf.mode === 'create') payload.presetId = preset.id;

    pf.saving = true;
    $('pf-save').disabled = true;
    $('pf-save').textContent = '保存中…';
    $('pf-error').hidden = true;

    var path = pf.mode === 'edit'
      ? '/api/gateway/official/providers/' + encodeURIComponent(pf.providerId)
      : '/api/gateway/official/providers';
    api(path, { method: pf.mode === 'edit' ? 'PUT' : 'POST', body: payload, timeoutMs: 30000 }).then(function (data) {
      if (data && Array.isArray(data.providers)) state.official = data;
      closeProviderModal();
      renderOfficialView();
      return refreshOfficial();
    }).catch(function (err) {
      pf.saving = false;
      $('pf-save').disabled = false;
      $('pf-save').textContent = '保存';
      if (err && err.code === 'UNAUTHENTICATED') return;
      showPfError(err.message || '保存失败');
    });
  }

  // ---------------- views / events ----------------

  function setSidebarOpen(open) {
    document.body.classList.toggle('sidebar-open', Boolean(open));
    var overlay = $('sidebar-overlay');
    if (overlay) overlay.hidden = !open;
    var menu = $('btn-menu');
    if (menu) menu.setAttribute('aria-expanded', open ? 'true' : 'false');
  }

  function closeSidebar() { setSidebarOpen(false); }

  function updateNavActive(view) {
    var ov = $('nav-overview');
    var off = $('nav-official');
    if (ov) ov.classList.toggle('active', view === 'overview');
    if (off) off.classList.toggle('active', view === 'official');
  }

  function showOverview() {
    state.view = 'overview';
    var off = $('view-official'); var ov = $('view-overview');
    if (off) off.hidden = true;
    if (ov) ov.hidden = false;
    updateNavActive('overview');
    closeSidebar();
    renderKernelCards();
  }

  function showOfficial() {
    state.view = 'official';
    var ov = $('view-overview'); var off = $('view-official');
    if (ov) ov.hidden = true;
    if (off) off.hidden = false;
    updateNavActive('official');
    closeSidebar();
    if (location.hash !== '#official') history.replaceState(null, '', '#official');
    renderOfficialView();
    refreshOfficial();
  }

  function routeFromHash() {
    if (location.hash === '#official' || location.hash.startsWith('#official')) showOfficial();
    else showOverview();
  }

  function connectEvents() {
    if (state.reconnectTimer) { clearTimeout(state.reconnectTimer); state.reconnectTimer = null; }
    if (state.es) { try { state.es.close(); } catch (e) {} state.es = null; }
    if (typeof EventSource === 'undefined') { startPolling(); return; }
    try {
      var es = new EventSource('/api/gateway/events');
      state.es = es;
      es.addEventListener('state', function (ev) {
        try { applyStatus(JSON.parse(ev.data)); } catch (e) {}
      });
      es.onopen = function () {
        stopPolling();
        refreshStatus();
      };
      es.onerror = function () {
        if (state.es === es) { try { es.close(); } catch (e) {} state.es = null; }
        startPolling();
        if (!state.reconnectTimer) {
          state.reconnectTimer = setTimeout(function () { state.reconnectTimer = null; connectEvents(); }, 3000);
        }
      };
    } catch (e) {
      startPolling();
    }
  }

  function startPolling() {
    if (state.pollTimer) return;
    state.pollTimer = setInterval(function () {
      if (document.visibilityState === 'hidden') return;
      refreshStatus();
    }, 5000);
  }

  function stopPolling() {
    if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
  }

  function bindChrome() {
    var close = $('error-close');
    if (close) close.addEventListener('click', hideError);

    var logout = $('btn-logout');
    if (logout) logout.addEventListener('click', function () {
      api('/api/gateway/logout', { method: 'POST' }).catch(function () {}).then(function () {
        location.replace('/login');
      });
    });

    var back = $('btn-back-kernels');
    if (back) back.addEventListener('click', function (ev) {
      ev.preventDefault();
      history.pushState(null, '', '/');
      showOverview();
    });

    var navOverview = $('nav-overview');
    if (navOverview) navOverview.addEventListener('click', function (ev) {
      ev.preventDefault();
      history.pushState(null, '', '/');
      showOverview();
    });
    var navOfficial = $('nav-official');
    if (navOfficial) navOfficial.addEventListener('click', function (ev) {
      ev.preventDefault();
      history.pushState(null, '', '/#official');
      showOfficial();
    });
    var menu = $('btn-menu');
    if (menu) menu.addEventListener('click', function () {
      setSidebarOpen(!document.body.classList.contains('sidebar-open'));
    });
    var overlay = $('sidebar-overlay');
    if (overlay) overlay.addEventListener('click', closeSidebar);

    var addBtn = $('btn-add-provider');
    if (addBtn) addBtn.addEventListener('click', function () { openProviderModal('create'); });
    var list = $('provider-list');
    if (list) list.addEventListener('click', function (ev) {
      var btn = ev.target.closest ? ev.target.closest('button[data-act]') : null;
      if (!btn || btn.disabled) return;
      if (btn.dataset.act === 'add-provider') { openProviderModal('create'); return; }
      var card = btn.closest('[data-provider]');
      if (!card) return;
      providerAction(card.dataset.provider, btn.dataset.act);
    });

    var pfClose = $('pf-close');
    if (pfClose) pfClose.addEventListener('click', closeProviderModal);
    var pfCancel = $('pf-cancel');
    if (pfCancel) pfCancel.addEventListener('click', closeProviderModal);
    var pfPreset = $('pf-preset');
    if (pfPreset) pfPreset.addEventListener('change', function () {
      pf.presetId = pfPreset.value;
      state.lastPresetId = pf.presetId;
      var preset = presetById(pf.presetId);
      if (pf.mode === 'create' && preset) $('pf-name').value = preset.displayName;
      renderModalDynamic();
    });
    var form = $('provider-form');
    if (form) form.addEventListener('submit', submitProviderForm);
    var modal = $('provider-modal');
    if (modal) modal.addEventListener('click', function (ev) {
      if (ev.target === modal) closeProviderModal();
    });
    document.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape' && modal && !modal.hidden) closeProviderModal();
      else if (ev.key === 'Escape' && document.body.classList.contains('sidebar-open')) closeSidebar();
    });
    window.addEventListener('hashchange', routeFromHash);
    window.addEventListener('popstate', routeFromHash);
    window.addEventListener('pageshow', function (ev) {
      if (ev.persisted) { connectEvents(); refreshStatus(); if (state.view === 'official') refreshOfficial(); }
    });
  }

  function boot() {
    api('/api/gateway/session').then(function (session) {
      if (!session || !session.authenticated) { location.replace('/login'); return; }
      state.csrf = session.csrfToken || '';
      bindChrome();
      connectEvents();
      refreshStatus().then(routeFromHash);
    }).catch(function (err) {
      if (err && err.code === 'UNAUTHENTICATED') return;
      showError('初始化失败：' + (err.message || '未知错误'));
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
