import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Controller } from '../../src/supervisor/controller.js';

async function fixture(t, execute = async () => ({ stdout: '' }), getPublished = async () => '0.2.1-rc.5') {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dpm-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const installRoot = path.join(root, 'install');
  await mkdir(path.join(installRoot, 'node_modules/@deepseek-ai/dsh'), { recursive: true });
  await writeFile(path.join(installRoot, 'node_modules/@deepseek-ai/dsh/package.json'), '{"version":"0.2.1-rc.5"}');
  return new Controller({ installRoot, service: 'example.service', channel: 'latest' }, execute, getPublished);
}

test('a null target cannot turn no-update into an update operation', async t => {
  const c = await fixture(t);
  await assert.rejects(c.accept('update', null), /update/i);
});
test('status and refresh never contact the registry or offer an unprepared update', async t => {
  let calls = 0;
  const c = await fixture(t, undefined, async () => { calls++; return '0.2.1'; });
  assert.equal((await c.status()).update, null);
  assert.equal((await c.status(true)).updateReady, false);
  assert.equal(calls, 0);
  await assert.rejects(c.accept('update', '0.2.1'), /prepared update/i);
});

test('manual refresh retries an opted-in check without waiting for the cache timeout', async t => {
  let calls = 0;
  const c = await fixture(t, undefined, async () => { calls++; return '0.2.1-rc.5'; });
  c.prepare(true);
  await c.preparing;
  await c.status(true);
  await c.preparing;
  assert.equal(calls, 2);
});

test('turning off preparation while the registry is pending prevents downloads', async t => {
  let release, calls = 0;
  const c = await fixture(t, () => assert.fail('download after opt-out'), () => {
    calls++;
    return new Promise(resolve => { release = resolve; });
  });
  c.prepare(true);
  c.prepare(true);
  while (!release) await new Promise(resolve => setImmediate(resolve));
  assert.equal((await c.status()).updateReady, false);
  c.prepare(false);
  release('0.2.1');
  await c.preparing;
  assert.equal(calls, 1);
  assert.equal((await c.status()).preparation.phase, 'disabled');
});
test('restart delegates to the service manager and waits for HTTP readiness', async t => {
  const calls = [];
  const c = await fixture(t, async (...args) => { calls.push(args); return { stdout: '' }; });
  c.waitReady = async () => calls.push('ready');
  await c.accept('restart'); await c.run();
  assert.deepEqual(calls[0].slice(0, 2), ['/usr/bin/systemctl', ['restart', 'example.service']]);
  assert.equal(calls[1], 'ready'); assert.equal(c.operation.phase, 'done');
});

test('macOS restart unloads gracefully and bootstraps only its configured LaunchAgent', async t => {
  const calls = [];
  const c = await fixture(t, async (command, args) => { calls.push([command, args]); return { stdout: '' }; });
  Object.assign(c.config, { backend: 'launchd', domain: 'gui/501', service: 'net.example.harness', plist: '/Users/example/Library/LaunchAgents/net.example.harness.plist' });
  c.waitReady = async () => calls.push('ready');
  await c.accept('restart'); await c.run();
  assert.deepEqual(calls, [
    ['/bin/launchctl', ['bootout', '--wait', 'gui/501/net.example.harness']],
    ['/bin/launchctl', ['bootstrap', 'gui/501', c.config.plist]], 'ready',
  ]);
  assert.equal(c.operation.phase, 'done');
});

test('macOS source builds retain power controls without querying or replacing the checkout', async t => {
  const calls = [];
  const c = await fixture(t, async (command, args) => { calls.push([command, args]); return { stdout: '' }; }, async () => { throw Error('Registry must not run for source builds'); });
  Object.assign(c.config, { backend: 'launchd', domain: 'gui/501', service: 'net.example.harness', sourceManifest: path.join(c.config.installRoot, 'node_modules/@deepseek-ai/dsh/package.json') });
  assert.equal((await c.status()).updateSupported, false);
  await assert.rejects(c.accept('update', '0.2.1'), /source workflow/);
  await c.accept('shutdown'); await c.run();
  assert.deepEqual(calls, [['/bin/launchctl', ['bootout', '--wait', 'gui/501/net.example.harness']]]);
  assert.equal(c.operation.phase, 'done');
});

