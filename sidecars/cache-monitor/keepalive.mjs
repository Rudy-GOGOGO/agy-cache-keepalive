import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteJson, dataDirPath } from './settings.mjs';
import { estimateTurnCostUsd, matchPrice, normalizeModelKey } from './session-cache.mjs';

export const KEEPALIVE_MARKER = '[cache-keepalive]';
export const KEEPALIVE_PROMPT = `${KEEPALIVE_MARKER} Reply ONLY with a single dot: .`;

const MIN_INTERVAL_SEC = 90;
const ADAPTIVE_MAX_INTERVAL_SEC = 480;
const MANUAL_MAX_INTERVAL_SEC = 900;
const MIN_TTL_SEC = 180;
const MAX_TTL_SEC = 1200;
const DEFAULT_TTL_SEC = 540;
const DEFAULT_INTERVAL_SEC = 360;
const HIT_THRESHOLD_PCT = 75;
const MISS_THRESHOLD_PCT = 50;
const BREAKER_COOLDOWN_MS = 2 * 60 * 60 * 1000; // 2 hours
const MAX_SAMPLES_PER_MODEL = 40;
const MAX_INGESTED_CONVS = 120;
const MAX_PROBE_HISTORY = 60;
const MAX_PERSISTED_CONVS = 60;
const RELAX_STREAK_REQUIRED = 10;
const RELAX_COOLDOWN_MS = 30 * 60 * 1000;

const clamp = (val, lo, hi) => Math.max(lo, Math.min(hi, val));
const round6 = val => Math.round((Number(val) || 0) * 1e6) / 1e6;
const sleep = ms => new Promise(r => setTimeout(r, ms));

function defaultModelEntry(modelKey, modelName = '') {
  return {
    modelKey,
    modelName: modelName || modelKey,
    estimatedTtlSec: DEFAULT_TTL_SEC,
    currentIntervalSec: DEFAULT_INTERVAL_SEC,
    consecutiveMisses: 0,
    passiveMissStreak: 0,
    consecutiveHits: 0,
    postWarmMissStreak: 0,
    breakerUntilMs: 0,
    breakerReason: '',
    lastShrinkAtMs: 0,
    lastRelaxAtMs: 0,
    totalProbes: 0,
    successfulProbes: 0,
    failedProbes: 0,
    costTrackedProbes: 0,
    totalProbeOutputTokens: 0,
    totalProbeCacheReadTokens: 0,
    totalProbeUncachedInputTokens: 0,
    totalProbeCostUsd: 0,
    totalProbeHitCostUsd: 0,
    totalProbeMissCostUsd: 0,
    totalProbeCacheReadUsd: 0,
    totalProbeUncachedInputUsd: 0,
    totalProbeOutputUsd: 0,
    totalKeepaliveSavedUsd: 0,
    totalKeepaliveRescues: 0,
    samples: []
  };
}

function normalizeModelEntry(modelKey, raw = {}, nowMs = Date.now()) {
  const base = defaultModelEntry(modelKey, raw?.modelName);
  if (!raw || typeof raw !== 'object') return base;
  const breakerUntilMs = Number.isFinite(raw.breakerUntilMs) ? raw.breakerUntilMs : 0;
  const breakerExpired = breakerUntilMs > 0 && nowMs >= breakerUntilMs;
  const nonNegInt = v => (Number.isInteger(v) && v >= 0 ? v : 0);
  const nonNegUsd = v => (Number.isFinite(v) && v >= 0 ? round6(v) : 0);
  const entry = {
    ...base,
    modelName: typeof raw.modelName === 'string' && raw.modelName ? raw.modelName : base.modelName,
    estimatedTtlSec: Number.isFinite(raw.estimatedTtlSec) ? clamp(Math.round(raw.estimatedTtlSec), MIN_TTL_SEC, MAX_TTL_SEC) : base.estimatedTtlSec,
    currentIntervalSec: Number.isFinite(raw.currentIntervalSec) ? clamp(Math.round(raw.currentIntervalSec), MIN_INTERVAL_SEC, ADAPTIVE_MAX_INTERVAL_SEC) : base.currentIntervalSec,
    consecutiveMisses: nonNegInt(raw.consecutiveMisses),
    passiveMissStreak: nonNegInt(raw.passiveMissStreak),
    consecutiveHits: nonNegInt(raw.consecutiveHits),
    postWarmMissStreak: breakerExpired ? 0 : nonNegInt(raw.postWarmMissStreak),
    breakerUntilMs: breakerExpired ? 0 : breakerUntilMs,
    breakerReason: breakerExpired ? '' : (typeof raw.breakerReason === 'string' ? raw.breakerReason : ''),
    lastShrinkAtMs: Number.isFinite(raw.lastShrinkAtMs) ? raw.lastShrinkAtMs : 0,
    lastRelaxAtMs: Number.isFinite(raw.lastRelaxAtMs) ? raw.lastRelaxAtMs : 0,
    totalProbes: nonNegInt(raw.totalProbes),
    successfulProbes: nonNegInt(raw.successfulProbes),
    failedProbes: nonNegInt(raw.failedProbes),
    costTrackedProbes: nonNegInt(raw.costTrackedProbes),
    totalProbeOutputTokens: nonNegInt(raw.totalProbeOutputTokens),
    totalProbeCacheReadTokens: nonNegInt(raw.totalProbeCacheReadTokens),
    totalProbeUncachedInputTokens: nonNegInt(raw.totalProbeUncachedInputTokens),
    totalProbeCostUsd: nonNegUsd(raw.totalProbeCostUsd),
    totalProbeHitCostUsd: nonNegUsd(raw.totalProbeHitCostUsd),
    totalProbeMissCostUsd: nonNegUsd(raw.totalProbeMissCostUsd),
    totalProbeCacheReadUsd: nonNegUsd(raw.totalProbeCacheReadUsd),
    totalProbeUncachedInputUsd: nonNegUsd(raw.totalProbeUncachedInputUsd),
    totalProbeOutputUsd: nonNegUsd(raw.totalProbeOutputUsd),
    totalKeepaliveSavedUsd: nonNegUsd(raw.totalKeepaliveSavedUsd),
    totalKeepaliveRescues: nonNegInt(raw.totalKeepaliveRescues),
    samples: Array.isArray(raw.samples) ? raw.samples.slice(-MAX_SAMPLES_PER_MODEL) : []
  };
  if (entry.samples.length > 0) {
    entry.estimatedTtlSec = recomputeEstimatedTtl(entry, nowMs);
  }
  return entry;
}

function normalizeProbeEvent(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const ts = Number.isFinite(raw.ts) && raw.ts > 0 ? Math.round(raw.ts) : 0;
  const conversationId = typeof raw.conversationId === 'string' ? raw.conversationId.trim() : '';
  if (!ts || !conversationId) return null;
  const status = ['hit', 'miss', 'error'].includes(raw.status) ? raw.status : 'miss';
  return {
    ts,
    conversationId,
    modelKey: typeof raw.modelKey === 'string' ? raw.modelKey : '',
    modelName: typeof raw.modelName === 'string' ? raw.modelName : '',
    mode: raw.mode === 'manual' ? 'manual' : 'auto',
    status,
    gapSec: Number.isFinite(raw.gapSec) && raw.gapSec >= 0 ? Math.round(raw.gapSec) : 0,
    hitPct: Number.isFinite(raw.hitPct) ? Math.round(raw.hitPct * 10) / 10 : null,
    cacheReadTokens: Number.isFinite(raw.cacheReadTokens) && raw.cacheReadTokens >= 0 ? Math.round(raw.cacheReadTokens) : 0,
    uncachedInputTokens: Number.isFinite(raw.uncachedInputTokens) && raw.uncachedInputTokens >= 0 ? Math.round(raw.uncachedInputTokens) : 0,
    totalInput: Number.isFinite(raw.totalInput) && raw.totalInput >= 0 ? Math.round(raw.totalInput) : 0,
    outputTokens: Number.isFinite(raw.outputTokens) && raw.outputTokens >= 0 ? Math.round(raw.outputTokens) : 0,
    ttftMs: Number.isFinite(raw.ttftMs) && raw.ttftMs >= 0 ? Math.round(raw.ttftMs) : null,
    reverted: typeof raw.reverted === 'boolean' ? raw.reverted : null,
    costUsd: Number.isFinite(raw.costUsd) && raw.costUsd >= 0 ? round6(raw.costUsd) : 0,
    cacheReadUsd: Number.isFinite(raw.cacheReadUsd) && raw.cacheReadUsd >= 0 ? round6(raw.cacheReadUsd) : 0,
    uncachedInputUsd: Number.isFinite(raw.uncachedInputUsd) && raw.uncachedInputUsd >= 0 ? round6(raw.uncachedInputUsd) : 0,
    outputUsd: Number.isFinite(raw.outputUsd) && raw.outputUsd >= 0 ? round6(raw.outputUsd) : 0,
    error: typeof raw.error === 'string' ? raw.error : ''
  };
}

function computeRecentHitRatePct(samples) {
  if (!Array.isArray(samples) || samples.length === 0) return null;
  const recent = samples.slice(-20);
  const hits = recent.filter(s => Number(s.hitPct) >= HIT_THRESHOLD_PCT).length;
  return Math.round((hits / recent.length) * 1000) / 10;
}

export function recomputeEstimatedTtl(entry, nowMs = Date.now()) {
  const recent = (entry.samples || []).filter(s => nowMs - (s.ts || 0) <= 24 * 60 * 60 * 1000);
  if (!recent.length) return DEFAULT_TTL_SEC;

  const hitGaps = recent
    .filter(s => s.hitPct >= HIT_THRESHOLD_PCT && s.gapSec >= 60)
    .map(s => s.gapSec)
    .sort((a, b) => a - b);

  // Only let confirmed evictions cap TTL if they haven't been refuted by newer high-hit samples at >= 90% of that gap.
  const evictGaps = recent
    .filter(s => {
      if (!s.confirmedEvict || s.gapSec < 60) return false;
      const refutedByNewerHit = recent.some(
        other => other.ts > s.ts && other.hitPct >= HIT_THRESHOLD_PCT && other.gapSec >= s.gapSec * 0.9
      );
      return !refutedByNewerHit;
    })
    .map(s => s.gapSec)
    .sort((a, b) => a - b);

  // Recompute cleanly from DEFAULT_TTL_SEC without stale hysteresis so expired evictions recover automatically.
  let est = DEFAULT_TTL_SEC;
  if (hitGaps.length > 0) {
    // 90th percentile of observed hit gaps approximates the upper survival envelope without short-chat downward bias.
    const p90 = hitGaps[Math.min(hitGaps.length - 1, Math.floor(hitGaps.length * 0.9))];
    if (p90 > est) {
      est = Math.round(est * 0.35 + p90 * 1.05 * 0.65);
    }
  }
  if (evictGaps.length > 0) {
    const lowestEvict = evictGaps[0];
    const safeCap = Math.round(lowestEvict * 0.85);
    if (safeCap < est) {
      est = safeCap;
    }
  }
  return clamp(est, MIN_TTL_SEC, MAX_TTL_SEC);
}

