import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const PLUGIN_ID = 'agy-cache-keepalive';
export const LABEL_MODES = Object.freeze(['countdown', 'both', 'status']);
export const POPOVER_TRIGGERS = Object.freeze(['hover', 'click']);
export const VALID_CONVERSATION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;

const MAX_CONVERSATION_OVERRIDES = 200;

export const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  keepaliveEnabled: true,
  keepaliveAdaptive: true,
  keepaliveIntervalSec: 360,
  keepaliveMinContextTokens: 32000,
  keepaliveMaxIdleMin: 25,
  ttlSec: 540,
  warnSec: 60,
  labelMode: 'countdown',
  hideWhenCold: true,
  popoverTrigger: 'hover',
  iconOnly: false,
  mutedColor: false
});

// Policy settings that can be overridden per conversation (inheriting from global defaults when unset).
export const CONVERSATION_SETTING_KEYS = Object.freeze([
  'keepaliveEnabled',
  'keepaliveAdaptive',
  'keepaliveIntervalSec',
  'keepaliveMinContextTokens',
  'keepaliveMaxIdleMin',
  'ttlSec',
  'warnSec'
]);

// Global-only UI chrome preferences (kept app-wide so switching chats never surprises the user).
export const GLOBAL_ONLY_SETTING_KEYS = Object.freeze([
  'enabled',
  'labelMode',
  'hideWhenCold',
  'popoverTrigger',
  'iconOnly',
  'mutedColor'
]);

const CONVERSATION_KEY_SET = new Set(CONVERSATION_SETTING_KEYS);

export const SETTING_KEYS = Object.freeze(Object.keys(DEFAULT_SETTINGS));

export function dataDirPath(home = homedir()) {
  const appData = process.env.ANTIGRAVITY_APP_DATA_DIR || join(home, '.gemini', 'antigravity');
  return join(appData, 'plugin_data', PLUGIN_ID);
}

export function isValidConversationId(convId) {
  return typeof convId === 'string' && VALID_CONVERSATION_ID_RE.test(convId.trim());
}

export function isConversationSettingKey(key) {
  return CONVERSATION_KEY_SET.has(key);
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

export function normalizeConversationOverride(raw = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const overrides = {};
  for (const k of CONVERSATION_SETTING_KEYS) {
    if (Object.hasOwn(raw, k) && isValidSetting(k, raw[k])) {
      overrides[k] = raw[k];
    }
  }
  if (Object.keys(overrides).length === 0) return null;
  const updatedAt = Number.isFinite(raw.updatedAt) && raw.updatedAt > 0 ? Math.round(raw.updatedAt) : 0;
  return { overrides, updatedAt };
}

function normalizeConversationMap(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [rawId, val] of Object.entries(raw)) {
    const cid = String(rawId || '').trim();
    if (!isValidConversationId(cid)) continue;
    const entry = normalizeConversationOverride(val);
    if (entry) {
      out[cid] = entry;
    }
  }
  return pruneConversationMap(out);
}

function pruneConversationMap(map) {
  const entries = Object.entries(map);
  if (entries.length <= MAX_CONVERSATION_OVERRIDES) return map;
  // Keep explicitly keepaliveEnabled conversations first, then most recently updated.
  entries.sort((a, b) => {
    const aPinned = a[1].overrides.keepaliveEnabled === true ? 1 : 0;
    const bPinned = b[1].overrides.keepaliveEnabled === true ? 1 : 0;
    if (aPinned !== bPinned) return bPinned - aPinned;
    return (b[1].updatedAt || 0) - (a[1].updatedAt || 0);
  });
  const kept = {};
  for (const [cid, entry] of entries.slice(0, MAX_CONVERSATION_OVERRIDES)) {
    kept[cid] = entry;
  }
  return kept;
}

function serializeStoreData(globalSettings, conversations) {
  const out = { ...globalSettings };
  const convOut = {};
  for (const [cid, entry] of Object.entries(conversations)) {
    if (!entry || !entry.overrides || Object.keys(entry.overrides).length === 0) continue;
    convOut[cid] = {
      ...entry.overrides,
      ...(entry.updatedAt > 0 ? { updatedAt: entry.updatedAt } : {})
    };
  }
  if (Object.keys(convOut).length > 0) {
    out.conversations = convOut;
  }
  return out;
}

export function resolveEffectiveSettings(globalSettings, convOverrides = null) {
  const base = normalizeSettings(globalSettings);
  if (!convOverrides || typeof convOverrides !== 'object' || Array.isArray(convOverrides)) {
    return base;
  }
  const out = { ...base };
  for (const k of CONVERSATION_SETTING_KEYS) {
    if (Object.hasOwn(convOverrides, k) && isValidSetting(k, convOverrides[k])) {
      out[k] = convOverrides[k];
    }
  }
  return out;
}

export function atomicWriteJson(filePath, obj) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, filePath);
}

function fileStamp(filePath) {
  try {
    const st = statSync(filePath, { bigint: true });
    return `${st.mtimeNs}:${st.size}`;
  } catch {
    return '';
  }
}

