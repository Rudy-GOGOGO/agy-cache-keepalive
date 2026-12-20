import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { DatabaseSync } from 'node:sqlite';

const __dirname = dirname(fileURLToPath(import.meta.url));

import { createSettingsStore, DEFAULT_SETTINGS, isValidSetting } from '../sidecars/cache-monitor/settings.mjs';
import { createSessionCacheReader, estimateTurnCostUsd, matchPrice, normalizeModelKey } from '../sidecars/cache-monitor/session-cache.mjs';
import { createKeepAliveEngine, evaluateKeepAliveEligibility } from '../sidecars/cache-monitor/keepalive.mjs';
import { isHubTarget } from '../sidecars/cache-monitor/cdp-host.mjs';
import { startWebUi } from '../sidecars/cache-monitor/web-ui.mjs';

function encodeVarint(value) {
  let v = BigInt(value);
  const out = [];
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
  return Buffer.from(out);
}

function encodeFieldVarint(fieldNum, value) {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 0), encodeVarint(value)]);
}

function encodeFieldBytes(fieldNum, buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  return Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(b.length), b]);
}

test('settings store validates defaults, keep-alive keys, and rejects invalid patches', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-cache-settings-'));
  try {
    const store = createSettingsStore(dir);
    assert.deepEqual(store.get(), DEFAULT_SETTINGS);
    assert.equal(store.get().keepaliveEnabled, true);
    assert.equal(store.get().keepaliveAdaptive, true);
    assert.equal(store.get().keepaliveIntervalSec, 360);

    const updated = store.set({
      keepaliveEnabled: false,
      keepaliveIntervalSec: 180,
      keepaliveMinContextTokens: 50000,
      keepaliveMaxIdleMin: 45,
      ttlSec: 600,
      warnSec: 0,
      labelMode: 'both'
    });
    assert.equal(updated.keepaliveEnabled, false);
    assert.equal(updated.keepaliveIntervalSec, 180);
    assert.equal(updated.keepaliveMinContextTokens, 50000);
    assert.equal(updated.keepaliveMaxIdleMin, 45);
    assert.equal(updated.ttlSec, 600);
    assert.equal(updated.warnSec, 0);
    assert.equal(updated.labelMode, 'both');

    assert.throws(() => store.set({ keepaliveIntervalSec: 10 }));
    assert.throws(() => store.set({ keepaliveMinContextTokens: 100 }));
    assert.throws(() => store.set({ keepaliveMaxIdleMin: 999 }));
    assert.throws(() => store.set({ ttlSec: 5 }));
    assert.equal(isValidSetting('unknownKey', true), false);

    assert.deepEqual(store.reset(), DEFAULT_SETTINGS);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('price and model key normalization map Gemini and Claude families', () => {
  assert.equal(matchPrice('Gemini 4 Neon (High)').key, 'neon');
  assert.equal(matchPrice('Gemini 4 Carbon (High)').key, 'carbon');
  assert.equal(matchPrice('Claude Opus 5.5').key, 'opus');
  assert.equal(normalizeModelKey('Gemini 4 Neon (High)', 1532), 'gemini-4-neon');
  assert.equal(normalizeModelKey('Gemini 4 Hydrogen (XHigh)', 1531), 'gemini-4-hydrogen');
});

test('session cache reader extracts modelEnum, stepCount, transitions, and saved USD', () => {
  const home = mkdtempSync(join(tmpdir(), 'agy-cache-db-'));
  const prevAppData = process.env.ANTIGRAVITY_APP_DATA_DIR;
  try {
    process.env.ANTIGRAVITY_APP_DATA_DIR = join(home, '.gemini', 'antigravity');
    const convDir = join(process.env.ANTIGRAVITY_APP_DATA_DIR, 'conversations');
    mkdirSync(convDir, { recursive: true });
    const dbPath = join(convDir, 'conv-test-1.db');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB); CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);');

    const t1Sec = 1797000000;
    const t2Sec = t1Sec + 200;
    const ts1 = encodeFieldVarint(1, t1Sec);
    const ts2 = encodeFieldVarint(1, t2Sec);
    db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(0, encodeFieldBytes(8, ts1));
    db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(1, encodeFieldBytes(8, ts1));
    db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(2, encodeFieldBytes(8, ts2));
    db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(3, encodeFieldBytes(8, ts2));

    const makeGen = (inTok, cacheTok, usedTok, stepIdx) => {
      const usage = Buffer.concat([
        encodeFieldVarint(2, inTok),
        encodeFieldVarint(3, 25),
        encodeFieldVarint(5, cacheTok),
        encodeFieldVarint(6, 24)
      ]);
      const context = encodeFieldVarint(1, usedTok);
      const start = encodeFieldBytes(10, context);
      const chat = Buffer.concat([
        encodeFieldVarint(3, 1532),
        encodeFieldBytes(4, usage),
        encodeFieldBytes(9, start),
        encodeFieldBytes(21, Buffer.from('Gemini 4 Neon (High)'))
      ]);
      return Buffer.concat([
        encodeFieldBytes(1, chat),
        encodeFieldVarint(2, stepIdx)
      ]);
    };

    db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(0, makeGen(80000, 0, 80000, 1));
    db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(1, makeGen(2000, 78000, 80000, 3));
    db.close();

    const reader = createSessionCacheReader(home);
    const snap = reader.readConversation('conv-test-1');
    assert.ok(snap);
    assert.equal(snap.modelEnum, 1532);
    assert.equal(snap.modelKey, 'gemini-4-neon');
    assert.equal(snap.stepCount, 4);
    assert.equal(snap.genCount, 2);
    assert.equal(snap.lastHitPct, 97.5);
    assert.equal(snap.recentTransitions.length, 1);
    assert.equal(snap.recentTransitions[0].gapSec, 200);
    assert.equal(snap.recentTransitions[0].hitPct, 97.5);
    assert.ok(snap.savedUsd > 0.2);
  } finally {
    if (prevAppData === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevAppData;
    rmSync(home, { recursive: true, force: true });
  }
});

test('adaptive keep-alive engine debounces 1-strike replica hop and AIMD-shrinks on 2-strike miss', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-ka-aimd-'));
  try {
    const engine = createKeepAliveEngine({ dir });
    const now = 1_797_100_000_000;

    // 1st miss -> debounced as possible replica hop (interval stays 360s, no breaker).
    let entry = engine.recordObservation('gemini-4-neon', 'Gemini 4 Neon (High)', {
      gapSec: 360, hitPct: 0, source: 'probe', outputTokens: 20, nowMs: now
    });
    assert.equal(entry.consecutiveMisses, 1);
    assert.equal(entry.currentIntervalSec, 360);
    assert.equal(entry.breakerUntilMs, 0);

    // Hit immediately recovers -> resets consecutiveMisses!
    entry = engine.recordObservation('gemini-4-neon', 'Gemini 4 Neon (High)', {
      gapSec: 360, hitPct: 97.6, source: 'probe', outputTokens: 20, nowMs: now + 60_000
    });
    assert.equal(entry.consecutiveMisses, 0);
    assert.equal(entry.currentIntervalSec, 360);

    // 2 consecutive misses -> AIMD multiplicative shrink (360 * 0.65 = 234s)
    engine.recordObservation('gemini-4-neon', 'Gemini 4 Neon (High)', {
      gapSec: 360, hitPct: 0, source: 'probe', outputTokens: 20, nowMs: now + 120_000
    });
    entry = engine.recordObservation('gemini-4-neon', 'Gemini 4 Neon (High)', {
      gapSec: 360, hitPct: 0, source: 'probe', outputTokens: 20, nowMs: now + 360_000
    });
    assert.equal(entry.currentIntervalSec, 234);
    assert.equal(entry.consecutiveMisses, 0);
    assert.equal(entry.breakerUntilMs, 0);

    // Further 2-strike shrinks down to floor (234 -> 152 -> 99), then trips breaker!
    engine.recordObservation('gemini-4-neon', 'Gemini 4 Neon (High)', { gapSec: 234, hitPct: 0, source: 'probe', nowMs: now + 500_000 });
    entry = engine.recordObservation('gemini-4-neon', 'Gemini 4 Neon (High)', { gapSec: 234, hitPct: 0, source: 'probe', nowMs: now + 660_000 });
    assert.equal(entry.currentIntervalSec, 152);

    engine.recordObservation('gemini-4-neon', 'Gemini 4 Neon (High)', { gapSec: 152, hitPct: 0, source: 'probe', nowMs: now + 760_000 });
    entry = engine.recordObservation('gemini-4-neon', 'Gemini 4 Neon (High)', { gapSec: 152, hitPct: 0, source: 'probe', nowMs: now + 860_000 });
    assert.equal(entry.currentIntervalSec, 99);

    engine.recordObservation('gemini-4-neon', 'Gemini 4 Neon (High)', { gapSec: 99, hitPct: 0, source: 'probe', nowMs: now + 960_000 });
    entry = engine.recordObservation('gemini-4-neon', 'Gemini 4 Neon (High)', { gapSec: 99, hitPct: 0, source: 'probe', nowMs: now + 1_060_000 });
    assert.ok(entry.breakerUntilMs > now + 1_060_000);

    // Reset breaker clears cleanly.
    assert.equal(engine.resetBreaker('gemini-4-neon'), true);
    const summary = engine.getSummary(now + 1_061_000);
    assert.equal(summary.models[0].breakerActive, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('eligibility gate enforces min tokens, AFK cutoff, running state, and composer draft safety', () => {
  const now = 1_797_200_000_000;
  const baseSnap = {
    conversationId: 'conv-1',
    usedTokens: 85000,
    lastRequestAtMs: now - 250_000,
    modelKey: 'gemini-4-neon'
  };
  const baseModel = { estimatedTtlSec: 480, currentIntervalSec: 240, breakerUntilMs: 0 };
  const idleLive = { status: 1, hasComposerDraft: false, canSend: true, canRevert: true };

  // Eligible when due, idle, >= 32K, no draft.
  const due = evaluateKeepAliveEligibility({
    snapshot: baseSnap, settings: DEFAULT_SETTINGS, modelEntry: baseModel, convRuntime: {}, liveState: idleLive, nowMs: now
  });
  assert.equal(due.shouldProbe, true);
  assert.equal(due.state, 'due');

  // Blocked when context < 32K.
  const small = evaluateKeepAliveEligibility({
    snapshot: { ...baseSnap, usedTokens: 12000 }, settings: DEFAULT_SETTINGS, modelEntry: baseModel, convRuntime: {}, liveState: idleLive, nowMs: now
  });
  assert.equal(small.shouldProbe, false);
  assert.equal(small.state, 'below_min_tokens');

  // Blocked when user has active composer draft.
  const typing = evaluateKeepAliveEligibility({
    snapshot: baseSnap, settings: DEFAULT_SETTINGS, modelEntry: baseModel, convRuntime: {}, liveState: { ...idleLive, hasComposerDraft: true }, nowMs: now
  });
  assert.equal(typing.shouldProbe, false);
  assert.equal(typing.state, 'deferred_typing');

  // Blocked when conversation is running (status !== 1).
  const running = evaluateKeepAliveEligibility({
    snapshot: baseSnap, settings: DEFAULT_SETTINGS, modelEntry: baseModel, convRuntime: {}, liveState: { ...idleLive, status: 2 }, nowMs: now
  });
  assert.equal(running.shouldProbe, false);
  assert.equal(running.state, 'deferred_busy');

  // Blocked when AFK > maxIdleMin (25 min).
  const afk = evaluateKeepAliveEligibility({
    snapshot: { ...baseSnap, lastRequestAtMs: now - 30 * 60 * 1000 },
    settings: DEFAULT_SETTINGS,
    modelEntry: baseModel,
    convRuntime: { virtualLastWarmAtMs: now - 250_000 },
    liveState: idleLive,
    nowMs: now
  });
  assert.equal(afk.shouldProbe, false);
  assert.equal(afk.state, 'paused_afk');
});

test('ingestSnapshot deduplicates across restarts and newer hits supersede old eviction caps', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-ka-dedup-'));
  try {
    const now = 1_797_300_000_000;
    const engine1 = createKeepAliveEngine({ dir });
    const snap = {
      conversationId: 'conv-dedup',
      modelKey: 'gemini-4-neon',
      modelName: 'Gemini 4 Neon (High)',
      lastRequestAtMs: now - 10_000,
      lastGen: { idx: 5, hitPct: 99.1 },
      recentTransitions: [
        { genIdx: 4, modelKey: 'gemini-4-neon', modelName: 'Gemini 4 Neon (High)', gapSec: 300, hitPct: 98.5, timestampMs: now - 300_000 },
        { genIdx: 5, modelKey: 'gemini-4-neon', modelName: 'Gemini 4 Neon (High)', gapSec: 560, hitPct: 99.1, timestampMs: now - 10_000 }
      ]
    };
    engine1.ingestSnapshot(snap, now);
    const count1 = engine1.getSummary(now).models[0].sampleCount;
    assert.equal(count1, 2);

    // Simulate sidecar restart loading persisted state and re-reading the same DB snapshot.
    const engine2 = createKeepAliveEngine({ dir });
    engine2.ingestSnapshot(snap, now + 5000);
    assert.equal(engine2.getSummary(now + 5000).models[0].sampleCount, 2);

    // Verify old eviction cap at 250s is lifted once a newer 560s hit arrives.
    engine2.recordObservation('gemini-4-neon', 'Gemini 4 Neon (High)', { gapSec: 250, hitPct: 0, source: 'probe', nowMs: now + 10_000 });
    engine2.recordObservation('gemini-4-neon', 'Gemini 4 Neon (High)', { gapSec: 250, hitPct: 0, source: 'probe', nowMs: now + 20_000 });
    const cappedTtl = engine2.getSummary(now + 20_000).models[0].estimatedTtlSec;
    assert.ok(cappedTtl <= 220);

    engine2.recordObservation('gemini-4-neon', 'Gemini 4 Neon (High)', { gapSec: 560, hitPct: 99.0, source: 'real', nowMs: now + 60_000 });
    const recoveredTtl = engine2.getSummary(now + 60_000).models[0].estimatedTtlSec;
    assert.ok(recoveredTtl > 350, `Expected recovered TTL > 350, got ${recoveredTtl}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('settings store supports per-conversation policy overrides, auto-pruning, single-field reset, and legacy file migration', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-cache-conv-settings-'));
  try {
    // Seed a legacy v2.0 flat settings.json without a conversations key.
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({
      ...DEFAULT_SETTINGS,
      keepaliveEnabled: false,
      keepaliveMaxIdleMin: 45
    }));

    const store = createSettingsStore(dir);
    assert.equal(store.get().keepaliveEnabled, false);
    assert.equal(store.get().keepaliveMaxIdleMin, 45);
    assert.deepEqual(store.getAllConversationOverrides(), {});

    // Override conversation A with all 7 policy keys.
    const stA = store.setConversation('conv-a', {
      keepaliveEnabled: true,
      keepaliveAdaptive: false,
      keepaliveIntervalSec: 180,
      keepaliveMinContextTokens: 16000,
      keepaliveMaxIdleMin: 60,
      ttlSec: 480,
      warnSec: 90
    });
    assert.equal(stA.hasOverrides, true);
    assert.equal(stA.global.keepaliveEnabled, false);
    assert.equal(stA.effective.keepaliveEnabled, true);
    assert.equal(stA.effective.keepaliveIntervalSec, 180);
    assert.equal(stA.effective.ttlSec, 480);
    assert.equal(stA.effective.warnSec, 90);

    // Global-only UI chrome keys cannot be overridden per conversation.
    assert.throws(() => store.setConversation('conv-a', { popoverTrigger: 'click' }));
    assert.throws(() => store.setConversation('conv-a', { iconOnly: true }));
    assert.throws(() => store.setConversation('conv-a', { enabled: false }));

    // Conversation B inherits global defaults untouched.
    const effB = store.getEffective('conv-b');
    assert.equal(effB.keepaliveEnabled, false);
    assert.equal(effB.keepaliveMaxIdleMin, 45);

    // Setting a per-conversation key back to match global default auto-prunes the override!
    const stPruned = store.setConversation('conv-a', { keepaliveEnabled: false });
    assert.equal(Object.hasOwn(stPruned.overrides, 'keepaliveEnabled'), false);
    assert.equal(stPruned.effective.keepaliveEnabled, false);

    // Re-enable conv-a and unset keepaliveMaxIdleMin via null -> falls back to global.
    store.setConversation('conv-a', { keepaliveEnabled: true });
    const stA2 = store.setConversation('conv-a', { keepaliveMaxIdleMin: null });
    assert.equal(Object.hasOwn(stA2.overrides, 'keepaliveMaxIdleMin'), false);
    assert.equal(stA2.effective.keepaliveMaxIdleMin, 45);
    assert.equal(stA2.effective.keepaliveEnabled, true);

    // Reload from disk verifies persistence.
    const reloaded = createSettingsStore(dir);
    assert.equal(reloaded.getEffective('conv-a').keepaliveEnabled, true);
    assert.equal(reloaded.getEffective('conv-a').keepaliveMaxIdleMin, 45);
    assert.equal(reloaded.getEffective('conv-b').keepaliveEnabled, false);

    // Validation rejects bad conversationId and invalid setting values.
    assert.throws(() => reloaded.setConversation('../escape', { keepaliveEnabled: true }));
    assert.throws(() => reloaded.setConversation('conv-a', { keepaliveIntervalSec: 5 }));
    assert.throws(() => reloaded.setConversation('conv-a', { unknownKey: true }));

    // Global reset keeps conversation overrides by default.
    reloaded.reset();
    assert.equal(reloaded.get().keepaliveEnabled, DEFAULT_SETTINGS.keepaliveEnabled);
    assert.equal(reloaded.getConversationOverrides('conv-a').keepaliveIntervalSec, 180);

    // Resetting single conversation removes its entry cleanly.
    const cleared = reloaded.resetConversation('conv-a');
    assert.equal(cleared.hasOverrides, false);
    assert.deepEqual(reloaded.getAllConversationOverrides(), {});
    const persisted = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'));
    assert.equal(persisted.conversations, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('keep-alive eligibility decouples pill visibility, avoids expiry deadlock, and respects manual intervals up to 900s', () => {
  const now = 1_797_400_000_000;
  const snapA = {
    conversationId: 'conv-a',
    usedTokens: 20000,
    lastRequestAtMs: now - 200_000,
    modelKey: 'gemini-4-neon'
  };
  const snapB = {
    conversationId: 'conv-b',
    usedTokens: 80000,
    lastRequestAtMs: now - 400_000,
    modelKey: 'gemini-4-neon'
  };
  const freshModel = { estimatedTtlSec: 540, currentIntervalSec: 360, lastShrinkAtMs: 0, lastRelaxAtMs: 0, breakerUntilMs: 0, samples: [] };
  const shrunkModel = { estimatedTtlSec: 300, currentIntervalSec: 210, lastShrinkAtMs: now - 60_000, lastRelaxAtMs: 0, breakerUntilMs: 0, samples: [{ ts: now - 60_000, gapSec: 360, hitPct: 0 }] };
  const idleLive = { hasSummary: true, status: 1, hasComposerDraft: false, canSend: true, canRevert: true };

  // P0.4: Hiding bottom-bar pill (`enabled: false`) MUST NOT disable keep-alive!
  const hiddenPill = evaluateKeepAliveEligibility({
    snapshot: snapB,
    settings: { ...DEFAULT_SETTINGS, enabled: false, keepaliveEnabled: true },
    modelEntry: freshModel,
    convRuntime: {},
    liveState: idleLive,
    nowMs: now
  });
  assert.equal(hiddenPill.shouldProbe, true);
  assert.equal(hiddenPill.state, 'due');

  // Global OFF, but Conv A explicitly ON with 16K threshold & 180s interval.
  const globalOff = { ...DEFAULT_SETTINGS, keepaliveEnabled: false };
  const convAOverrides = { keepaliveEnabled: true, keepaliveMinContextTokens: 16000, keepaliveIntervalSec: 180 };
  const convAEffective = { ...globalOff, ...convAOverrides };

  const evalA = evaluateKeepAliveEligibility({
    snapshot: snapA,
    settings: convAEffective,
    modelEntry: freshModel,
    convRuntime: {},
    liveState: idleLive,
    convOverrides: convAOverrides,
    nowMs: now
  });
  assert.equal(evalA.shouldProbe, true);
  assert.equal(evalA.effectiveIntervalSec, 180);

  // Conv B follows global OFF -> disabled even with 80K tokens.
  const evalB = evaluateKeepAliveEligibility({
    snapshot: snapB,
    settings: globalOff,
    modelEntry: freshModel,
    convRuntime: {},
    liveState: idleLive,
    convOverrides: {},
    nowMs: now
  });
  assert.equal(evalB.shouldProbe, false);
  assert.equal(evalB.state, 'disabled');

  // If AIMD already shrunk model interval to 210s due to real evictions, adaptive Conv override of 300s caps at 210s.
  const evalShrunk = evaluateKeepAliveEligibility({
    snapshot: snapB,
    settings: { ...DEFAULT_SETTINGS, keepaliveIntervalSec: 300 },
    modelEntry: shrunkModel,
    convRuntime: {},
    liveState: idleLive,
    convOverrides: { keepaliveIntervalSec: 300 },
    nowMs: now
  });
  assert.equal(evalShrunk.effectiveIntervalSec, 210);

  // P0.5: Global stricter interval (240s) applies even after AIMD has relaxed model to 414s.
  const relaxedModel = { estimatedTtlSec: 600, currentIntervalSec: 414, lastShrinkAtMs: 0, lastRelaxAtMs: now - 10_000, breakerUntilMs: 0, samples: [{ ts: now - 10_000, gapSec: 400, hitPct: 98 }] };
  const evalGlobalCeiling = evaluateKeepAliveEligibility({
    snapshot: snapB,
    settings: { ...DEFAULT_SETTINGS, keepaliveIntervalSec: 240 },
    modelEntry: relaxedModel,
    convRuntime: {},
    liveState: idleLive,
    nowMs: now
  });
  assert.equal(evalGlobalCeiling.effectiveIntervalSec, 240);

  // P0.5: Manual non-adaptive mode allows intervals up to 900s without silent 480s clamping,
  // and does NOT deadlock on already_expired when interval > ttl * 1.25.
  const evalFixed = evaluateKeepAliveEligibility({
    snapshot: { ...snapB, lastRequestAtMs: now - 610_000 },
    settings: { ...DEFAULT_SETTINGS, keepaliveAdaptive: false, keepaliveIntervalSec: 600, ttlSec: 300 },
    modelEntry: shrunkModel,
    convRuntime: {},
    liveState: idleLive,
    convOverrides: { keepaliveAdaptive: false, keepaliveIntervalSec: 600, ttlSec: 300 },
    nowMs: now
  });
  assert.equal(evalFixed.effectiveIntervalSec, 600);
  assert.equal(evalFixed.effectiveTtlSec, 300);
  assert.equal(evalFixed.shouldProbe, true);
});

test('passive real misses and manual probes NEVER poison shared AIMD interval or breaker; zombie default bucket is never persisted', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-ka-isolation-'));
  try {
    const engine = createKeepAliveEngine({ dir });
    const now = 1_797_500_000_000;

    // 1. Passive real misses from idle non-keepalive chats (even 4 consecutive misses!) must NOT shrink currentIntervalSec or trip breaker.
    for (let i = 0; i < 4; i++) {
      engine.recordObservation('gemini-4-neon', 'Gemini 4 Neon (High)', {
        gapSec: 1200, hitPct: 0, source: 'real', adaptiveProbe: false, nowMs: now + i * 60_000
      });
    }
    let summary = engine.getSummary(now + 240_000).models[0];
    assert.equal(summary.currentIntervalSec, 360);
    assert.equal(summary.breakerActive, false);

    // 2. Non-adaptive fixed-interval probe misses (e.g. a chat set to fixed 480s) must NOT shrink shared AIMD interval.
    for (let i = 0; i < 3; i++) {
      engine.recordObservation('gemini-4-neon', 'Gemini 4 Neon (High)', {
        gapSec: 480, hitPct: 0, source: 'probe', adaptiveProbe: false, nowMs: now + 300_000 + i * 60_000
      });
    }
    summary = engine.getSummary(now + 500_000).models[0];
    assert.equal(summary.currentIntervalSec, 360);
    assert.equal(summary.breakerActive, false);

    // 3. Over-gap adaptive probe miss (e.g. laptop slept 900s when interval was 360s) must NOT shrink AIMD interval.
    engine.recordObservation('gemini-4-neon', 'Gemini 4 Neon (High)', {
      gapSec: 900, hitPct: 0, source: 'probe', adaptiveProbe: true, nowMs: now + 600_000
    });
    engine.recordObservation('gemini-4-neon', 'Gemini 4 Neon (High)', {
      gapSec: 900, hitPct: 0, source: 'probe', adaptiveProbe: true, nowMs: now + 700_000
    });
    summary = engine.getSummary(now + 700_000).models[0];
    assert.equal(summary.currentIntervalSec, 360);

    // 4. Cold/default conversation view must NOT leak a zombie "default" bucket into summary or disk.
    const coldView = engine.getConversationKeepAliveView({
      conversationId: 'conv-cold',
      modelKey: 'default',
      modelName: '',
      usedTokens: 0,
      lastRequestAtMs: null,
      recentTransitions: []
    }, DEFAULT_SETTINGS, null, now + 710_000);
    assert.equal(coldView.state, 'cold');
    assert.equal(engine.getSummary(now + 710_000).models.some(m => m.modelKey === 'default'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cross-conversation ingestSnapshot tracks high-water mark per conversation and AIMD recovers when hits resume', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-ka-crossconv-'));
  try {
    const engine = createKeepAliveEngine({ dir });
    const now = 1_797_600_000_000;

    // Conv A ingests a transition at T = now - 5s.
    engine.ingestSnapshot({
      conversationId: 'conv-a',
      modelKey: 'gemini-4-neon',
      modelName: 'Gemini 4 Neon (High)',
      lastRequestAtMs: now - 5_000,
      lastGen: { idx: 2, hitPct: 98.0 },
      recentTransitions: [
        { genIdx: 2, modelKey: 'gemini-4-neon', modelName: 'Gemini 4 Neon (High)', gapSec: 300, hitPct: 98.0, prevTimestampMs: now - 305_000, timestampMs: now - 5_000 }
      ]
    }, now);
    assert.equal(engine.getSummary(now).models[0].sampleCount, 1);

    // Conv B has an earlier un-ingested transition at T = now - 20s -> MUST NOT be dropped by Conv A's newer timestamp!
    engine.ingestSnapshot({
      conversationId: 'conv-b',
      modelKey: 'gemini-4-neon',
      modelName: 'Gemini 4 Neon (High)',
      lastRequestAtMs: now - 20_000,
      lastGen: { idx: 3, hitPct: 97.5 },
      recentTransitions: [
        { genIdx: 3, modelKey: 'gemini-4-neon', modelName: 'Gemini 4 Neon (High)', gapSec: 420, hitPct: 97.5, prevTimestampMs: now - 440_000, timestampMs: now - 20_000 }
      ]
    }, now + 1_000);
    assert.equal(engine.getSummary(now + 1_000).models[0].sampleCount, 2);

    // Trigger AIMD shrink via 2 adaptive probe misses within interval -> 360 -> 234s.
    engine.recordObservation('gemini-4-neon', 'Gemini 4 Neon (High)', { gapSec: 360, hitPct: 0, source: 'probe', adaptiveProbe: true, nowMs: now + 10_000 });
    engine.recordObservation('gemini-4-neon', 'Gemini 4 Neon (High)', { gapSec: 360, hitPct: 0, source: 'probe', adaptiveProbe: true, nowMs: now + 20_000 });
    assert.equal(engine.getSummary(now + 20_000).models[0].currentIntervalSec, 234);

    // After 35 min cooldown, a clean hit at gap=480s refutes the old eviction and smoothly recovers currentIntervalSec!
    const later = now + 35 * 60 * 1000;
    engine.recordObservation('gemini-4-neon', 'Gemini 4 Neon (High)', { gapSec: 480, hitPct: 98.5, source: 'real', adaptiveProbe: false, nowMs: later });
    const recovered = engine.getSummary(later).models[0];
    assert.ok(recovered.estimatedTtlSec >= 500, `Expected recovered TTL >= 500, got ${recovered.estimatedTtlSec}`);
    assert.ok(recovered.currentIntervalSec > 280, `Expected recovered interval > 280, got ${recovered.currentIntervalSec}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('post-warm breaker resets postWarmMissStreak cleanly after tripping so it never re-trips prematurely', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-ka-postwarm-'));
  try {
    const engine = createKeepAliveEngine({ dir });
    const now = 1_797_700_000_000;

    engine.recordObservation('gemini-4-neon', 'Gemini 4 Neon (High)', { gapSec: 120, hitPct: 0, source: 'real', isPostWarmReal: true, adaptiveProbe: false, nowMs: now });
    const tripped = engine.recordObservation('gemini-4-neon', 'Gemini 4 Neon (High)', { gapSec: 120, hitPct: 0, source: 'real', isPostWarmReal: true, adaptiveProbe: false, nowMs: now + 10_000 });
    assert.ok(tripped.breakerUntilMs > now + 10_000);
    assert.equal(tripped.postWarmMissStreak, 0);

    // After 2h cooldown expires naturally, a single post-warm miss MUST NOT immediately re-trip the breaker.
    const afterCooldown = tripped.breakerUntilMs + 1000;
    const singleMiss = engine.recordObservation('gemini-4-neon', 'Gemini 4 Neon (High)', { gapSec: 120, hitPct: 0, source: 'real', isPostWarmReal: true, adaptiveProbe: false, nowMs: afterCooldown });
    assert.equal(singleMiss.breakerUntilMs, 0);
    assert.equal(singleMiss.postWarmMissStreak, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('web UI HTTP API handles scoped global and per-conversation settings and resets', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-cache-webui-'));
  const prevPort = process.env.SIDECAR_PORT;
  const prevToken = process.env.SIDECAR_TOKEN;
  const prevAgyPort = process.env.ANTIGRAVITY_SIDECAR_WEB_PORT;
  const prevAgyToken = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN;
  const store = createSettingsStore(dir);
  let close = null;
  try {
    // Use an ephemeral high port by letting Node bind or picking a free one via http server check.
    const net = await import('node:net');
    const port = await new Promise((resolve, reject) => {
      const s = net.createServer();
      s.listen(0, '127.0.0.1', () => {
        const p = s.address().port;
        s.close(() => resolve(p));
      });
      s.on('error', reject);
    });
    delete process.env.SIDECAR_PORT;
    delete process.env.SIDECAR_TOKEN;
    process.env.ANTIGRAVITY_SIDECAR_WEB_PORT = String(port);
    process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN = 'test-secret-token';

    const getPayload = () => ({
      version: '2.1.0',
      settings: store.get(),
      globalSettings: store.get(),
      conversationOverrides: store.getAllConversationOverrides(),
      conversations: store.listConversationOverrides().map(item => ({
        conversationId: item.conversationId,
        overrides: item.overrides,
        effective: store.getEffective(item.conversationId),
        hasOverrides: true
      })),
      health: { connectedWindows: 0 },
      keepaliveSummary: { models: [] }
    });

    close = await startWebUi({
      version: '2.1.0',
      getPayload,
      onSetSettings: async body => {
        if (body && ('scope' in body || 'patch' in body || 'conversationId' in body)) {
          if (body.scope === 'conversation') store.setConversation(body.conversationId, body.patch || {});
          else store.set(body.patch || {});
        } else {
          store.set(body || {});
        }
      },
      onResetSettings: async body => {
        if (body?.scope === 'conversation' && body?.conversationId) store.resetConversation(body.conversationId);
        else if (body?.scope === 'all_conversations') store.resetAllConversations();
        else store.reset();
      },
      onTriggerProbe: async cid => ({ ok: true, status: 'hit', hitPct: 99.1, costUsd: 0.05, reverted: true, conversationId: cid })
    });

    const headers = { 'x-sidecar-token': 'test-secret-token', 'Content-Type': 'application/json' };
    const baseUrl = `http://127.0.0.1:${port}`;

    // 0. Static HTML shell & preload.js are accessible without token, inline script parses cleanly, while /api/state requires token.
    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const htmlText = await htmlRes.text();
    const scriptMatch = htmlText.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch, 'Expected inline script block in web-ui HTML');
    assert.doesNotThrow(() => new Function(scriptMatch[1]));
    assert.equal((await fetch(`${baseUrl}/api/state`)).status, 401);
    assert.equal((await fetch(`${baseUrl}/api/state`, { headers })).status, 200);

    // 1. Update global to keepaliveEnabled: false.
    let res = await fetch(`${baseUrl}/api/settings`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ scope: 'global', patch: { keepaliveEnabled: false } })
    });
    assert.equal(res.status, 200);
    let data = await res.json();
    assert.equal(data.globalSettings.keepaliveEnabled, false);

    // 2. Enable keepalive ONLY for conv-1 with custom idle cutoff.
    res = await fetch(`${baseUrl}/api/settings`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        scope: 'conversation',
        conversationId: 'conv-1',
        patch: { keepaliveEnabled: true, keepaliveMaxIdleMin: 60 }
      })
    });
    assert.equal(res.status, 200);
    data = await res.json();
    assert.equal(data.globalSettings.keepaliveEnabled, false);
    assert.equal(data.conversationOverrides['conv-1'].keepaliveEnabled, true);
    assert.equal(data.conversationOverrides['conv-1'].keepaliveMaxIdleMin, 60);

    // 3. Reset conv-1 back to global defaults.
    res = await fetch(`${baseUrl}/api/reset`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ scope: 'conversation', conversationId: 'conv-1' })
    });
    assert.equal(res.status, 200);
    data = await res.json();
    assert.deepEqual(data.conversationOverrides, {});

    // 4. Manual probe trigger endpoint works with token auth.
    res = await fetch(`${baseUrl}/api/keepalive/trigger`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ conversationId: 'conv-1' })
    });
    assert.equal(res.status, 200);
    data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(data.hitPct, 99.1);
    assert.ok(data.state);
  } finally {
    if (close) await close();
    if (prevPort === undefined) delete process.env.SIDECAR_PORT;
    else process.env.SIDECAR_PORT = prevPort;
    if (prevToken === undefined) delete process.env.SIDECAR_TOKEN;
    else process.env.SIDECAR_TOKEN = prevToken;
    if (prevAgyPort === undefined) delete process.env.ANTIGRAVITY_SIDECAR_WEB_PORT;
    else process.env.ANTIGRAVITY_SIDECAR_WEB_PORT = prevAgyPort;
    if (prevAgyToken === undefined) delete process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN;
    else process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN = prevAgyToken;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('probe ledger persists virtualLastWarmAtMs, hit/miss/error history, and real 3-part cost breakdown across restarts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-ka-ledger-'));
  try {
    // Verify 3-part turn cost math for Gemini 4 Neon ($3/M input, $0.15/M cache, $15/M output).
    const hitCost = estimateTurnCostUsd('Gemini 4 Neon (High)', {
      cacheReadTokens: 300000,
      uncachedInputTokens: 2000,
      outputTokens: 25
    });
    assert.equal(hitCost.cacheReadUsd, 0.045);
    assert.equal(hitCost.uncachedInputUsd, 0.006);
    assert.equal(hitCost.outputUsd, 0.000375);
    assert.equal(hitCost.totalUsd, 0.051375);

    const now = 1_797_800_000_000;
    const engine1 = createKeepAliveEngine({ dir });

    // 1. Hit probe
    engine1.recordProbeResult({
      conversationId: 'conv-ledger',
      modelKey: 'gemini-4-neon',
      modelName: 'Gemini 4 Neon (High)',
      mode: 'auto',
      gapSec: 360,
      hitPct: 99.3,
      cacheReadTokens: 300000,
      totalInput: 302000,
      outputTokens: 25,
      reverted: true,
      nowMs: now - 120_000
    });

    // 2. Miss probe (cold read!)
    engine1.recordProbeResult({
      conversationId: 'conv-ledger',
      modelKey: 'gemini-4-neon',
      modelName: 'Gemini 4 Neon (High)',
      mode: 'manual',
      gapSec: 420,
      hitPct: 0,
      cacheReadTokens: 0,
      totalInput: 100000,
      outputTokens: 20,
      reverted: true,
      nowMs: now - 60_000
    });

    // 3. Error probe
    engine1.recordProbeResult({
      conversationId: 'conv-ledger',
      modelKey: 'gemini-4-neon',
      modelName: 'Gemini 4 Neon (High)',
      mode: 'auto',
      gapSec: 360,
      error: 'Timed out waiting for keep-alive probe response',
      nowMs: now - 10_000
    });

    // Reload from disk to verify persistence across sidecar restart!
    const engine2 = createKeepAliveEngine({ dir });
    const summary = engine2.getSummary(now);
    assert.equal(summary.recentProbes.length, 3);
    assert.equal(summary.recentProbes[0].status, 'error');
    assert.equal(summary.recentProbes[0].error, 'Timed out waiting for keep-alive probe response');
    assert.equal(summary.recentProbes[1].status, 'miss');
    assert.equal(summary.recentProbes[1].costUsd, 0.3003);
    assert.equal(summary.recentProbes[2].status, 'hit');
    assert.equal(summary.recentProbes[2].costUsd, 0.051375);

    assert.equal(summary.totals.totalProbes, 2);
    assert.equal(summary.totals.successfulProbes, 1);
    assert.equal(summary.totals.missedProbes, 1);
    assert.equal(summary.totals.failedProbes, 1);
    assert.equal(summary.totals.costTrackedProbes, 2);
    assert.equal(summary.totals.totalProbeCostUsd, 0.351675);

    // Verify persisted virtualLastWarmAtMs keeps effectiveLastWarmAtMs fresh and exposes error + idleRemainingSec.
    const view = engine2.getConversationKeepAliveView({
      conversationId: 'conv-ledger',
      modelKey: 'gemini-4-neon',
      modelName: 'Gemini 4 Neon (High)',
      usedTokens: 300000,
      lastRequestAtMs: now - 15 * 60 * 1000,
      lastGen: { idx: 10, hitPct: 98.0 },
      recentTransitions: []
    }, { ...DEFAULT_SETTINGS, keepaliveEnabled: true, keepaliveMaxIdleMin: 45 }, null, now);

    assert.equal(view.effectiveLastWarmAtMs, now - 60_000);
    assert.equal(view.warmSource, 'probe');
    assert.equal(view.idleRemainingSec, 30 * 60);
    assert.equal(view.sessionProbeCount, 2);
    assert.equal(view.sessionProbeHitCount, 1);
    assert.equal(view.sessionProbeMissCount, 1);
    assert.equal(view.sessionProbeErrorCount, 1);
    assert.equal(view.sessionProbeCostUsd, 0.351675);
    assert.equal(view.lastError, 'Timed out waiting for keep-alive probe response');
    assert.equal(view.recentProbes.length, 3);
    assert.ok(view.estimatedHitProbeCostUsd > 0.04 && view.estimatedHitProbeCostUsd < 0.08);
    assert.ok(view.estimatedMissProbeCostUsd > 0.89 && view.estimatedMissProbeCostUsd < 0.92);

    // Verify a newer real user turn clears stale lastError & idle probeCount while preserving session ledger.
    const viewAfterReal = engine2.getConversationKeepAliveView({
      conversationId: 'conv-ledger',
      modelKey: 'gemini-4-neon',
      modelName: 'Gemini 4 Neon (High)',
      usedTokens: 305000,
      lastRequestAtMs: now + 5_000,
      lastGen: { idx: 11, hitPct: 99.0 },
      recentTransitions: []
    }, { ...DEFAULT_SETTINGS, keepaliveEnabled: true, keepaliveMaxIdleMin: 45 }, null, now + 6_000);

    assert.equal(viewAfterReal.lastError, '');
    assert.equal(viewAfterReal.convProbeCount, 0);
    assert.equal(viewAfterReal.sessionProbeCount, 2);
    assert.equal(viewAfterReal.sessionProbeCostUsd, 0.351675);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('isHubTarget matches Antigravity Hub pages and rejects local dev servers and swarm pages', () => {
  const mk = (url, title = '') => ({ type: 'page', url, title, webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/1' });
  assert.equal(isHubTarget(mk('https://127.0.0.1:57249/c/11111111-2222-3333-4444-555555555555?tab=agent-tab-5', 'Demo Project - Antigravity')), true);
  assert.equal(isHubTarget(mk('https://127.0.0.1:57249/', 'Antigravity')), true);
  assert.equal(isHubTarget(mk('https://127.0.0.1:57249/customizations', 'Customizations')), true);
  assert.equal(isHubTarget(mk('http://127.0.0.1:4173/', 'Local Vite App')), false);
  assert.equal(isHubTarget(mk('http://127.0.0.1:8787/', 'Local Dev Server')), false);
  assert.equal(isHubTarget(mk('http://127.0.0.1:4789/?conversationId=demo1234', 'Context · 182.9k')), false);
  assert.equal(isHubTarget(mk('https://127.0.0.1:57249/swarm/abc', 'Swarm - Antigravity')), false);
  assert.equal(isHubTarget({ ...mk('https://127.0.0.1:57249/c/abc', 'Antigravity'), type: 'iframe' }), false);
});

test('keep-alive rescue attribution strictly separates tool-saved cold reads from natural cache hits and computes net ROI', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-ka-rescue-'));
  try {
    const engine = createKeepAliveEngine({ dir });
    const t0 = 1_797_900_000_000;

    // Scenario 1: User idles 20 min (> 14m = 840s TTL); keep-alive probes at 6m, 12m, 18m; user returns at 20m and hits 300K cache!
    // Even if 2 extra tool calls already executed before ingestSnapshot polls, ONLY the returning turn (genIdx 50) is credited once.
    engine.recordProbeResult({
      conversationId: 'conv-rescue',
      modelKey: 'gemini-4-neon',
      modelName: 'Gemini 4 Neon (High)',
      mode: 'auto',
      gapSec: 360,
      hitPct: 99.3,
      cacheReadTokens: 300000,
      totalInput: 302000,
      outputTokens: 25,
      idleAnchorRealMs: t0,
      effectiveTtlSec: 840,
      nowMs: t0 + 360_000
    });
    engine.recordProbeResult({
      conversationId: 'conv-rescue',
      modelKey: 'gemini-4-neon',
      modelName: 'Gemini 4 Neon (High)',
      mode: 'auto',
      gapSec: 360,
      hitPct: 99.3,
      cacheReadTokens: 300000,
      totalInput: 302000,
      outputTokens: 25,
      idleAnchorRealMs: t0,
      effectiveTtlSec: 840,
      nowMs: t0 + 720_000
    });
    engine.recordProbeResult({
      conversationId: 'conv-rescue',
      modelKey: 'gemini-4-neon',
      modelName: 'Gemini 4 Neon (High)',
      mode: 'auto',
      gapSec: 360,
      hitPct: 99.3,
      cacheReadTokens: 300000,
      totalInput: 302000,
      outputTokens: 25,
      idleAnchorRealMs: t0,
      effectiveTtlSec: 840,
      nowMs: t0 + 1_080_000
    });

    const returnSnap = {
      conversationId: 'conv-rescue',
      modelKey: 'gemini-4-neon',
      modelName: 'Gemini 4 Neon (High)',
      usedTokens: 305000,
      lastRequestAtMs: t0 + 1_230_000,
      lastGen: { idx: 52, hitPct: 99.1, cacheReadTokens: 303000 },
      recentTransitions: [
        // The returning real turn at 20m (1200s > 840s TTL), spanning the reverted probes
        { genIdx: 50, modelKey: 'gemini-4-neon', modelName: 'Gemini 4 Neon (High)', gapSec: 1200, hitPct: 99.0, cacheReadTokens: 300000, totalInput: 303000, prevTimestampMs: t0, timestampMs: t0 + 1_200_000 },
        // Subsequent natural tool calls at +15s and +30s (must NOT be credited to keep-alive!)
        { genIdx: 51, modelKey: 'gemini-4-neon', modelName: 'Gemini 4 Neon (High)', gapSec: 15, hitPct: 99.1, cacheReadTokens: 301500, totalInput: 304000, prevTimestampMs: t0 + 1_200_000, timestampMs: t0 + 1_215_000 },
        { genIdx: 52, modelKey: 'gemini-4-neon', modelName: 'Gemini 4 Neon (High)', gapSec: 15, hitPct: 99.1, cacheReadTokens: 303000, totalInput: 305500, prevTimestampMs: t0 + 1_215_000, timestampMs: t0 + 1_230_000 }
      ]
    };

    const view1 = engine.getConversationKeepAliveView(returnSnap, DEFAULT_SETTINGS, null, t0 + 1_235_000);
    // 300K * ($3.00 - $0.15) / 1e6 = $0.855 saved on returning turn; 3 probes cost 3 * $0.051375 = $0.154125
    assert.equal(view1.sessionKeepaliveRescues, 1);
    assert.equal(view1.sessionKeepaliveSavedUsd, 0.855);
    assert.equal(view1.sessionProbeCostUsd, 0.154125);
    assert.equal(view1.sessionKeepaliveNetUsd, 0.700875);

    // Re-polling the same snapshot must NEVER double-count the rescue.
    const view1Again = engine.getConversationKeepAliveView(returnSnap, DEFAULT_SETTINGS, null, t0 + 1_240_000);
    assert.equal(view1Again.sessionKeepaliveRescues, 1);
    assert.equal(view1Again.sessionKeepaliveSavedUsd, 0.855);

    // Scenario 2: User idles only 8 min (480s <= 840s TTL) after 1 probe -> returning turn hit would have survived naturally -> $0 rescued!
    const t2 = t0 + 2_000_000;
    engine.recordProbeResult({
      conversationId: 'conv-early-return',
      modelKey: 'gemini-4-neon',
      modelName: 'Gemini 4 Neon (High)',
      mode: 'auto',
      gapSec: 360,
      hitPct: 99.3,
      cacheReadTokens: 300000,
      totalInput: 302000,
      outputTokens: 25,
      idleAnchorRealMs: t2,
      effectiveTtlSec: 840,
      nowMs: t2 + 360_000
    });
    const earlySnap = {
      conversationId: 'conv-early-return',
      modelKey: 'gemini-4-neon',
      modelName: 'Gemini 4 Neon (High)',
      usedTokens: 302000,
      lastRequestAtMs: t2 + 480_000,
      lastGen: { idx: 10, hitPct: 99.0, cacheReadTokens: 300000 },
      recentTransitions: [
        { genIdx: 10, modelKey: 'gemini-4-neon', modelName: 'Gemini 4 Neon (High)', gapSec: 480, hitPct: 99.0, cacheReadTokens: 300000, totalInput: 303000, prevTimestampMs: t2, timestampMs: t2 + 480_000 }
      ]
    };
    const viewEarly = engine.getConversationKeepAliveView(earlySnap, DEFAULT_SETTINGS, null, t2 + 485_000);
    assert.equal(viewEarly.sessionKeepaliveRescues, 0);
    assert.equal(viewEarly.sessionKeepaliveSavedUsd, 0);
    assert.equal(viewEarly.sessionKeepaliveNetUsd, -0.051375);

    // Reload from disk verifies rescue totals & net ROI persist cleanly across sidecar restart!
    const reloaded = createKeepAliveEngine({ dir });
    const summary = reloaded.getSummary(t2 + 490_000);
    assert.equal(summary.totals.totalKeepaliveRescues, 1);
    assert.equal(summary.totals.totalKeepaliveSavedUsd, 0.855);
    assert.equal(summary.totals.totalProbeCostUsd, 0.2055);
    assert.equal(summary.totals.totalKeepaliveNetUsd, 0.6495);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('trailing orphan keep-alive detection prevents stacking probes and never touches real user turns', () => {
  const home = mkdtempSync(join(tmpdir(), 'agy-cache-orphan-'));
  const prevAppData = process.env.ANTIGRAVITY_APP_DATA_DIR;
  try {
    process.env.ANTIGRAVITY_APP_DATA_DIR = join(home, '.gemini', 'antigravity');
    const convDir = join(process.env.ANTIGRAVITY_APP_DATA_DIR, 'conversations');
    mkdirSync(convDir, { recursive: true });
    const dbPath = join(convDir, 'conv-orphan.db');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB, step_payload BLOB); CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);');

    const t1 = 1798000000;
    const mkMeta = sec => encodeFieldBytes(8, encodeFieldVarint(1, sec));
    const mkGen = (inTok, cacheTok, stepIdx) => {
      const usage = Buffer.concat([encodeFieldVarint(2, inTok), encodeFieldVarint(3, 15), encodeFieldVarint(5, cacheTok), encodeFieldVarint(6, 24)]);
      const start = encodeFieldBytes(10, encodeFieldVarint(1, inTok + cacheTok));
      const chat = Buffer.concat([encodeFieldVarint(3, 1532), encodeFieldBytes(4, usage), encodeFieldBytes(9, start), encodeFieldBytes(21, Buffer.from('Gemini 4 Neon (High)'))]);
      return Buffer.concat([encodeFieldBytes(1, chat), encodeFieldVarint(2, stepIdx)]);
    };

    const insStep = db.prepare('INSERT INTO steps (idx, step_type, metadata, step_payload) VALUES (?, ?, ?, ?)');
    const insGen = db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)');
    const kaPrompt = Buffer.from('[cache-keepalive] Reply ONLY with a single dot: .', 'utf8');

    // Real user turn at steps 0..1
    insStep.run(0, 14, mkMeta(t1), Buffer.from('Normal user question mentioning [cache-keepalive]', 'utf8'));
    insStep.run(1, 15, mkMeta(t1 + 5), Buffer.from('Normal reply', 'utf8'));
    insGen.run(0, mkGen(100000, 0, 1));

    // Two un-reverted orphan keep-alive turns at steps 2..5
    insStep.run(2, 14, mkMeta(t1 + 400), kaPrompt);
    insStep.run(3, 15, mkMeta(t1 + 520), Buffer.from('.', 'utf8'));
    insGen.run(1, mkGen(2000, 98000, 3));
    insStep.run(4, 14, mkMeta(t1 + 900), kaPrompt);
    insStep.run(5, 15, mkMeta(t1 + 1020), Buffer.from('.', 'utf8'));
    insGen.run(2, mkGen(2000, 98000, 5));
    db.close();

    const reader = createSessionCacheReader(home);
    const snap = reader.readConversation('conv-orphan', { bypassCache: true });
    assert.equal(snap.trailingKeepaliveStartIdx, 2);
    assert.equal(snap.trailingKeepaliveCount, 2);
    assert.equal(snap.lastGen.isOrphanProbe, true);
    // Orphan probe savings must NOT inflate real session savedUsd or recentTransitions!
    assert.equal(snap.savedUsd, 0);
    assert.equal(snap.recentTransitions.length, 0);

    // Eligibility gate MUST block sending another probe while orphan turns are pending cleanup.
    const ev = evaluateKeepAliveEligibility({
      snapshot: snap,
      settings: DEFAULT_SETTINGS,
      modelEntry: { estimatedTtlSec: 540, currentIntervalSec: 360, breakerUntilMs: 0 },
      convRuntime: {},
      liveState: { status: 1, hasComposerDraft: false, canSend: true, canRevert: true },
      nowMs: (t1 + 1400) * 1000
    });
    assert.equal(ev.shouldProbe, false);
    assert.equal(ev.state, 'cleaning_up');

    // If a REAL user turn arrives after the orphan probe, trailingKeepaliveStartIdx MUST be null so we NEVER delete real user messages!
    const db2 = new DatabaseSync(dbPath);
    db2.prepare('INSERT INTO steps (idx, step_type, metadata, step_payload) VALUES (?, ?, ?, ?)').run(6, 14, mkMeta(t1 + 1500), Buffer.from('Real user follow-up', 'utf8'));
    db2.prepare('INSERT INTO steps (idx, step_type, metadata, step_payload) VALUES (?, ?, ?, ?)').run(7, 15, mkMeta(t1 + 1510), Buffer.from('Real answer', 'utf8'));
    db2.close();

    const snapAfterReal = reader.readConversation('conv-orphan', { bypassCache: true });
    assert.equal(snapAfterReal.trailingKeepaliveStartIdx, null);
    assert.equal(snapAfterReal.trailingKeepaliveCount, 0);
  } finally {
    if (prevAppData === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevAppData;
    rmSync(home, { recursive: true, force: true });
  }
});

test('inject-ui avoids MutationObserver self-trigger loop, ignores editor typing, and skips no-op DOM writes', async () => {
  const uiCode = readFileSync(join(__dirname, '..', 'sidecars', 'cache-monitor', 'inject-ui.js'), 'utf8');

  const observers = [];
  const metrics = {
    replaceChildren: 0,
    setAttribute: 0,
    textContentWrites: 0,
    getComputedStyle: 0,
    getClientRects: 0
  };

  function emitMutation(record) {
    if (!record?.target?.isConnected) return;
    if (!fakeDoc.body?.contains?.(record.target)) return;
    for (const obs of observers) {
      if (obs.active) obs.cb([record]);
    }
  }

  class FakeClassList {
    constructor(el) { this.el = el; this.set = new Set(); }
    toggle(name, force) {
      const want = force === undefined ? !this.set.has(name) : Boolean(force);
      if (want) this.set.add(name);
      else this.set.delete(name);
      this.el._className = [...this.set].join(' ');
      return want;
    }
    contains(name) { return this.set.has(name); }
  }

  class FakeElement {
    constructor(tagName, ownerDoc) {
      this.nodeType = 1;
      this.tagName = String(tagName).toUpperCase();
      this.ownerDocument = ownerDoc;
      this.parentElement = null;
      this.children = [];
      this.attrs = new Map();
      this.style = {};
      this._className = '';
      this._textContent = '';
      this.classList = new FakeClassList(this);
      this.listeners = new Map();
      this._display = '';
    }
    get parentNode() { return this.parentElement; }
    get childNodes() { return this.children; }
    get className() { return this._className; }
    set className(val) {
      this._className = String(val || '');
      this.classList.set = new Set(this._className.split(/\s+/).filter(Boolean));
    }
    get textContent() { return this._textContent; }
    set textContent(val) {
      const next = String(val ?? '');
      if (this.ownerDocument?.tracking && this.closest?.('[data-agy-ext-root="cache-tool"]')) {
        metrics.textContentWrites += 1;
      }
      this._textContent = next;
      emitMutation({ type: 'childList', target: this, addedNodes: [], removedNodes: [] });
    }
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === this.ownerDocument.documentElement) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    get nextSibling() {
      if (!this.parentElement) return null;
      const idx = this.parentElement.children.indexOf(this);
      return idx >= 0 ? (this.parentElement.children[idx + 1] || null) : null;
    }
    get nextElementSibling() { return this.nextSibling; }
    setAttribute(k, v) {
      if (this.ownerDocument?.tracking && this.closest?.('[data-agy-ext-root="cache-tool"]')) {
        metrics.setAttribute += 1;
      }
      this.attrs.set(k, String(v));
    }
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
    removeAttribute(k) { this.attrs.delete(k); }
    addEventListener(ev, fn) {
      if (!this.listeners.has(ev)) this.listeners.set(ev, new Set());
      this.listeners.get(ev).add(fn);
    }
    removeEventListener(ev, fn) { this.listeners.get(ev)?.delete(fn); }
    contains(node) {
      let cur = node;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    matches(selector) {
      return String(selector).split(',').map(s => s.trim()).filter(Boolean).some(part => {
        if (part.startsWith(':scope > ')) part = part.slice(9).trim();
        if (part.startsWith('.')) return this.classList.contains(part.slice(1));
        const attrEq = part.match(/^\[([^=\]]+)="([^"]*)"\]$/);
        if (attrEq) return this.getAttribute(attrEq[1]) === attrEq[2];
        const attrHas = part.match(/^\[([^=\]]+)\]$/);
        if (attrHas) return this.attrs.has(attrHas[1]);
        return this.tagName === part.toUpperCase();
      });
    }
    closest(selector) {
      let cur = this;
      while (cur) {
        if (cur.matches(selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    appendChild(child) {
      if (child.parentElement) child.remove();
      child.parentElement = this;
      this.children.push(child);
      emitMutation({ type: 'childList', target: this, addedNodes: [child], removedNodes: [] });
      return child;
    }
    append(...nodes) { for (const n of nodes) this.appendChild(n); }
    insertBefore(child, refNode) {
      if (child.parentElement) child.remove();
      child.parentElement = this;
      const idx = refNode ? this.children.indexOf(refNode) : -1;
      if (idx >= 0) this.children.splice(idx, 0, child);
      else this.children.push(child);
      emitMutation({ type: 'childList', target: this, addedNodes: [child], removedNodes: [] });
      return child;
    }
    replaceChildren(...nodes) {
      if (this.ownerDocument?.tracking && this.closest?.('[data-agy-ext-root="cache-tool"]')) {
        metrics.replaceChildren += 1;
      }
      const prev = [...this.children];
      for (const c of prev) c.parentElement = null;
      this.children = [];
      for (const n of nodes) {
        if (n.parentElement) n.remove();
        n.parentElement = this;
        this.children.push(n);
      }
      emitMutation({ type: 'childList', target: this, addedNodes: nodes, removedNodes: prev });
    }
    remove() {
      const parent = this.parentElement;
      if (!parent) return;
      const idx = parent.children.indexOf(this);
      if (idx >= 0) parent.children.splice(idx, 1);
      this.parentElement = null;
      emitMutation({ type: 'childList', target: parent, addedNodes: [], removedNodes: [this] });
    }
    querySelectorAll(selector) {
      const out = [];
      const scopeOnly = String(selector).trim().startsWith(':scope > ');
      const walk = node => {
        for (const c of node.children) {
          if (c.matches(selector)) out.push(c);
          if (!scopeOnly) walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    getClientRects() {
      if (this.ownerDocument?.tracking) metrics.getClientRects += 1;
      return [{ width: 150, height: 28 }];
    }
    getBoundingClientRect() { return { left: 580, top: 900, right: 644, bottom: 928, width: 64, height: 28 }; }
  }

  const fakeDoc = {
    hidden: false,
    tracking: false,
    documentElement: null,
    head: null,
    body: null,
    createElement(tag) { return new FakeElement(tag, fakeDoc); },
    createElementNS(_ns, tag) { return new FakeElement(tag, fakeDoc); },
    getElementById(id) {
      const all = fakeDoc.documentElement.querySelectorAll('*');
      return all.find(n => n.id === id) || null;
    },
    querySelectorAll(sel) { return fakeDoc.documentElement.querySelectorAll(sel); },
    querySelector(sel) { return fakeDoc.documentElement.querySelector(sel); },
    addEventListener() {},
    removeEventListener() {}
  };
  fakeDoc.documentElement = new FakeElement('html', fakeDoc);
  fakeDoc.head = new FakeElement('head', fakeDoc);
  fakeDoc.body = new FakeElement('body', fakeDoc);
  fakeDoc.documentElement.append(fakeDoc.head, fakeDoc.body);

  function buildComposer(convParent) {
    const card = fakeDoc.createElement('div');
    card.className = 'surface-composer-card';
    const editor = fakeDoc.createElement('div');
    editor.setAttribute('contenteditable', 'true');
    const flexRow = fakeDoc.createElement('div');
    flexRow._display = 'flex';
    const modelWrap = fakeDoc.createElement('div');
    const modelBtn = fakeDoc.createElement('button');
    modelBtn.setAttribute('data-testid', 'model-selector-trigger');
    modelBtn._textContent = 'Gemini Neon High';
    modelWrap.appendChild(modelBtn);
    flexRow.appendChild(modelWrap);
    card.append(editor, flexRow);
    convParent.appendChild(card);
    return { card, editor, flexRow, modelBtn };
  }

  const composer1 = buildComposer(fakeDoc.body);

  class FakeMutationObserver {
    constructor(cb) { this.cb = cb; this.active = false; observers.push(this); }
    observe() { this.active = true; }
    disconnect() { this.active = false; }
  }

  const nowMs = Date.now();
  const sandbox = {
    document: fakeDoc,
    window: {
      innerWidth: 1440,
      innerHeight: 960,
      addEventListener() {},
      removeEventListener() {}
    },
    location: { pathname: '/c/conv-stability-1' },
    MutationObserver: FakeMutationObserver,
    getComputedStyle(el) {
      if (fakeDoc.tracking) metrics.getComputedStyle += 1;
      return { display: el?._display || 'block' };
    },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Date,
    console,
    __agyCacheToolBoot: {
      version: '2.5.0',
      bundleHash: 'test-hash-1',
      globalSettings: { enabled: true, hideWhenCold: true, labelMode: 'countdown', ttlSec: 540, warnSec: 60 },
      conversationOverrides: {},
      prefs: { language: 'zh-CN', currency: { code: 'USD', symbol: '$', rate: 1, decimals: 2 } }
    }
  };
  sandbox.globalThis = sandbox;
  sandbox.__agyCacheToolHost = raw => {
    const req = JSON.parse(raw);
    if (req.method === 'state') {
      queueMicrotask(() => {
        sandbox.__agyCacheToolReceive?.(req.id, {
          ok: true,
          snapshot: {
            conversationId: 'conv-stability-1',
            usedTokens: 64000,
            modelName: 'Gemini Neon High',
            // Expired cache so countdown does not change between syncs.
            lastRequestAtMs: nowMs - 900_000,
            effectiveLastWarmAtMs: nowMs - 900_000,
            effectiveTtlSec: 540,
            keepalive: { state: 'already_expired', hasLearnedTtl: false }
          }
        });
      });
    }
  };

  vm.createContext(sandbox);
  vm.runInContext(uiCode, sandbox);
  try {
    await new Promise(r => setTimeout(r, 30));

    const mountedHost = composer1.flexRow.querySelector('[data-agy-ext-root="cache-tool"]');
    assert.ok(mountedHost, 'cache-tool should mount inside composer flex row');

    // Enable tracking AFTER initial mount & state hydration.
    fakeDoc.tracking = true;

    // 1. Wait across multiple 120ms debounce windows -> must NOT self-trigger any DOM writes or reflows!
    await new Promise(r => setTimeout(r, 420));
    assert.equal(metrics.replaceChildren, 0, 'idle must not rebuild SVG');
    assert.equal(metrics.textContentWrites, 0, 'idle must not rewrite label text');
    assert.equal(metrics.setAttribute, 0, 'idle must not rewrite trigger attributes');
    assert.equal(metrics.getComputedStyle, 0, 'idle must not call getComputedStyle');
    assert.equal(metrics.getClientRects, 0, 'idle must not call getClientRects');

    // 2. Simulate typing 25 paragraphs inside [contenteditable="true"] -> must be completely ignored!
    for (let i = 0; i < 25; i++) {
      const p = fakeDoc.createElement('p');
      p._textContent = `Long input paragraph ${i}`;
      composer1.editor.appendChild(p);
    }
    await new Promise(r => setTimeout(r, 200));
    assert.equal(metrics.replaceChildren, 0, 'typing in editor must not rebuild SVG');
    assert.equal(metrics.textContentWrites, 0, 'typing in editor must not rewrite label');
    assert.equal(metrics.getComputedStyle, 0, 'typing in editor must not force getComputedStyle');
    assert.equal(metrics.getClientRects, 0, 'typing in editor must not force getClientRects');

    // 3. Repeated no-op __agyCacheToolSync calls must still perform 0 DOM mutations and 0 anchor rescans!
    sandbox.__agyCacheToolSync({});
    sandbox.__agyCacheToolSync({});
    assert.equal(metrics.replaceChildren, 0);
    assert.equal(metrics.textContentWrites, 0);
    assert.equal(metrics.setAttribute, 0);
    assert.equal(metrics.getComputedStyle, 0);

    // 4. Real setting change (iconOnly: true) MUST update DOM cleanly.
    sandbox.__agyCacheToolSync({ settingsChanged: true, globalSettings: { iconOnly: true } });
    assert.equal(metrics.textContentWrites, 1, 'iconOnly toggle should update label text once');

    // 5. If host replaces the composer card, MutationObserver MUST detect removal and remount on the new composer!
    composer1.card.remove();
    const composer2 = buildComposer(fakeDoc.body);
    await new Promise(r => setTimeout(r, 180));
    const remounted = composer2.flexRow.querySelector('[data-agy-ext-root="cache-tool"]');
    assert.ok(remounted, 'cache-tool should remount when composer is replaced');
  } finally {
    sandbox.__agyCacheTool?.dispose?.();
  }
});