/**
 * Pure eligibility evaluation for a conversation at a given timestamp.
 * Exported directly so unit tests can exhaustively verify every gate.
 */
export function evaluateKeepAliveEligibility({
  snapshot,
  settings,
  modelEntry,
  convRuntime,
  liveState,
  convOverrides = null,
  nowMs = Date.now()
}) {
  const adaptive = settings.keepaliveAdaptive !== false;
  const configuredTtlSec = Number(settings.ttlSec) || DEFAULT_TTL_SEC;
  const configuredManualIntervalSec = clamp(
    Number(settings.keepaliveIntervalSec) || DEFAULT_INTERVAL_SEC,
    MIN_INTERVAL_SEC,
    MANUAL_MAX_INTERVAL_SEC
  );
  const configuredAdaptiveIntervalSec = clamp(
    Number(settings.keepaliveIntervalSec) || DEFAULT_INTERVAL_SEC,
    MIN_INTERVAL_SEC,
    ADAPTIVE_MAX_INTERVAL_SEC
  );

  const hasLearnedTtl = Boolean(
    modelEntry
    && Number.isFinite(modelEntry.estimatedTtlSec)
    && ((modelEntry.samples?.length || 0) > 0 || modelEntry.estimatedTtlSec !== DEFAULT_TTL_SEC)
  );
  const effectiveTtlSec = adaptive && hasLearnedTtl
    ? modelEntry.estimatedTtlSec
    : configuredTtlSec;

  const hasAimdAdjustment = Boolean(
    modelEntry
    && Number.isFinite(modelEntry.currentIntervalSec)
    && (modelEntry.lastShrinkAtMs > 0 || modelEntry.lastRelaxAtMs > 0 || modelEntry.currentIntervalSec !== DEFAULT_INTERVAL_SEC)
  );
  const hasActiveShrink = Boolean(
    modelEntry
    && Number.isFinite(modelEntry.currentIntervalSec)
    && modelEntry.currentIntervalSec < DEFAULT_INTERVAL_SEC
  );
  const modelIntervalSec = hasAimdAdjustment
    ? clamp(modelEntry.currentIntervalSec, MIN_INTERVAL_SEC, ADAPTIVE_MAX_INTERVAL_SEC)
    : configuredAdaptiveIntervalSec;

  let effectiveIntervalSec;
  if (!adaptive) {
    effectiveIntervalSec = configuredManualIntervalSec;
  } else if (hasActiveShrink) {
    // Respect active AIMD eviction shrink while still honoring any stricter user ceiling.
    effectiveIntervalSec = Math.min(modelIntervalSec, configuredAdaptiveIntervalSec);
  } else if (configuredAdaptiveIntervalSec < DEFAULT_INTERVAL_SEC) {
    // User explicitly set a stricter ceiling (globally or per conversation).
    effectiveIntervalSec = Math.min(modelIntervalSec, configuredAdaptiveIntervalSec);
  } else if (hasAimdAdjustment && !convOverrides?.keepaliveIntervalSec) {
    effectiveIntervalSec = modelIntervalSec;
  } else {
    effectiveIntervalSec = Math.max(modelIntervalSec, configuredAdaptiveIntervalSec);
  }

  const lastRealMs = Number(snapshot?.lastRequestAtMs) || 0;
  const virtualWarmMs = Number(convRuntime?.virtualLastWarmAtMs) || 0;
  const effectiveLastWarmAtMs = Math.max(lastRealMs, virtualWarmMs);
  const maxIdleMin = Number(settings.keepaliveMaxIdleMin) || 25;
  const maxIdleMs = maxIdleMin * 60 * 1000;
  const idleRemainingSec = lastRealMs > 0 ? Math.max(0, Math.ceil((lastRealMs + maxIdleMs - nowMs) / 1000)) : null;
  const expiredCutoffSec = Math.round(Math.max(effectiveTtlSec * 1.25, effectiveIntervalSec * 1.15));
  const warmSource = virtualWarmMs > lastRealMs ? 'probe' : (lastRealMs > 0 ? 'real' : 'none');

  const base = {
    shouldProbe: false,
    state: 'idle',
    reason: '',
    hasLearnedTtl: Boolean(adaptive && hasLearnedTtl),
    effectiveTtlSec,
    effectiveIntervalSec,
    effectiveLastWarmAtMs: effectiveLastWarmAtMs > 0 ? effectiveLastWarmAtMs : null,
    warmSource,
    maxIdleMin,
    idleRemainingSec,
    expiredCutoffSec,
    nextProbeAtMs: null
  };

  // NOTE: UI pill visibility (`settings.enabled`) is intentionally decoupled from keep-alive.
  if (!settings.keepaliveEnabled) {
    return { ...base, state: 'disabled', reason: 'Keep-alive disabled' };
  }
  if (!snapshot?.conversationId || !(lastRealMs > 0) || !(snapshot.usedTokens > 0)) {
    return { ...base, state: 'cold', reason: 'No active cached context' };
  }
  if (convRuntime?.probing) {
    return { ...base, state: 'probing', reason: 'Probe in flight' };
  }
  if ((snapshot.trailingKeepaliveCount || 0) > 0 || convRuntime?.pendingCleanup) {
    return { ...base, state: 'cleaning_up', reason: 'Pending cleanup of previous keep-alive turn' };
  }
  if (modelEntry?.breakerUntilMs && nowMs < modelEntry.breakerUntilMs) {
    return {
      ...base,
      state: 'breaker',
      reason: modelEntry.breakerReason || 'Circuit breaker active'
    };
  }
  const minTokens = Number(settings.keepaliveMinContextTokens) || 32000;
  if (snapshot.usedTokens < minTokens) {
    return { ...base, state: 'below_min_tokens', reason: `Context below ${minTokens} tokens` };
  }

  if (nowMs - lastRealMs > maxIdleMs) {
    return { ...base, state: 'paused_afk', reason: 'Exceeded max idle window without user turn' };
  }

  // Ensure the expiry cutoff never deadlocks before the scheduled probe interval is reached.
  const sinceWarmSec = Math.max(0, Math.floor((nowMs - effectiveLastWarmAtMs) / 1000));
  if (sinceWarmSec >= expiredCutoffSec) {
    return { ...base, state: 'already_expired', reason: 'Cache already expired' };
  }

  const nextProbeAtMs = effectiveLastWarmAtMs + effectiveIntervalSec * 1000;
  if (nowMs < nextProbeAtMs) {
    return { ...base, state: 'armed', reason: 'Waiting for next interval', nextProbeAtMs };
  }

  // Live renderer safety gates.
  if (liveState) {
    if (liveState.status !== 1) {
      return { ...base, state: 'deferred_busy', reason: 'Conversation is running', nextProbeAtMs };
    }
    if (liveState.hasComposerDraft) {
      return { ...base, state: 'deferred_typing', reason: 'User has unsent draft in composer', nextProbeAtMs: nowMs + 30000 };
    }
    if (!liveState.canSend || !liveState.canRevert) {
      return { ...base, state: 'unavailable', reason: 'Renderer service unavailable', nextProbeAtMs };
    }
  }

  return {
    ...base,
    shouldProbe: true,
    state: 'due',
    reason: 'Keep-alive due',
    nextProbeAtMs
  };
}

