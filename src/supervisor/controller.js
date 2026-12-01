import { readFile, mkdir, rename, chown, rm, readdir, realpath, writeFile, lstat, chmod } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { availableUpdate, publishedVersion } from './version.js';
import { windowsPortsClosed } from './windows.js';
const exec = promisify(execFile);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Reserve wire space for both operation and preparation in the 4 KiB control response. */
function shortError(error) {
  const text = String(error.message).replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (Buffer.byteLength(text) <= 640) return text;
  const bytes = Buffer.from(text);
  return bytes.subarray(0, 300).toString() + ' … ' + bytes.subarray(-300).toString();
}

/** Own lifecycle operations independently of the managed Harness process. */
export class Controller {
  constructor(config, execute = exec, getPublished = publishedVersion) {
    this.config = config;
    this.execute = execute;
    this.getPublished = getPublished;
    this.operation = null;
    this.enabled = false;
    this.preparation = { phase: 'disabled', target: null, error: null };
    this.preparing = Promise.resolve();
    this.job = null;
    this.prepared = null;
    this.checkedAt = 0;
  }

  /** Read the version from the actual managed install, never from client input. */
  async installedVersion() {
    const manifest = await readFile(this.config.sourceManifest || path.join(this.config.installRoot, 'node_modules/@deepseek-ai/dsh/package.json'), 'utf8');
    return JSON.parse(manifest).version;
  }

  /** A local status read never waits for registry access or an npm process. */
  async status(refresh = false) {
    if (refresh && this.enabled) this.prepare(true, true);
    const current = await this.installedVersion();
    const ready = this.enabled && this.preparation.phase === 'ready' && this.prepared?.base === current;
    return { current, channel: this.config.channel, update: ready ? this.prepared.target : null,
      updateReady: Boolean(ready), updateSupported: !this.config.sourceManifest,
      updateReason: this.config.sourceManifest ? (this.config.updateReason || '源码构建：请通过源码工作流更新') : undefined,
      operation: this.operation, preparation: { ...this.preparation },
      platformNotice: this.config.backend === 'windows' ? 'Windows：停止整个托管进程树，运行中的任务会中断' : undefined };
  }

  /** Apply the saved opt-in immediately, serializing staging/cleanup outside the HTTP request. */
  prepare(enabled, force = false) {
    if (typeof enabled !== 'boolean') throw new Error('Expected a boolean preparation preference');
    if (this.config.sourceManifest) return this.preparation;
    const changed = this.enabled !== enabled;
    this.enabled = enabled;
    if (this.operation?.action === 'update' && !['done', 'failed'].includes(this.operation.phase)) {
      // The swap owns its files. An opt-out before stop is also checked in update().
      if (!enabled) this.preparation = { phase: 'disabled', target: null, error: null };
      return this.preparation;
    }
    if (!changed && (this.job || (!enabled && this.checkedAt) || (!force && Date.now() - this.checkedAt < 600000))) return this.preparation;
    this.job?.abort();
    const job = new AbortController();
    this.job = job;
    if (!enabled) this.prepared = null;
    this.preparation = this.prepared ? { phase: 'ready', target: this.prepared.target, error: null }
      : { phase: enabled ? 'checking' : 'disabled', target: null, error: null };
    const progress = this.preparation;
    this.preparing = this.preparing.then(async () => {
      if (job.signal.aborted) return;
      try {
        await this.preparePackage(enabled, progress, job.signal);
      } catch (error) {
        if (!job.signal.aborted) {
          this.prepared = null;
          progress.phase = 'failed'; progress.error = shortError(error);
          console.error('Update preparation failed', error);
        }
      } finally {
        if (this.job === job) { this.job = null; this.checkedAt = Date.now(); }
      }
    });
    return progress;
  }

