import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteJson, dataDirPath } from './settings.mjs';
import { normalizeModelKey } from './session-cache.mjs';

export const KEEPALIVE_MARKER = '[cache-keepalive]';
export const KEEPALIVE_PROMPT = `${KEEPALIVE_MARKER} Reply ONLY with a single dot: .`;

const MIN_INTERVAL_SEC = 90;
const MAX_INTERVAL_SEC = 480;
const MIN_TTL_SEC = 180;
const MAX_TTL_SEC = 1200;
const DEFAULT_TTL_SEC = 540;
const DEFAULT_INTERVAL_SEC = 360;
const HIT_THRESHOLD_PCT = 75;
const MISS_THRESHOLD_PCT = 50;
const BREAKER_COOLDOWN_MS = 2 * 60 * 60 * 1000; // 2 hours
const MAX_SAMPLES_PER_MODEL = 40;
const RELAX_STREAK_REQUIRED = 10;
const RELAX_COOLDOWN_MS = 30 * 60 * 1000;

const clamp = (val, lo, hi) => Math.max(lo, Math.min(hi, val));
const sleep = ms => new Promise(r => setTimeout(r, ms));

function defaultModelEntry(modelKey, modelName = '') {
  return {
    modelKey,
    modelName: modelName || modelKey,
    estimatedTtlSec: DEFAULT_TTL_SEC,
    currentIntervalSec: DEFAULT_INTERVAL_SEC,
    consecutiveMisses: 0,
    consecutiveHits: 0,
    postWarmMissStreak: 0,
    breakerUntilMs: 0,
    breakerReason: '',
    lastShrinkAtMs: 0,
    lastRelaxAtMs: 0,
    totalProbes: 0,
    successfulProbes: 0,
    totalProbeOutputTokens: 0,
    samples: []
  };
}

function normalizeModelEntry(modelKey, raw = {}) {
  const base = defaultModelEntry(modelKey, raw?.modelName);
  if (!raw || typeof raw !== 'object') return base;
  return {
    ...base,
    modelName: typeof raw.modelName === 'string' && raw.modelName ? raw.modelName : base.modelName,
    estimatedTtlSec: Number.isFinite(raw.estimatedTtlSec) ? clamp(Math.round(raw.estimatedTtlSec), MIN_TTL_SEC, MAX_TTL_SEC) : base.estimatedTtlSec,
    currentIntervalSec: Number.isFinite(raw.currentIntervalSec) ? clamp(Math.round(raw.currentIntervalSec), MIN_INTERVAL_SEC, MAX_INTERVAL_SEC) : base.currentIntervalSec,
    consecutiveMisses: Number.isInteger(raw.consecutiveMisses) && raw.consecutiveMisses >= 0 ? raw.consecutiveMisses : 0,
    consecutiveHits: Number.isInteger(raw.consecutiveHits) && raw.consecutiveHits >= 0 ? raw.consecutiveHits : 0,
    postWarmMissStreak: Number.isInteger(raw.postWarmMissStreak) && raw.postWarmMissStreak >= 0 ? raw.postWarmMissStreak : 0,
    breakerUntilMs: Number.isFinite(raw.breakerUntilMs) ? raw.breakerUntilMs : 0,
    breakerReason: typeof raw.breakerReason === 'string' ? raw.breakerReason : '',
    lastShrinkAtMs: Number.isFinite(raw.lastShrinkAtMs) ? raw.lastShrinkAtMs : 0,
    lastRelaxAtMs: Number.isFinite(raw.lastRelaxAtMs) ? raw.lastRelaxAtMs : 0,
    totalProbes: Number.isInteger(raw.totalProbes) && raw.totalProbes >= 0 ? raw.totalProbes : 0,
    successfulProbes: Number.isInteger(raw.successfulProbes) && raw.successfulProbes >= 0 ? raw.successfulProbes : 0,
    totalProbeOutputTokens: Number.isInteger(raw.totalProbeOutputTokens) && raw.totalProbeOutputTokens >= 0 ? raw.totalProbeOutputTokens : 0,
    samples: Array.isArray(raw.samples) ? raw.samples.slice(-MAX_SAMPLES_PER_MODEL) : []
  };
}

