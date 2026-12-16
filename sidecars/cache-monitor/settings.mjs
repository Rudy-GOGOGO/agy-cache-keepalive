import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const PLUGIN_ID = 'agy-powertools-mods-cache-tool';
export const LABEL_MODES = Object.freeze(['countdown', 'both', 'status']);
export const POPOVER_TRIGGERS = Object.freeze(['hover', 'click']);

export const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  keepaliveEnabled: true,
  keepaliveAdaptive: true,
  keepaliveIntervalSec: 240,
  keepaliveMinContextTokens: 32000,
  keepaliveMaxIdleMin: 25,
  ttlSec: 480,
  warnSec: 60,
  labelMode: 'countdown',
  hideWhenCold: true,
  popoverTrigger: 'hover',
  iconOnly: false,
  mutedColor: false
});

export function dataDirPath(home = homedir()) {
  const appData = process.env.ANTIGRAVITY_APP_DATA_DIR || join(home, '.gemini', 'antigravity');
  return join(appData, 'plugin_data', PLUGIN_ID);
}

export function isValidSetting(key, value) {
  if (!Object.hasOwn(DEFAULT_SETTINGS, key)) return false;
  if (key === 'ttlSec') return Number.isInteger(value) && value >= 60 && value <= 7200;
  if (key === 'warnSec') return Number.isInteger(value) && value >= 0 && value <= 1800;
  if (key === 'keepaliveIntervalSec') return Number.isInteger(value) && value >= 90 && value <= 900;
  if (key === 'keepaliveMinContextTokens') return Number.isInteger(value) && value >= 4000 && value <= 500000;
  if (key === 'keepaliveMaxIdleMin') return Number.isInteger(value) && value >= 5 && value <= 180;
  if (key === 'labelMode') return LABEL_MODES.includes(value);
  if (key === 'popoverTrigger') return POPOVER_TRIGGERS.includes(value);
  return typeof value === 'boolean';
}

export function normalizeSettings(raw = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = {};
  for (const [k, fallback] of Object.entries(DEFAULT_SETTINGS)) {
    out[k] = isValidSetting(k, src[k]) ? src[k] : fallback;
  }
  return out;
}

export function atomicWriteJson(filePath, obj) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, filePath);
}

export function createSettingsStore(dir = dataDirPath()) {
  const filePath = join(dir, 'settings.json');
  let current = { ...DEFAULT_SETTINGS };

  const load = () => {
    if (!existsSync(filePath)) {
      current = { ...DEFAULT_SETTINGS };
      return { ...current };
    }
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
      current = normalizeSettings(parsed);
    } catch {
      // Keep last known good settings on transient read errors.
    }
    return { ...current };
  };

  load();

  return {
    get() { return load(); },
    peek() { return { ...current }; },
    set(patch) {
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        throw new Error('Invalid settings payload');
      }
      for (const [k, v] of Object.entries(patch)) {
        if (!isValidSetting(k, v)) throw new Error(`Invalid setting: ${k}`);
      }
      const next = normalizeSettings({ ...load(), ...patch });
      atomicWriteJson(filePath, next);
      current = next;
      return { ...current };
    },
    reset() {
      const next = { ...DEFAULT_SETTINGS };
      atomicWriteJson(filePath, next);
      current = next;
      return { ...current };
    }
  };
}
