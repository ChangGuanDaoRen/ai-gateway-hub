// Pure formatting and error-description helpers (no DOM/state dependencies).
export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[c]);
}
export function escapeAttr(value) { return escapeHtml(value); }

export function formatTime(value) {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)} s`;
  const m = Math.floor(s / 60);
  return `${m} 分 ${Math.round(s % 60)} 秒`;
}
export function formatRetry(nextRetryAt) {
  if (!nextRetryAt) return '—';
  const at = Date.parse(nextRetryAt);
  if (!Number.isFinite(at)) return '—';
  const diff = at - Date.now();
  if (diff <= 0) return '已到重试时间';
  return `约 ${Math.ceil(diff / 1000)} 秒后`;
}
export function errorCodeOf(err) {
  if (!err) return null;
  if (typeof err === 'string') return null;
  return err.code || err.data?.error?.code || null;
}
export function errorIsPartialFailure(err, data = null) {
  const code = errorCodeOf(err) || data?.error?.code || '';
  if (err?.partialFailure || data?.partialFailure) return true;
  if (/_PARTIAL_FAILURE$/.test(code)) return true;
  const msg = String(err?.message || data?.error?.message || '');
  return /partial_failure/i.test(msg);
}
export function errorText(err) {
  if (!err) return '未知错误';
  const code = errorCodeOf(err);
  const prefix = code ? `${code}：` : '';
  const hint = errorHintFor(code);
  return `${prefix}${err.message || String(err)}${hint ? `（${hint}）` : ''}`;
}
export const ERROR_HINTS = Object.freeze({
  RUNTIME_STOP_REQUIRED: '该 Runtime 的 Gateway 自有托管进程仍在运行。请先停止托管进程，再修改启动配置或停用/删除。',
  RUNTIME_STOP_FAILED: '自有托管进程停止失败，可能仍在运行或等待清理。请检查托管状态与 PID，确认后再重试。',
  RUNTIME_TRANSACTION_PARTIAL_FAILURE: '配置或托管进程补偿未完成。请检查 PID、cleanupPending 与配置后按实际状态处理，不要反复保存覆盖。',
  PROVIDER_TRANSACTION_PARTIAL_FAILURE: '跨文件回滚失败。请检查 config/gateway.json 对应的 Provider 配置与加密密钥库备份后再操作。',
  PROVIDER_CONFIG_WRITE_FAILED: '配置写入失败，已尽量回滚。请检查数据目录权限、磁盘空间与备份后重试。',
  SECRET_PERSIST_FAILED: '密钥库写入失败，原密钥保持不变。请检查密钥库文件权限与系统加密环境后重试。',
  PROVIDER_OPERATION_CONFLICT: '该实例正在执行其他生命周期操作。请等待当前操作完成，再发起更新或删除。',
  RUNTIME_PROCESS_BUSY: '仍存在待清理的托管进程或启动中的操作。请确认旧 PID 已退出后再试。',
  RUNTIME_PROCESS_NOT_OWNED: '该进程不是 Gateway 创建并可验证身份的自有进程，Gateway 不会停止它；请手动管理外部 Runtime。',
  RUNTIME_PORT_IN_USE: '目标端口已被占用。请先关闭占用端口的进程或修改 Runtime 地址。',
  PROVIDER_NOT_FOUND: '实例不存在或已被删除，请刷新列表。',
  PROVIDER_KEY_MISSING: '密钥引用未配置。请重新填写 API Key 或修正密钥引用。',
  STALE_REFRESH_RESPONSE: '刷新结果到达时实例已变更，旧结果已丢弃。请重新同步模型。',
  provider_overloaded: '该 Provider 推理并发已满，稍后重试；其他 Provider 不受影响。',
  provider_queue_timeout: '推理排队超时，请稍后重试。',
  operation_cancelled: '操作已被取消。',
  gateway_shutting_down: 'Gateway 正在关闭，已拒绝新的生命周期操作。',
  overloaded: 'Gateway 并发保护已触发，请稍后重试。',
  INVALID_STATE_TRANSITION: '实例状态迁移非法，操作已被拒绝。请刷新状态。',
});
export function errorHintFor(code) { return code ? (ERROR_HINTS[code] || null) : null; }
