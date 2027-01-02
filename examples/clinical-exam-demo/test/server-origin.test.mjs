import test from 'node:test';
import { request } from 'node:http';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { createExamServer } from '../server.mjs';

test('exam server restricts browser origins and host authorities', async () => {
  const app = createExamServer();
  await app.listen(0);
  const base = `http://127.0.0.1:${app.port}`;
  const localFetch = (url, options = {}) => new Promise((resolve, reject) => {
    const req = request(url, options, res => { res.resume(); resolve({ status: res.statusCode }); });
    req.on('error', reject); req.end(options.body);
  });
  try {
    for (const path of ['/hook/utterance', '/hook/reset', '/hook/speak', '/health', '/matchmake/joinOrCreate/exam']) {
      for (const method of ['POST', 'OPTIONS']) {
        const response = await localFetch(base + path, { method, headers: { Origin: 'https://evil.example', 'Content-Type': 'text/plain' }, body: method === 'POST' ? 'Synthetic test line' : undefined });
        assert.equal(response.status, 403, `${method} ${path}`);
      }
    }
    for (const origin of ['null', 'https://127.0.0.1', 'http://evil.example']) {
      assert.equal((await localFetch(base + '/health', { headers: { Origin: origin } })).status, 403);
    }
    assert.equal(await new Promise((resolve, reject) => {
      const req = request(base + '/health', { headers: { Host: 'evil.example' } }, res => { res.resume(); resolve(res.statusCode); });
      req.on('error', reject); req.end();
    }), 403);
    for (const host of ['127.0.0.1', 'localhost']) {
      const headers = { Host: `${host}:${app.port}`, Origin: `http://${host}:${app.port}` };
      assert.equal((await localFetch(base + '/health', { headers })).status, 200);
      assert.equal((await localFetch(base + '/matchmake/joinOrCreate/exam', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: '{}' })).status, 200);
    }
    assert.equal((await localFetch(base + '/health')).status, 200);
    assert.equal((await localFetch(base + '/')).status, 200);
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(base.replace('http:', 'ws:') + '/exam/test', { origin: 'https://evil.example' });
      ws.on('open', () => { ws.close(); reject(new Error('foreign socket opened')); });
      ws.on('unexpected-response', (_req, res) => { res.resume(); assert.equal(res.statusCode, 403); resolve(); });
      ws.on('error', reject);
    });
  } finally { await app.close(); }
});
