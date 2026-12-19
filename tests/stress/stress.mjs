// Repeatable local stress run for AI Gateway Hub (mock upstreams only).
// Reports p50/p95/p99 latencies, max concurrency, error rate, memory delta and
// recovery. Not a substitute for real-provider long-running stability proof.
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { normalizeConfig } from '../../src/server/config.mjs';
import { Gateway } from '../../src/server/gateway.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const GATEWAY_KEY = 'gw-stress-test-key';
const ADMIN_PASSWORD = 'stress-admin-pass';
const REQ_TIMEOUT_MS = Number(process.env.STRESS_TIMEOUT_MS || 15000);

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function percentile(sorted, q) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

async function startMock({ delayMs = 8, failChat = false } = {}) {
  let fail = failChat;
  let latency = delayMs;
  let inflight = 0; let peak = 0;
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'm1' }, { id: 'm2' }] }));
      return;
    }
    if (u.pathname.endsWith('/chat/completions')) {
      inflight += 1; if (inflight > peak) peak = inflight;
      try {
        let body = '';
        for await (const c of req) body += c;
        const payload = JSON.parse(body || '{}');
        if (fail) {
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'mock outage' } }));
          return;
        }
        if (latency) await sleep(latency);
        if (payload.stream === true) {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
          for (let i = 0; i < 5; i += 1) {
            if (res.writableEnded || res.destroyed) break;
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `c${i}` } }] })}\n\n`);
            await sleep(5);
          }
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'chatcmpl', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }));
      } finally {
        inflight -= 1;
      }
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    base: `http://127.0.0.1:${server.address().port}/v1`,
    setFail(v) { fail = v; },
    setLatency(ms) { latency = ms; },
    peak: () => peak,
    close: () => new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections?.(); }),
  };
}

async function httpJson(url, { method = 'GET', headers = {}, body = null, timeoutMs = REQ_TIMEOUT_MS } = {}) {
  const started = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error('stress client timeout')), timeoutMs);
  try {
    const res = await fetch(url, {
      method,
      headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
    const text = await res.text();
    return { status: res.status, ok: res.ok, text, ms: Date.now() - started };
  } catch (err) {
    return { status: 0, ok: false, text: String(err.message || err), ms: Date.now() - started, error: true };
  } finally {
    clearTimeout(timer);
  }
}

async function runPool(items, concurrency, worker) {
  const results = new Array(items.length);
  let next = 0;
  let active = 0; let peak = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    for (;;) {
      const i = next; next += 1;
      if (i >= items.length) return;
      active += 1; if (active > peak) peak = active;
      try { results[i] = await worker(items[i], i); } finally { active -= 1; }
    }
  });
  await Promise.all(runners);
  return { results, peak };
}

function summarize(results, { allowStatuses = [] } = {}) {
  const lat = results.map((r) => r.ms).sort((a, b) => a - b);
  const errors = results.filter((r) => r.error || r.status === 0);
  const unexpected = results.filter((r) => !(r.ok || allowStatuses.includes(r.status)));
  return {
    count: results.length,
    errorCount: errors.length,
    unexpectedCount: unexpected.length,
    non2xx: results.filter((r) => r.status < 200 || r.status >= 300).length,
    p50: percentile(lat, 0.50),
    p95: percentile(lat, 0.95),
    p99: percentile(lat, 0.99),
    max: percentile(lat, 1),
  };
}

