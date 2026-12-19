import { createSettingsStore } from './settings.mjs';
import { createSessionCacheReader, readDisplayPrefs } from './session-cache.mjs';
import { createKeepAliveEngine } from './keepalive.mjs';
import { startCdpHost } from './cdp-host.mjs';
import { startWebUi } from './web-ui.mjs';

const version = process.env.AGY_CACHE_TOOL_VERSION || '2.5.0';
const log = msg => console.log(`[${new Date().toISOString()}] [cache-tool] ${msg}`);
const settingsStore = createSettingsStore();
const sessionReader = createSessionCacheReader();
const keepaliveEngine = createKeepAliveEngine({ onLog: log });

const cdpHost = startCdpHost({
  version,
  settingsStore,
  sessionReader,
  keepaliveEngine,
  onStatus: log
});

function buildConversationsPayload(recentProbes = []) {
  const focusedList = cdpHost.getFocusedConversations();
  const focusedSet = new Set(focusedList.map(item => item.conversationId));
  const overridesList = settingsStore.listConversationOverrides();
  const recentDiskList = sessionReader.listRecentConversationIds(12, 6 * 60 * 60 * 1000);
  const orderedIds = [];
  const seen = new Set();

  for (const item of focusedList) {
    if (!seen.has(item.conversationId)) {
      seen.add(item.conversationId);
      orderedIds.push({ conversationId: item.conversationId, updatedAt: 0 });
    }
  }
  for (const item of overridesList) {
    if (!seen.has(item.conversationId)) {
      seen.add(item.conversationId);
      orderedIds.push({ conversationId: item.conversationId, updatedAt: item.updatedAt || 0 });
    }
  }
  for (const ev of recentProbes) {
    if (ev?.conversationId && !seen.has(ev.conversationId)) {
      seen.add(ev.conversationId);
      orderedIds.push({ conversationId: ev.conversationId, updatedAt: ev.ts || 0 });
    }
  }
  for (const item of recentDiskList) {
    if (!seen.has(item.conversationId)) {
      seen.add(item.conversationId);
      orderedIds.push({ conversationId: item.conversationId, updatedAt: item.mtimeMs || 0 });
    }
  }

  const nowMs = Date.now();
  return orderedIds.map(({ conversationId, updatedAt }) => {
    const st = settingsStore.getState(conversationId);
    const rawSnap = sessionReader.readConversation(conversationId);
    const snapshot = rawSnap
      ? keepaliveEngine.augmentSnapshot(rawSnap, st.effective, null, nowMs, st.overrides)
      : null;
    return {
      conversationId,
      title: cdpHost.getConversationTitle(conversationId) || '',
      focused: focusedSet.has(conversationId),
      overrides: st.overrides,
      effective: st.effective,
      hasOverrides: st.hasOverrides,
      updatedAt: st.updatedAt || updatedAt || 0,
      snapshot: snapshot
        ? {
            usedTokens: snapshot.usedTokens,
            modelName: snapshot.modelName,
            modelKey: snapshot.modelKey,
            lastRequestAtMs: snapshot.lastRequestAtMs,
            effectiveLastWarmAtMs: snapshot.effectiveLastWarmAtMs,
            effectiveTtlSec: snapshot.effectiveTtlSec,
            lastHitPct: snapshot.lastHitPct,
            savedUsd: snapshot.savedUsd,
            keepalive: snapshot.keepalive
          }
        : null
    };
  });
}

const closeWebUi = await startWebUi({
  version,
  getPayload: () => {
    const globalSettings = settingsStore.get();
    const rawSummary = keepaliveEngine.getSummary();
    const keepaliveSummary = {
      ...rawSummary,
      recentProbes: (rawSummary.recentProbes || []).map(ev => ({
        ...ev,
        title: cdpHost.getConversationTitle(ev.conversationId) || ''
      }))
    };
    return {
      version,
      prefs: readDisplayPrefs(),
      settings: globalSettings,
      globalSettings,
      conversationOverrides: settingsStore.getAllConversationOverrides(),
      conversations: buildConversationsPayload(keepaliveSummary.recentProbes),
      health: cdpHost.health(),
      keepaliveSummary
    };
  },
  onSetSettings: async body => {
    const isScoped = body && typeof body === 'object' && ('scope' in body || 'patch' in body || 'conversationId' in body);
    if (isScoped) {
      const scope = body.scope === 'global'
        ? 'global'
        : (body.scope === 'conversation' || body.conversationId ? 'conversation' : 'global');
      const patch = body.patch && typeof body.patch === 'object' ? body.patch : {};
      if (scope === 'conversation') {
        settingsStore.setConversation(body.conversationId, patch);
      } else {
        settingsStore.set(patch);
      }
    } else {
      settingsStore.set(body || {});
    }
    const next = settingsStore.get();
    await cdpHost.broadcastSettings(next);
    return next;
  },
  onResetSettings: async body => {
    const scope = body?.scope || 'global';
    if (scope === 'conversation') {
      if (!body?.conversationId) throw new Error('Missing conversationId');
      settingsStore.resetConversation(body.conversationId);
    } else if (scope === 'all_conversations') {
      settingsStore.resetAllConversations();
    } else {
      settingsStore.reset({ includeConversations: Boolean(body?.includeConversations) });
    }
    const next = settingsStore.get();
    await cdpHost.broadcastSettings(next);
    return next;
  },
  onResetBreaker: async modelKey => {
    keepaliveEngine.resetBreaker(modelKey || '');
    cdpHost.broadcastRefresh();
    return keepaliveEngine.getSummary();
  },
  onTriggerProbe: async conversationId => {
    return cdpHost.triggerManualProbe(conversationId);
  },
  onLog: log
}).catch(err => {
  log(`web-ui failed to start: ${err?.message || err}`);
  return async () => {};
});

let closing = false;
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    if (closing) return;
    closing = true;
    try {
      await cdpHost.stop();
      await closeWebUi();
    } finally {
      process.exit(0);
    }
  });
}
