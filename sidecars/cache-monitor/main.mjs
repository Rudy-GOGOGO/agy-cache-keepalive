import { createSettingsStore } from './settings.mjs';
import { createSessionCacheReader } from './session-cache.mjs';
import { createKeepAliveEngine } from './keepalive.mjs';
import { startCdpHost } from './cdp-host.mjs';
import { startWebUi } from './web-ui.mjs';

const version = process.env.AGY_CACHE_TOOL_VERSION || '2.0.0';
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

const closeWebUi = await startWebUi({
  version,
  getPayload: () => ({
    version,
    settings: settingsStore.get(),
    health: cdpHost.health(),
    keepaliveSummary: keepaliveEngine.getSummary()
  }),
  onSetSettings: async patch => {
    const next = settingsStore.set(patch);
    await cdpHost.broadcastSettings(next);
    return next;
  },
  onResetSettings: async () => {
    const next = settingsStore.reset();
    await cdpHost.broadcastSettings(next);
    return next;
  },
  onResetBreaker: async modelKey => {
    keepaliveEngine.resetBreaker(modelKey || '');
    cdpHost.broadcastRefresh();
    return keepaliveEngine.getSummary();
  }
}).catch(() => async () => {});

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
