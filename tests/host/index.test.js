import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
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

test('only a saved opt-in and a prepared target can activate an update', { skip: process.platform === 'win32' }, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-'));
  const socket = path.join(dir, 'ctrl');
  const previous = { home: process.env.DSH_HOME, socket: process.env.DSH_LIFECYCLE_SOCKET };
  process.env.DSH_HOME = dir;
  process.env.DSH_LIFECYCLE_SOCKET = socket;
  const activations = [];
  const preferences = [];
  let ready = false;
  const controller = http.createServer(async (req, res) => {
    let body = '';
    for await (const data of req) body += data;
    if (req.url === '/prepare') preferences.push(JSON.parse(body).enabled);
    if (req.url === '/action') activations.push(JSON.parse(body));
    res.end(JSON.stringify({ update: '1.2.0', updateReady: ready, operation: null }));
  });
  controller.listen(socket);
  await once(controller, 'listening');
  const disposers = [];
  let handler;
  const ctx = { effect: install => disposers.push(install()), webServer: { register: route => { handler = route.handler; return () => {}; } } };
  apply(ctx);
  const host = http.createServer((req, res) => handler(req, res));
  host.listen(0, '127.0.0.1');
  await once(host, 'listening');
  t.after(async () => {
    for (const dispose of disposers) dispose?.();
    await Promise.all([host, controller].map(server => new Promise(resolve => server.close(resolve))));
    for (const [key, value] of [['DSH_HOME', previous.home], ['DSH_LIFECYCLE_SOCKET', previous.socket]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${host.address().port}/api/dsh-lifecycle/power`;
  const { csrf } = await (await fetch(base + '/session')).json();
  const post = (route, body, token = csrf) => fetch(base + '/' + route, { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-DSH-Power-Token': token }, body: JSON.stringify(body) });
  const update = { action: 'update', target: '1.2.0' };
  assert.deepEqual(await (await fetch(base + '/preference')).json(), { enabled: false });
  assert.equal((await post('preference', { enabled: true }, 'invalid')).status, 403);
  assert.equal((await post('preference', { enabled: 'true' })).status, 400);
  ready = true;
  assert.equal((await (await fetch(base + '/status')).json()).update, null);
  assert.equal((await post('action', update)).status, 409);
  await post('preference', { enabled: true });
  assert.equal(preferences.at(-1), true);
  ready = false;
  assert.equal((await post('action', update)).status, 409);
  ready = true;
  assert.equal((await post('action', { ...update, target: '1.3.0' })).status, 409);
  assert.equal((await post('action', update)).status, 202);
  assert.deepEqual(activations, [update]);
  for (const dispose of disposers.splice(0)) dispose?.();
  apply(ctx);
  assert.deepEqual(await (await fetch(base + '/preference')).json(), { enabled: true });
  // Another Web instance sharing DSH_HOME saves a newer choice while this one is running.
  await writeFile(path.join(dir, 'lifecycle', 'harness-updates.json'), '{"enabled":false}');
  assert.deepEqual(await (await fetch(base + '/preference')).json(), { enabled: false });
  const nextSession = await (await fetch(base + '/session')).json();
  assert.equal((await post('action', update, nextSession.csrf)).status, 409);
});
