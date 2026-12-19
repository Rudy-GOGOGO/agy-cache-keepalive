import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fields, first, milliseconds, nested, string } from './protobuf.mjs';

const VALID_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const KEEPALIVE_PROMPT_BYTES = Buffer.from('[cache-keepalive] Reply ONLY with a single dot: .', 'utf8');

const KNOWN_MODEL_ENUMS = new Map([
  [342, 'GPT-OSS 120B (Medium)'],
  [1016, 'Gemini 3.1 Pro (High)'],
  [1026, 'Claude Opus 4.6 (Thinking)'],
  [1035, 'Claude Sonnet 4.6 (Thinking)'],
  [1401, 'Claude Opus 5.5 (Medium)'],
  [1402, 'Claude Opus 5.5 (High)'],
  [1417, 'Gemini 4 Argon (High)'],
  [1418, 'Gemini 4 Argon (Medium)'],
  [1419, 'Gemini 4 Argon (Low)'],
  [1427, 'Gemini 4 Carbon (High)'],
  [1437, 'Gemini 4 Carbon (Medium)'],
  [1525, 'Gemini 4 Hydrogen (High)'],
  [1526, 'Gemini 4 Hydrogen (Medium)'],
  [1527, 'Gemini 4 Hydrogen (Low)'],
  [1528, 'Gemini 4 Hydrogen (XHigh)'],
  [1530, 'Gemini 4 Hydrogen (High)'],
  [1531, 'Gemini 4 Hydrogen (XHigh)'],
  [1532, 'Gemini 4 Neon (High)'],
  [1533, 'Gemini 4 Neon (Medium)'],
  [1535, 'Gemini 4 Neon (XHigh)'],
  [1537, 'Orchestrator (Neon)'],
  [1667, 'Orchestrator (Carbon)'],
  [1668, 'Orchestrator (Argon)'],
  [1669, 'Gemini 4 Hydrogen (Orchestrator)']
]);

const MODEL_PRICES = [
  { key: 'carbon', match: /carbon|argon/i, name: 'Gemini 4 Carbon', input: 4.0, cache: 0.20, output: 20.0 },
  { key: 'neon', match: /neon/i, name: 'Gemini 4 Neon', input: 3.0, cache: 0.15, output: 15.0 },
  { key: 'hydrogen', match: /hydrogen/i, name: 'Gemini 4 Hydrogen', input: 1.5, cache: 0.075, output: 7.5 },
  { key: 'opus', match: /opus/i, name: 'Claude Opus 5.5', input: 4.0, cache: 0.20, output: 20.0 },
  { key: 'sonnet', match: /sonnet/i, name: 'Claude Sonnet 5.5', input: 2.0, cache: 0.10, output: 10.0 },
  { key: 'orchestrator', match: /orchestrator/i, name: 'Orchestrator', input: 4.0, cache: 0.20, output: 20.0 }
];

const CURRENCY_FALLBACKS = {
  USD: { code: 'USD', symbol: '$', rate: 1, decimals: 2 },
  CNY: { code: 'CNY', symbol: '¥', rate: 7.2, decimals: 2 },
  HKD: { code: 'HKD', symbol: 'HK$', rate: 7.8, decimals: 2 },
  TWD: { code: 'TWD', symbol: 'NT$', rate: 32.5, decimals: 2 },
  EUR: { code: 'EUR', symbol: '€', rate: 0.92, decimals: 2 },
  GBP: { code: 'GBP', symbol: '£', rate: 0.79, decimals: 2 },
  JPY: { code: 'JPY', symbol: '¥', rate: 152, decimals: 0 },
  KRW: { code: 'KRW', symbol: '₩', rate: 1380, decimals: 0 }
};

export function matchPrice(modelStr = '') {
  const s = String(modelStr || '').trim();
  for (const item of MODEL_PRICES) {
    if (item.match.test(s)) return item;
  }
  return MODEL_PRICES[0];
}

export function estimateTurnCostUsd(modelStr = '', { cacheReadTokens = 0, uncachedInputTokens = 0, outputTokens = 0 } = {}) {
  const price = matchPrice(modelStr);
  const cr = Math.max(0, Number(cacheReadTokens) || 0);
  const uncached = Math.max(0, Number(uncachedInputTokens) || 0);
  const out = Math.max(0, Number(outputTokens) || 0);
  const cacheReadUsd = (cr * price.cache) / 1e6;
  const uncachedInputUsd = (uncached * price.input) / 1e6;
  const outputUsd = (out * price.output) / 1e6;
  const round6 = v => Math.round(v * 1e6) / 1e6;
  return {
    cacheReadUsd: round6(cacheReadUsd),
    uncachedInputUsd: round6(uncachedInputUsd),
    outputUsd: round6(outputUsd),
    totalUsd: round6(cacheReadUsd + uncachedInputUsd + outputUsd)
  };
}

