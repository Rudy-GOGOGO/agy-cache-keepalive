import { createSettingsStore } from './settings.mjs';
import { createSessionCacheReader } from './session-cache.mjs';
import { startCdpHost } from './cdp-host.mjs';
import { startWebUi } from './web-ui.mjs';

const version = process.env.AGY_CACHE_TOOL_VERSION || '1.0.0';
const settingsStore = createSettingsStore();
const sessionReader = createSessionCacheReader();

const cdpHost = startCdpHost({
  version,
  settingsStore,
  sessionReader,
  onStatus: msg => console.log(`[${new Date().toISOString()}] [cache-tool] ${msg}`)
});

const closeWebUi = await startWebUi({
  version,
  getPayload: () => ({
    version,
    settings: settingsStore.get(),
    health: cdpHost.health()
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