export function createSettingsStore(dir = dataDirPath()) {
  const filePath = join(dir, 'settings.json');
  let currentGlobal = { ...DEFAULT_SETTINGS };
  let currentConversations = {};
  let lastStamp = null;

  const loadAll = () => {
    const stamp = fileStamp(filePath);
    if (!stamp) {
      if (lastStamp !== '') {
        currentGlobal = { ...DEFAULT_SETTINGS };
        currentConversations = {};
        lastStamp = '';
      }
      return { global: { ...currentGlobal }, conversations: currentConversations };
    }
    if (stamp === lastStamp) {
      return { global: { ...currentGlobal }, conversations: currentConversations };
    }
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
      currentGlobal = normalizeSettings(parsed);
      currentConversations = normalizeConversationMap(parsed?.conversations);
      lastStamp = stamp;
    } catch {
      // Keep last known good settings on transient read errors.
    }
    return { global: { ...currentGlobal }, conversations: currentConversations };
  };

  const getCleanOverridesMap = (convs = currentConversations) => {
    const out = {};
    for (const [cid, entry] of Object.entries(convs)) {
      if (entry?.overrides && Object.keys(entry.overrides).length > 0) {
        out[cid] = { ...entry.overrides };
      }
    }
    return out;
  };

  const persist = (nextGlobal, nextConversations) => {
    const pruned = pruneConversationMap(nextConversations);
    atomicWriteJson(filePath, serializeStoreData(nextGlobal, pruned));
    currentGlobal = nextGlobal;
    currentConversations = pruned;
    lastStamp = fileStamp(filePath);
  };

  loadAll();

  return {
    get() {
      return loadAll().global;
    },
    peek() {
      return { ...currentGlobal };
    },
    getConversationOverrides(convId) {
      const cid = String(convId || '').trim();
      if (!isValidConversationId(cid)) return {};
      const { conversations } = loadAll();
      return conversations[cid]?.overrides ? { ...conversations[cid].overrides } : {};
    },
    getAllConversationOverrides() {
      const { conversations } = loadAll();
      return getCleanOverridesMap(conversations);
    },
    listConversationOverrides() {
      const { conversations } = loadAll();
      return Object.entries(conversations)
        .map(([conversationId, entry]) => ({
          conversationId,
          overrides: { ...entry.overrides },
          updatedAt: entry.updatedAt || 0
        }))
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    },
    getEffective(convId) {
      const { global, conversations } = loadAll();
      const cid = String(convId || '').trim();
      const overrides = isValidConversationId(cid) ? conversations[cid]?.overrides : null;
      return resolveEffectiveSettings(global, overrides);
    },
    getState(convId = '') {
      const { global, conversations } = loadAll();
      const cid = String(convId || '').trim();
      const entry = isValidConversationId(cid) ? conversations[cid] : null;
      const overrides = entry?.overrides ? { ...entry.overrides } : {};
      const effective = resolveEffectiveSettings(global, overrides);
      return {
        global,
        overrides,
        effective,
        hasOverrides: Object.keys(overrides).length > 0,
        updatedAt: entry?.updatedAt || 0,
        conversationOverrides: getCleanOverridesMap(conversations)
      };
    },
    set(patch) {
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        throw new Error('Invalid settings payload');
      }
      for (const [k, v] of Object.entries(patch)) {
        if (!isValidSetting(k, v)) throw new Error(`Invalid setting: ${k}`);
      }
      const { global, conversations } = loadAll();
      const nextGlobal = normalizeSettings({ ...global, ...patch });
      persist(nextGlobal, conversations);
      return { ...currentGlobal };
    },
    setConversation(convId, patch) {
      const cid = String(convId || '').trim();
      if (!isValidConversationId(cid)) {
        throw new Error('Invalid conversationId');
      }
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        throw new Error('Invalid settings payload');
      }
      for (const [k, v] of Object.entries(patch)) {
        if (!isConversationSettingKey(k)) {
          throw new Error(`Setting cannot be overridden per conversation: ${k}`);
        }
        if (v !== null && v !== undefined && !isValidSetting(k, v)) {
          throw new Error(`Invalid setting: ${k}`);
        }
      }
      const { global, conversations } = loadAll();
      const nextConvs = { ...conversations };
      const prevOverrides = nextConvs[cid]?.overrides ? { ...nextConvs[cid].overrides } : {};
      for (const [k, v] of Object.entries(patch)) {
        // Auto-prune when explicitly cleared OR set back to match global default.
        if (v === null || v === undefined || v === global[k]) {
          delete prevOverrides[k];
        } else {
          prevOverrides[k] = v;
        }
      }
      if (Object.keys(prevOverrides).length === 0) {
        delete nextConvs[cid];
      } else {
        nextConvs[cid] = {
          overrides: prevOverrides,
          updatedAt: Date.now()
        };
      }
      persist(global, nextConvs);
      const entry = currentConversations[cid] || null;
      const overrides = entry?.overrides ? { ...entry.overrides } : {};
      return {
        global: { ...currentGlobal },
        overrides,
        effective: resolveEffectiveSettings(currentGlobal, overrides),
        hasOverrides: Object.keys(overrides).length > 0,
        updatedAt: entry?.updatedAt || 0,
        conversationOverrides: getCleanOverridesMap(currentConversations)
      };
    },
    resetConversation(convId) {
      const cid = String(convId || '').trim();
      if (!isValidConversationId(cid)) {
        throw new Error('Invalid conversationId');
      }
      const { global, conversations } = loadAll();
      const nextConvs = { ...conversations };
      delete nextConvs[cid];
      persist(global, nextConvs);
      return {
        global: { ...currentGlobal },
        overrides: {},
        effective: { ...currentGlobal },
        hasOverrides: false,
        updatedAt: 0,
        conversationOverrides: getCleanOverridesMap(currentConversations)
      };
    },
    resetAllConversations() {
      const { global } = loadAll();
      persist(global, {});
      return {
        global: { ...currentGlobal },
        conversationOverrides: {}
      };
    },
    reset({ includeConversations = false } = {}) {
      const { conversations } = loadAll();
      const nextGlobal = { ...DEFAULT_SETTINGS };
      const nextConvs = includeConversations ? {} : conversations;
      persist(nextGlobal, nextConvs);
      return { ...currentGlobal };
    }
  };
}