export function normalizeModelKey(modelStr = '', modelEnum = null) {
  const s = String(modelStr || '').trim().toLowerCase();
  if (s) {
    if (/neon/.test(s)) return 'gemini-4-neon';
    if (/carbon/.test(s)) return 'gemini-4-carbon';
    if (/argon/.test(s)) return 'gemini-4-argon';
    if (/hydrogen/.test(s)) return 'gemini-4-hydrogen';
    if (/opus/.test(s)) return 'claude-opus';
    if (/sonnet/.test(s)) return 'claude-sonnet';
    return s.replace(/[^a-z0-9._-]+/g, '-').replace(/^-|-$/g, '').slice(0, 48) || 'default';
  }
  return modelEnum ? `model-${modelEnum}` : 'default';
}

function appDataDir(home = homedir()) {
  return process.env.ANTIGRAVITY_APP_DATA_DIR || join(home, '.gemini', 'antigravity');
}

function statKey(filePath) {
  try {
    const st = statSync(filePath, { bigint: true });
    return `${st.mtimeNs}:${st.size}`;
  } catch {
    return '0:0';
  }
}

function decodeGenRow(bytes) {
  const generation = fields(bytes);
  const chat = nested(generation, 1);
  const usage = nested(chat, 4);
  const start = nested(chat, 9);
  const context = nested(start, 10);
  const modelEnum = first(chat, 3, 0) || null;
  const stepIndices = (generation.get(2) || []).flatMap(val => {
    if (typeof val === 'number') return [val];
    const indices = [];
    let index = 0;
    let shift = 0;
    for (const byte of val) {
      index |= (byte & 127) << shift;
      if (byte & 128) shift += 7;
      else { indices.push(index); index = 0; shift = 0; }
    }
    return indices;
  });
  let sessionId = '';
  for (const entry of usage.get(8) || []) {
    if (entry instanceof Uint8Array) {
      try {
        const kv = fields(entry);
        if (string(kv, 1) === 'sessionID') {
          sessionId = string(kv, 2);
          break;
        }
      } catch {}
    }
  }
  return {
    error: string(generation, 5),
    stepIndices,
    modelEnum,
    modelName: string(chat, 21) || string(chat, 19) || KNOWN_MODEL_ENUMS.get(modelEnum) || '',
    responseModel: string(chat, 19),
    apiProvider: first(usage, 6, 0) || null,
    inputTokens: first(usage, 2, 0),
    cacheReadTokens: first(usage, 5, 0),
    outputTokens: first(usage, 3, 0),
    thinkingTokens: first(usage, 9, 0),
    responseTokens: first(usage, 10, 0),
    ttftMs: milliseconds(first(chat, 11)),
    contextUsedTokens: first(context, 1, 0),
    sessionId
  };
}

export function readDisplayPrefs(home = homedir()) {
  const ptData = join(appDataDir(home), 'plugin_data', 'agy-powertools');
  let language = 'zh-CN';
  let currencyCode = 'USD';
  try {
    const ptSettingsPath = join(ptData, 'settings.json');
    if (existsSync(ptSettingsPath)) {
      const parsed = JSON.parse(readFileSync(ptSettingsPath, 'utf8'));
      if (typeof parsed?.language === 'string' && parsed.language.trim()) language = parsed.language.trim();
      if (typeof parsed?.currency === 'string' && CURRENCY_FALLBACKS[parsed.currency]) currencyCode = parsed.currency;
    }
  } catch {}
  const base = CURRENCY_FALLBACKS[currencyCode] || CURRENCY_FALLBACKS.USD;
  let rate = base.rate;
  if (currencyCode !== 'USD') {
    try {
      const fxPath = join(ptData, 'exchange-rates.json');
      if (existsSync(fxPath)) {
        const fx = JSON.parse(readFileSync(fxPath, 'utf8'));
        const cand = Number(fx?.rates?.[currencyCode] ?? fx?.[currencyCode]);
        if (Number.isFinite(cand) && cand > 0) rate = cand;
      }
    } catch {}
  }
  return {
    language,
    currency: { code: base.code, symbol: base.symbol, rate, decimals: base.decimals }
  };
}

