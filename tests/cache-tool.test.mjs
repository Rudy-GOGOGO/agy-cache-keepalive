import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { createSettingsStore, DEFAULT_SETTINGS, isValidSetting } from '../sidecars/cache-monitor/settings.mjs';
import { createSessionCacheReader, matchPrice, normalizeModelKey } from '../sidecars/cache-monitor/session-cache.mjs';
import { createKeepAliveEngine, evaluateKeepAliveEligibility } from '../sidecars/cache-monitor/keepalive.mjs';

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
