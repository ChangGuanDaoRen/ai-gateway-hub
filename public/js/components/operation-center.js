// Operation metadata helpers shared by the UI Operation Center.
export const OP_ACTION_NAMES = {
  start: '启动', stop: '停止', restart: '重启', 'refresh-models': '同步模型', refresh: '同步模型',
  test: '测试连接', enable: '启用', disable: '停用', connect: '连接', disconnect: '断开连接',
  'host-start': '启动托管进程', 'host-stop': '停止托管进程', 'auto-start': '自动启动/连接',
  delete: '删除实例', 'add-model': '添加手动模型', 'remove-model': '移除手动模型', save: '保存配置',
  toggle: '启停模型', alias: '设置模型别名', 'refresh-all': '同步全部模型',
  'model-info': '模型信息', 'model-load': '加载模型', 'model-unload': '卸载模型',
};
export const OP_STATUS_LABEL = {
  running: '进行中', success: '成功', failed: '失败', partial_failure: '部分完成',
  cancelled_wait: '已取消等待', cancelled: '已取消', pending_confirmation: '等待确认',
};
const SERVER_STATUS_MAP = {
  succeeded: 'success', failed: 'failed', partial_failure: 'partial_failure',
  cancelled: 'cancelled', cancelling: 'running', running: 'running', accepted: 'running',
  queued: 'running', waiting_upstream: 'running', reconciling: 'running', unknown: 'failed',
};
export function opActionName(action) { return OP_ACTION_NAMES[action] || action || '操作'; }

// Convert a server-side Operation record into the Operation Center view shape.
export function serverOperationToView(op, { runtimeIds = new Set() } = {}) {
  if (!op || !op.operationId) return null;
  const kind = op.resourceType === 'worker' ? 'worker'
    : (op.resourceType === 'runtime' || runtimeIds.has(op.resourceId)) ? 'runtime' : 'provider';
  const startedAt = Date.parse(op.startedAt) || Date.now();
  const endedAt = op.endedAt ? Date.parse(op.endedAt) : null;
  const status = SERVER_STATUS_MAP[op.status] || 'running';
  const error = op.errorCode ? `${op.errorCode}${op.errorMessage ? `：${op.errorMessage}` : ''}` : null;
  return {
    key: `server:${op.operationId}`,
    server: true,
    operationId: op.operationId,
    kind,
    id: op.resourceId,
    action: op.action,
    label: `${opActionName(op.action)} · ${op.resourceId}`,
    instanceName: op.resourceId,
    startedAt,
    endedAt,
    stage: op.stage || op.status,
    status,
    error,
    errorCode: op.errorCode || null,
    hint: null,
    resultText: op.resultSummary ? '服务端已记录结果' : '',
    cancellable: Boolean(op.cancellable) && op.status !== 'succeeded' && op.status !== 'failed' && op.status !== 'partial_failure' && op.status !== 'cancelled',
    serverStatus: op.status,
    cancelRequested: Boolean(op.cancelRequested),
    controller: null,
    cancelled: false,
  };
}
