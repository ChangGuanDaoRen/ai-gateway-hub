// Models view rendering helpers: pagination keeps the table bounded for large
// catalogs without a framework.
export function paginate(items, page, pageSize) {
  const total = items.length;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const clamped = Math.min(Math.max(1, page), totalPages);
  const start = (clamped - 1) * pageSize;
  return { page: clamped, totalPages, total, start, end: Math.min(total, start + pageSize), items: items.slice(start, start + pageSize) };
}

export function modelRowHtml(m, h) {
  const disabled = m.enabled === false;
  const available = m.available && !m.stale && !disabled;
  const label = disabled ? '已禁用' : available ? '可用' : m.stale ? '数据过期' : '不可用';
  const tone = disabled ? 'muted' : available ? 'ok' : m.stale ? 'warn' : 'danger';
  return `<tr>
    <td><input type="checkbox" data-model-select value="${h.escapeAttr(m.publicModelId)}" aria-label="选择模型 ${h.escapeAttr(m.publicModelId)}" ${disabled ? '' : ''}></td>
    <td class="mono">${h.escapeHtml(m.publicModelId)}</td>
    <td>${m.alias ? h.escapeHtml(m.alias) : '<span class="muted">—</span>'}</td>
    <td>${h.escapeHtml(m.providerId)}</td>
    <td>${h.escapeHtml(m.providerType || 'kernel-worker')}<div class="small muted">${h.escapeHtml(m.vendor || '—')}</div></td>
    <td class="mono">${h.escapeHtml(m.rawModelId)}</td>
    <td>${h.protocolBadges(m.protocols)}</td>
    <td><div class="cap-list">${h.capabilityBadges(m.capabilities)}</div></td>
    <td>${h.badge(label, tone, true)}<div class="small muted">${h.escapeHtml(h.formatTime(m.lastSeen))}</div></td>
    <td>${h.escapeHtml(m.metadataSource || 'unknown')}</td>
    <td><div class="inline-actions">
      <button class="btn small" type="button" data-toggle-model="${h.escapeAttr(m.publicModelId)}" data-enabled="${m.enabled ? '0' : '1'}">${m.enabled ? '禁用' : '启用'}</button>
      <button class="btn small" type="button" data-alias-model="${h.escapeAttr(m.publicModelId)}">别名</button>
    </div></td>
  </tr>`;
}

export function pagerHtml(pg, h) {
  if (pg.total <= 0) return '';
  const buttons = [];
  const maxButtons = 7;
  let startPage = Math.max(1, pg.page - 3);
  const endPage = Math.min(pg.totalPages, startPage + maxButtons - 1);
  startPage = Math.max(1, endPage - maxButtons + 1);
  for (let p = startPage; p <= endPage; p += 1) {
    buttons.push(`<button class="btn small ${p === pg.page ? 'primary' : ''}" type="button" data-model-page="${p}" aria-current="${p === pg.page ? 'page' : 'false'}">${p}</button>`);
  }
  return `<div class="pager" role="navigation" aria-label="模型分页">
    <span class="muted small">第 ${pg.page} / ${pg.totalPages} 页 · 显示 ${pg.start + 1}-${pg.end} / 共 ${pg.total} 条</span>
    <div class="inline-actions">
      <button class="btn small" type="button" data-model-page="${pg.page - 1}" ${pg.page <= 1 ? 'disabled' : ''}>上一页</button>
      ${buttons.join('')}
      <button class="btn small" type="button" data-model-page="${pg.page + 1}" ${pg.page >= pg.totalPages ? 'disabled' : ''}>下一页</button>
    </div>
  </div>`;
}