async function main() {
  const dir = path.join(ROOT, 'temp', `stress-${process.pid}-${Date.now()}`);
  fs.mkdirSync(dir, { recursive: true });
  const mockFast = await startMock({ delayMs: 8 });
  const mockSse = await startMock({ delayMs: 2 });
  const mockSlow = await startMock({ delayMs: 80 });
  const cfg = normalizeConfig({
    gateway: { host: '127.0.0.1', port: 0, autoStartWorkers: false, shutdownDrainTimeoutMs: 2000, requestTimeoutMs: 30000, headersTimeoutMs: 5000 },
    security: { apiKeyRef: 'local:gatewayApiKey', adminAuthRef: 'local:adminPassword', localSecretsFile: path.join(dir, 'secrets.json') },
    storage: {
      modelCacheFile: path.join(dir, 'models.json'), providersFile: path.join(dir, 'providers.json'),
      providerSecretsFile: path.join(dir, 'provider-secrets.json'), workerStateFile: path.join(dir, 'worker-state.json'),
    },
    limits: {
      maxConcurrentRequests: 512, maxAdminConcurrentRequests: 32, maxConcurrentSse: 32,
      providerMaxConcurrentRequests: 24, providerMaxConcurrentSse: 12, providerQueueMax: 128,
      providerQueueWaitMs: 15000, modelRefreshMaxConcurrent: 2,
    },
  }, ROOT);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'secrets.json'), JSON.stringify({ gatewayApiKey: GATEWAY_KEY, adminPassword: ADMIN_PASSWORD }));
  const gw = new Gateway(cfg, { root: ROOT });
  await gw.start();
  const base = gw.url;
  const login = await fetch(`${base}/api/gateway/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: ADMIN_PASSWORD }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const csrf = (await login.json()).csrfToken;
  const adminHeaders = { cookie, 'x-aigw-csrf': csrf };
  const apiHeaders = { authorization: `Bearer ${GATEWAY_KEY}` };
  const report = { startedAt: new Date().toISOString(), node: process.version, platform: process.platform, phases: {} };
  try {
    for (const [id, mock] of [['fast', mockFast], ['sse', mockSse], ['slow', mockSlow]]) {
      const r = await httpJson(`${base}/api/gateway/providers`, {
        method: 'POST', headers: adminHeaders,
        body: { id, preset: 'custom-openai', baseUrl: mock.base, auth: { type: 'none' }, modelDiscovery: { mode: 'api', path: '/models' } },
      });
      if (r.status !== 201) throw new Error(`create ${id} failed: ${r.status} ${r.text}`);
      const ref = await httpJson(`${base}/api/gateway/providers/${id}/refresh-models`, { method: 'POST', headers: adminHeaders, body: {} });
      if (ref.status !== 200) throw new Error(`refresh ${id} failed: ${ref.status} ${ref.text}`);
    }
    const memBefore = process.memoryUsage();

    // Phase 1: non-stream chat, 240 requests, concurrency 24.
    const p1 = await runPool(Array.from({ length: 240 }, (_, i) => i), 24, async (i) => {
      const provider = i % 3 === 0 ? 'slow' : 'fast';
      return httpJson(`${base}/v1/chat/completions`, {
        method: 'POST', headers: apiHeaders,
        body: { model: `${provider}/m1`, messages: [{ role: 'user', content: 'hi' }] },
      });
    });
    report.phases.chat_non_stream = { ...summarize(p1.results), clientPeakConcurrency: p1.peak };

    // Phase 2: SSE streaming, 48 streams, concurrency 12.
    const p2 = await runPool(Array.from({ length: 48 }, (_, i) => i), 12, async () => {
      const r = await httpJson(`${base}/v1/chat/completions`, {
        method: 'POST', headers: apiHeaders,
        body: { model: 'sse/m1', stream: true, messages: [{ role: 'user', content: 'hi' }] },
      });
      return { ...r, sseDone: r.text.includes('[DONE]') && r.text.includes('c0') };
    });
    const sseSummary = summarize(p2.results);
    sseSummary.allSseComplete = p2.results.every((r) => r.ok && r.sseDone);
    sseSummary.clientPeakConcurrency = p2.peak;
    report.phases.chat_sse = sseSummary;

    // Phase 3: /v1/models + admin status concurrently while traffic runs.
    const mixed = await runPool(Array.from({ length: 120 }, (_, i) => i), 16, async (i) => {
      if (i % 3 === 0) return httpJson(`${base}/v1/models`, { headers: apiHeaders });
      if (i % 3 === 1) return httpJson(`${base}/api/gateway/status`, { headers: adminHeaders });
      return httpJson(`${base}/v1/chat/completions`, { method: 'POST', headers: apiHeaders, body: { model: 'fast/m2', messages: [{ role: 'user', content: 'hi' }] } });
    });
    report.phases.mixed_models_admin_chat = { ...summarize(mixed.results), clientPeakConcurrency: mixed.peak };
    const modelsP = mixed.results.filter((_, i) => i % 3 === 0);
    const adminP = mixed.results.filter((_, i) => i % 3 === 1);
    report.phases.mixed_models_admin_chat.modelsP99 = summarize(modelsP).p99;
    report.phases.mixed_models_admin_chat.adminP99 = summarize(adminP).p99;

    // Phase 4: failure isolation + recovery. Mock fast fail 503 then recover.
    mockFast.setFail(true);
    const failureRun = await runPool(Array.from({ length: 30 }, (_, i) => i), 10, async (i) => {
      const provider = i % 2 === 0 ? 'fast' : 'sse';
      return httpJson(`${base}/v1/chat/completions`, { method: 'POST', headers: apiHeaders, body: { model: `${provider}/m1`, messages: [] } });
    });
    const fastRes = failureRun.results.filter((_, i) => i % 2 === 0);
    const sseRes = failureRun.results.filter((_, i) => i % 2 === 1);
    mockFast.setFail(false);
    const recovery = await httpJson(`${base}/v1/chat/completions`, { method: 'POST', headers: apiHeaders, body: { model: 'fast/m1', messages: [] } });
    report.phases.failure_isolation = {
      failingProviderStatuses: fastRes.reduce((acc, r) => { acc[r.status] = (acc[r.status] || 0) + 1; return acc; }, {}),
      healthyProviderOk: sseRes.every((r) => r.ok),
      healthyProviderP99: summarize(sseRes).p99,
      recoveredStatusAfterRecovery: recovery.status,
    };

    // Phase 5: bounded background refresh burst + manual refresh concurrency.
    const refreshBurst = await runPool(Array.from({ length: 12 }, (_, i) => i), 12, async () =>
      httpJson(`${base}/api/gateway/providers/fast/refresh-models`, { method: 'POST', headers: adminHeaders, body: {} }));
    report.phases.refresh_burst = {
      statuses: refreshBurst.results.reduce((acc, r) => { acc[r.status] = (acc[r.status] || 0) + 1; return acc; }, {}),
      schedulerAfter: gw.refreshScheduler.stats().counters,
      maxConcurrentSetting: gw.refreshScheduler.maxConcurrent,
    };

    // Phase 6: shutdown drain while requests are in flight.
    mockSlow.setLatency(120);
    const drainRequests = Array.from({ length: 10 }, () => httpJson(`${base}/v1/chat/completions`, {
      method: 'POST', headers: apiHeaders, body: { model: 'slow/m1', messages: [{ role: 'user', content: 'hi' }] },
    }));
    await sleep(40);
    const stopPromise = gw.stop();
    const drainResults = await Promise.all(drainRequests);
    await stopPromise;
    report.phases.shutdown_drain = {
      statuses: drainResults.reduce((acc, r) => { const k = r.status || 'network'; acc[k] = (acc[k] || 0) + 1; return acc; }, {}),
      inFlightCompleted: drainResults.filter((r) => r.ok).length,
      shutdownStats: gw._shutdownStats,
      readinessAfterStop: gw.getReadiness(),
    };

    const memAfter = process.memoryUsage();
    report.memory = {
      rssBeforeMB: +(memBefore.rss / 1048576).toFixed(1),
      rssAfterMB: +(memAfter.rss / 1048576).toFixed(1),
      rssDeltaMB: +((memAfter.rss - memBefore.rss) / 1048576).toFixed(1),
      heapUsedBeforeMB: +(memBefore.heapUsed / 1048576).toFixed(1),
      heapUsedAfterMB: +(memAfter.heapUsed / 1048576).toFixed(1),
      heapUsedDeltaMB: +((memAfter.heapUsed - memBefore.heapUsed) / 1048576).toFixed(1),
    };
    report.metricsAfter = {
      gateway: gw.getMetrics().gateway,
      inferenceGate: gw.getMetrics().inferenceGate,
      operationsActive: gw.operations.list({ limit: 200 }).filter((o) => !['succeeded', 'failed', 'partial_failure', 'cancelled'].includes(o.status)).length,
      operationsRecorded: gw.operations.list({ limit: 200 }).length,
    };
    report.mockPeakConcurrency = { fast: mockFast.peak(), sse: mockSse.peak(), slow: mockSlow.peak() };
    fs.writeFileSync(path.join(ROOT, 'temp', 'stress-report.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
  } finally {
    try { await gw.stop(); } catch {}
    await mockFast.close(); await mockSse.close(); await mockSlow.close();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  }
}

main().catch((err) => { console.error(err.stack || err); process.exit(1); });