test('Windows restarts only its fixed scheduled task and waits for stop and start readiness', async t => {
  const calls = [];
  const c = await fixture(t, async (command, args) => { calls.push([command, args]); return { stdout: '' }; });
  Object.assign(c.config, { backend: 'windows', service: 'DSH-Lifecycle-Example.Harness', taskTool: 'C:\\Windows\\System32\\schtasks.exe' });
  c.windowsStopped = async () => false;
  c.waitStopped = async () => calls.push('stopped');
  c.waitReady = async () => calls.push('ready');
  await c.accept('restart');await c.run();
  assert.deepEqual(calls, [
    [c.config.taskTool, ['/End', '/TN', c.config.service]], 'stopped',
    [c.config.taskTool, ['/Run', '/TN', c.config.service]], 'ready',
  ]);
  assert.equal(c.operation.phase, 'done');
  const info = await c.status();assert.match(info.platformNotice, /进程树/);
});

test('Windows does not start a replacement if stopping the managed task fails', async t => {
  const calls = [];
  const c = await fixture(t, async (command, args) => { calls.push(args); throw new Error('Task stop denied'); });
  Object.assign(c.config, { backend: 'windows', service: 'DSH-Lifecycle-Example.Harness', taskTool: 'C:\\Windows\\System32\\schtasks.exe' });
  c.windowsStopped = async () => false;
  await c.accept('restart');await c.run();
  assert.equal(c.operation.phase, 'failed');
  assert.equal(calls.length, 1);assert.equal(calls[0][0], '/End');
});

test('Windows stops a still-starting task even before its listener ports open', async t => {
  const calls = [];
  const c = await fixture(t, async (command, args) => { calls.push(args);return { stdout: '' }; });
  Object.assign(c.config, { backend: 'windows', service: 'DSH-Lifecycle-Example.Harness', taskTool: 'schtasks.exe' });
  c.windowsStopped = async () => true;
  await c.service('stop');
  assert.deepEqual(calls, [['/End', '/TN', c.config.service]]);
});

test('Windows takeover waits for the interactive host to exit without terminating its process tree', async t => {
  const calls = [];
  const c = await fixture(t, async (command, args) => { calls.push(args);return { stdout: '' }; });
  Object.assign(c.config, { backend: 'windows', service: 'DSH-Lifecycle-Example.Harness', taskTool: 'schtasks.exe' });
  c.waitStopped = async () => calls.push('interactive host exited');
  c.waitReady = async () => calls.push('ready');
  await c.accept('takeover');await c.run();
  assert.deepEqual(calls, ['interactive host exited', ['/Run', '/TN', c.config.service], 'ready']);
  assert.equal(c.operation.phase, 'done');
});

test('takeover is refused for a non-Windows service', async t => {
  const c = await fixture(t);
  await assert.rejects(c.accept('takeover'), /Windows/);
});

test('a failed interactive shutdown never starts a competing Windows Harness', async t => {
  const calls = [];
  const c = await fixture(t, async (...args) => calls.push(args));
  c.config.backend = 'windows';
  c.waitStopped = async () => { throw new Error('Interactive host is still running'); };
  await c.accept('takeover');await c.run();
  assert.equal(c.operation.phase, 'failed');
  assert.match(c.operation.error, /still running/);
  assert.deepEqual(calls, []);
});