function computeRecentHitRatePct(samples) {
  if (!Array.isArray(samples) || samples.length === 0) return null;
  const recent = samples.slice(-20);
  const hits = recent.filter(s => Number(s.hitPct) >= HIT_THRESHOLD_PCT).length;
  return Math.round((hits / recent.length) * 1000) / 10;
}

function recomputeEstimatedTtl(entry, nowMs) {
  const recent = (entry.samples || []).filter(s => nowMs - (s.ts || 0) <= 24 * 60 * 60 * 1000);
  if (!recent.length) return entry.estimatedTtlSec;

  const hitGaps = recent
    .filter(s => s.hitPct >= HIT_THRESHOLD_PCT && s.gapSec >= 60)
    .map(s => s.gapSec)
    .sort((a, b) => a - b);

  // Only let confirmed evictions cap TTL if they haven't been refuted by newer high-hit samples at >= gap.
  const evictGaps = recent
    .filter(s => {
      if (!s.confirmedEvict || s.gapSec < 60) return false;
      const refutedByNewerHit = recent.some(
        other => other.ts > s.ts && other.hitPct >= HIT_THRESHOLD_PCT && other.gapSec >= s.gapSec
      );
      return !refutedByNewerHit;
    })
    .map(s => s.gapSec)
    .sort((a, b) => a - b);

  let est = entry.estimatedTtlSec || DEFAULT_TTL_SEC;
  if (hitGaps.length > 0) {
    // Take 85th percentile of observed hit gaps as conservative lower bound of TTL.
    const p85 = hitGaps[Math.min(hitGaps.length - 1, Math.floor(hitGaps.length * 0.85))];
    if (p85 > est) {
      est = Math.round(est * 0.4 + p85 * 1.05 * 0.6);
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
  nowMs = Date.now()
}) {
  const adaptive = settings.keepaliveAdaptive !== false;
  const effectiveTtlSec = adaptive && modelEntry?.estimatedTtlSec
    ? modelEntry.estimatedTtlSec
    : (Number(settings.ttlSec) || DEFAULT_TTL_SEC);

  const effectiveIntervalSec = adaptive && modelEntry?.currentIntervalSec
    ? clamp(modelEntry.currentIntervalSec, MIN_INTERVAL_SEC, MAX_INTERVAL_SEC)
    : clamp(Number(settings.keepaliveIntervalSec) || DEFAULT_INTERVAL_SEC, MIN_INTERVAL_SEC, MAX_INTERVAL_SEC);

  const lastRealMs = Number(snapshot?.lastRequestAtMs) || 0;
  const virtualWarmMs = Number(convRuntime?.virtualLastWarmAtMs) || 0;
  const effectiveLastWarmAtMs = Math.max(lastRealMs, virtualWarmMs);

  const base = {
    shouldProbe: false,
    state: 'idle',
    reason: '',
    effectiveTtlSec,
    effectiveIntervalSec,
    effectiveLastWarmAtMs: effectiveLastWarmAtMs > 0 ? effectiveLastWarmAtMs : null,
    nextProbeAtMs: null
  };

  if (!settings.enabled || !settings.keepaliveEnabled) {
    return { ...base, state: 'disabled', reason: 'Keep-alive disabled' };
  }
  if (!snapshot?.conversationId || !(lastRealMs > 0) || !(snapshot.usedTokens > 0)) {
    return { ...base, state: 'cold', reason: 'No active cached context' };
  }
  if (convRuntime?.probing) {
    return { ...base, state: 'probing', reason: 'Probe in flight' };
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

  const maxIdleMs = (Number(settings.keepaliveMaxIdleMin) || 25) * 60 * 1000;
  if (nowMs - lastRealMs > maxIdleMs) {
    return { ...base, state: 'paused_afk', reason: 'Exceeded max idle window without user turn' };
  }

  // If the cache has already likely expired without probes (e.g. reopened an old thread), don't waste a cold probe.
  const sinceWarmSec = Math.max(0, Math.floor((nowMs - effectiveLastWarmAtMs) / 1000));
  if (sinceWarmSec >= effectiveTtlSec * 1.25) {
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
  const seenTransitionKeys = new Set();

  function loadState() {
    if (!existsSync(statePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
      const rawModels = parsed?.models && typeof parsed.models === 'object' ? parsed.models : {};
      for (const [k, v] of Object.entries(rawModels)) {
        models.set(k, normalizeModelEntry(k, v));
      }
    } catch {}
  }

  function persistState() {
    try {
      const obj = { version: 1, updatedAt: new Date().toISOString(), models: {} };
      for (const [k, v] of models.entries()) obj.models[k] = v;
      atomicWriteJson(statePath, obj);
    } catch {}
  }

  loadState();

  function getOrCreateModel(modelKey, modelName = '') {
    const key = modelKey || 'default';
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
      rt = {
        probing: false,
        probeCount: 0,
        virtualLastWarmAtMs: 0,
        lastProbeAtMs: 0,
        lastProbeHitPct: null,
        lastProbeOutputTokens: null,
        lastProbeSource: '',
        lastError: '',
        awaitingPostWarmCheck: false,
        lastRealGenIdxSeen: -1
      };
      convRuntime.set(convId, rt);
    }
    return rt;
  }

  function recordObservation(modelKey, modelName, { gapSec, hitPct, source = 'probe', outputTokens = 0, nowMs = Date.now(), isPostWarmReal = false }) {
    const entry = getOrCreateModel(modelKey, modelName);
    const isHit = Number(hitPct) >= HIT_THRESHOLD_PCT;
    const isMiss = Number(hitPct) < MISS_THRESHOLD_PCT;
    let confirmedEvict = false;

    if (source === 'probe') {
      entry.totalProbes += 1;
      entry.totalProbeOutputTokens += Math.max(0, Number(outputTokens) || 0);
      if (isHit) entry.successfulProbes += 1;
    }

    if (isHit) {
      entry.consecutiveMisses = 0;
      entry.consecutiveHits += 1;
      if (isPostWarmReal) entry.postWarmMissStreak = 0;

      // Cautious AIMD upward relaxation after sustained clean streak.
      if (
        source === 'probe'
        && entry.consecutiveHits >= RELAX_STREAK_REQUIRED
        && nowMs - entry.lastShrinkAtMs >= RELAX_COOLDOWN_MS
        && nowMs - entry.lastRelaxAtMs >= RELAX_COOLDOWN_MS
      ) {
        const nextInterval = clamp(Math.round(entry.currentIntervalSec * 1.15), MIN_INTERVAL_SEC, MAX_INTERVAL_SEC);
        if (nextInterval > entry.currentIntervalSec) {
          onLog(`AIMD relax [${entry.modelKey}]: ${entry.currentIntervalSec}s -> ${nextInterval}s after ${entry.consecutiveHits} hits`);
          entry.currentIntervalSec = nextInterval;
          entry.lastRelaxAtMs = nowMs;
          entry.consecutiveHits = 0;
        }
      }
    } else if (isMiss) {
      entry.consecutiveHits = 0;
      if (isPostWarmReal) {
        entry.postWarmMissStreak += 1;
      }

      // 2-Strike anti-replica-hopping debounce!
      entry.consecutiveMisses += 1;
      if (entry.consecutiveMisses >= 2) {
        confirmedEvict = true;
        if (entry.postWarmMissStreak >= 2) {
          entry.breakerUntilMs = nowMs + BREAKER_COOLDOWN_MS;
          entry.breakerReason = '上游似乎不再支持读续期（保活后真实请求连续未命中），已暂停 2 小时';
          entry.consecutiveMisses = 0;
          onLog(`Circuit breaker tripped [${entry.modelKey}]: ${entry.breakerReason}`);
        } else if (entry.currentIntervalSec > MIN_INTERVAL_SEC + 10) {
          const prev = entry.currentIntervalSec;
          entry.currentIntervalSec = clamp(Math.round(prev * 0.65), MIN_INTERVAL_SEC, MAX_INTERVAL_SEC);
          entry.lastShrinkAtMs = nowMs;
          entry.consecutiveMisses = 0;
          onLog(`AIMD shrink [${entry.modelKey}]: 2-strike miss at gap=${gapSec}s, interval ${prev}s -> ${entry.currentIntervalSec}s`);
        } else {
          entry.breakerUntilMs = nowMs + BREAKER_COOLDOWN_MS;
          entry.breakerReason = `最短周期 (${entry.currentIntervalSec}s) 下仍连续未命中，已熔断保护 2 小时`;
          entry.consecutiveMisses = 0;
          onLog(`Circuit breaker tripped [${entry.modelKey}]: ${entry.breakerReason}`);
        }
      } else {
        onLog(`1-strike miss [${entry.modelKey}] (gap=${gapSec}s, hit=${hitPct}%): debounced as possible replica hop`);
      }
    }

    entry.samples.push({
      ts: nowMs,
      gapSec: Math.max(0, Math.round(gapSec || 0)),
      hitPct: Number(hitPct) || 0,
      source,
      confirmedEvict
    });
    if (entry.samples.length > MAX_SAMPLES_PER_MODEL) {
      entry.samples = entry.samples.slice(-MAX_SAMPLES_PER_MODEL);
    }

    entry.estimatedTtlSec = recomputeEstimatedTtl(entry, nowMs);
    persistState();
    return entry;
  }

  function ingestSnapshot(snapshot, nowMs = Date.now()) {
    if (!snapshot?.conversationId) return;
    const rt = getOrCreateConv(snapshot.conversationId);
    // CRITICAL: Never ingest SQLite transitions while our own keep-alive probe is in flight,
    // otherwise the transient pre-revert probe row gets double-counted as both "real" and "probe"!
    if (rt.probing) return;

    const modelEntry = getOrCreateModel(snapshot.modelKey, snapshot.modelName);
    const newestPersistedRealTs = (modelEntry.samples || []).reduce(
      (maxTs, s) => (s.source === 'real' && s.ts > maxTs ? s.ts : maxTs),
      0
    );

    // Detect if a new REAL user turn arrived after our keep-alive probe!
    const lastIdx = snapshot.lastGen?.idx ?? -1;
    if (rt.awaitingPostWarmCheck && lastIdx > rt.lastRealGenIdxSeen && snapshot.lastRequestAtMs > rt.lastProbeAtMs + 2500) {
      const gapSec = Math.max(1, Math.round((snapshot.lastRequestAtMs - rt.lastProbeAtMs) / 1000));
      rt.awaitingPostWarmCheck = false;
      rt.probeCount = 0; // Reset idle probe counter on real user interaction
      recordObservation(snapshot.modelKey, snapshot.modelName, {
        gapSec,
        hitPct: snapshot.lastGen?.hitPct ?? 0,
        source: 'real',
        isPostWarmReal: true,
        nowMs: snapshot.lastRequestAtMs
      });
    }
    if (lastIdx > rt.lastRealGenIdxSeen) {
      rt.lastRealGenIdxSeen = lastIdx;
    }

    for (const tr of snapshot.recentTransitions || []) {
      if (tr.timestampMs <= newestPersistedRealTs) continue;
      // Skip any transition timestamp falling within 5s of our own probe completion window.
      if (rt.lastProbeAtMs && Math.abs(tr.timestampMs - rt.lastProbeAtMs) <= 5000) continue;
      const key = `${snapshot.conversationId}:${tr.genIdx}:${tr.timestampMs}`;
      if (seenTransitionKeys.has(key)) continue;
      seenTransitionKeys.add(key);
      if (seenTransitionKeys.size > 400) {
        const firstKey = seenTransitionKeys.values().next().value;
        seenTransitionKeys.delete(firstKey);
      }
      // Only learn passively from transitions within the last 6 hours to avoid stale history bias.
      if (nowMs - tr.timestampMs <= 6 * 60 * 60 * 1000) {
        recordObservation(tr.modelKey, tr.modelName, {
          gapSec: tr.gapSec,
          hitPct: tr.hitPct,
          source: 'real',
          nowMs: tr.timestampMs
        });
      }
    }
  }

  function getConversationKeepAliveView(snapshot, settings, liveState = null, nowMs = Date.now()) {
    if (!snapshot?.conversationId) return null;
    ingestSnapshot(snapshot, nowMs);
    const modelEntry = getOrCreateModel(snapshot.modelKey, snapshot.modelName);
    const rt = getOrCreateConv(snapshot.conversationId);
    const evalRes = evaluateKeepAliveEligibility({
      snapshot,
      settings,
      modelEntry,
      convRuntime: rt,
      liveState,
      nowMs
    });
    return {
      ...evalRes,
      modelKey: modelEntry.modelKey,
      modelName: modelEntry.modelName,
      recentHitRatePct: computeRecentHitRatePct(modelEntry.samples),
      sampleCount: modelEntry.samples.length,
      consecutiveMisses: modelEntry.consecutiveMisses,
      breakerUntilMs: modelEntry.breakerUntilMs,
      breakerReason: modelEntry.breakerReason,
      totalProbes: modelEntry.totalProbes,
      convProbeCount: rt.probeCount,
      lastProbeAtMs: rt.lastProbeAtMs || null,
      lastProbeHitPct: rt.lastProbeHitPct,
      lastProbeOutputTokens: rt.lastProbeOutputTokens,
      lastError: rt.lastError || ''
    };
  }

  function augmentSnapshot(snapshot, settings, liveState = null, nowMs = Date.now()) {
    if (!snapshot) return null;
    const ka = getConversationKeepAliveView(snapshot, settings, liveState, nowMs);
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
      return {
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

  async function executeProbe({
    client,
    convId,
    sessionReader,
    settings,
    manual = false,
    onBroadcast = () => {}
  }) {
    const rt = getOrCreateConv(convId);
    if (rt.probing) return { ok: false, error: 'Probe already in progress' };

    const preSnap = sessionReader.readConversation(convId, { bypassCache: true });
    if (!preSnap) return { ok: false, error: 'Conversation DB unavailable' };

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
    const modelKey = preSnap.modelKey || normalizeModelKey(preSnap.modelName, modelEnum);
    const prevWarmMs = Math.max(preSnap.lastRequestAtMs || 0, rt.virtualLastWarmAtMs || 0);
    const gapSec = prevWarmMs > 0 ? Math.max(1, Math.round((Date.now() - prevWarmMs) / 1000)) : 0;

    rt.probing = true;
    rt.lastError = '';
    onBroadcast();

    // Notify renderer to mask transient keep-alive bubble while in flight.
    await client.send('Runtime.evaluate', {
      expression: `globalThis.__agyCacheToolProbeState?.(${JSON.stringify({ convId, active: true })})`
    }, 3000).catch(() => {});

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

      // 2. Wait for the probe generation to finish and conversation to return IDLE.
      let probeGen = null;
      let stepsDuring = stepsBefore;
      const deadline = Date.now() + 45000;
      while (Date.now() < deadline) {
        await sleep(800);
        const curSnap = sessionReader.readConversation(convId, { bypassCache: true });
        if (curSnap && curSnap.genCount >= gensBefore + 1) {
          const curLive = await inspectRendererLiveState(client, convId).catch(() => null);
          if (!curLive || curLive.status === 1) {
            probeGen = curSnap.lastGen;
            stepsDuring = curSnap.stepCount;
            break;
          }
        }
      }

      if (!probeGen) {
        throw new Error('Timed out waiting for keep-alive probe response');
      }

      // 3. Race-safe conversationOnly: true rollback!
      // Only revert if exactly our 1 turn (+2 steps: user + assistant) was appended, so we NEVER delete a concurrent user turn.
      let reverted = false;
      if (stepsDuring === stepsBefore + 2 && stepsBefore > 0) {
        const revExpr = `(async () => {
          const el = document.querySelector('[aria-label="Message input"],[data-agy-original-aria-label="Message input"]') || document.querySelector('#root')?.firstElementChild;
          let node = el?.[Object.keys(el).find(k => k.startsWith('__reactFiber$'))], stepHandler = null;
          while (node) {
            if (node.tag === 10 && typeof node.memoizedProps?.value?.stepHandler?.revertToIndex === 'function') { stepHandler = node.memoizedProps.value.stepHandler; break; }
            node = node.return;
          }
          if (!stepHandler) throw new Error('revertToIndex unavailable');
          await stepHandler.revertToIndex(${JSON.stringify(convId)}, ${stepsBefore - 1}, { conversationOnly: true });
          return true;
        })()`;
        const revRes = await client.send('Runtime.evaluate', { expression: revExpr, awaitPromise: true, returnByValue: true }, 15000);
        if (!revRes?.exceptionDetails) {
          reverted = true;
        }
      } else {
        onLog(`Skipped rollback on ${convId}: stepCount changed ${stepsBefore} -> ${stepsDuring} (concurrent activity)`);
      }

      const doneAtMs = Date.now();
      rt.virtualLastWarmAtMs = doneAtMs;
      rt.lastProbeAtMs = doneAtMs;
      rt.lastProbeHitPct = probeGen.hitPct;
      rt.lastProbeOutputTokens = probeGen.outputTokens;
      rt.lastProbeSource = manual ? 'manual' : 'auto';
      rt.probeCount += 1;
      rt.awaitingPostWarmCheck = true;

      recordObservation(modelKey, preSnap.modelName, {
        gapSec,
        hitPct: probeGen.hitPct,
        source: 'probe',
        outputTokens: probeGen.outputTokens,
        nowMs: doneAtMs
      });

      onLog(`Probe ${manual ? '(manual)' : '(auto)'} ${convId.slice(0, 8)} [${modelKey}] gap=${gapSec}s hit=${probeGen.hitPct}% (${probeGen.cacheReadTokens}/${probeGen.totalInput}) out=${probeGen.outputTokens} reverted=${reverted}`);
      return {
        ok: true,
        reverted,
        gapSec,
        hitPct: probeGen.hitPct,
        cacheReadTokens: probeGen.cacheReadTokens,
        totalInput: probeGen.totalInput,
        outputTokens: probeGen.outputTokens,
        ttftMs: probeGen.ttftMs
      };
    } catch (err) {
      rt.lastError = err?.message || String(err);
      onLog(`Probe error on ${convId.slice(0, 8)}: ${rt.lastError}`);
      return { ok: false, error: rt.lastError };
    } finally {
      rt.probing = false;
      await client.send('Runtime.evaluate', {
        expression: `globalThis.__agyCacheToolProbeState?.(${JSON.stringify({ convId, active: false })})`
      }, 3000).catch(() => {});
      onBroadcast();
    }
  }

  function resetBreaker(modelKey = '') {
    let changed = false;
    for (const [k, entry] of models.entries()) {
      if (!modelKey || k === modelKey) {
        if (entry.breakerUntilMs || entry.breakerReason || entry.consecutiveMisses || entry.postWarmMissStreak) {
          entry.breakerUntilMs = 0;
          entry.breakerReason = '';
          entry.consecutiveMisses = 0;
          entry.postWarmMissStreak = 0;
          changed = true;
        }
      }
    }
    if (changed) persistState();
    return changed;
  }

  function getSummary(nowMs = Date.now()) {
    const modelList = [];
    for (const entry of models.values()) {
      modelList.push({
        modelKey: entry.modelKey,
        modelName: entry.modelName,
        estimatedTtlSec: entry.estimatedTtlSec,
        currentIntervalSec: entry.currentIntervalSec,
        recentHitRatePct: computeRecentHitRatePct(entry.samples),
        sampleCount: entry.samples.length,
        totalProbes: entry.totalProbes,
        successfulProbes: entry.successfulProbes,
        totalProbeOutputTokens: entry.totalProbeOutputTokens,
        breakerActive: Boolean(entry.breakerUntilMs && nowMs < entry.breakerUntilMs),
        breakerUntilMs: entry.breakerUntilMs || 0,
        breakerReason: entry.breakerReason || ''
      });
    }
    return { models: modelList };
  }

  return {
    ingestSnapshot,
    recordObservation,
    getConversationKeepAliveView,
    augmentSnapshot,
    inspectRendererLiveState,
    executeProbe,
    resetBreaker,
    getSummary
  };
}
