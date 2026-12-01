import { randomUUID } from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { dshHome } from '../../lib/paths.js';
import { readDurableJson, writeDurableJson } from '../../lib/durable-json.js';
import { authorizedAction, trustedTransport } from './security.js';
import { json, readJson } from '../utils/http.js';
import { powerPaths } from '../utils/power-paths.js';
import { readFile } from 'node:fs/promises';
import { windowsControlTarget } from '../utils/windows-control.js';
import { controllerConfig, installWindowsControl } from './windows-setup.js';

export const name = 'dsh-lifecycle-power';
export const inject = ['webServer'];
const BASE = '/api/dsh-lifecycle/power';

/** Forward a fixed operation to the independent controller over its private socket or named pipe. */
export async function controlRequest(method, path, body, configFile) {
  const target = process.platform === 'win32'
    ? windowsControlTarget(JSON.parse(await readFile(configFile || process.env.DSH_LIFECYCLE_CONFIG || powerPaths().config, 'utf8')))
    : { socketPath: process.env.DSH_LIFECYCLE_SOCKET || powerPaths().socket, headers: {} };
  return new Promise((resolve, reject) => {
    const req = http.request({ ...target, path, method,
      headers: { 'Content-Type': 'application/json', ...target.headers }, timeout: 12000 }, async res => {
      try {
        const data = await readJson(res);
        if (res.statusCode >= 400) throw Object.assign(new Error(data.error || `Supervisor HTTP ${res.statusCode}`), { statusCode: res.statusCode });
        resolve(data);
      } catch (error) { reject(error); }
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('Power supervisor timed out')));
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

/** Mount the DSH host routes. No child process is used to relaunch this host. */
export function apply(ctx) {
  const instanceId = randomUUID();
  const csrf = randomUUID();
  const port = ctx.webServer.port - 1;
  const configFile = process.platform === 'win32' ? controllerConfig(port) : undefined;
  const control = (method, path, body) => controlRequest(method, path, body, configFile);
  const preferenceFile = path.join(dshHome(), 'lifecycle', 'harness-updates.json');
  // Each host sharing DSH_HOME must honor changes made by another running profile.
  function updatesEnabled() {
    const saved = readDurableJson(preferenceFile);
    if (saved !== null && typeof saved.enabled !== 'boolean') throw new Error('Invalid Harness update preference');
    return saved?.enabled === true;
  }
  let syncing = Promise.resolve();
  let disposed = false;

  // Serialize changes sent to the controller so a slow enable cannot override a later opt-out.
  function syncPreference() {
    const next = syncing.then(() => {
      if (!disposed) return control('POST', '/prepare', { enabled: updatesEnabled() });
    });
    syncing = next.catch(error => {
      if (!['ENOENT', 'ECONNREFUSED'].includes(error.code) && error.statusCode !== 404) {
        ctx.logger?.warn('Cannot synchronize the Harness update preference: %s', error.message);
      }
    });
    return syncing;
  }

  ctx.effect(() => {
    void syncPreference();
    // Preparation continues on the host even when every browser is closed.
    const timer = setInterval(() => { void syncPreference(); }, 60000);
    timer.unref();
    return () => { disposed = true; clearInterval(timer); };
  });
  const exit = ctx.get?.('appExit');
  const setupAvailable = process.platform === 'win32' && typeof exit === 'function' && Number.isInteger(port) && port > 0;
  let installing = false;
  let handoff = false;
  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix', path: BASE,
    handler: async (req, res) => {
      // This handler is an HTTP boundary: report errors instead of dropping the connection.
      try {
        if (!trustedTransport(req)) return json(res, 403, { error: 'Untrusted transport' });
        const path = new URL(req.url, 'http://localhost').pathname;
        if (path === BASE + '/preference') {
          if (req.method === 'GET') return json(res, 200, { enabled: updatesEnabled() });
          if (req.method === 'POST') {
            if (!authorizedAction(req, csrf)) return json(res, 403, { error: 'Invalid CSRF token' });
            const { enabled } = await readJson(req);
            if (typeof enabled !== 'boolean') return json(res, 400, { error: 'Expected a boolean preference' });
            writeDurableJson(preferenceFile, { enabled });
            // This setting also applies when a controller is installed or restarted later.
            await syncPreference();
            return json(res, 200, { enabled: updatesEnabled() });
          }
        }
        if (path === BASE + '/session' && req.method === 'GET') {
          // Action credentials are local metadata; never wait for a version check.
          return json(res, 200, { instanceId, csrf });
        }
        if (path === BASE + '/health' && req.method === 'GET') {
          const health = await control('GET', '/health');
          return json(res, 200, { ...health, updateEnabled: updatesEnabled(), instanceId });
        }
        const refresh = path === BASE + '/refresh' && req.method === 'POST';
        if (refresh || (path === BASE + '/status' && req.method === 'GET')) {
          if (refresh && !authorizedAction(req, csrf)) return json(res, 403, { error: 'Invalid CSRF token' });
          try {
            const status = refresh ? await control('POST', '/refresh', {}) : await control('GET', '/status');
            const updateEnabled = updatesEnabled();
            const updateReady = updateEnabled && status.updateReady === true;
            const updateReason = updateEnabled && status.updateReady === undefined && status.updateSupported !== false
              ? '请按部署说明升级独立电源控制服务，以启用后台下载'
              : status.updateReason;
            return json(res, 200, { ...status, updateEnabled, updateReady, updateReason, update: updateReady ? status.update : null,
              installed: true, instanceId, csrf });
          } catch (error) {
            // Both initial status and manual refresh must reflect a missing or stopped controller.
            if (!['ENOENT', 'ECONNREFUSED'].includes(error.code)) {
              // A version lookup can fail while the service manager is still available.
              const health = await control('GET', '/health');
              return json(res, 200, { ...health, installed: true, checkError: error.message, instanceId, csrf });
            }
            const guidance = {
              darwin: '未连接到电源控制服务。请检查当前用户的 launchd 服务；首次配置请按部署说明运行 scripts/install-launchd.mjs。',
              linux: '未连接到电源控制服务。请检查 dsh-lifecycle.service；首次配置请按部署说明运行 scripts/install-systemd.mjs。',
              win32: setupAvailable ? '启用后会自动配置当前用户的后台服务，并重新启动一次。正在运行的任务会中断。' : '当前启动器不支持自动托管，请使用 Windows Web CLI 启动。',
            };
            return json(res, 200, { installed: false, setupAvailable, instanceId, csrf,
              setupReason: guidance[process.platform] || '当前平台未连接电源控制服务。' });
          }
        }
        if (path === BASE + '/setup' && req.method === 'POST') {
          if (!authorizedAction(req, csrf)) return json(res, 403, { error: 'Invalid CSRF token' });
          const body = await readJson(req);
          if (body.confirm !== 'enable-and-restart') return json(res, 400, { error: '请确认启用服务并重新启动' });
          if (!setupAvailable) return json(res, 409, { error: '当前启动器不支持自动托管' });
          if (installing) return json(res, 409, { error: '正在启用电源控制，请勿重复操作' });
          installing = true;
          try {
            await installWindowsControl(port, configFile);
            if (process.env.DSH_LIFECYCLE_CONFIG) {
              // A managed host only needs its stopped controller repaired, not another restart.
              return json(res, 200, { installed: true, restartRequired: false });
            }
            const operation = await control('POST', '/action', { action: 'takeover' });
            handoff = true;
            res.once('finish', () => { setTimeout(() => exit(0), 1200); });
            return json(res, 202, { ...operation, restartRequired: true });
          } finally { if (!handoff) installing = false; }
        }
        if (path === BASE + '/action' && req.method === 'POST') {
          if (!authorizedAction(req, csrf)) return json(res, 403, { error: 'Invalid CSRF token' });
          const body = await readJson(req);
          if (!['restart', 'shutdown', 'update'].includes(body.action)) return json(res, 400, { error: 'Unknown power action' });
          if (body.action === 'shutdown' && body.confirm !== 'shutdown') return json(res, 400, { error: 'Shutdown confirmation required' });
          if (body.action === 'update') {
            if (!updatesEnabled()) return json(res, 409, { error: '请先开启自动检查 Harness 新版本' });
            // Older independent controllers advertise a registry version before downloading.
            const current = await control('GET', '/status');
            if (current.operation && !['done', 'failed'].includes(current.operation.phase)) {
              return json(res, 409, { error: '后台已有电源任务进行中', operation: current.operation, instanceId });
            }
            if (!updatesEnabled() || current.updateReady !== true || current.update !== body.target) {
              return json(res, 409, { error: '更新包尚未就绪，请查看电源菜单中的进度' });
            }
          }
          try {
            const operation = await control('POST', '/action', { action: body.action, target: body.target });
            return json(res, 202, operation);
          } catch (error) {
            if (error.statusCode !== 409) throw error;
            const { operation } = await control('GET', '/health');
            if (operation && !['done', 'failed'].includes(operation.phase)) {
              return json(res, 409, { error: '后台已有电源任务进行中', operation, instanceId });
            }
            return json(res, 409, { error: error.message });
          }
        }
        json(res, 404, { error: 'Unknown endpoint' });
      } catch (error) {
        ctx.logger?.warn('Power request failed: %s', error.message);
        json(res, 503, { error: error.message });
      }
    },
  }));
}