test('Windows npm updates use node plus npm-cli.js and restore the old tree on startup failure', async t => {
  const calls = [];
  let starts = 0;
  const c = await fixture(t, async (command, args) => {
    calls.push([command, args]);
    if (args.includes('install')) {
      const stage = args[args.indexOf('--prefix') + 1];
      await mkdir(path.join(stage, 'node_modules/@deepseek-ai/dsh'), { recursive: true });
      await writeFile(path.join(stage, 'node_modules/@deepseek-ai/dsh/cli.mjs'), '');
      await writeFile(path.join(stage, 'node_modules/@deepseek-ai/dsh/package.json'), '{"name":"@deepseek-ai/dsh","version":"0.2.1","bin":{"dsh":"cli.mjs"}}');
    }
    if (args[0] === '/Run' && ++starts === 1) throw new Error('new task failed');
    return { stdout: '0.2.1' };
  }, async () => '0.2.1');
  Object.assign(c.config, { backend: 'windows', node: 'C:\\node.exe', npmCli: 'C:\\npm\\npm-cli.js', taskTool: 'C:\\Windows\\System32\\schtasks.exe', service: 'DSH-Lifecycle-Example.Harness', home: os.tmpdir() });
  c.windowsStopped = async () => false;c.waitStopped = async () => {};c.waitReady = async () => {};
  c.prepare(true); await c.preparing;
  assert.equal((await c.status()).update, '0.2.1');
  await c.accept('update', '0.2.1');await c.run();
  assert.equal(c.operation.phase, 'failed');assert.match(c.operation.error, /previous install restored/);
  assert.equal(await c.installedVersion(), '0.2.1-rc.5');
  assert.equal(calls[0][0], c.config.node);assert.equal(calls[0][1][0], c.config.npmCli);
  assert.equal(starts, 2);assert.equal(calls.some(([cmd]) => /\.cmd$|runuser|systemctl/.test(cmd)), false);
});
test('shutdown stops only Harness, and never shuts down the OS or launches a helper', async t => {
  const calls = [];
  const c = await fixture(t, async (...args) => { calls.push(args); return { stdout: '' }; });
  await c.accept('shutdown'); await c.run();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slice(0, 2), ['/usr/bin/systemctl', ['stop', 'example.service']]);
});

test('failed update readiness restores the prior install and starts it again', { skip: process.platform === 'win32' && 'systemd ownership requires Unix; Windows rollback is tested separately' }, async t => {
  const calls = [];
  let c;
  c = await fixture(t, async (command, args) => {
    calls.push([command, args]);
    if (command.endsWith('/id')) return { stdout: String(args[0] === '-u' ? (process.getuid() || 65534) : process.getgid()) };
    if (args.includes('install')) {
      const stage = args[args.indexOf('--prefix') + 1];
      await mkdir(path.join(stage, 'node_modules/@deepseek-ai/dsh'), { recursive: true });
      await writeFile(path.join(stage, 'node_modules/@deepseek-ai/dsh/cli.mjs'), '');
      await writeFile(path.join(stage, 'node_modules/@deepseek-ai/dsh/package.json'), '{"name":"@deepseek-ai/dsh","version":"0.2.1","bin":{"dsh":"cli.mjs"}}');
    }
    return { stdout: '0.2.1' };
  }, async () => '0.2.1');
  Object.assign(c.config, { user: 'example', home: os.tmpdir(), node: '/node', npm: '/npm' });
  let checks = 0;
  c.waitReady = async () => { if (++checks === 1) throw new Error('incompatible plugin'); };
  c.prepare(true); await c.preparing;
  assert.equal((await c.status()).update, '0.2.1');
  await c.accept('update', '0.2.1'); await c.run();
  assert.equal(c.operation.phase, 'failed');assert.match(c.operation.error, /previous install restored/);
  assert.equal(await c.installedVersion(), '0.2.1-rc.5');
  assert.deepEqual(calls.filter(([cmd]) => cmd.endsWith('/systemctl')).map(([, args]) => args[0]), ['stop', 'start', 'stop', 'start']);
  assert.equal(checks, 2);
});

test('macOS npm updates stage as the desktop user and switch only the configured install', async t => {
  const calls = [];
  const c = await fixture(t, async (command, args) => {
    calls.push([command, args]);
    if (args.includes('install')) {
      const stage = args[args.indexOf('--prefix') + 1];
      await mkdir(path.join(stage, 'node_modules/@deepseek-ai/dsh'), { recursive: true });
      await writeFile(path.join(stage, 'node_modules/@deepseek-ai/dsh/cli.mjs'), '');
      await writeFile(path.join(stage, 'node_modules/@deepseek-ai/dsh/package.json'), '{"name":"@deepseek-ai/dsh","version":"0.2.1","bin":{"dsh":"cli.mjs"}}');
    }
    return { stdout: '0.2.1' };
  }, async () => '0.2.1');
  Object.assign(c.config, { backend: 'launchd', domain: 'gui/501', service: 'net.example.harness', plist: '/Users/example/service.plist', node: '/node', npm: '/npm', home: os.tmpdir() });
  c.waitReady = async () => {};
  c.prepare(true); await c.preparing;
  assert.equal((await c.status()).update, '0.2.1');
  await c.accept('update', '0.2.1');await c.run();
  assert.equal(c.operation.phase, 'done');
  assert.equal(await c.installedVersion(), '0.2.1');
  assert.equal(calls[0][0], '/npm');
  assert.deepEqual(calls[1][1].slice(-1), ['--version']);
  assert.deepEqual(calls.filter(([cmd]) => cmd === '/bin/launchctl').map(([, args]) => args[0]), ['bootout', 'bootstrap']);
  assert.equal(calls.some(([cmd]) => cmd.includes('runuser') || cmd.includes('systemctl')), false);
});

