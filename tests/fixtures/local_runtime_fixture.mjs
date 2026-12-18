// Minimal loopback runtime fixture for Gateway-managed process hosting tests.
// It is not a real model service and creates no external side effects.
import http from 'node:http';

const port = Number(process.argv[2]);
if (!Number.isInteger(port) || port <= 0) {
  console.error('port argument required');
  process.exit(2);
}

const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  let body = null;
  try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null; } catch {}
  const url = new URL(req.url, 'http://127.0.0.1');
  const json = (status, obj) => {
    const b = Buffer.from(JSON.stringify(obj));
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(b.length) });
    res.end(b);
  };
  if (url.pathname === '/health') return json(200, { ok: true, fixture: true });
  if (url.pathname === '/v1/models') return json(200, { object: 'list', data: [{ id: 'managed-model' }] });
  if (url.pathname === '/v1/chat/completions') {
    return json(200, {
      id: 'chatcmpl-managed',
      object: 'chat.completion',
      model: body?.model || 'managed-model',
      choices: [{ index: 0, message: { role: 'assistant', content: 'managed runtime ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
    });
  }
  return json(404, { error: { message: 'fixture not found' } });
});
server.listen(port, '127.0.0.1');
process.on('SIGTERM', () => server.close(() => process.exit(0)));
process.on('SIGINT', () => server.close(() => process.exit(0)));
