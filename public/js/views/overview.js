// Overview anomaly collection: surfaces items that need attention with direct
// links to the owning detail page instead of only showing KPI counters.
export function collectAnomalies(state, { formatRetry }) {
  const out = [];
  const push = (tone, text, path) => out.push({ tone, text, path });
  const diag = state.configDiagnostics?.providerConfig || state.configDiagnostics;
  if (diag && diag.state === 'unreadable') push('danger', 'Provider 配置不可读，配置修好前所有修改被拒绝', '/settings');
  else if (diag && diag.state === 'record_errors') push('warn', `Provider 配置有 ${diag.invalidRecords ?? (diag.errors || []).length} 条无效记录被保留`, '/settings');
  const ws = state.configDiagnostics?.workerState;
  if (ws && ws.state === 'unreadable') push('danger', 'Worker 状态文件不可读，自动启动配置无法写入', '/settings');
  for (const p of [...(state.providers || []), ...(state.runtimes || [])]) {
    const path = p.kind === 'local-runtime' ? `/runtimes/${encodeURIComponent(p.id)}/` : `/providers/${encodeURIComponent(p.id)}/`;
    if (p.circuitState === 'open') push('danger', `${p.displayName || p.id} 已熔断（连续失败 ${p.consecutiveFailures ?? 0} 次），下次重试：${formatRetry(p.nextRetryAt)}`, path);
    else if (p.reconciliationState === 'retrying') push('warn', `${p.displayName || p.id} 期望 ${p.desiredState} 但当前 ${p.observedState}，正在退避重试`, path);
    if (p.enabled && p.reconciliationState === 'idle' && ['failed'].includes(p.observedState)) push('danger', `${p.displayName || p.id} 处于失败状态（${p.lastError || '无错误详情'}）`, path);
    if (p.enabled && p.healthState === 'unhealthy' && p.circuitState !== 'open') push('warn', `${p.displayName || p.id} 健康检查异常`, path);
  }
  for (const w of state.workers || []) {
    if (w.enabled && w.desiredState === 'running' && (w.process === 'failed' || w.reconciliationState === 'retrying')) {
      push('danger', `Worker ${w.displayName || w.id} 进程异常：${w.lastError || w.process}`, `/kernels/${encodeURIComponent(w.id)}/`);
    } else if (w.enabled && w.process === 'running' && w.ipc !== 'ready') {
      push('warn', `Worker ${w.displayName || w.id} IPC 未就绪（${w.ipc}）`, `/kernels/${encodeURIComponent(w.id)}/`);
    }
  }
  const ms = state.modelsSummary || {};
  if ((ms.stale || 0) > 0) push('warn', `模型目录有 ${ms.stale} 个 stale 条目（不可用于推理，后台同步中）`, '/models');
  if (state.modelsError) push('danger', `模型目录读取失败：${state.modelsError.message || state.modelsError}`, '/models');
  if (state.lastStatusError) push('warn', `状态刷新失败：${state.lastStatusError.message || state.lastStatusError}（显示上次成功数据）`, '/overview');
  return out;
}