test('macOS restores the old npm installation when the replacement job cannot bootstrap', async t => {
  let starts = 0, stops = 0;
  const c = await fixture(t, async (command, args) => {
    if (args.includes('install')) {
      const stage = args[args.indexOf('--prefix') + 1];
      await mkdir(path.join(stage, 'node_modules/@deepseek-ai/dsh'), { recursive: true });
      await writeFile(path.join(stage, 'node_modules/@deepseek-ai/dsh/cli.mjs'), '');
      await writeFile(path.join(stage, 'node_modules/@deepseek-ai/dsh/package.json'), '{"name":"@deepseek-ai/dsh","version":"0.2.1","bin":{"dsh":"cli.mjs"}}');
    }
    if (command === '/bin/launchctl' && args[0] === 'bootstrap' && ++starts === 1) throw new Error('new launch target rejected');
    if (command === '/bin/launchctl' && args[0] === 'bootout' && ++stops === 2) throw Object.assign(new Error('job not loaded'), { code: 113 });
    return { stdout: '0.2.1' };
  }, async () => '0.2.1');
  Object.assign(c.config, { backend: 'launchd', domain: 'gui/501', service: 'net.example.harness', plist: '/Users/example/service.plist', node: '/node', npm: '/npm', home: os.tmpdir() });
  c.waitReady = async () => {};
  c.prepare(true); await c.preparing;
  assert.equal((await c.status()).update, '0.2.1');
  await c.accept('update', '0.2.1');await c.run();
  assert.equal(c.operation.phase, 'failed');
  assert.match(c.operation.error, /previous install restored/);
  assert.equal(await c.installedVersion(), '0.2.1-rc.5');
  assert.equal(starts, 2);
});

test('a validated cached release survives a controller restart and activates without npm or registry access', async t => {
  const installed = '0.2.1';
  const c = await fixture(t, undefined, async () => installed);
  Object.assign(c.config, { backend: 'launchd', home: os.tmpdir(), node: process.execPath, npm: '/npm' });
  const cliCalls = [];
  c.execute = async (_cmd, args) => {
    if (args.includes('install')) {
      assert.ok(args.includes('--prefer-offline'));
      const pkg = path.join(args[args.indexOf('--prefix') + 1], 'node_modules/@deepseek-ai/dsh');
      await mkdir(pkg, { recursive: true });
      await writeFile(path.join(pkg, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: installed, bin: { dsh: './entry.mjs' } }));
      await writeFile(path.join(pkg, 'entry.mjs'), '');
    } else { cliCalls.push(args[0]); }
    return { stdout: installed };
  };
  c.prepare(true); await c.preparing;
  assert.equal((await c.status()).updateReady, true);
  assert.ok(cliCalls[0].endsWith('entry.mjs'));
  const offline = async () => { throw new Error('offline'); };
  c.getPublished = offline;
  assert.equal((await c.status(true)).update, installed);
  await c.preparing;
  assert.equal((await c.status()).update, installed);
  const wrongChannel = new Controller({ ...c.config, channel: 'next' }, () => assert.fail('cross-channel CLI'), offline);
  wrongChannel.prepare(true); await wrongChannel.preparing;
  assert.equal((await wrongChannel.status()).update, null);
  const receipt = path.join(c.config.installRoot + '.dsh-lifecycle-cache', 'ready.json');
  const original = JSON.parse(await readFile(receipt));
  for (const stale of [{ ...original, base: '0.1.0' }, { ...original, target: '0.1.0' }]) {
    await writeFile(receipt, JSON.stringify(stale));
    const receiver = new Controller(c.config, () => assert.fail('stale CLI validation'), offline);
    receiver.prepare(true); await receiver.preparing;
    assert.equal((await receiver.status()).update, null);
    await assert.rejects(receiver.accept('update', stale.target), /prepared update/);
  }
  await writeFile(receipt, JSON.stringify(original));
  const restarted = new Controller(c.config, async (_, args) => {
    assert.equal(args.at(-1), '--version');
    return { stdout: installed };
  }, offline);
  restarted.prepare(true); await restarted.preparing;
  assert.equal((await restarted.status()).update, installed);
  let release, checking;
  const waiting = new Promise(resolve => { checking = resolve; });
  restarted.getPublished = () => { checking(); return new Promise(resolve => { release = resolve; }); };
  await restarted.status(true);
  await waiting;
  restarted.service = async () => {};
  restarted.waitReady = async () => {};
  await restarted.accept('update', installed);
  await assert.rejects(restarted.accept('restart'), /Another power/);
  release('0.2.2');
  await restarted.preparing;
  await restarted.run();
  assert.equal(restarted.operation.phase, 'done');
  assert.equal(await restarted.installedVersion(), installed);
  assert.equal((await restarted.status()).update, null);
});