export function createKeepAliveEngine({
  dir = dataDirPath(),
  onLog = () => {}
} = {}) {
  const statePath = join(dir, 'keepalive-state.json');
  const models = new Map();
  const convRuntime = new Map();
  const lastIngestedByConv = new Map();
  const seenTransitionKeys = new Set();
  let probeHistory = [];

  function defaultConvRuntime(convId) {
    return {
      probing: false,
      probeCount: 0,
      sessionProbeCount: 0,
      sessionProbeHitCount: 0,
      sessionProbeMissCount: 0,
      sessionProbeErrorCount: 0,
      sessionProbeCostUsd: 0,
      sessionKeepaliveSavedUsd: 0,
      sessionKeepaliveRescues: 0,
      idleAnchorRealMs: 0,
      idleWindowTtlSec: DEFAULT_TTL_SEC,
      awaitingRescueCheck: false,
      lastRescueAtMs: 0,
      lastRescueSavedUsd: 0,
      lastRescueRealGapSec: 0,
      virtualLastWarmAtMs: 0,
      lastProbeAtMs: 0,
      lastProbeEffectiveIntervalSec: DEFAULT_INTERVAL_SEC,
      lastProbeEffectiveTtlSec: DEFAULT_TTL_SEC,
      lastProbeStatus: '',
      lastProbeHitPct: null,
      lastProbeGapSec: null,
      lastProbeCacheReadTokens: null,
      lastProbeUncachedInputTokens: null,
      lastProbeOutputTokens: null,
      lastProbeCostUsd: null,
      lastProbeReverted: null,
      lastProbeSource: '',
      lastError: '',
      lastErrorAtMs: 0,
      pendingCleanup: null,
      awaitingPostWarmCheck: false,
      lastRealGenIdxSeen: -1,
      lastIngestedRealTs: lastIngestedByConv.get(convId) || 0
    };
  }

  function normalizePersistedConv(convId, raw = {}) {
    const base = defaultConvRuntime(convId);
    if (!raw || typeof raw !== 'object') return base;
    const nonNegInt = v => (Number.isInteger(v) && v >= 0 ? v : 0);
    const posMs = v => (Number.isFinite(v) && v > 0 ? Math.round(v) : 0);
    return {
      ...base,
      probeCount: nonNegInt(raw.probeCount),
      sessionProbeCount: nonNegInt(raw.sessionProbeCount),
      sessionProbeHitCount: nonNegInt(raw.sessionProbeHitCount),
      sessionProbeMissCount: nonNegInt(raw.sessionProbeMissCount),
      sessionProbeErrorCount: nonNegInt(raw.sessionProbeErrorCount),
      sessionProbeCostUsd: Number.isFinite(raw.sessionProbeCostUsd) && raw.sessionProbeCostUsd >= 0 ? round6(raw.sessionProbeCostUsd) : 0,
      sessionKeepaliveSavedUsd: Number.isFinite(raw.sessionKeepaliveSavedUsd) && raw.sessionKeepaliveSavedUsd >= 0 ? round6(raw.sessionKeepaliveSavedUsd) : 0,
      sessionKeepaliveRescues: nonNegInt(raw.sessionKeepaliveRescues),
      idleAnchorRealMs: posMs(raw.idleAnchorRealMs),
      idleWindowTtlSec: Number.isFinite(raw.idleWindowTtlSec) && raw.idleWindowTtlSec > 0 ? Math.round(raw.idleWindowTtlSec) : DEFAULT_TTL_SEC,
      awaitingRescueCheck: Boolean(raw.awaitingRescueCheck),
      lastRescueAtMs: posMs(raw.lastRescueAtMs),
      lastRescueSavedUsd: Number.isFinite(raw.lastRescueSavedUsd) && raw.lastRescueSavedUsd >= 0 ? round6(raw.lastRescueSavedUsd) : 0,
      lastRescueRealGapSec: nonNegInt(raw.lastRescueRealGapSec),
      virtualLastWarmAtMs: posMs(raw.virtualLastWarmAtMs),
      lastProbeAtMs: posMs(raw.lastProbeAtMs),
      lastProbeEffectiveIntervalSec: Number.isFinite(raw.lastProbeEffectiveIntervalSec) && raw.lastProbeEffectiveIntervalSec > 0 ? Math.round(raw.lastProbeEffectiveIntervalSec) : DEFAULT_INTERVAL_SEC,
      lastProbeEffectiveTtlSec: Number.isFinite(raw.lastProbeEffectiveTtlSec) && raw.lastProbeEffectiveTtlSec > 0 ? Math.round(raw.lastProbeEffectiveTtlSec) : DEFAULT_TTL_SEC,
      lastProbeStatus: ['hit', 'miss', 'error'].includes(raw.lastProbeStatus) ? raw.lastProbeStatus : '',
      lastProbeHitPct: Number.isFinite(raw.lastProbeHitPct) ? Math.round(raw.lastProbeHitPct * 10) / 10 : null,
      lastProbeGapSec: Number.isFinite(raw.lastProbeGapSec) && raw.lastProbeGapSec >= 0 ? Math.round(raw.lastProbeGapSec) : null,
      lastProbeCacheReadTokens: Number.isFinite(raw.lastProbeCacheReadTokens) && raw.lastProbeCacheReadTokens >= 0 ? Math.round(raw.lastProbeCacheReadTokens) : null,
      lastProbeUncachedInputTokens: Number.isFinite(raw.lastProbeUncachedInputTokens) && raw.lastProbeUncachedInputTokens >= 0 ? Math.round(raw.lastProbeUncachedInputTokens) : null,
      lastProbeOutputTokens: Number.isFinite(raw.lastProbeOutputTokens) && raw.lastProbeOutputTokens >= 0 ? Math.round(raw.lastProbeOutputTokens) : null,
      lastProbeCostUsd: Number.isFinite(raw.lastProbeCostUsd) && raw.lastProbeCostUsd >= 0 ? round6(raw.lastProbeCostUsd) : null,
      lastProbeReverted: typeof raw.lastProbeReverted === 'boolean' ? raw.lastProbeReverted : null,
      lastProbeSource: raw.lastProbeSource === 'manual' ? 'manual' : (raw.lastProbeSource === 'auto' ? 'auto' : ''),
      lastError: typeof raw.lastError === 'string' ? raw.lastError : '',
      lastErrorAtMs: posMs(raw.lastErrorAtMs),
      pendingCleanup: raw.pendingCleanup && typeof raw.pendingCleanup === 'object' && Number.isInteger(raw.pendingCleanup.targetRevertIdx) && raw.pendingCleanup.targetRevertIdx >= 0
        ? { targetRevertIdx: raw.pendingCleanup.targetRevertIdx, sentAtMs: posMs(raw.pendingCleanup.sentAtMs) }
        : null
    };
  }

  function loadState(nowMs = Date.now()) {
    if (!existsSync(statePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
      const rawModels = parsed?.models && typeof parsed.models === 'object' ? parsed.models : {};
      const isLegacyV1 = !parsed?.version || parsed.version < 2;
      for (const [k, v] of Object.entries(rawModels)) {
        // Strip legacy empty zombie "default" entries.
        if (!k || (k === 'default' && (!Array.isArray(v?.samples) || v.samples.length === 0) && !(v?.totalProbes > 0))) {
          continue;
        }
        const entry = normalizeModelEntry(k, v, nowMs);
        // Heal intervals poisoned by legacy v1 passive-miss shrink when empirical TTL is healthy.
        if (isLegacyV1 && entry.estimatedTtlSec >= 450 && entry.currentIntervalSec < 240) {
          entry.currentIntervalSec = DEFAULT_INTERVAL_SEC;
          entry.consecutiveMisses = 0;
          entry.passiveMissStreak = 0;
        }
        models.set(k, entry);
      }
      const rawIngested = parsed?.lastIngestedByConv && typeof parsed.lastIngestedByConv === 'object'
        ? parsed.lastIngestedByConv
        : {};
      for (const [cid, ts] of Object.entries(rawIngested)) {
        if (cid && Number.isFinite(ts) && ts > 0) {
          lastIngestedByConv.set(cid, Math.round(ts));
        }
      }
      const rawConvState = parsed?.convState && typeof parsed.convState === 'object'
        ? parsed.convState
        : {};
      for (const [cid, val] of Object.entries(rawConvState)) {
        if (!cid) continue;
        convRuntime.set(cid, normalizePersistedConv(cid, val));
      }
      if (Array.isArray(parsed?.probeHistory)) {
        probeHistory = parsed.probeHistory
          .map(normalizeProbeEvent)
          .filter(Boolean)
          .slice(-MAX_PROBE_HISTORY);
      }
    } catch {}
  }

  function persistState() {
    try {
      const ingestedEntries = [...lastIngestedByConv.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, MAX_INGESTED_CONVS);
      lastIngestedByConv.clear();
      const ingestedObj = {};
      for (const [cid, ts] of ingestedEntries) {
        lastIngestedByConv.set(cid, ts);
        ingestedObj[cid] = ts;
      }

      const convEntries = [...convRuntime.entries()]
        .filter(([, rt]) => (
          rt.virtualLastWarmAtMs > 0
          || rt.lastProbeAtMs > 0
          || rt.sessionProbeCount > 0
          || rt.sessionProbeErrorCount > 0
          || rt.lastError
          || rt.pendingCleanup
        ))
        .sort((a, b) => (
          Math.max(b[1].lastProbeAtMs || 0, b[1].virtualLastWarmAtMs || 0, b[1].lastErrorAtMs || 0)
          - Math.max(a[1].lastProbeAtMs || 0, a[1].virtualLastWarmAtMs || 0, a[1].lastErrorAtMs || 0)
        ))
        .slice(0, MAX_PERSISTED_CONVS);
      const convStateObj = {};
      for (const [cid, rt] of convEntries) {
        convStateObj[cid] = {
          probeCount: rt.probeCount,
          sessionProbeCount: rt.sessionProbeCount,
          sessionProbeHitCount: rt.sessionProbeHitCount,
          sessionProbeMissCount: rt.sessionProbeMissCount,
          sessionProbeErrorCount: rt.sessionProbeErrorCount,
          sessionProbeCostUsd: round6(rt.sessionProbeCostUsd),
          sessionKeepaliveSavedUsd: round6(rt.sessionKeepaliveSavedUsd),
          sessionKeepaliveRescues: rt.sessionKeepaliveRescues,
          idleAnchorRealMs: rt.idleAnchorRealMs,
          idleWindowTtlSec: rt.idleWindowTtlSec,
          awaitingRescueCheck: rt.awaitingRescueCheck,
          lastRescueAtMs: rt.lastRescueAtMs,
          lastRescueSavedUsd: round6(rt.lastRescueSavedUsd),
          lastRescueRealGapSec: rt.lastRescueRealGapSec,
          virtualLastWarmAtMs: rt.virtualLastWarmAtMs,
          lastProbeAtMs: rt.lastProbeAtMs,
          lastProbeEffectiveIntervalSec: rt.lastProbeEffectiveIntervalSec,
          lastProbeEffectiveTtlSec: rt.lastProbeEffectiveTtlSec,
          lastProbeStatus: rt.lastProbeStatus,
          lastProbeHitPct: rt.lastProbeHitPct,
          lastProbeGapSec: rt.lastProbeGapSec,
          lastProbeCacheReadTokens: rt.lastProbeCacheReadTokens,
          lastProbeUncachedInputTokens: rt.lastProbeUncachedInputTokens,
          lastProbeOutputTokens: rt.lastProbeOutputTokens,
          lastProbeCostUsd: rt.lastProbeCostUsd,
          lastProbeReverted: rt.lastProbeReverted,
          lastProbeSource: rt.lastProbeSource,
          lastError: rt.lastError,
          lastErrorAtMs: rt.lastErrorAtMs,
          pendingCleanup: rt.pendingCleanup || null
        };
      }

      const obj = {
        version: 3,
        updatedAt: new Date().toISOString(),
        models: {},
        lastIngestedByConv: ingestedObj,
        convState: convStateObj,
        probeHistory: probeHistory.slice(-MAX_PROBE_HISTORY)
      };
      for (const [k, v] of models.entries()) {
        if (!k || k === 'default') continue;
        obj.models[k] = v;
      }
      atomicWriteJson(statePath, obj);
    } catch {}
  }

  loadState();

  function getOrCreateModel(modelKey, modelName = '') {
    const key = String(modelKey || '').trim();
    if (!key || key === 'default') return null;
    let entry = models.get(key);
    if (!entry) {
      entry = defaultModelEntry(key, modelName);
      models.set(key, entry);
    } else if (modelName && entry.modelName === key) {
      entry.modelName = modelName;
    }
    return entry;
  }

  function getOrCreateConv(convId) {
    let rt = convRuntime.get(convId);
    if (!rt) {
      rt = defaultConvRuntime(convId);
      convRuntime.set(convId, rt);
    }
    return rt;
  }

  function pushProbeEvent(rawEvent) {
    const ev = normalizeProbeEvent(rawEvent);
    if (!ev) return null;
    probeHistory.push(ev);
    if (probeHistory.length > MAX_PROBE_HISTORY) {
      probeHistory = probeHistory.slice(-MAX_PROBE_HISTORY);
    }
    return ev;
  }

  function markTransitionSeen(key) {
    seenTransitionKeys.add(key);
    if (seenTransitionKeys.size > 400) {
      const firstKey = seenTransitionKeys.values().next().value;
      seenTransitionKeys.delete(firstKey);
    }
  }

  function recordObservation(
    modelKey,
    modelName,
    {
      gapSec,
      hitPct,
      source = 'probe',
      outputTokens = 0,
      cacheReadTokens = null,
      uncachedInputTokens = null,
      costBreakdown = null,
      nowMs = Date.now(),
      isPostWarmReal = false,
      adaptiveProbe = source === 'probe',
      deferPersist = false
    }
  ) {
    const entry = getOrCreateModel(modelKey, modelName);
    if (!entry) return null;

    // Auto-clear expired circuit breaker so postWarmMissStreak starts fresh after cooldown.
    if (entry.breakerUntilMs && nowMs >= entry.breakerUntilMs) {
      entry.breakerUntilMs = 0;
      entry.breakerReason = '';
      entry.postWarmMissStreak = 0;
    }

    const safeGapSec = Math.max(0, Math.round(gapSec || 0));
    const isHit = Number(hitPct) >= HIT_THRESHOLD_PCT;
    const isMiss = Number(hitPct) < MISS_THRESHOLD_PCT;
    let confirmedEvict = false;

    if (source === 'probe') {
      entry.totalProbes += 1;
      const safeOut = Math.max(0, Number(outputTokens) || 0);
      entry.totalProbeOutputTokens += safeOut;
      if (isHit) entry.successfulProbes += 1;
      const hasInputUsage = cacheReadTokens != null || uncachedInputTokens != null || costBreakdown != null;
      if (hasInputUsage) {
        const safeCache = Math.max(0, Number(cacheReadTokens) || 0);
        const safeUncached = Math.max(0, Number(uncachedInputTokens) || 0);
        const cost = costBreakdown || estimateTurnCostUsd(modelName || modelKey, {
          cacheReadTokens: safeCache,
          uncachedInputTokens: safeUncached,
          outputTokens: safeOut
        });
        entry.costTrackedProbes += 1;
        entry.totalProbeCacheReadTokens += safeCache;
        entry.totalProbeUncachedInputTokens += safeUncached;
        entry.totalProbeCacheReadUsd = round6(entry.totalProbeCacheReadUsd + cost.cacheReadUsd);
        entry.totalProbeUncachedInputUsd = round6(entry.totalProbeUncachedInputUsd + cost.uncachedInputUsd);
        entry.totalProbeOutputUsd = round6(entry.totalProbeOutputUsd + cost.outputUsd);
        entry.totalProbeCostUsd = round6(entry.totalProbeCostUsd + cost.totalUsd);
        if (isHit) {
          entry.totalProbeHitCostUsd = round6(entry.totalProbeHitCostUsd + cost.totalUsd);
        } else {
          entry.totalProbeMissCostUsd = round6(entry.totalProbeMissCostUsd + cost.totalUsd);
        }
      }
    }

    if (isHit) {
      entry.consecutiveMisses = 0;
      entry.passiveMissStreak = 0;
      if (isPostWarmReal) entry.postWarmMissStreak = 0;

      if (source === 'probe' && adaptiveProbe) {
        entry.consecutiveHits += 1;
        // Cautious AIMD upward relaxation after sustained clean streak.
        if (
          entry.consecutiveHits >= RELAX_STREAK_REQUIRED
          && nowMs - entry.lastShrinkAtMs >= RELAX_COOLDOWN_MS
          && nowMs - entry.lastRelaxAtMs >= RELAX_COOLDOWN_MS
        ) {
          const nextInterval = clamp(Math.round(entry.currentIntervalSec * 1.15), MIN_INTERVAL_SEC, ADAPTIVE_MAX_INTERVAL_SEC);
          if (nextInterval > entry.currentIntervalSec) {
            onLog(`AIMD relax [${entry.modelKey}]: ${entry.currentIntervalSec}s -> ${nextInterval}s after ${entry.consecutiveHits} hits`);
            entry.currentIntervalSec = nextInterval;
            entry.lastRelaxAtMs = nowMs;
            entry.consecutiveHits = 0;
          }
        }
      }
    } else if (isMiss) {
      entry.consecutiveHits = 0;

      if (isPostWarmReal) {
        // Post-warm real user turn missed within the warm window -> track upstream renewal support.
        entry.postWarmMissStreak += 1;
        if (entry.postWarmMissStreak >= 2) {
          confirmedEvict = true;
          entry.breakerUntilMs = nowMs + BREAKER_COOLDOWN_MS;
          entry.breakerReason = '上游似乎不再支持读续期（保活后真实请求连续未命中），已暂停 2 小时';
          entry.postWarmMissStreak = 0;
          entry.consecutiveMisses = 0;
          onLog(`Circuit breaker tripped [${entry.modelKey}]: ${entry.breakerReason}`);
        } else {
          onLog(`1-strike post-warm miss [${entry.modelKey}] (gap=${safeGapSec}s, hit=${hitPct}%): debounced`);
        }
      } else if (source === 'probe' && adaptiveProbe && safeGapSec <= entry.currentIntervalSec * 1.25) {
        // Only adaptive auto-probes failing within the current adaptive interval drive AIMD shrink / breaker!
        entry.consecutiveMisses += 1;
        if (entry.consecutiveMisses >= 2) {
          confirmedEvict = true;
          if (entry.currentIntervalSec > MIN_INTERVAL_SEC + 10) {
            const prev = entry.currentIntervalSec;
            entry.currentIntervalSec = clamp(Math.round(prev * 0.65), MIN_INTERVAL_SEC, ADAPTIVE_MAX_INTERVAL_SEC);
            entry.lastShrinkAtMs = nowMs;
            entry.consecutiveMisses = 0;
            onLog(`AIMD shrink [${entry.modelKey}]: 2-strike miss at gap=${safeGapSec}s, interval ${prev}s -> ${entry.currentIntervalSec}s`);
          } else {
            entry.breakerUntilMs = nowMs + BREAKER_COOLDOWN_MS;
            entry.breakerReason = `最短周期 (${entry.currentIntervalSec}s) 下仍连续未命中，已熔断保护 2 小时`;
            entry.consecutiveMisses = 0;
            onLog(`Circuit breaker tripped [${entry.modelKey}]: ${entry.breakerReason}`);
          }
        } else {
          onLog(`1-strike miss [${entry.modelKey}] (gap=${safeGapSec}s, hit=${hitPct}%): debounced as possible replica hop`);
        }
      } else {
        // Passive real turns, manual probes, non-adaptive fixed-interval probes, or over-gap misses:
        // NEVER shrink shared AIMD interval or trip breaker; only feed 2-strike debounced TTL estimation.
        entry.passiveMissStreak += 1;
        if (entry.passiveMissStreak >= 2) {
          confirmedEvict = true;
          entry.passiveMissStreak = 0;
        }
      }
    }

    entry.samples.push({
      ts: nowMs,
      gapSec: safeGapSec,
      hitPct: Number(hitPct) || 0,
      source,
      confirmedEvict
    });
    if (entry.samples.length > MAX_SAMPLES_PER_MODEL) {
      entry.samples = entry.samples.slice(-MAX_SAMPLES_PER_MODEL);
    }

    entry.estimatedTtlSec = recomputeEstimatedTtl(entry, nowMs);

    // Self-heal currentIntervalSec back toward DEFAULT_INTERVAL_SEC when newer hits prove
    // upstream TTL cleanly recovered above a previously shrunk interval (upward relaxation past
    // DEFAULT_INTERVAL_SEC still requires the full 10-hit probe streak).
    if (
      isHit
      && entry.currentIntervalSec < DEFAULT_INTERVAL_SEC
      && entry.consecutiveMisses === 0
      && safeGapSec >= entry.currentIntervalSec
      && nowMs - entry.lastShrinkAtMs >= RELAX_COOLDOWN_MS
      && nowMs - entry.lastRelaxAtMs >= RELAX_COOLDOWN_MS
    ) {
      const targetInterval = clamp(Math.round(entry.estimatedTtlSec * 0.72), MIN_INTERVAL_SEC, DEFAULT_INTERVAL_SEC);
      if (targetInterval > entry.currentIntervalSec + 20) {
        const nextInterval = clamp(Math.round(entry.currentIntervalSec * 0.5 + targetInterval * 0.5), MIN_INTERVAL_SEC, DEFAULT_INTERVAL_SEC);
        if (nextInterval > entry.currentIntervalSec) {
          onLog(`AIMD recover [${entry.modelKey}]: ${entry.currentIntervalSec}s -> ${nextInterval}s (TTL ~${entry.estimatedTtlSec}s, hit gap=${safeGapSec}s)`);
          entry.currentIntervalSec = nextInterval;
          entry.lastRelaxAtMs = nowMs;
        }
      }
    }

    if (!deferPersist) persistState();
    return entry;
  }

  function ingestSnapshot(snapshot, nowMs = Date.now()) {
    if (!snapshot?.conversationId) return;
    const rt = getOrCreateConv(snapshot.conversationId);
    // CRITICAL: Never ingest SQLite transitions while our own keep-alive probe is in flight,
    // otherwise the transient pre-revert probe row gets double-counted as both "real" and "probe"!
    if (rt.probing) return;

    let dirty = false;
    const prevIngestedTs = Math.max(rt.lastIngestedRealTs || 0, lastIngestedByConv.get(snapshot.conversationId) || 0);
    let maxIngestedTs = prevIngestedTs;

    // Detect if a new REAL user turn arrived after our keep-alive probe!
    // Never treat an un-reverted orphan keep-alive probe as a real user turn.
    const hasOrphanTail = Boolean(snapshot.lastGen?.isOrphanProbe || (snapshot.trailingKeepaliveCount || 0) > 0);
    const lastIdx = snapshot.lastGen?.idx ?? -1;
    if (!hasOrphanTail && rt.awaitingPostWarmCheck && lastIdx > rt.lastRealGenIdxSeen && snapshot.lastRequestAtMs > rt.lastProbeAtMs + 2500) {
      const gapSec = Math.max(1, Math.round((snapshot.lastRequestAtMs - rt.lastProbeAtMs) / 1000));
      const postWarmMaxGap = Math.max(
        60,
        Math.min(rt.lastProbeEffectiveIntervalSec || DEFAULT_INTERVAL_SEC, Math.round((rt.lastProbeEffectiveTtlSec || DEFAULT_TTL_SEC) * 0.9))
      );
      rt.awaitingPostWarmCheck = false;
      rt.probeCount = 0; // Reset idle probe counter on real user interaction

      // Always mark this turn seen BEFORE iterating recentTransitions to prevent double-counting with SQLite's pre-probe gap!
      markTransitionSeen(`${snapshot.conversationId}:${lastIdx}:${snapshot.lastRequestAtMs}`);
      if (snapshot.lastRequestAtMs > maxIngestedTs) maxIngestedTs = snapshot.lastRequestAtMs;

      if (gapSec <= postWarmMaxGap) {
        const res = recordObservation(snapshot.modelKey, snapshot.modelName, {
          gapSec,
          hitPct: snapshot.lastGen?.hitPct ?? 0,
          source: 'real',
          isPostWarmReal: true,
          adaptiveProbe: false,
          nowMs: snapshot.lastRequestAtMs,
          deferPersist: true
        });
        if (res) dirty = true;
      }
    }
    if (lastIdx > rt.lastRealGenIdxSeen) {
      rt.lastRealGenIdxSeen = lastIdx;
    }

    // Evaluate whether keep-alive actually rescued a returning real user turn from a cold read.
    // Strict accounting: only credit when (1) returning turn hit cache >= 75%, (2) total real-to-real idle gap
    // exceeded the baseline TTL (would have expired without keep-alive), and (3) return arrived within the post-probe warm window.
    if (!hasOrphanTail && rt.awaitingRescueCheck && rt.lastProbeAtMs > 0 && snapshot.lastRequestAtMs && snapshot.lastRequestAtMs > rt.lastProbeAtMs + 2500) {
      let returnTurn = null;
      for (const tr of snapshot.recentTransitions || []) {
        if (tr.timestampMs > rt.lastProbeAtMs + 2500 && (!tr.prevTimestampMs || tr.prevTimestampMs <= rt.lastProbeAtMs)) {
          returnTurn = tr;
          break;
        }
      }
      if (!returnTurn && snapshot.lastGen) {
        returnTurn = {
          timestampMs: snapshot.lastRequestAtMs,
          prevTimestampMs: rt.idleAnchorRealMs || 0,
          hitPct: snapshot.lastGen.hitPct ?? 0,
          cacheReadTokens: snapshot.lastGen.cacheReadTokens || 0,
          modelKey: snapshot.modelKey,
          modelName: snapshot.modelName
        };
      }
      rt.awaitingRescueCheck = false;
      if (returnTurn) {
        const anchorMs = rt.idleAnchorRealMs || returnTurn.prevTimestampMs || 0;
        const realGapSec = anchorMs > 0 ? Math.max(0, Math.round((returnTurn.timestampMs - anchorMs) / 1000)) : 0;
        const postProbeGapSec = Math.max(0, Math.round((returnTurn.timestampMs - rt.lastProbeAtMs) / 1000));
        const baselineTtlSec = rt.idleWindowTtlSec || DEFAULT_TTL_SEC;
        const postProbeMaxSec = Math.round(baselineTtlSec * 1.25);
        if (
          Number(returnTurn.hitPct) >= HIT_THRESHOLD_PCT
          && (Number(returnTurn.cacheReadTokens) || 0) > 0
          && realGapSec > baselineTtlSec
          && postProbeGapSec <= postProbeMaxSec
        ) {
          const price = matchPrice(returnTurn.modelName || snapshot.modelName || snapshot.modelKey || '');
          const rescuedUsd = price.input > price.cache
            ? round6((Number(returnTurn.cacheReadTokens) * (price.input - price.cache)) / 1e6)
            : 0;
          if (rescuedUsd > 0) {
            rt.sessionKeepaliveSavedUsd = round6(rt.sessionKeepaliveSavedUsd + rescuedUsd);
            rt.sessionKeepaliveRescues += 1;
            rt.lastRescueAtMs = returnTurn.timestampMs;
            rt.lastRescueSavedUsd = rescuedUsd;
            rt.lastRescueRealGapSec = realGapSec;
            const modelEntry = getOrCreateModel(returnTurn.modelKey || snapshot.modelKey, returnTurn.modelName || snapshot.modelName);
            if (modelEntry) {
              modelEntry.totalKeepaliveSavedUsd = round6((modelEntry.totalKeepaliveSavedUsd || 0) + rescuedUsd);
              modelEntry.totalKeepaliveRescues = (modelEntry.totalKeepaliveRescues || 0) + 1;
            }
            onLog(`Keep-alive rescue ${snapshot.conversationId.slice(0, 8)}: realGap=${realGapSec}s > ttl=${baselineTtlSec}s, hit=${returnTurn.hitPct}%, saved=$${rescuedUsd.toFixed(4)}`);
          }
        }
      }
      rt.idleAnchorRealMs = 0;
      dirty = true;
    }

    // Clear stale idle probe count & error once the user sends a newer real turn.
    if (snapshot.lastRequestAtMs && rt.lastProbeAtMs && snapshot.lastRequestAtMs > rt.lastProbeAtMs + 2500) {
      if (rt.probeCount > 0) {
        rt.probeCount = 0;
        dirty = true;
      }
      if (rt.lastError && snapshot.lastRequestAtMs > (rt.lastErrorAtMs || 0) + 2500) {
        rt.lastError = '';
        rt.lastErrorAtMs = 0;
        dirty = true;
      }
    }

    for (const tr of snapshot.recentTransitions || []) {
      if (tr.timestampMs <= prevIngestedTs) continue;
      // Skip any transition timestamp falling within 5s of our own probe completion window.
      if (rt.lastProbeAtMs && Math.abs(tr.timestampMs - rt.lastProbeAtMs) <= 5000) continue;
      // Skip transitions whose [prevTimestampMs, timestampMs] spans a reverted probe (SQLite gapSec ignores the reverted probe).
      if (rt.lastProbeAtMs && tr.prevTimestampMs && tr.prevTimestampMs <= rt.lastProbeAtMs && tr.timestampMs >= rt.lastProbeAtMs) {
        if (tr.timestampMs > maxIngestedTs) maxIngestedTs = tr.timestampMs;
        continue;
      }
      const key = `${snapshot.conversationId}:${tr.genIdx}:${tr.timestampMs}`;
      if (seenTransitionKeys.has(key)) continue;
      markTransitionSeen(key);
      if (tr.timestampMs > maxIngestedTs) maxIngestedTs = tr.timestampMs;

      // Only learn passively from transitions within the last 6 hours and <= 2h gap to avoid stale history bias.
      if (nowMs - tr.timestampMs <= 6 * 60 * 60 * 1000 && tr.gapSec <= 7200) {
        const res = recordObservation(tr.modelKey, tr.modelName, {
          gapSec: tr.gapSec,
          hitPct: tr.hitPct,
          source: 'real',
          adaptiveProbe: false,
          nowMs: tr.timestampMs,
          deferPersist: true
        });
        if (res) dirty = true;
      }
    }

    if (maxIngestedTs > prevIngestedTs) {
      rt.lastIngestedRealTs = maxIngestedTs;
      lastIngestedByConv.set(snapshot.conversationId, maxIngestedTs);
      dirty = true;
    }
    if (dirty) persistState();
  }

  function getConversationKeepAliveView(snapshot, settings, liveState = null, nowMs = Date.now(), convOverrides = null) {
    if (!snapshot?.conversationId) return null;
    ingestSnapshot(snapshot, nowMs);
    const modelKey = snapshot.modelKey && snapshot.modelKey !== 'default' ? snapshot.modelKey : '';
    // Read-only lookup: never pollute `models` map with empty or zombie "default" entries.
    const modelEntry = modelKey ? (models.get(modelKey) || null) : null;
    const rt = getOrCreateConv(snapshot.conversationId);
    const evalRes = evaluateKeepAliveEligibility({
      snapshot,
      settings,
      modelEntry,
      convRuntime: rt,
      liveState,
      convOverrides,
      nowMs
    });
    const usedTok = Math.max(0, Number(snapshot.usedTokens) || 0);
    const modelForPrice = modelEntry?.modelName || snapshot.modelName || modelKey || '';
    const estUncached = usedTok > 0 ? Math.min(usedTok, Math.max(1500, Math.round(usedTok * 0.015))) : 0;
    const estCache = Math.max(0, usedTok - estUncached);
    const estimatedHitProbeCostUsd = usedTok > 0
      ? estimateTurnCostUsd(modelForPrice, { cacheReadTokens: estCache, uncachedInputTokens: estUncached, outputTokens: 25 }).totalUsd
      : 0;
    const estimatedMissProbeCostUsd = usedTok > 0
      ? estimateTurnCostUsd(modelForPrice, { cacheReadTokens: 0, uncachedInputTokens: usedTok, outputTokens: 25 }).totalUsd
      : 0;
    const convRecentProbes = [];
    for (let i = probeHistory.length - 1; i >= 0 && convRecentProbes.length < 5; i--) {
      if (probeHistory[i].conversationId === snapshot.conversationId) {
        convRecentProbes.push(probeHistory[i]);
      }
    }
    return {
      ...evalRes,
      modelKey: modelEntry?.modelKey || modelKey || 'default',
      modelName: modelForPrice,
      recentHitRatePct: modelEntry ? computeRecentHitRatePct(modelEntry.samples) : null,
      sampleCount: modelEntry?.samples?.length || 0,
      consecutiveMisses: modelEntry?.consecutiveMisses || 0,
      breakerUntilMs: modelEntry?.breakerUntilMs || 0,
      breakerReason: modelEntry?.breakerReason || '',
      totalProbes: modelEntry?.totalProbes || 0,
      convProbeCount: rt.probeCount,
      sessionProbeCount: rt.sessionProbeCount,
      sessionProbeHitCount: rt.sessionProbeHitCount,
      sessionProbeMissCount: rt.sessionProbeMissCount,
      sessionProbeErrorCount: rt.sessionProbeErrorCount,
      sessionProbeCostUsd: round6(rt.sessionProbeCostUsd),
      sessionKeepaliveSavedUsd: round6(rt.sessionKeepaliveSavedUsd),
      sessionKeepaliveRescues: rt.sessionKeepaliveRescues,
      sessionKeepaliveNetUsd: round6(rt.sessionKeepaliveSavedUsd - rt.sessionProbeCostUsd),
      lastRescueAtMs: rt.lastRescueAtMs || null,
      lastRescueSavedUsd: round6(rt.lastRescueSavedUsd),
      lastRescueRealGapSec: rt.lastRescueRealGapSec || 0,
      lastProbeAtMs: rt.lastProbeAtMs || null,
      lastProbeStatus: rt.lastProbeStatus || '',
      lastProbeHitPct: rt.lastProbeHitPct,
      lastProbeGapSec: rt.lastProbeGapSec,
      lastProbeCacheReadTokens: rt.lastProbeCacheReadTokens,
      lastProbeUncachedInputTokens: rt.lastProbeUncachedInputTokens,
      lastProbeOutputTokens: rt.lastProbeOutputTokens,
      lastProbeCostUsd: rt.lastProbeCostUsd,
      lastProbeReverted: rt.lastProbeReverted,
      lastError: rt.lastError || '',
      lastErrorAtMs: rt.lastErrorAtMs || null,
      estimatedHitProbeCostUsd,
      estimatedMissProbeCostUsd,
      recentProbes: convRecentProbes
    };
  }

  function augmentSnapshot(snapshot, settings, liveState = null, nowMs = Date.now(), convOverrides = null) {
    if (!snapshot) return null;
    const ka = getConversationKeepAliveView(snapshot, settings, liveState, nowMs, convOverrides);
    return {
      ...snapshot,
      effectiveLastWarmAtMs: ka?.effectiveLastWarmAtMs || snapshot.lastRequestAtMs,
      effectiveTtlSec: ka?.effectiveTtlSec || settings.ttlSec,
      keepalive: ka
    };
  }

  async function inspectRendererLiveState(client, convId) {
    const expr = `(() => {
      const el = document.querySelector('[aria-label="Message input"],[data-agy-original-aria-label="Message input"]') || document.querySelector('#root')?.firstElementChild;
      const fKey = el && Object.keys(el).find(k => k.startsWith('__reactFiber$'));
      let node = el?.[fKey], svc = null, stepHandler = null, store = null;
      while (node) {
        if (node.tag === 10) {
          const v = node.memoizedProps?.value;
          if (!svc && typeof v?.sendUserCascadeMessage === 'function') svc = v;
          if (!stepHandler && typeof v?.stepHandler?.revertToIndex === 'function') stepHandler = v.stepHandler;
          if (!store && typeof v?.store?.getState === 'function') store = v.store;
        }
        node = node.return;
      }
      const st = store?.getState?.();
      const summary = st?.trajectorySummaries?.summaries?.[${JSON.stringify(convId)}];
      const m = location.pathname.match(/^\\/(?:c|conversation|conversations)\\/([a-zA-Z0-9_-]+)/);
      const isFocusedConv = Boolean(m && m[1] === ${JSON.stringify(convId)});
      let hasComposerDraft = false;
      if (isFocusedConv) {
        const ce = document.querySelector('[data-testid="conversation-view"] [data-testid="agent-input-box"] [contenteditable="true"],[data-testid="agent-input-box"] [contenteditable="true"]');
        const txt = String(ce?.innerText ?? ce?.textContent ?? '').trim();
        hasComposerDraft = txt.length > 0;
      }
      const selectedModel = st?.modelSelection?.byConversation?.[${JSON.stringify(convId)}]?.model || st?.modelSelection?.default?.model || null;
      const title = typeof summary?.summary === 'string' && summary.summary.trim()
        ? summary.summary.trim()
        : (typeof summary?.title === 'string' && summary.title.trim() ? summary.title.trim() : '');
      return {
        hasSummary: Boolean(summary),
        title,
        status: summary?.status ?? null,
        stepCount: summary?.stepCount ?? null,
        isFocusedConv,
        hasComposerDraft,
        selectedModel,
        canSend: typeof svc?.sendUserCascadeMessage === 'function',
        canRevert: typeof stepHandler?.revertToIndex === 'function'
      };
    })()`;
    const res = await client.send('Runtime.evaluate', { expression: expr, returnByValue: true }, 6000);
    return res?.result?.value || null;
  }

  async function revertToStepIndex(client, convId, targetIdx) {
    if (!Number.isInteger(targetIdx) || targetIdx < 0) return false;
    const revExpr = `(async () => {
      const el = document.querySelector('[aria-label="Message input"],[data-agy-original-aria-label="Message input"]') || document.querySelector('#root')?.firstElementChild;
      let node = el?.[Object.keys(el).find(k => k.startsWith('__reactFiber$'))], stepHandler = null;
      while (node) {
        if (node.tag === 10 && typeof node.memoizedProps?.value?.stepHandler?.revertToIndex === 'function') { stepHandler = node.memoizedProps.value.stepHandler; break; }
        node = node.return;
      }
      if (!stepHandler) throw new Error('revertToIndex unavailable');
      await stepHandler.revertToIndex(${JSON.stringify(convId)}, ${targetIdx}, { conversationOnly: true });
      return true;
    })()`;
    const revRes = await client.send('Runtime.evaluate', { expression: revExpr, awaitPromise: true, returnByValue: true }, 15000);
    return !revRes?.exceptionDetails;
  }

  async function tryRevertProbeSteps(client, convId, stepsBefore, stepsDuring, trailingStartIdx = null) {
    if (!(stepsBefore > 0)) return false;
    const verifiedByPayload = trailingStartIdx != null && trailingStartIdx === stepsBefore;
    const verifiedByExactDelta = trailingStartIdx == null && stepsDuring === stepsBefore + 2;
    if (!verifiedByPayload && !verifiedByExactDelta) return false;
    return revertToStepIndex(client, convId, stepsBefore - 1);
  }

  async function cleanupOrphanProbes({ client, convId, sessionReader, onBroadcast = () => {} }) {
    const rt = getOrCreateConv(convId);
    if (rt.probing) return { cleaned: false, count: 0 };
    const snap = sessionReader.readConversation(convId, { bypassCache: true });
    if (!snap) return { cleaned: false, count: 0 };

    const startIdx = snap.trailingKeepaliveStartIdx;
    const count = snap.trailingKeepaliveCount || 0;
    if (startIdx == null || !(startIdx > 0) || !(count > 0)) {
      if (rt.pendingCleanup && Date.now() - (rt.pendingCleanup.sentAtMs || 0) > 15000) {
        // Conversation either already reverted or user sent a newer real turn after it; stop blocking.
        rt.pendingCleanup = null;
        persistState();
      }
      return { cleaned: false, count: 0 };
    }

    const live = await inspectRendererLiveState(client, convId).catch(() => null);
    if (!live?.canRevert || live.status !== 1) {
      return { cleaned: false, count: 0, deferred: true };
    }

    const reverted = await revertToStepIndex(client, convId, startIdx - 1).catch(() => false);
    if (reverted) {
      rt.pendingCleanup = null;
      persistState();
      onLog(`Cleaned up ${count} orphan keep-alive turn(s) on ${convId.slice(0, 8)} (reverted to step ${startIdx - 1})`);
      onBroadcast();
      return { cleaned: true, count };
    }
    return { cleaned: false, count: 0 };
  }

  async function executeProbe({
    client,
    convId,
    sessionReader,
    settings,
    convOverrides = null,
    manual = false,
    onBroadcast = () => {},
    onProbeState = null
  }) {
    const rt = getOrCreateConv(convId);
    if (rt.probing) return { ok: false, error: 'Probe already in progress' };

    let preSnap = sessionReader.readConversation(convId, { bypassCache: true });
    if (!preSnap) return { ok: false, error: 'Conversation DB unavailable' };

    if ((preSnap.trailingKeepaliveCount || 0) > 0) {
      await cleanupOrphanProbes({ client, convId, sessionReader, onBroadcast });
      preSnap = sessionReader.readConversation(convId, { bypassCache: true });
      if (!preSnap) return { ok: false, error: 'Conversation DB unavailable' };
      if ((preSnap.trailingKeepaliveCount || 0) > 0) {
        return { ok: false, error: 'Previous keep-alive turn still pending cleanup' };
      }
    }

    const live = await inspectRendererLiveState(client, convId);
    if (!live?.canSend || !live?.canRevert) {
      return { ok: false, error: 'Antigravity conversation service unavailable' };
    }
    if (live.status !== 1) {
      return { ok: false, error: 'Conversation is currently running' };
    }
    if (!manual && live.hasComposerDraft) {
      return { ok: false, error: 'Deferred: user has active composer draft' };
    }

    const modelEnum = preSnap.modelEnum || live.selectedModel;
    if (!modelEnum) {
      return { ok: false, error: 'Cannot determine conversation modelEnum' };
    }

    const stepsBefore = preSnap.stepCount;
    const gensBefore = preSnap.genCount;
    const rawGensBefore = preSnap.rawGenCount ?? preSnap.genCount;
    const modelKey = preSnap.modelKey || normalizeModelKey(preSnap.modelName, modelEnum);
    const prevWarmMs = Math.max(preSnap.lastRequestAtMs || 0, rt.virtualLastWarmAtMs || 0);
    const gapSec = prevWarmMs > 0 ? Math.max(1, Math.round((Date.now() - prevWarmMs) / 1000)) : 0;
    const preEval = evaluateKeepAliveEligibility({
      snapshot: preSnap,
      settings,
      modelEntry: models.get(modelKey) || null,
      convRuntime: rt,
      liveState: live,
      convOverrides,
      nowMs: Date.now()
    });

    rt.probing = true;
    rt.lastError = '';
    onBroadcast();

    if (typeof onProbeState === 'function') {
      await Promise.resolve(onProbeState(convId, true)).catch(() => {});
    } else {
      await client.send('Runtime.evaluate', {
        expression: `globalThis.__agyCacheToolProbeState?.(${JSON.stringify({ convId, active: true })})`
      }, 3000).catch(() => {});
    }

    try {
      // 1. Send minimal keep-alive turn using exact parent modelEnum.
      const sendExpr = `(async () => {
        const el = document.querySelector('[aria-label="Message input"],[data-agy-original-aria-label="Message input"]') || document.querySelector('#root')?.firstElementChild;
        let node = el?.[Object.keys(el).find(k => k.startsWith('__reactFiber$'))], svc = null;
        while (node) {
          if (node.tag === 10 && typeof node.memoizedProps?.value?.sendUserCascadeMessage === 'function') { svc = node.memoizedProps.value; break; }
          node = node.return;
        }
        if (!svc) throw new Error('sendUserCascadeMessage unavailable');
        await svc.sendUserCascadeMessage({
          cascadeId: ${JSON.stringify(convId)},
          items: [{ chunk: { case: 'text', value: ${JSON.stringify(KEEPALIVE_PROMPT)} } }],
          cascadeConfig: { plannerConfig: { requestedModel: { model: { case: 'model', value: ${Number(modelEnum)} } } } }
        });
        return true;
      })()`;
      const sendRes = await client.send('Runtime.evaluate', { expression: sendExpr, awaitPromise: true, returnByValue: true }, 20000);
      if (sendRes?.exceptionDetails) {
        throw new Error(sendRes.exceptionDetails.exception?.description || sendRes.exceptionDetails.text || 'Send failed');
      }

      // Mark pending cleanup right after sending so even a timeout or sidecar restart will sweep it cleanly once idle.
      if (stepsBefore > 0) {
        rt.pendingCleanup = { targetRevertIdx: stepsBefore - 1, sentAtMs: Date.now() };
        persistState();
      }

      // 2. Wait up to 120s for the probe generation to finish and conversation to return IDLE.
      let probeGen = null;
      let stepsDuring = stepsBefore;
      let trailingStartDuring = null;
      let failedIdleCycles = 0;
      const deadline = Date.now() + 120000;
      while (Date.now() < deadline) {
        await sleep(800);
        const curSnap = sessionReader.readConversation(convId, { bypassCache: true });
        if (!curSnap) continue;
        const curLive = await inspectRendererLiveState(client, convId).catch(() => null);
        if (curSnap.genCount >= gensBefore + 1) {
          if (!curLive || curLive.status === 1) {
            probeGen = curSnap.lastGen;
            stepsDuring = curSnap.stepCount;
            trailingStartDuring = curSnap.trailingKeepaliveStartIdx;
            break;
          }
        } else if ((curSnap.rawGenCount ?? curSnap.genCount) > rawGensBefore && curLive?.status === 1) {
          // Probe generation finished with an upstream error; fast-fail after one short grace cycle and clean up steps.
          failedIdleCycles += 1;
          stepsDuring = curSnap.stepCount;
          trailingStartDuring = curSnap.trailingKeepaliveStartIdx;
          if (failedIdleCycles >= 2) {
            const okRev = await tryRevertProbeSteps(client, convId, stepsBefore, stepsDuring, trailingStartDuring).catch(() => false);
            if (okRev) rt.pendingCleanup = null;
            throw new Error('Keep-alive probe returned an upstream error');
          }
        }
      }

      if (!probeGen) {
        throw new Error('Timed out waiting for keep-alive probe response (will auto-clean once idle)');
      }

      // 3. Race-safe conversationOnly: true rollback!
      // Reverts only when SQLite proves every step from stepsBefore onward is our keep-alive probe (or exact +2 fallback).
      const reverted = await tryRevertProbeSteps(client, convId, stepsBefore, stepsDuring, trailingStartDuring);
      if (reverted) {
        rt.pendingCleanup = null;
      } else {
        rt.pendingCleanup = null;
        onLog(`Skipped rollback on ${convId}: stepCount changed ${stepsBefore} -> ${stepsDuring} (concurrent activity)`);
        if (probeGen.timestampMs) {
          markTransitionSeen(`${convId}:${probeGen.idx}:${probeGen.timestampMs}`);
          if (probeGen.timestampMs > (rt.lastIngestedRealTs || 0)) {
            rt.lastIngestedRealTs = probeGen.timestampMs;
            lastIngestedByConv.set(convId, probeGen.timestampMs);
          }
        }
      }

      const doneAtMs = Date.now();
      const uncachedInputTokens = Math.max(0, (Number(probeGen.totalInput) || 0) - (Number(probeGen.cacheReadTokens) || 0));
      const cost = estimateTurnCostUsd(preSnap.modelName || modelKey, {
        cacheReadTokens: probeGen.cacheReadTokens,
        uncachedInputTokens,
        outputTokens: probeGen.outputTokens
      });
      const probeStatus = Number(probeGen.hitPct) >= HIT_THRESHOLD_PCT ? 'hit' : 'miss';

      if (rt.probeCount === 0 && preSnap.lastRequestAtMs) {
        rt.idleAnchorRealMs = preSnap.lastRequestAtMs;
      }
      rt.idleWindowTtlSec = preEval.effectiveTtlSec || DEFAULT_TTL_SEC;
      rt.awaitingRescueCheck = true;
      rt.virtualLastWarmAtMs = doneAtMs;
      rt.lastProbeAtMs = doneAtMs;
      rt.lastProbeEffectiveIntervalSec = preEval.effectiveIntervalSec;
      rt.lastProbeEffectiveTtlSec = preEval.effectiveTtlSec;
      rt.lastProbeStatus = probeStatus;
      rt.lastProbeHitPct = probeGen.hitPct;
      rt.lastProbeGapSec = gapSec;
      rt.lastProbeCacheReadTokens = probeGen.cacheReadTokens;
      rt.lastProbeUncachedInputTokens = uncachedInputTokens;
      rt.lastProbeOutputTokens = probeGen.outputTokens;
      rt.lastProbeCostUsd = cost.totalUsd;
      rt.lastProbeReverted = reverted;
      rt.lastProbeSource = manual ? 'manual' : 'auto';
      rt.lastError = '';
      rt.lastErrorAtMs = 0;
      rt.probeCount += 1;
      rt.sessionProbeCount += 1;
      if (probeStatus === 'hit') rt.sessionProbeHitCount += 1;
      else rt.sessionProbeMissCount += 1;
      rt.sessionProbeCostUsd = round6(rt.sessionProbeCostUsd + cost.totalUsd);
      rt.awaitingPostWarmCheck = !manual && settings.keepaliveAdaptive !== false;

      pushProbeEvent({
        ts: doneAtMs,
        conversationId: convId,
        modelKey,
        modelName: preSnap.modelName || modelKey,
        mode: manual ? 'manual' : 'auto',
        status: probeStatus,
        gapSec,
        hitPct: probeGen.hitPct,
        cacheReadTokens: probeGen.cacheReadTokens,
        uncachedInputTokens,
        totalInput: probeGen.totalInput,
        outputTokens: probeGen.outputTokens,
        ttftMs: probeGen.ttftMs,
        reverted,
        costUsd: cost.totalUsd,
        cacheReadUsd: cost.cacheReadUsd,
        uncachedInputUsd: cost.uncachedInputUsd,
        outputUsd: cost.outputUsd,
        error: ''
      });

      const isAdaptiveAutoProbe = !manual && settings.keepaliveAdaptive !== false;
      recordObservation(modelKey, preSnap.modelName, {
        gapSec,
        hitPct: probeGen.hitPct,
        source: 'probe',
        outputTokens: probeGen.outputTokens,
        cacheReadTokens: probeGen.cacheReadTokens,
        uncachedInputTokens,
        costBreakdown: cost,
        adaptiveProbe: isAdaptiveAutoProbe,
        nowMs: doneAtMs
      });

      onLog(`Probe ${manual ? '(manual)' : '(auto)'} ${convId.slice(0, 8)} [${modelKey}] gap=${gapSec}s hit=${probeGen.hitPct}% (${probeGen.cacheReadTokens}/${probeGen.totalInput}) out=${probeGen.outputTokens} cost=$${cost.totalUsd.toFixed(4)} reverted=${reverted}`);
      return {
        ok: true,
        status: probeStatus,
        reverted,
        gapSec,
        hitPct: probeGen.hitPct,
        cacheReadTokens: probeGen.cacheReadTokens,
        uncachedInputTokens,
        totalInput: probeGen.totalInput,
        outputTokens: probeGen.outputTokens,
        costUsd: cost.totalUsd,
        costBreakdown: cost,
        ttftMs: probeGen.ttftMs
      };
    } catch (err) {
      const errAtMs = Date.now();
      rt.lastError = err?.message || String(err);
      rt.lastErrorAtMs = errAtMs;
      rt.lastProbeAtMs = errAtMs;
      rt.lastProbeStatus = 'error';
      rt.lastProbeSource = manual ? 'manual' : 'auto';
      rt.sessionProbeErrorCount += 1;
      const errModel = getOrCreateModel(modelKey, preSnap.modelName);
      if (errModel) errModel.failedProbes += 1;
      pushProbeEvent({
        ts: errAtMs,
        conversationId: convId,
        modelKey,
        modelName: preSnap.modelName || modelKey,
        mode: manual ? 'manual' : 'auto',
        status: 'error',
        gapSec,
        hitPct: null,
        cacheReadTokens: 0,
        uncachedInputTokens: 0,
        totalInput: 0,
        outputTokens: 0,
        ttftMs: null,
        reverted: null,
        costUsd: 0,
        cacheReadUsd: 0,
        uncachedInputUsd: 0,
        outputUsd: 0,
        error: rt.lastError
      });
      persistState();
      onLog(`Probe error on ${convId.slice(0, 8)}: ${rt.lastError}`);
      return { ok: false, error: rt.lastError };
    } finally {
      rt.probing = false;
      if (typeof onProbeState === 'function') {
        await Promise.resolve(onProbeState(convId, false)).catch(() => {});
      } else {
        await client.send('Runtime.evaluate', {
          expression: `globalThis.__agyCacheToolProbeState?.(${JSON.stringify({ convId, active: false })})`
        }, 3000).catch(() => {});
      }
      onBroadcast();
    }
  }

  function recordProbeResult({
    conversationId,
    modelKey,
    modelName = '',
    mode = 'auto',
    gapSec = 0,
    hitPct = null,
    cacheReadTokens = 0,
    totalInput = 0,
    outputTokens = 0,
    ttftMs = null,
    reverted = true,
    error = '',
    idleAnchorRealMs = 0,
    effectiveTtlSec = DEFAULT_TTL_SEC,
    adaptiveProbe = mode === 'auto',
    nowMs = Date.now()
  }) {
    const cid = String(conversationId || '').trim();
    if (!cid) return null;
    const rt = getOrCreateConv(cid);
    if (error) {
      rt.lastError = String(error);
      rt.lastErrorAtMs = nowMs;
      rt.lastProbeAtMs = nowMs;
      rt.lastProbeStatus = 'error';
      rt.lastProbeSource = mode === 'manual' ? 'manual' : 'auto';
      rt.sessionProbeErrorCount += 1;
      const errModel = getOrCreateModel(modelKey, modelName);
      if (errModel) errModel.failedProbes += 1;
      const ev = pushProbeEvent({
        ts: nowMs,
        conversationId: cid,
        modelKey,
        modelName: modelName || modelKey,
        mode,
        status: 'error',
        gapSec,
        hitPct: null,
        reverted: null,
        error: rt.lastError
      });
      persistState();
      return ev;
    }
    const safeTotal = Math.max(0, Number(totalInput) || 0);
    const safeCache = Math.max(0, Math.min(safeTotal || Infinity, Number(cacheReadTokens) || 0));
    const uncachedInputTokens = Math.max(0, safeTotal - safeCache);
    const safeOut = Math.max(0, Number(outputTokens) || 0);
    const safeHitPct = hitPct != null ? Number(hitPct) : (safeTotal > 0 ? Math.round((safeCache / safeTotal) * 1000) / 10 : 0);
    const cost = estimateTurnCostUsd(modelName || modelKey, {
      cacheReadTokens: safeCache,
      uncachedInputTokens,
      outputTokens: safeOut
    });
    const probeStatus = safeHitPct >= HIT_THRESHOLD_PCT ? 'hit' : 'miss';
    if (rt.probeCount === 0 && idleAnchorRealMs > 0) {
      rt.idleAnchorRealMs = idleAnchorRealMs;
    }
    if (effectiveTtlSec > 0) {
      rt.idleWindowTtlSec = Math.round(effectiveTtlSec);
    }
    rt.awaitingRescueCheck = true;
    rt.virtualLastWarmAtMs = nowMs;
    rt.lastProbeAtMs = nowMs;
    rt.lastProbeStatus = probeStatus;
    rt.lastProbeHitPct = safeHitPct;
    rt.lastProbeGapSec = Math.max(0, Math.round(gapSec || 0));
    rt.lastProbeCacheReadTokens = safeCache;
    rt.lastProbeUncachedInputTokens = uncachedInputTokens;
    rt.lastProbeOutputTokens = safeOut;
    rt.lastProbeCostUsd = cost.totalUsd;
    rt.lastProbeReverted = typeof reverted === 'boolean' ? reverted : null;
    rt.lastProbeSource = mode === 'manual' ? 'manual' : 'auto';
    rt.lastError = '';
    rt.lastErrorAtMs = 0;
    rt.probeCount += 1;
    rt.sessionProbeCount += 1;
    if (probeStatus === 'hit') rt.sessionProbeHitCount += 1;
    else rt.sessionProbeMissCount += 1;
    rt.sessionProbeCostUsd = round6(rt.sessionProbeCostUsd + cost.totalUsd);
    const ev = pushProbeEvent({
      ts: nowMs,
      conversationId: cid,
      modelKey,
      modelName: modelName || modelKey,
      mode,
      status: probeStatus,
      gapSec,
      hitPct: safeHitPct,
      cacheReadTokens: safeCache,
      uncachedInputTokens,
      totalInput: safeTotal,
      outputTokens: safeOut,
      ttftMs,
      reverted,
      costUsd: cost.totalUsd,
      cacheReadUsd: cost.cacheReadUsd,
      uncachedInputUsd: cost.uncachedInputUsd,
      outputUsd: cost.outputUsd,
      error: ''
    });
    recordObservation(modelKey, modelName, {
      gapSec,
      hitPct: safeHitPct,
      source: 'probe',
      outputTokens: safeOut,
      cacheReadTokens: safeCache,
      uncachedInputTokens,
      costBreakdown: cost,
      adaptiveProbe,
      nowMs
    });
    return ev;
  }

  function resetBreaker(modelKey = '') {
    let changed = false;
    for (const [k, entry] of models.entries()) {
      if (!modelKey || k === modelKey) {
        if (entry.breakerUntilMs || entry.breakerReason || entry.consecutiveMisses || entry.postWarmMissStreak || entry.passiveMissStreak) {
          entry.breakerUntilMs = 0;
          entry.breakerReason = '';
          entry.consecutiveMisses = 0;
          entry.postWarmMissStreak = 0;
          entry.passiveMissStreak = 0;
          changed = true;
        }
      }
    }
    if (changed) persistState();
    return changed;
  }

  function getSummary(nowMs = Date.now()) {
    const modelList = [];
    const totals = {
      totalProbes: 0,
      successfulProbes: 0,
      missedProbes: 0,
      failedProbes: 0,
      costTrackedProbes: 0,
      totalProbeOutputTokens: 0,
      totalProbeCacheReadTokens: 0,
      totalProbeUncachedInputTokens: 0,
      totalProbeCostUsd: 0,
      totalProbeHitCostUsd: 0,
      totalProbeMissCostUsd: 0,
      totalProbeCacheReadUsd: 0,
      totalProbeUncachedInputUsd: 0,
      totalProbeOutputUsd: 0,
      totalKeepaliveSavedUsd: 0,
      totalKeepaliveRescues: 0,
      totalKeepaliveNetUsd: 0
    };
    for (const entry of models.values()) {
      if (!entry.modelKey || entry.modelKey === 'default') continue;
      const missedProbes = Math.max(0, entry.totalProbes - entry.successfulProbes);
      totals.totalProbes += entry.totalProbes;
      totals.successfulProbes += entry.successfulProbes;
      totals.missedProbes += missedProbes;
      totals.failedProbes += entry.failedProbes || 0;
      totals.costTrackedProbes += entry.costTrackedProbes || 0;
      totals.totalProbeOutputTokens += entry.totalProbeOutputTokens || 0;
      totals.totalProbeCacheReadTokens += entry.totalProbeCacheReadTokens || 0;
      totals.totalProbeUncachedInputTokens += entry.totalProbeUncachedInputTokens || 0;
      totals.totalProbeCostUsd = round6(totals.totalProbeCostUsd + (entry.totalProbeCostUsd || 0));
      totals.totalProbeHitCostUsd = round6(totals.totalProbeHitCostUsd + (entry.totalProbeHitCostUsd || 0));
      totals.totalProbeMissCostUsd = round6(totals.totalProbeMissCostUsd + (entry.totalProbeMissCostUsd || 0));
      totals.totalProbeCacheReadUsd = round6(totals.totalProbeCacheReadUsd + (entry.totalProbeCacheReadUsd || 0));
      totals.totalProbeUncachedInputUsd = round6(totals.totalProbeUncachedInputUsd + (entry.totalProbeUncachedInputUsd || 0));
      totals.totalProbeOutputUsd = round6(totals.totalProbeOutputUsd + (entry.totalProbeOutputUsd || 0));
      totals.totalKeepaliveSavedUsd = round6(totals.totalKeepaliveSavedUsd + (entry.totalKeepaliveSavedUsd || 0));
      totals.totalKeepaliveRescues += entry.totalKeepaliveRescues || 0;
      const modelKeepaliveSavedUsd = round6(entry.totalKeepaliveSavedUsd || 0);
      const modelProbeCostUsd = round6(entry.totalProbeCostUsd || 0);
      modelList.push({
        modelKey: entry.modelKey,
        modelName: entry.modelName,
        estimatedTtlSec: entry.estimatedTtlSec,
        currentIntervalSec: entry.currentIntervalSec,
        recentHitRatePct: computeRecentHitRatePct(entry.samples),
        sampleCount: entry.samples.length,
        totalProbes: entry.totalProbes,
        successfulProbes: entry.successfulProbes,
        missedProbes,
        failedProbes: entry.failedProbes || 0,
        costTrackedProbes: entry.costTrackedProbes || 0,
        totalProbeOutputTokens: entry.totalProbeOutputTokens,
        totalProbeCacheReadTokens: entry.totalProbeCacheReadTokens || 0,
        totalProbeUncachedInputTokens: entry.totalProbeUncachedInputTokens || 0,
        totalProbeCostUsd: modelProbeCostUsd,
        totalProbeHitCostUsd: round6(entry.totalProbeHitCostUsd || 0),
        totalProbeMissCostUsd: round6(entry.totalProbeMissCostUsd || 0),
        totalProbeCacheReadUsd: round6(entry.totalProbeCacheReadUsd || 0),
        totalProbeUncachedInputUsd: round6(entry.totalProbeUncachedInputUsd || 0),
        totalProbeOutputUsd: round6(entry.totalProbeOutputUsd || 0),
        totalKeepaliveSavedUsd: modelKeepaliveSavedUsd,
        totalKeepaliveRescues: entry.totalKeepaliveRescues || 0,
        totalKeepaliveNetUsd: round6(modelKeepaliveSavedUsd - modelProbeCostUsd),
        breakerActive: Boolean(entry.breakerUntilMs && nowMs < entry.breakerUntilMs),
        breakerUntilMs: entry.breakerUntilMs || 0,
        breakerReason: entry.breakerReason || ''
      });
    }
    totals.totalKeepaliveNetUsd = round6(totals.totalKeepaliveSavedUsd - totals.totalProbeCostUsd);
    const recentProbes = probeHistory.slice(-50).reverse();
    return { models: modelList, totals, recentProbes };
  }

  return {
    ingestSnapshot,
    recordObservation,
    recordProbeResult,
    getConversationKeepAliveView,
    augmentSnapshot,
    inspectRendererLiveState,
    cleanupOrphanProbes,
    executeProbe,
    resetBreaker,
    getSummary
  };
}