export function createSessionCacheReader(home = homedir()) {
  const convDir = join(appDataDir(home), 'conversations');
  const cache = new Map();

  function readConversation(conversationId, { bypassCache = false } = {}) {
    const cid = String(conversationId || '').trim();
    if (!cid || !VALID_ID_RE.test(cid)) return null;
    const dbPath = join(convDir, `${cid}.db`);
    if (!existsSync(dbPath)) return null;

    const stamp = `${statKey(dbPath)}|${statKey(`${dbPath}-wal`)}`;
    const cached = cache.get(cid);
    if (!bypassCache && cached && cached.stamp === stamp) return cached.snapshot;

    let db;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=400;');

      const stepTimes = new Map();
      let stepCount = 0;
      for (const row of db.prepare('SELECT idx, metadata FROM steps ORDER BY idx').all()) {
        stepCount += 1;
        try {
          const f = fields(row.metadata);
          const ts = milliseconds(first(f, 8))
            || milliseconds(first(f, 7))
            || milliseconds(first(f, 1))
            || milliseconds(first(f, 32));
          if (Number.isFinite(ts) && ts > 0) stepTimes.set(row.idx, ts);
        } catch {}
      }

      // Detect any trailing contiguous orphan keep-alive probe turns (step_type=14 with exact KEEPALIVE_PROMPT).
      let trailingKeepaliveStartIdx = null;
      let trailingKeepaliveCount = 0;
      try {
        const cols = db.prepare('PRAGMA table_info(steps)').all().map(c => c.name);
        if (cols.includes('step_type') && cols.includes('step_payload')) {
          const tailRows = db.prepare('SELECT idx, step_type, step_payload FROM steps ORDER BY idx DESC LIMIT 40').all().reverse();
          let cursor = tailRows.length - 1;
          while (cursor >= 0) {
            let nonUserCount = 0;
            let scan = cursor;
            while (scan >= 0 && tailRows[scan].step_type !== 14 && nonUserCount <= 4) {
              nonUserCount += 1;
              scan -= 1;
            }
            if (scan < 0 || tailRows[scan].step_type !== 14) break;
            const payload = tailRows[scan].step_payload;
            const isKeepaliveUser = Boolean(payload && Buffer.from(payload).includes(KEEPALIVE_PROMPT_BYTES));
            if (!isKeepaliveUser) break;
            trailingKeepaliveStartIdx = tailRows[scan].idx;
            trailingKeepaliveCount += 1;
            cursor = scan - 1;
          }
        }
      } catch {}

      let latestTs = 0;
      let latestRealTs = 0;
      let latestModel = '';
      let latestModelEnum = null;
      let latestUsedTokens = 0;
      let latestHitPct = null;
      let lastGen = null;
      let savedUsd = 0;
      let requestCount = 0;
      let rawGenCount = 0;
      const validGens = [];

      for (const row of db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx').all()) {
        rawGenCount += 1;
        let gen;
        try { gen = decodeGenRow(row.data); } catch { continue; }
        if (gen.error) continue;
        const totalIn = (Number(gen.inputTokens) || 0) + (Number(gen.cacheReadTokens) || 0);
        if (!(totalIn > 0)) continue;

        requestCount += 1;
        const isOrphanProbe = trailingKeepaliveStartIdx != null
          && gen.stepIndices.length > 0
          && Math.min(...gen.stepIndices) >= trailingKeepaliveStartIdx;
        const price = matchPrice(gen.modelName);
        if (!isOrphanProbe && gen.cacheReadTokens > 0 && price.input > price.cache) {
          savedUsd += (gen.cacheReadTokens * (price.input - price.cache)) / 1e6;
        }

        let genTs = 0;
        for (const si of gen.stepIndices) {
          const t = stepTimes.get(si);
          if (t && t > genTs) genTs = t;
        }
        if (!genTs && stepTimes.size > 0) {
          for (const t of stepTimes.values()) {
            if (t > genTs) genTs = t;
          }
        }
        const hitPct = Math.round((gen.cacheReadTokens / totalIn) * 1000) / 10;
        const genInfo = {
          idx: row.idx,
          modelName: gen.modelName,
          modelEnum: gen.modelEnum,
          modelKey: normalizeModelKey(gen.modelName || gen.responseModel, gen.modelEnum),
          apiProvider: gen.apiProvider,
          inputTokens: gen.inputTokens,
          cacheReadTokens: gen.cacheReadTokens,
          totalInput: totalIn,
          outputTokens: gen.outputTokens,
          thinkingTokens: gen.thinkingTokens,
          ttftMs: gen.ttftMs ? Math.round(gen.ttftMs) : null,
          hitPct,
          sessionId: gen.sessionId,
          isOrphanProbe,
          timestampMs: genTs > 0 ? Math.round(genTs) : null
        };
        if (!isOrphanProbe) {
          validGens.push(genInfo);
          if (genTs >= latestRealTs) latestRealTs = genTs;
        }

        if (genTs >= latestTs) {
          latestTs = genTs;
          latestModel = gen.modelName || latestModel;
          latestModelEnum = gen.modelEnum || latestModelEnum;
          latestUsedTokens = gen.contextUsedTokens > 0 ? gen.contextUsedTokens : totalIn;
          latestHitPct = hitPct;
          lastGen = genInfo;
        }
      }

      // Build recent consecutive same-model transitions for online empirical TTL estimation.
      const recentTransitions = [];
      for (let i = Math.max(1, validGens.length - 12); i < validGens.length; i++) {
        const prev = validGens[i - 1];
        const curr = validGens[i];
        if (!prev.timestampMs || !curr.timestampMs) continue;
        if (prev.modelKey !== curr.modelKey) continue;
        // Skip transitions across different API providers or upstream sessions (cannot share KV cache).
        if (prev.apiProvider && curr.apiProvider && prev.apiProvider !== curr.apiProvider) continue;
        if (prev.sessionId && curr.sessionId && prev.sessionId !== curr.sessionId) continue;
        const gapSec = Math.round((curr.timestampMs - prev.timestampMs) / 1000);
        if (gapSec < 15 || gapSec > 14400) continue;
        // Skip compaction drops where context shrank dramatically (<60% of previous totalInput).
        if (prev.totalInput > 0 && curr.totalInput < prev.totalInput * 0.6) continue;
        recentTransitions.push({
          genIdx: curr.idx,
          modelKey: curr.modelKey,
          modelName: curr.modelName,
          gapSec,
          hitPct: curr.hitPct,
          totalInput: curr.totalInput,
          cacheReadTokens: curr.cacheReadTokens,
          prevTimestampMs: prev.timestampMs,
          timestampMs: curr.timestampMs
        });
      }

      const snapshot = {
        conversationId: cid,
        lastRequestAtMs: (latestRealTs || latestTs) > 0 ? Math.round(latestRealTs || latestTs) : null,
        usedTokens: latestUsedTokens,
        modelName: latestModel,
        modelEnum: latestModelEnum,
        modelKey: normalizeModelKey(latestModel, latestModelEnum),
        lastHitPct: latestHitPct,
        savedUsd: Math.round(savedUsd * 1e6) / 1e6,
        requestCount,
        stepCount,
        genCount: requestCount,
        rawGenCount,
        trailingKeepaliveStartIdx,
        trailingKeepaliveCount,
        lastGen,
        recentTransitions
      };
      cache.set(cid, { stamp, snapshot });
      if (cache.size > 48) cache.delete(cache.keys().next().value);
      return snapshot;
    } catch {
      return cached?.snapshot || null;
    } finally {
      try { db?.close(); } catch {}
    }
  }

  function listRecentConversationIds(limit = 12, maxAgeMs = 6 * 60 * 60 * 1000, nowMs = Date.now()) {
    try {
      if (!existsSync(convDir)) return [];
      const cutoff = nowMs - Math.max(60_000, Number(maxAgeMs) || 0);
      const items = [];
      for (const name of readdirSync(convDir)) {
        if (!name.endsWith('.db')) continue;
        const cid = name.slice(0, -3);
        if (!VALID_ID_RE.test(cid)) continue;
        try {
          const st = statSync(join(convDir, name));
          if (st.mtimeMs >= cutoff) {
            items.push({ conversationId: cid, mtimeMs: Math.round(st.mtimeMs) });
          }
        } catch {}
      }
      items.sort((a, b) => b.mtimeMs - a.mtimeMs);
      return items.slice(0, Math.max(1, limit));
    } catch {
      return [];
    }
  }

  return { readConversation, listRecentConversationIds };
}
