import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { readDisplayPrefs } from './session-cache.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const BINDING_NAME = '__agyCacheToolHost';
const RECENT_CONV_TTL_MS = 3 * 60 * 60 * 1000; // 3 hours
const MAX_BACKGROUND_CANDIDATES = 12;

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

const HUB_TITLE_RE = /(?:(?:^| - |\(\d+\) )Antigravity(?:\s*(?:\([^)]+\)|\[[^\]]+\]))?|(?:\s|^)(?:\((?:SSH|WSL):\s*[^)]+\)|\[(?:SSH|WSL):\s*[^\]]+\]))$/;
const HUB_PATH_RE = /^\/(?:c|conversation|conversations)\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}(?:\/|$)|^\/(?:powertools|customizations|automations)(?:\/|$)/;
const AUTH_SCREEN_PATH_RE = /^\/(?:onboarding|login|signin|welcome)(?:\/|$)/;

export function isHubTarget(target) {
  if (!target || target.type !== 'page' || !target.webSocketDebuggerUrl) return false;
  let url;
  try { url = new URL(target.url || ''); } catch { return false; }
  if (!['http:', 'https:'].includes(url.protocol)) return false;
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return false;
  if (/^\/swarm\b/i.test(url.pathname)) return false;
  return HUB_TITLE_RE.test(target.title || '') || HUB_PATH_RE.test(url.pathname) || AUTH_SCREEN_PATH_RE.test(url.pathname);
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

export function startCdpHost({ version = '2.3.0', settingsStore, sessionReader, keepaliveEngine, home = homedir(), onStatus } = {}) {
  const uiCode = readFileSync(join(__dirname, 'inject-ui.js'), 'utf8');
  const bundleHash = createHash('sha256').update(`${version}\n${uiCode}`).digest('hex').slice(0, 12);
  const clients = new Map();
  const knownTitles = new Map();
  const recentWarmConvs = new Map();
  let stopped = false;
  let polling = false;
  let scheduling = false;
  let lastPort = null;
  let lastError = '';

  const rememberTitle = (convId, title) => {
    const cid = String(convId || '').trim();
    const t = String(title || '').trim();
    if (!cid || !t) return;
    knownTitles.set(cid, t);
    if (knownTitles.size > 300) {
      knownTitles.delete(knownTitles.keys().next().value);
    }
  };

  const trackActiveConv = (convId, nowMs = Date.now()) => {
    const cid = String(convId || '').trim();
    if (!cid) return;
    recentWarmConvs.set(cid, nowMs);
    if (recentWarmConvs.size > 48) {
      const oldest = [...recentWarmConvs.entries()].sort((a, b) => a[1] - b[1])[0];
      if (oldest) recentWarmConvs.delete(oldest[0]);
    }
  };

  const buildInjectionSource = origin => {
    const globalSettings = settingsStore.get();
    const conversationOverrides = settingsStore.getAllConversationOverrides();
    const prefs = readDisplayPrefs(home);
    return `if (location.origin === ${JSON.stringify(origin)} && window === window.top && (globalThis.__agyCacheTool?.version !== ${JSON.stringify(version)} || globalThis.__agyCacheTool?.bundleHash !== ${JSON.stringify(bundleHash)})) {
  globalThis.__agyCacheToolBoot = {
    version: ${JSON.stringify(version)},
    bundleHash: ${JSON.stringify(bundleHash)},
    settings: ${JSON.stringify(globalSettings)},
    globalSettings: ${JSON.stringify(globalSettings)},
    conversationOverrides: ${JSON.stringify(conversationOverrides)},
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

  async function broadcastSettings(nextGlobalSettings = null) {
    const globalSettings = nextGlobalSettings || settingsStore.get();
    const conversationOverrides = settingsStore.getAllConversationOverrides();
    const prefs = readDisplayPrefs(home);
    const expr = `globalThis.__agyCacheToolSync?.(${JSON.stringify({
      settings: globalSettings,
      globalSettings,
      conversationOverrides,
      prefs,
      settingsChanged: true,
      forceRefresh: true
    })})`;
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

  async function broadcastProbeState(convId, active) {
    const expr = `globalThis.__agyCacheToolProbeState?.(${JSON.stringify({ convId, active })})`;
    await Promise.all(
      [...clients.values()].map(client => client.send('Runtime.evaluate', { expression: expr }, 3000).catch(() => {}))
    );
  }

  async function inspectWindowConversations(client, extraIds = []) {
    const expr = `(() => {
      const m = location.pathname.match(/^\\/(?:c|conversation|conversations)\\/([a-zA-Z0-9_-]+)/);
      const focusedConvId = m ? m[1] : '';
      const titles = {};
      const el = document.querySelector('[aria-label="Message input"],[data-agy-original-aria-label="Message input"]') || document.querySelector('#root')?.firstElementChild;
      const fKey = el && Object.keys(el).find(k => k.startsWith('__reactFiber$'));
      let node = el?.[fKey], store = null;
      while (node) {
        if (node.tag === 10 && typeof node.memoizedProps?.value?.store?.getState === 'function') { store = node.memoizedProps.value.store; break; }
        node = node.return;
      }
      const summaries = store?.getState?.()?.trajectorySummaries?.summaries || {};
      for (const [cid, s] of Object.entries(summaries)) {
        const t = typeof s?.summary === 'string' && s.summary.trim()
          ? s.summary.trim()
          : (typeof s?.title === 'string' && s.title.trim() ? s.title.trim() : '');
        if (t) titles[cid] = t;
      }
      return { focusedConvId, titles };
    })()`;
    const r = await client.send('Runtime.evaluate', { expression: expr, returnByValue: true }, 4000);
    return r?.result?.value || { focusedConvId: '', titles: {} };
  }

  async function readFocusedConvId(client) {
    const r = await client.send('Runtime.evaluate', {
      expression: `(location.pathname.match(/^\\/(?:c|conversation|conversations)\\/([a-zA-Z0-9_-]+)/) || [])[1] || ''`,
      returnByValue: true
    }, 3000);
    return String(r?.result?.value || '').trim();
  }

  async function handleBinding(client, rawPayload) {
    let req;
    try { req = JSON.parse(rawPayload); } catch { return; }
    const { id, method, params = {} } = req || {};
    if (!id || !method) return;
    try {
      if (method === 'state') {
        const cid = String(params.conversationId || '').trim();
        if (cid) {
          client.focusedConvId = cid;
          trackActiveConv(cid);
          if (params.title) rememberTitle(cid, params.title);
        }
        const st = settingsStore.getState(cid);
        const rawSnap = cid ? sessionReader.readConversation(cid) : null;
        const snapshot = rawSnap && keepaliveEngine
          ? keepaliveEngine.augmentSnapshot(rawSnap, st.effective, null, Date.now(), st.overrides)
          : rawSnap;
        await replyToClient(client, id, {
          ok: true,
          snapshot,
          settings: st.global,
          globalSettings: st.global,
          convOverrides: st.overrides,
          effectiveSettings: st.effective,
          conversationOverrides: st.conversationOverrides,
          prefs: readDisplayPrefs(home)
        });
      } else if (method === 'settings.set') {
        const scope = params.scope === 'global'
          ? 'global'
          : (params.scope === 'conversation' || params.conversationId ? 'conversation' : 'global');
        const cid = String(params.conversationId || '').trim();
        let st;
        if (scope === 'conversation') {
          if (!cid) {
            await replyToClient(client, id, { ok: false, error: 'Missing conversationId' });
            return;
          }
          st = settingsStore.setConversation(cid, params.patch || {});
        } else {
          settingsStore.set(params.patch || {});
          st = settingsStore.getState(cid);
        }
        await replyToClient(client, id, {
          ok: true,
          settings: st.global,
          globalSettings: st.global,
          convOverrides: st.overrides,
          effectiveSettings: st.effective,
          conversationOverrides: st.conversationOverrides
        });
        await broadcastSettings(st.global);
      } else if (method === 'settings.reset') {
        const scope = params.scope === 'conversation'
          ? 'conversation'
          : (params.scope === 'all_conversations' ? 'all_conversations' : 'global');
        const cid = String(params.conversationId || '').trim();
        let st;
        if (scope === 'conversation') {
          if (!cid) {
            await replyToClient(client, id, { ok: false, error: 'Missing conversationId' });
            return;
          }
          st = settingsStore.resetConversation(cid);
        } else if (scope === 'all_conversations') {
          settingsStore.resetAllConversations();
          st = settingsStore.getState(cid);
        } else {
          settingsStore.reset();
          st = settingsStore.getState(cid);
        }
        await replyToClient(client, id, {
          ok: true,
          settings: st.global,
          globalSettings: st.global,
          convOverrides: st.overrides,
          effectiveSettings: st.effective,
          conversationOverrides: st.conversationOverrides
        });
        await broadcastSettings(st.global);
      } else if (method === 'keepalive.trigger') {
        const cid = String(params.conversationId || '').trim();
        if (!keepaliveEngine || !cid) {
          await replyToClient(client, id, { ok: false, error: 'Missing conversationId' });
          return;
        }
        const st = settingsStore.getState(cid);
        const result = await keepaliveEngine.executeProbe({
          client,
          convId: cid,
          sessionReader,
          settings: st.effective,
          convOverrides: st.overrides,
          manual: true,
          onBroadcast: broadcastRefresh,
          onProbeState: broadcastProbeState
        });
        const rawSnap = sessionReader.readConversation(cid, { bypassCache: true });
        const snapshot = rawSnap
          ? keepaliveEngine.augmentSnapshot(rawSnap, st.effective, null, Date.now(), st.overrides)
          : null;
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
    clientRef = { id: target.id, origin, endpoint: target.webSocketDebuggerUrl, scriptId: null, focusedConvId: '', ...conn };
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
      const overrideIds = settingsStore.listConversationOverrides().slice(0, 40).map(item => item.conversationId);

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
            client = clients.get(target.id);
          } else {
            const check = await client.send('Runtime.evaluate', {
              expression: `location.origin===${JSON.stringify(origin)} ? (!globalThis.__agyCacheTool || globalThis.__agyCacheTool.bundleHash!==${JSON.stringify(bundleHash)}) : false`,
              returnByValue: true
            });
            if (check?.result?.value === true) {
              await client.send('Runtime.evaluate', { expression: buildInjectionSource(origin) });
            }
          }
          if (client) {
            const info = await inspectWindowConversations(client, overrideIds).catch(() => null);
            if (info) {
              const focused = String(info.focusedConvId || '').trim();
              client.focusedConvId = focused;
              if (focused) trackActiveConv(focused);
              for (const [cid, title] of Object.entries(info.titles || {})) {
                rememberTitle(cid, title);
              }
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

  async function findClientForConversation(convId) {
    let fallback = null;
    for (const client of clients.values()) {
      if (client.focusedConvId === convId) return client;
      if (!fallback) fallback = client;
    }
    return fallback;
  }

  async function triggerManualProbe(convId) {
    const cid = String(convId || '').trim();
    if (!keepaliveEngine || !cid) return { ok: false, error: 'Missing conversationId' };
    const client = await findClientForConversation(cid);
    if (!client) return { ok: false, error: 'No connected Antigravity window' };
    const st = settingsStore.getState(cid);
    return keepaliveEngine.executeProbe({
      client,
      convId: cid,
      sessionReader,
      settings: st.effective,
      convOverrides: st.overrides,
      manual: true,
      onBroadcast: broadcastRefresh,
      onProbeState: broadcastProbeState
    });
  }

  async function sweepOrphanKeepAliveTurns(overrideItems) {
    if (!keepaliveEngine || clients.size === 0) return;
    const sweepIds = new Set();
    for (const client of clients.values()) {
      if (client.focusedConvId) sweepIds.add(client.focusedConvId);
    }
    for (const item of overrideItems) {
      if (item.conversationId) sweepIds.add(item.conversationId);
    }
    for (const cid of recentWarmConvs.keys()) sweepIds.add(cid);
    for (const item of sessionReader.listRecentConversationIds?.(12, 6 * 60 * 60 * 1000) || []) {
      sweepIds.add(item.conversationId);
    }

    for (const cid of sweepIds) {
      const snap = sessionReader.readConversation(cid);
      if (!snap || !(snap.trailingKeepaliveCount > 0)) continue;
      for (const client of clients.values()) {
        const res = await keepaliveEngine.cleanupOrphanProbes({
          client,
          convId: cid,
          sessionReader,
          onBroadcast: broadcastRefresh
        }).catch(() => null);
        if (res?.cleaned || res?.deferred) break;
      }
    }
  }

  async function runKeepAliveTick() {
    if (stopped || scheduling || !keepaliveEngine || clients.size === 0) return;

    const globalSettings = settingsStore.get();
    const overrideItems = settingsStore.listConversationOverrides();
    const hasAnyEnabledOverride = overrideItems.some(item => item.overrides.keepaliveEnabled === true);

    scheduling = true;
    const nowMs = Date.now();
    try {
      // 0. Always sweep any leftover orphan keep-alive turns first (even when keep-alive is disabled or tripped).
      await sweepOrphanKeepAliveTurns(overrideItems);

      // Fast-exit with zero extra CDP evals when keep-alive is disabled globally AND no conversation opted in.
      if (!globalSettings.keepaliveEnabled && !hasAnyEnabledOverride) return;
      // Prune stale recentWarmConvs entries.
      for (const [cid, seenAt] of recentWarmConvs.entries()) {
        if (nowMs - seenAt > RECENT_CONV_TTL_MS) recentWarmConvs.delete(cid);
      }

      const checkedConvs = new Set();

      // 1. Evaluate currently focused conversations across all connected windows using their effective settings.
      for (const client of clients.values()) {
        let convId = '';
        try {
          convId = await readFocusedConvId(client);
          client.focusedConvId = convId;
          if (convId) trackActiveConv(convId, nowMs);
        } catch {
          continue;
        }
        if (!convId || checkedConvs.has(convId)) continue;
        checkedConvs.add(convId);

        const st = settingsStore.getState(convId);
        if (!st.effective.keepaliveEnabled) continue;

        const rawSnap = sessionReader.readConversation(convId);
        if (!rawSnap) continue;
        const preView = keepaliveEngine.getConversationKeepAliveView(rawSnap, st.effective, null, nowMs, st.overrides);
        if (!preView?.shouldProbe) continue;

        const live = await keepaliveEngine.inspectRendererLiveState(client, convId).catch(() => null);
        if (live?.title) rememberTitle(convId, live.title);
        const view = keepaliveEngine.getConversationKeepAliveView(rawSnap, st.effective, live, Date.now(), st.overrides);
        if (view?.shouldProbe) {
          await keepaliveEngine.executeProbe({
            client,
            convId,
            sessionReader,
            settings: st.effective,
            convOverrides: st.overrides,
            manual: false,
            onBroadcast: broadcastRefresh,
            onProbeState: broadcastProbeState
          });
        }
      }

      // 2. Evaluate background conversations whose effective keepaliveEnabled is true
      //    (both explicitly overridden conversations and recently focused conversations inheriting global ON).
      const bgCandidateIds = [];
      const seenBg = new Set(checkedConvs);
      for (const item of overrideItems) {
        if (!seenBg.has(item.conversationId)) {
          seenBg.add(item.conversationId);
          bgCandidateIds.push(item.conversationId);
        }
      }
      const recentSorted = [...recentWarmConvs.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, MAX_BACKGROUND_CANDIDATES);
      for (const [cid] of recentSorted) {
        if (!seenBg.has(cid)) {
          seenBg.add(cid);
          bgCandidateIds.push(cid);
        }
      }

      for (const convId of bgCandidateIds) {
        const st = settingsStore.getState(convId);
        if (!st.effective.keepaliveEnabled) continue;

        const rawSnap = sessionReader.readConversation(convId);
        if (!rawSnap) continue;
        const preView = keepaliveEngine.getConversationKeepAliveView(rawSnap, st.effective, null, Date.now(), st.overrides);
        if (!preView?.shouldProbe) continue;

        for (const client of clients.values()) {
          const live = await keepaliveEngine.inspectRendererLiveState(client, convId).catch(() => null);
          if (live?.title) rememberTitle(convId, live.title);
          if (!live?.hasSummary || live.status !== 1 || !live.canSend || !live.canRevert) continue;
          const view = keepaliveEngine.getConversationKeepAliveView(rawSnap, st.effective, live, Date.now(), st.overrides);
          if (view?.shouldProbe) {
            await keepaliveEngine.executeProbe({
              client,
              convId,
              sessionReader,
              settings: st.effective,
              convOverrides: st.overrides,
              manual: false,
              onBroadcast: broadcastRefresh,
              onProbeState: broadcastProbeState
            });
          }
          break;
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
  const initSweep = setTimeout(() => { void runKeepAliveTick(); }, 3000);
  initSweep.unref?.();
  void poll();

  return {
    broadcastSettings,
    broadcastRefresh,
    triggerManualProbe,
    getFocusedConversations() {
      const seen = new Set();
      const out = [];
      for (const client of clients.values()) {
        const cid = String(client.focusedConvId || '').trim();
        if (!cid || seen.has(cid)) continue;
        seen.add(cid);
        out.push({ conversationId: cid, title: knownTitles.get(cid) || '' });
      }
      return out;
    },
    getConversationTitle(convId) {
      return knownTitles.get(String(convId || '').trim()) || '';
    },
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
