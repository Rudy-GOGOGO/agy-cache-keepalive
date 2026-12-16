import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { readDisplayPrefs } from './session-cache.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const BINDING_NAME = '__agyCacheToolHost';

function antigravityUserDataDir(home = homedir()) {
  if (process.env.ANTIGRAVITY_USER_DATA_DIR) return process.env.ANTIGRAVITY_USER_DATA_DIR;
  if (process.platform === 'darwin') return join(home, 'Library', 'Application Support', 'Antigravity');
  if (process.platform === 'win32') return join(process.env.APPDATA || join(home, 'AppData', 'Roaming'), 'Antigravity');
  return join(process.env.XDG_CONFIG_HOME || join(home, '.config'), 'Antigravity');
}

function readCdpPort(home = homedir()) {
  const portFile = process.env.ANTIGRAVITY_CDP_PORT_FILE
    || process.env.AGY_BROWSER_ACTIVE_PORT_FILE
    || join(antigravityUserDataDir(home), 'DevToolsActivePort');
  if (!existsSync(portFile)) return null;
  try {
    const firstLine = readFileSync(portFile, 'utf8').split(/\r?\n/)[0]?.trim();
    const port = Number(firstLine);
    return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
  } catch {
    return null;
  }
}

function isHubTarget(target) {
  if (!target || target.type !== 'page' || !target.webSocketDebuggerUrl) return false;
  let url;
  try { url = new URL(target.url || ''); } catch { return false; }
  if (!['http:', 'https:'].includes(url.protocol)) return false;
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return false;
  if (/^\/swarm\b/i.test(url.pathname)) return false;
  return true;
}

function createCdpConnection(wsUrl, onBindingCalled, onClose) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let seq = 0;
    const pending = new Map();
    let settled = false;

    const failAll = err => {
      for (const { reject: rej, timer } of pending.values()) {
        clearTimeout(timer);
        rej(err);
      }
      pending.clear();
    };

    const send = (method, params = {}, timeoutMs = 8000) => new Promise((res, rej) => {
      if (ws.readyState !== WebSocket.OPEN) {
        rej(new Error('CDP socket closed'));
        return;
      }
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        rej(new Error(`CDP timeout: ${method}`));
      }, timeoutMs);
      pending.set(id, { resolve: res, reject: rej, timer });
      try {
        ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        rej(err);
      }
    });

    ws.addEventListener('open', () => {
      settled = true;
      resolve({
        ws,
        send,
        close() {
          try { ws.close(); } catch {}
        }
      });
    });

    ws.addEventListener('message', event => {
      let msg;
      try { msg = JSON.parse(String(event.data || '')); } catch { return; }
      if (msg.id && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) entry.reject(new Error(msg.error.message || 'CDP error'));
        else entry.resolve(msg.result || {});
        return;
      }
      if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === BINDING_NAME) {
        onBindingCalled(msg.params.payload);
      }
    });

    ws.addEventListener('error', err => {
      if (!settled) {
        settled = true;
        reject(new Error(err?.message || 'CDP connection failed'));
      }
    });

    ws.addEventListener('close', () => {
      failAll(new Error('CDP socket closed'));
      onClose?.();
    });
  });
}

