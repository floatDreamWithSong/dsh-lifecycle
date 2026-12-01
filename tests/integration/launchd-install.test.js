import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

const exec = promisify(execFile);

test('a failed Harness launch is reported and can be retried with the same label and state', {
  skip: process.platform !== 'darwin' || process.getuid() === 0,
  timeout: 120000,
}, async t => {
  const state = await mkdtemp(path.join(os.tmpdir(), 'dsh-'));
  const label = 'net.deepseek.test-' + randomUUID();
  const domain = 'gui/' + process.getuid();
  t.after(async () => {
    // Both jobs and their supporting files are unique to this test.
    for (const job of [label + '.harness', label]) {
      spawnSync('/bin/launchctl', ['bootout', '--wait', domain + '/' + job]);
      await rm(path.join(os.homedir(), 'Library/LaunchAgents', job + '.plist'), { force: true });
    }
    await rm(state, { recursive: true, force: true });
  });
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  const args = ['scripts/install-launchd.mjs', '--health-host', '::1', '--label', label, '--cwd', os.homedir(), '--source-manifest',
    path.resolve('package.json'), '--state-dir', state, '--port', String(port), '--'];
  await assert.rejects(exec(process.execPath, [...args, '/usr/bin/false']), /Harness did not become ready/);
  assert.equal(existsSync(path.join(state, 'config.json')), false);
  const start = 'require("node:http").createServer((req, res) => { res.writeHead(req.url === "/login" ? 200 : 404); res.end("ready"); }).listen(' + port + ', "::1")';
  const result = await exec(process.execPath, [...args, process.execPath, '-e', start]);
  assert.match(result.stdout, /controller and Harness are ready/);
  const response = await fetch('http://[::1]:' + port + '/login');
  assert.equal(await response.text(), 'ready');
});