test('an invalid staged CLI stays hidden and a cancelled pending activation never stops the service', async t => {
  const c = await fixture(t, undefined, async () => '0.2.1');
  Object.assign(c.config, { backend: 'launchd', home: os.tmpdir(), node: process.execPath, npm: '/npm' });
  let correctVersion = false;
  c.execute = async (_, args) => {
    if (args.includes('install')) {
      const pkg = path.join(args[args.indexOf('--prefix') + 1], 'node_modules/@deepseek-ai/dsh');
      await mkdir(pkg, { recursive: true });
      await writeFile(path.join(pkg, 'package.json'), '{"name":"@deepseek-ai/dsh","version":"0.2.1","bin":"cli.js"}');
      await writeFile(path.join(pkg, 'cli.js'), '');
    }
    return { stdout: correctVersion ? '0.2.1' : '0.2.0' };
  };
  c.prepare(true); await c.preparing;
  assert.equal(c.preparation.phase, 'failed');
  assert.equal((await c.status()).update, null);
  await assert.rejects(c.accept('update', '0.2.1'), /prepared update/);
  await assert.rejects(readFile(path.join(c.config.installRoot + '.dsh-lifecycle-cache', 'package/node_modules/@deepseek-ai/dsh/package.json')), { code: 'ENOENT' });
  c.prepare(false); await c.preparing;
  correctVersion = true;
  c.prepare(true); await c.preparing;
  await c.accept('update', '0.2.1');
  c.prepare(false);
  let stopped = false;
  c.service = async () => { stopped = true; };
  await c.run();
  assert.equal(c.operation.phase, 'failed');
  assert.equal(stopped, false);
  assert.equal((await c.status()).preparation.phase, 'disabled');
});

test('long npm errors keep status and health readable over the bounded JSON socket', async t => {
  const error = new Error('检查失败' + '\\'.repeat(6400) + '网络超时');
  const c = await fixture(t, undefined, async () => { throw error; });
  c.prepare(true); await c.preparing;
  assert.equal(c.preparation.phase, 'failed');
  assert.match(c.preparation.error, /网络超时/);
  c.service = async () => { throw error; };
  await c.accept('restart'); await c.run();
  assert.ok(Buffer.byteLength(JSON.stringify(await c.status())) < 4096);
  assert.ok(Buffer.byteLength(JSON.stringify({ operation: c.operation, preparation: c.preparation })) < 4096);
});

test('cache initialization can recover its interrupted empty directory but leaves foreign data alone', async t => {
  const c = await fixture(t);
  const cache = c.config.installRoot + '.dsh-lifecycle-cache';
  await mkdir(cache, { mode: 0o700 });
  c.prepare(true); await c.preparing;
  assert.equal(c.preparation.phase, 'current');
  c.prepare(false); await c.preparing;
  await mkdir(cache, { mode: 0o700 });
  await writeFile(path.join(cache, 'user-file'), 'keep');
  c.prepare(true); await c.preparing;
  assert.equal(c.preparation.phase, 'failed');
  assert.equal(await readFile(path.join(cache, 'user-file'), 'utf8'), 'keep');
});
