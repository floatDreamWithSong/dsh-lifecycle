import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { once } from 'node:events';
import { apply } from '../../src/host/index.js';

test('local session metadata is available without a supervisor or version registry', async t => {
  let handler;
  apply({ effect: install => install(), webServer: { register: route => { handler = route.handler; return () => {}; } } });
  const server = http.createServer((req, res) => handler(req, res));
  server.listen(0, '127.0.0.1');await once(server, 'listening');
  t.after(() => { server.closeAllConnections();server.close(); });
  const url = `http://127.0.0.1:${server.address().port}/api/dsh-lifecycle/power/session`;
  const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
  assert.equal(res.status, 200);
  const info = await res.json();assert.ok(info.instanceId);assert.ok(info.csrf);
  assert.equal('latest' in info, false);
});

test('missing Windows control offers page setup, while setup and takeover remain protected', { skip: process.platform !== 'win32' }, async t => {
  let handler;
  apply({ get: key => key === 'appExit' ? () => { throw new Error('Must not exit'); } : undefined,
    effect: install => install(), webServer: { port: 32988, register: route => { handler = route.handler;return () => {}; } } });
  const server = http.createServer((req, res) => handler(req, res));
  server.listen(0, '127.0.0.1');await once(server, 'listening');
  t.after(() => { server.closeAllConnections();server.close(); });
  const base = `http://127.0.0.1:${server.address().port}/api/dsh-lifecycle/power`;
  const status = await (await fetch(base + '/status')).json();
  assert.equal(status.installed, false);assert.equal(status.setupAvailable, true);
  const post = (route, body, token) => fetch(base + route, { method: 'POST', headers: {
    'Content-Type': 'application/json', ...(token ? { 'X-DSH-Power-Token': token } : {}),
  }, body: JSON.stringify(body) });
  assert.equal((await post('/setup', { confirm: 'enable-and-restart' })).status, 403);
  assert.equal((await post('/setup', {}, status.csrf)).status, 400);
  assert.equal((await post('/action', { action: 'takeover' }, status.csrf)).status, 400);
});

test('an unavailable Unix controller exposes setup guidance on open and refresh', { skip: process.platform === 'win32' }, async t => {
  const previousSocket = process.env.DSH_LIFECYCLE_SOCKET;
  process.env.DSH_LIFECYCLE_SOCKET = '/nonexistent-dsh-test/control.sock';
  t.after(() => {
    if (previousSocket === undefined) delete process.env.DSH_LIFECYCLE_SOCKET;
    else process.env.DSH_LIFECYCLE_SOCKET = previousSocket;
  });
  let handler;
  apply({ effect: install => install(), webServer: { register: route => { handler = route.handler; } } });
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/api/dsh-lifecycle/power`;
  const status = await fetch(base + '/status');
  assert.equal(status.status, 200);
  const info = await status.json();
  assert.equal(info.installed, false);
  assert.equal(info.setupAvailable, false);
  assert.match(info.setupReason, /install-(launchd|systemd)\.mjs/);
  const refresh = await fetch(base + '/refresh', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-DSH-Power-Token': info.csrf }, body: '{}',
  });
  assert.deepEqual(await refresh.json(), info);
});

test('a live controller with unavailable version metadata still offers power actions', { skip: process.platform === 'win32' }, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-'));
  const socket = path.join(dir, 'control.sock');
  const previous = process.env.DSH_LIFECYCLE_SOCKET;
  process.env.DSH_LIFECYCLE_SOCKET = socket;
  const controller = http.createServer((req, res) => {
    if (req.url === '/health') return res.end(JSON.stringify({ operation: null }));
    res.writeHead(409);
    res.end(JSON.stringify({ error: 'Version metadata unavailable' }));
  });
  controller.listen(socket);
  await once(controller, 'listening');
  t.after(async () => {
    if (previous === undefined) delete process.env.DSH_LIFECYCLE_SOCKET;
    else process.env.DSH_LIFECYCLE_SOCKET = previous;
    await new Promise(resolve => controller.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  let handler;
  apply({ effect: install => install(), webServer: { register: route => { handler = route.handler; } } });
  const host = http.createServer(handler);
  host.listen(0, '127.0.0.1');
  await once(host, 'listening');
  t.after(() => host.close());
  const res = await fetch(`http://127.0.0.1:${host.address().port}/api/dsh-lifecycle/power/status`);
  assert.equal(res.status, 200);
  const info = await res.json();
  assert.equal(info.installed, true);
  assert.equal(info.checkError, 'Version metadata unavailable');
  assert.ok(info.csrf);
});