export function startCdpHost({ version = '2.0.0', settingsStore, sessionReader, keepaliveEngine, home = homedir(), onStatus } = {}) {
  const uiCode = readFileSync(join(__dirname, 'inject-ui.js'), 'utf8');
  const bundleHash = createHash('sha256').update(`${version}\n${uiCode}`).digest('hex').slice(0, 12);
  const clients = new Map();
  let stopped = false;
  let polling = false;
  let scheduling = false;
  let lastPort = null;
  let lastError = '';

  const buildInjectionSource = origin => {
    const initialSettings = settingsStore.get();
    const prefs = readDisplayPrefs(home);
    return `if (location.origin === ${JSON.stringify(origin)} && window === window.top && (globalThis.__agyCacheTool?.version !== ${JSON.stringify(version)} || globalThis.__agyCacheTool?.bundleHash !== ${JSON.stringify(bundleHash)})) {
  globalThis.__agyCacheToolBoot = {
    version: ${JSON.stringify(version)},
    bundleHash: ${JSON.stringify(bundleHash)},
    settings: ${JSON.stringify(initialSettings)},
    prefs: ${JSON.stringify(prefs)}
  };
  ${uiCode}
}`;
  };

  async function replyToClient(client, reqId, payload) {
    try {
      await client.send('Runtime.evaluate', {
        expression: `globalThis.__agyCacheToolReceive?.(${JSON.stringify(reqId)}, ${JSON.stringify(payload)})`
      });
    } catch {}
  }

  async function broadcastSettings(nextSettings) {
    const prefs = readDisplayPrefs(home);
    const expr = `globalThis.__agyCacheToolSync?.(${JSON.stringify({ settings: nextSettings, prefs, forceRefresh: true })})`;
    for (const client of clients.values()) {
      client.send('Runtime.evaluate', { expression: expr }).catch(() => {});
    }
  }

  function broadcastRefresh() {
    const expr = `globalThis.__agyCacheToolSync?.(${JSON.stringify({ forceRefresh: true })})`;
    for (const client of clients.values()) {
      client.send('Runtime.evaluate', { expression: expr }).catch(() => {});
    }
  }

  async function handleBinding(client, rawPayload) {
    let req;
    try { req = JSON.parse(rawPayload); } catch { return; }
    const { id, method, params = {} } = req || {};
    if (!id || !method) return;
    try {
      if (method === 'state') {
        const settings = settingsStore.get();
        const rawSnap = params.conversationId ? sessionReader.readConversation(params.conversationId) : null;
        const snapshot = rawSnap && keepaliveEngine
          ? keepaliveEngine.augmentSnapshot(rawSnap, settings)
          : rawSnap;
        await replyToClient(client, id, {
          ok: true,
          snapshot,
          settings,
          prefs: readDisplayPrefs(home)
        });
      } else if (method === 'settings.set') {
        const next = settingsStore.set(params.patch || {});
        await replyToClient(client, id, { ok: true, settings: next });
        await broadcastSettings(next);
      } else if (method === 'settings.reset') {
        const next = settingsStore.reset();
        await replyToClient(client, id, { ok: true, settings: next });
        await broadcastSettings(next);
      } else if (method === 'keepalive.trigger') {
        if (!keepaliveEngine || !params.conversationId) {
          await replyToClient(client, id, { ok: false, error: 'Missing conversationId' });
          return;
        }
        const settings = settingsStore.get();
        const result = await keepaliveEngine.executeProbe({
          client,
          convId: params.conversationId,
          sessionReader,
          settings,
          manual: true,
          onBroadcast: broadcastRefresh
        });
        const rawSnap = sessionReader.readConversation(params.conversationId, { bypassCache: true });
        const snapshot = rawSnap ? keepaliveEngine.augmentSnapshot(rawSnap, settings) : null;
        await replyToClient(client, id, { ...result, snapshot });
      } else if (method === 'keepalive.resetBreaker') {
        keepaliveEngine?.resetBreaker(params.modelKey || '');
        await replyToClient(client, id, { ok: true });
        broadcastRefresh();
      } else {
        await replyToClient(client, id, { ok: false, error: 'Unknown method' });
      }
    } catch (err) {
      await replyToClient(client, id, { ok: false, error: err?.message || 'Request failed' });
    }
  }

  async function attach(target) {
    const origin = new URL(target.url).origin;
    let clientRef = null;
    const conn = await createCdpConnection(
      target.webSocketDebuggerUrl,
      payload => { if (clientRef) void handleBinding(clientRef, payload); },
      () => { if (clients.get(target.id) === clientRef) clients.delete(target.id); }
    );
    clientRef = { id: target.id, origin, endpoint: target.webSocketDebuggerUrl, scriptId: null, ...conn };
    clients.set(target.id, clientRef);

    await clientRef.send('Runtime.enable');
    await clientRef.send('Runtime.addBinding', { name: BINDING_NAME });
    await clientRef.send('Page.enable');
    const source = buildInjectionSource(origin);
    const added = await clientRef.send('Page.addScriptToEvaluateOnNewDocument', { source });
    clientRef.scriptId = added?.identifier || null;
    const evalRes = await clientRef.send('Runtime.evaluate', { expression: source });
    if (evalRes?.exceptionDetails) {
      throw new Error(evalRes.exceptionDetails.text || 'Inject error');
    }
    onStatus?.(`attached ${origin}`);
  }

  async function poll() {
    if (stopped || polling) return;
    polling = true;
    try {
      const port = readCdpPort(home);
      lastPort = port;
      if (!port) {
        lastError = 'DevToolsActivePort not found';
        return;
      }
      const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(4000) });
      if (!res.ok) throw new Error(`CDP HTTP ${res.status}`);
      const targets = await res.json();
      if (!Array.isArray(targets)) return;
      lastError = '';

      const hubs = targets.filter(isHubTarget);
      const activeIds = new Set(hubs.map(t => t.id));

      for (const target of hubs) {
        let client = clients.get(target.id);
        const origin = new URL(target.url).origin;
        try {
          if (client && (client.origin !== origin || client.endpoint !== target.webSocketDebuggerUrl)) {
            client.close();
            clients.delete(target.id);
            client = null;
          }
          if (!client) {
            await attach(target);
          } else {
            const check = await client.send('Runtime.evaluate', {
              expression: `location.origin===${JSON.stringify(origin)} ? (!globalThis.__agyCacheTool || globalThis.__agyCacheTool.bundleHash!==${JSON.stringify(bundleHash)}) : false`,
              returnByValue: true
            });
            if (check?.result?.value === true) {
              await client.send('Runtime.evaluate', { expression: buildInjectionSource(origin) });
            }
          }
        } catch (err) {
          lastError = err?.message || String(err);
          clients.get(target.id)?.close();
          clients.delete(target.id);
        }
      }

      for (const [id, client] of clients) {
        if (!activeIds.has(id)) {
          client.close();
          clients.delete(id);
        }
      }
    } catch (err) {
      lastError = err?.message || String(err);
    } finally {
      polling = false;
    }
  }

  async function runKeepAliveTick() {
    if (stopped || scheduling || !keepaliveEngine || clients.size === 0) return;
    const settings = settingsStore.get();
    if (!settings.enabled || !settings.keepaliveEnabled) return;

    scheduling = true;
    try {
      const checkedConvs = new Set();
      for (const client of clients.values()) {
        let convId = '';
        try {
          const r = await client.send('Runtime.evaluate', {
            expression: `(location.pathname.match(/^\\/(?:c|conversation|conversations)\\/([a-zA-Z0-9_-]+)/) || [])[1] || ''`,
            returnByValue: true
          }, 4000);
          convId = String(r?.result?.value || '').trim();
        } catch {
          continue;
        }
        if (!convId || checkedConvs.has(convId)) continue;
        checkedConvs.add(convId);

        const rawSnap = sessionReader.readConversation(convId);
        if (!rawSnap) continue;
        const live = await keepaliveEngine.inspectRendererLiveState(client, convId).catch(() => null);
        const view = keepaliveEngine.getConversationKeepAliveView(rawSnap, settings, live);
        if (view?.shouldProbe) {
          await keepaliveEngine.executeProbe({
            client,
            convId,
            sessionReader,
            settings,
            manual: false,
            onBroadcast: broadcastRefresh
          });
        }
      }
    } catch (err) {
      onStatus?.(`keepalive tick error: ${err?.message || err}`);
    } finally {
      scheduling = false;
    }
  }

  const timer = setInterval(() => { void poll(); }, 5000);
  timer.unref?.();
  const keepaliveTimer = setInterval(() => { void runKeepAliveTick(); }, 15000);
  keepaliveTimer.unref?.();
  void poll();

  return {
    broadcastSettings,
    broadcastRefresh,
    health() {
      return {
        connectedWindows: clients.size,
        cdpPort: lastPort,
        bundleHash,
        error: lastError || null
      };
    },
    async stop() {
      stopped = true;
      clearInterval(timer);
      clearInterval(keepaliveTimer);
      for (const client of clients.values()) {
        try {
          if (client.scriptId) {
            await client.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: client.scriptId }, 1500);
          }
          await client.send('Runtime.evaluate', { expression: 'globalThis.__agyCacheTool?.dispose?.()' }, 1500);
        } catch {}
        client.close();
      }
      clients.clear();
    }
  };
}
