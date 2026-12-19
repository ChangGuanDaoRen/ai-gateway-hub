// Server-side authoritative operation records (bounded ring). Stores only
// metadata and sanitized summaries — never API keys, tokens, cookies or
// complete sensitive request bodies.
import crypto from 'node:crypto';
import { redactString } from '../security/redaction.mjs';

export const OPERATION_STATUSES = Object.freeze([
  'accepted', 'queued', 'running', 'waiting_upstream', 'reconciling',
  'succeeded', 'failed', 'partial_failure', 'cancelling', 'cancelled', 'unknown',
]);
export const TERMINAL_OPERATION_STATUSES = new Set([
  'succeeded', 'failed', 'partial_failure', 'cancelled',
]);

function cleanText(v, max = 500) {
  if (v === null || v === undefined) return null;
  const s = redactString(String(v)).replace(/[\r\n]+/g, ' ').trim();
  return s ? s.slice(0, max) : null;
}

function cleanSummary(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const out = {};
  for (const [k, val] of Object.entries(v)) {
    if (!/^[A-Za-z0-9_.-]{1,40}$/.test(k)) continue;
    if (val === null || typeof val === 'boolean' || typeof val === 'number') out[k] = val;
    else if (typeof val === 'string') out[k] = cleanText(val, 160);
  }
  return out;
}

export class OperationManager {
  constructor({ limit = 200, now = () => Date.now(), logger = () => {} } = {}) {
    this.limit = Math.max(10, limit);
    this.now = now;
    this.logger = logger;
    this.records = new Map();
    this._canceller = null;
  }

  setCanceller(fn) { this._canceller = fn; }

  create(fields = {}) {
    const id = fields.operationId || `op_${crypto.randomUUID()}`;
    const t = this.now();
    const rec = {
      operationId: id,
      idempotencyKey: fields.idempotencyKey ? cleanText(fields.idempotencyKey, 120) : null,
      resourceType: cleanText(fields.resourceType, 40) || 'unknown',
      resourceId: cleanText(fields.resourceId, 120) || 'unknown',
      action: cleanText(fields.action, 60) || 'unknown',
      status: OPERATION_STATUSES.includes(fields.status) ? fields.status : 'accepted',
      stage: cleanText(fields.stage, 60) || 'accepted',
      startedAt: new Date(t).toISOString(),
      updatedAt: new Date(t).toISOString(),
      endedAt: null,
      deadline: fields.deadlineMs ? new Date(t + Number(fields.deadlineMs)).toISOString() : null,
      cancelRequested: false,
      cancellable: Boolean(fields.cancellable),
      errorCode: null,
      errorMessage: null,
      resultSummary: null,
    };
    this.records.set(id, rec);
    this._evict();
    this.logger(`[ops] created ${id} ${rec.resourceType}:${rec.resourceId} ${rec.action}`);
    return rec;
  }

  get(id) {
    const rec = this.records.get(id);
    return rec ? { ...rec } : null;
  }

  update(id, patch = {}) {
    const rec = this.records.get(id);
    if (!rec) return null;
    if (patch.status !== undefined && OPERATION_STATUSES.includes(patch.status)) rec.status = patch.status;
    if (patch.stage !== undefined) rec.stage = cleanText(patch.stage, 60) || rec.stage;
    if (patch.cancelRequested !== undefined) rec.cancelRequested = Boolean(patch.cancelRequested);
    if (patch.errorCode !== undefined) rec.errorCode = cleanText(patch.errorCode, 80);
    if (patch.errorMessage !== undefined) rec.errorMessage = cleanText(patch.errorMessage, 500);
    if (patch.resultSummary !== undefined) rec.resultSummary = cleanSummary(patch.resultSummary);
    if (patch.endedAt !== undefined) rec.endedAt = patch.endedAt;
    rec.updatedAt = new Date(this.now()).toISOString();
    return { ...rec };
  }

  finish(id, { status = 'succeeded', stage = null, error = null, resultSummary = null } = {}) {
    const rec = this.records.get(id);
    if (!rec) return null;
    rec.status = OPERATION_STATUSES.includes(status) ? status : 'unknown';
    if (stage) rec.stage = cleanText(stage, 60) || rec.stage;
    if (error) {
      rec.errorCode = cleanText(error.code || 'operation_failed', 80);
      rec.errorMessage = cleanText(error.message || String(error), 500);
    }
    if (resultSummary) rec.resultSummary = cleanSummary(resultSummary);
    rec.endedAt = new Date(this.now()).toISOString();
    rec.updatedAt = rec.endedAt;
    return { ...rec };
  }

  list({ status = null, resourceId = null, resourceType = null, limit = null } = {}) {
    const out = [];
    for (const rec of this.records.values()) {
      if (status && rec.status !== status) continue;
      if (resourceId && rec.resourceId !== resourceId) continue;
      if (resourceType && rec.resourceType !== resourceType) continue;
      out.push({ ...rec });
    }
    out.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
    if (limit && Number.isInteger(limit)) return out.slice(0, Math.max(1, Math.min(limit, this.limit)));
    return out;
  }

  async cancel(id) {
    const rec = this.records.get(id);
    if (!rec) return { ok: false, status: 404, code: 'operation_not_found', message: `operation not found: ${id}` };
    if (TERMINAL_OPERATION_STATUSES.has(rec.status)) {
      return { ok: false, status: 409, code: 'operation_already_finished', message: `operation ${id} already finished (${rec.status})`, operation: { ...rec } };
    }
    if (!rec.cancellable || typeof this._canceller !== 'function') {
      return { ok: false, status: 409, code: 'operation_not_cancellable', message: `operation ${id} (${rec.action}) does not support cancellation`, operation: { ...rec } };
    }
    const result = await this._canceller(id);
    return { ...result, operation: this.get(id) };
  }

  _evict() {
    if (this.records.size <= this.limit) return;
    for (const [id, rec] of this.records) {
      if (this.records.size <= this.limit) break;
      if (TERMINAL_OPERATION_STATUSES.has(rec.status)) this.records.delete(id);
    }
    // Still over limit: drop oldest regardless (bounded memory invariant).
    for (const [id] of this.records) {
      if (this.records.size <= this.limit) break;
      this.records.delete(id);
    }
  }
}