  /** Maintain a single recoverable cache owned by this configured deployment. */
  async preparePackage(enabled, progress, signal) {
    const root = this.config.installRoot;
    const cache = root + '.dsh-lifecycle-cache';
    const marker = path.join(cache, 'owner');
    const stage = path.join(cache, 'package');
    const receipt = path.join(cache, 'ready.json');
    if (enabled) await mkdir(cache, { recursive: true, mode: 0o700 });
    let info;
    try { info = await lstat(cache); }
    catch (error) { if (error.code === 'ENOENT' && !enabled) return; throw error; }
    if (!info.isDirectory() || (process.getuid && info.uid !== process.getuid())) throw new Error('Unexpected update cache owner');
    let owner;
    try { owner = await readFile(marker, 'utf8'); }
    catch (error) {
      // Recover only an empty, private directory left between mkdir and marker creation.
      if (error.code !== 'ENOENT' || (process.getuid && (info.mode & 0o077)) || (await readdir(cache)).length) throw error;
      await writeFile(marker, root, { flag: 'wx', mode: 0o600 });
      owner = root;
    }
    if (owner !== root) throw new Error('Unexpected update cache owner');
    if (!enabled) { await rm(cache, { recursive: true }); return; }
    // On systemd only the service user populates the package. The controller owns its parent and receipt.
    if (!['launchd', 'windows'].includes(this.config.backend)) await chmod(cache, 0o711);
    const base = await this.installedVersion();
    const channel = this.config.channel;
    let saved;
    try { saved = JSON.parse(await readFile(receipt, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    signal.throwIfAborted();
    const compatible = saved?.base === base && saved.channel === channel && availableUpdate(base, saved.target);
    if (compatible) {
      // Restore from disk after a daemon restart, before waiting on the registry.
      if (this.prepared?.target !== saved.target || this.prepared.base !== base || this.prepared.channel !== channel) {
        progress.phase = 'validating'; progress.target = saved.target;
        this.prepared = null;
        try {
          await this.validateStage(stage, saved.target, signal);
          signal.throwIfAborted();
          this.prepared = { stage, base, channel, target: saved.target, receipt };
        } catch (error) {
          signal.throwIfAborted();
          // An incomplete or edited stage cannot block a clean download on the next check.
          await rm(receipt, { force: true });
          await rm(stage, { recursive: true, force: true });
          throw error;
        }
      }
      progress.phase = 'ready'; progress.target = saved.target;
    } else {
      this.prepared = null;
      progress.phase = 'checking'; progress.target = null;
    }
    let target;
    try { target = availableUpdate(base, await this.getPublished(channel)); }
    catch (error) {
      if (!this.prepared || signal.aborted) throw error;
      // An offline check does not revoke an already validated local release.
      progress.error = shortError(error);
      console.error('Cannot refresh prepared update metadata', error);
      return;
    }
    signal.throwIfAborted();
    if (this.prepared && target === this.prepared.target) return;
    // Revoke the offer synchronously before touching its files.
    this.prepared = null;
    progress.target = target;
    progress.phase = target ? 'downloading' : 'current';
    try {
      await rm(receipt, { force: true });
      await rm(stage, { recursive: true, force: true });
      if (!target) return;
      await this.download(stage, target, signal);
      signal.throwIfAborted();
      progress.phase = 'validating';
      await this.validateStage(stage, target, signal);
      signal.throwIfAborted();
      await writeFile(receipt + '.tmp', JSON.stringify({ base, channel, target }), { mode: 0o600 });
      await rename(receipt + '.tmp', receipt);
      signal.throwIfAborted();
      this.prepared = { stage, base, channel, target, receipt };
      progress.phase = 'ready';
    } catch (error) {
      await rm(receipt, { force: true });
      await rm(stage, { recursive: true, force: true });
      throw error;
    }
  }

  /** Claim an operation before returning HTTP 202; duplicate requests cannot race. */
  async accept(action, target) {
    if (!['restart', 'shutdown', 'update', 'takeover'].includes(action)) throw new Error('Unknown action');
    if (action === 'takeover' && this.config.backend !== 'windows') throw new Error('Takeover requires Windows');
    if (action === 'update' && this.config.sourceManifest) throw new Error('Source builds must be updated through their source workflow');
    if (this.operation && !['done', 'failed'].includes(this.operation.phase)) throw new Error('Another power operation is running');
    if (action === 'update' && (!this.enabled || this.preparation.phase !== 'ready' || !target || target !== this.prepared?.target)) {
      throw new Error('No validated prepared update is available for this target');
    }
    this.operation = { id: randomUUID(), action, phase: 'accepted', startedAt: Date.now(), error: null };
    if (action === 'update') {
      // While a verified stage is offered, a registry refresh may still be pending.
      // Transfer ownership to the operation before that refresh can replace the stage.
      this.job?.abort();
      this.operation.target = target;
      this.preparation = { phase: 'activating', target, error: null };
    }
    return { ...this.operation };
  }

  /** Execute one accepted operation; failures remain visible in status and the journal. */
  async run() {
    const op = this.operation;
    try {
      if (op.action === 'takeover') {
        // Never kill an interactive terminal or adopt its PID: the host requests its own bounded shutdown.
        op.phase = 'waiting-for-exit';
        await this.waitStopped();
        op.phase = 'restarting';
        await this.service('start');
        await this.waitReady();
      } else if (op.action === 'update') await this.update(op);
      else {
        op.phase = op.action === 'shutdown' ? 'stopping' : 'restarting';
        await this.service(op.action === 'shutdown' ? 'stop' : 'restart');
        if (op.action === 'restart') await this.waitReady();
      }
    } catch (error) {
      op.error = shortError(error);
      console.error('Power operation failed', op.id, error);
    } finally {
      if (op.action === 'update') {
        const previous = this.prepared;
        this.prepared = null;
        if (previous) {
          try {
            await rm(previous.receipt, { force: true });
            await rm(previous.stage, { recursive: true, force: true });
          } catch (error) { console.error('Update staging cleanup failed', error); }
        }
        this.checkedAt = Date.now();
        this.preparation = { phase: this.enabled ? (op.error ? 'failed' : 'current') : 'disabled',
          target: null, error: this.enabled ? op.error : null };
      }
      op.phase = op.error ? 'failed' : 'done';
    }
  }

  /** Control the single configured service through its owning OS manager, without a shell. */
  async service(verb) {
    if (!['start', 'stop', 'restart'].includes(verb)) throw new Error('Unknown service operation');
    if (this.config.backend === 'windows') {
      if (verb === 'restart') { await this.service('stop'); return this.service('start'); }
      if (verb === 'stop') {
        // /End is idempotent, including a task that has not opened its ports yet.
        await this.execute(this.config.taskTool, ['/End', '/TN', this.config.service], { timeout: 90000, windowsHide: true });
        await this.waitStopped();
        return;
      }
      return this.execute(this.config.taskTool, ['/Run', '/TN', this.config.service], { timeout: 90000, windowsHide: true });
    }
    if (this.config.backend === 'launchd') {
      const { domain, service, plist } = this.config;
      // Unload gracefully before starting: kickstart -k can terminate before DSH flushes state.
      if (verb === 'restart') { await this.service('stop'); return this.service('start'); }
      const args = verb === 'stop' ? ['bootout', '--wait', domain + '/' + service] : ['bootstrap', domain, plist];
      return this.execute('/bin/launchctl', args, { timeout: 90000 });
    }
    return this.execute('/usr/bin/systemctl', [verb, this.config.service], { timeout: 90000 });
  }

  /** Inspect listener shutdown independently of localized Task Scheduler status strings. */
  windowsStopped() {
    return windowsPortsClosed(this.config.healthUrl);
  }

  /** Do not race a Windows task stop with a replacement process binding the same ports. */
  async waitStopped() {
    for (let i = 0; i < 60; i++) {
      if (await this.windowsStopped()) return;
      await pause(1000);
    }
    throw new Error('Harness did not release its Windows listener ports within 60 seconds');
  }

  /** Wait for an HTTP listener after the OS manager starts the service. */
  async waitReady() {
    for (let i = 0; i < 60; i++) {
      try {
        const res = await fetch(this.config.healthUrl, { redirect: 'manual', signal: AbortSignal.timeout(1500) });
        if ([200, 302, 401].includes(res.status)) return;
      } catch (error) {
        if (!['TypeError', 'TimeoutError', 'AbortError'].includes(error.name)) throw error;
      }
      await pause(1000);
    }
    throw new Error('Harness did not become ready within 60 seconds');
  }

  /** Populate staging using the Harness account and preserve npm's verified local cache. */
  async download(stage, target, signal) {
    const c = this.config;
    const args = ['install', '--prefix', stage, '--registry=https://registry.npmjs.org', '--prefer-offline',
      '--no-audit', '--no-fund', '@deepseek-ai/dsh@' + target];
    const options = { signal, timeout: 3600000, maxBuffer: 8 * 1024 * 1024, windowsHide: true, cwd: stage,
      env: { ...process.env, HOME: c.home } };
    await mkdir(stage, { mode: 0o755 });
    if (c.backend === 'windows') return this.execute(c.node, [c.npmCli, ...args], options);
    if (c.backend === 'launchd') return this.execute(c.npm, args, options);
    const uid = Number((await this.execute('/usr/bin/id', ['-u', c.user])).stdout.trim());
    const gid = Number((await this.execute('/usr/bin/id', ['-g', c.user])).stdout.trim());
    if (!Number.isInteger(uid) || uid <= 0 || !Number.isInteger(gid) || gid < 0) throw new Error('Updates require an unprivileged Harness account');
    await chown(stage, uid, gid);
    options.env.PATH = path.dirname(c.node) + ':/usr/bin:/bin';
    return this.execute('/usr/sbin/runuser', ['-u', c.user, '--', c.npm, ...args], options);
  }

  /** Validate the pinned package and its declared CLI before it can become actionable. */
  async validateStage(stage, target, signal) {
    const c = this.config;
    const pkg = path.join(stage, 'node_modules/@deepseek-ai/dsh');
    const manifest = JSON.parse(await readFile(path.join(pkg, 'package.json'), 'utf8'));
    const bin = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin?.dsh;
    if (manifest.name !== '@deepseek-ai/dsh' || manifest.version !== target || typeof bin !== 'string') throw new Error('Invalid staged Harness manifest');
    const cli = await realpath(path.resolve(pkg, bin));
    const prefix = await realpath(stage) + path.sep;
    if (!cli.startsWith(prefix) || !cli.startsWith(await realpath(pkg) + path.sep)) throw new Error('Staged CLI is outside the Harness package');
    const options = { signal, timeout: 30000, windowsHide: true, cwd: c.home };
    if (!['launchd', 'windows'].includes(c.backend)) {
      // A persisted cache may be reopened under a changed service configuration.
      const uid = Number((await this.execute('/usr/bin/id', ['-u', c.user])).stdout.trim());
      if (!Number.isInteger(uid) || uid <= 0) throw new Error('Updates require an unprivileged Harness account');
    }
    const result = ['launchd', 'windows'].includes(c.backend)
      ? await this.execute(c.node, [cli, '--version'], options)
      : await this.execute('/usr/sbin/runuser', ['-u', c.user, '--', c.node, cli, '--version'], options);
    if (result.stdout.trim() !== target) throw new Error('Staged CLI version does not match the requested release');
  }

  /** Activate only a validated local package. No registry or install process is used here. */
  async update(op) {
    const c = this.config;
    const prepared = this.prepared;
    const backup = c.installRoot + '.backup-' + op.id;
    if (!prepared || !this.enabled || prepared.target !== op.target || await this.installedVersion() !== prepared.base) {
      throw new Error('The prepared update is no longer applicable');
    }
    const { stage } = prepared;
    await this.validateStage(stage, op.target);
    if (!this.enabled) throw new Error('Update preparation was disabled');
    op.phase = 'restarting';
    await this.service('stop');
    let backedUp = false;
    let activated = false;
    try {
      await rename(c.installRoot, backup);
      backedUp = true;
      await rename(stage, c.installRoot);
      activated = true;
      await this.service('start');
      await this.waitReady();
    } catch (error) {
      // Deliberate rollback: an update must not leave a working server unavailable.
      op.phase = 'rolling-back';
      // A failed launchd bootstrap leaves no loaded job to boot out.
      if (c.backend !== 'launchd' || activated) {
        try { await this.service('stop'); }
        catch (stopError) { if (c.backend !== 'launchd' || ![3, 113].includes(stopError.code)) throw stopError; }
      }
      if (activated) await rename(c.installRoot, stage);
      if (backedUp) await rename(backup, c.installRoot);
      await this.service('start');
      await this.waitReady();
      throw new Error('Update failed; previous install restored: ' + error.message);
    }
    // Keep the successful update's previous install for operator recovery.
  }
}
