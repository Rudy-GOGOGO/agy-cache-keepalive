#!/usr/bin/env node
/**
 * Controlled prospective CLI benchmark for Antigravity prompt-cache static TTL decay,
 * sliding keep-alive renewal, and 2-retry replica-hopping attribution.
 *
 * Usage:
 *   node benchmarks/cli-ttl-and-keepalive.mjs init
 *   node benchmarks/cli-ttl-and-keepalive.mjs run-due <targetSec>
 *   node benchmarks/cli-ttl-and-keepalive.mjs summary
 *   node benchmarks/cli-ttl-and-keepalive.mjs cleanup
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { fields, first, milliseconds, nested, string } from '../sidecars/cache-monitor/protobuf.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const execFileAsync = promisify(execFile);

const OUT_DIR = resolve(__dirname, '.out');
const STATE_PATH = join(OUT_DIR, 'cli-ttl-state.json');
const CLI_CONV_DIR = join(homedir(), '.gemini', 'antigravity-cli', 'conversations');

const MODEL = process.env.BENCH_MODEL || 'gemini-4-neon';
const EFFORT = process.env.BENCH_EFFORT || 'high';
const RUN_TAG = `BENCH_${Date.now()}`;

mkdirSync(OUT_DIR, { recursive: true });

function buildPayload(label, nonce, blocks = 1650) {
  const lines = [
    `[CONTROLLED_CACHE_EXPERIMENT ${label} NONCE=${nonce}]`,
    'This is an automated prompt-cache TTL benchmark payload. Do NOT summarize or analyze it.',
    'Instruction: Always reply with ONLY a single period character: .',
    ''
  ];
  let seed = 0;
  for (let i = 0; i < nonce.length; i++) seed = ((seed * 31) + nonce.charCodeAt(i)) >>> 0;
  const words = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliet', 'kilo', 'lima', 'mike', 'november', 'oscar', 'papa', 'quebec', 'romeo', 'sierra', 'tango', 'uniform', 'victor', 'whiskey', 'xray', 'yankee', 'zulu'];
  for (let i = 0; i < blocks; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const w1 = words[seed % words.length];
    const w2 = words[(seed >>> 5) % words.length];
    const w3 = words[(seed >>> 10) % words.length];
    const hex = seed.toString(16).padStart(8, '0');
    lines.push(`REC_${String(i).padStart(4, '0')}_${label}: key=${w1}-${w2}-${w3}-${hex} metric_a=${seed % 9973} metric_b=${(seed >>> 8) % 8191} status=verified_record_${i % 17} note=payload_block_${nonce}_${i}`);
  }
  lines.push('', 'Remember: reply with ONLY a single period character: .');
  return lines.join('\n');
}

function readDbGenerations(convId) {
  const dbPath = join(CLI_CONV_DIR, `${convId}.db`);
  if (!existsSync(dbPath)) return [];
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const stepTimes = new Map();
    for (const row of db.prepare('SELECT idx, metadata FROM steps ORDER BY idx').all()) {
      try {
        const mf = fields(row.metadata);
        const created = milliseconds(first(mf, 1));
        const started = milliseconds(first(mf, 32));
        const finished = milliseconds(first(mf, 7));
        const completed = milliseconds(first(mf, 8));
        stepTimes.set(row.idx, { startMs: started || created, endMs: completed || finished || created });
      } catch {}
    }
    const gens = [];
    for (const row of db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx').all()) {
      try {
        const gen = fields(row.data);
        const chat = nested(gen, 1);
        const usage = nested(chat, 4);
        const inp = first(usage, 2, 0);
        const cache = first(usage, 5, 0);
        const out = first(usage, 3, 0);
        const thinking = first(usage, 9, 0);
        const respTok = first(usage, 10, 0);
        const ttftMs = milliseconds(first(chat, 11));
        const streamingMs = milliseconds(first(chat, 12));
        const model = string(chat, 21) || string(chat, 19);
        const respModel = string(chat, 19);
        const err = string(gen, 5);
        const stepIndices = (gen.get(2) || []).flatMap(val => {
          if (typeof val === 'number') return [val];
          const res = []; let idx = 0; let sh = 0;
          for (const b of val) { idx |= (b & 127) << sh; if (b & 128) sh += 7; else { res.push(idx); idx = 0; sh = 0; } }
          return res;
        });
        let startMs = Infinity;
        let endMs = 0;
        for (const si of stepIndices) {
          const t = stepTimes.get(si);
          if (!t) continue;
          if (t.startMs && t.startMs < startMs) startMs = t.startMs;
          if (t.endMs && t.endMs > endMs) endMs = t.endMs;
        }
        const totalIn = inp + cache;
        gens.push({
          idx: row.idx,
          model,
          respModel,
          err,
          inputTokens: inp,
          cacheReadTokens: cache,
          totalInputTokens: totalIn,
          hitPct: totalIn > 0 ? Math.round((cache / totalIn) * 1000) / 10 : 0,
          outputTokens: out,
          thinkingTokens: thinking,
          responseTokens: respTok,
          ttftMs: ttftMs != null ? Math.round(ttftMs) : null,
          streamingMs: streamingMs != null ? Math.round(streamingMs) : null,
          startMs: Number.isFinite(startMs) ? Math.round(startMs) : null,
          endMs: endMs > 0 ? Math.round(endMs) : null
        });
      } catch {}
    }
    return gens;
  } finally {
    try { db.close(); } catch {}
  }
}

async function runAgyTurn({ convId = null, prompt }) {
  const args = [
    '-p', prompt,
    '--output-format', 'json',
    '--disable-slash-commands',
    '--model', MODEL,
    '--effort', EFFORT
  ];
  if (convId) args.unshift('-r', convId);

  const sentAtMs = Date.now();
  const { stdout, stderr } = await execFileAsync('agy', args, {
    maxBuffer: 16 * 1024 * 1024,
    timeout: 120_000
  });
  const finishedAtMs = Date.now();

  const trimmed = stdout.trim();
  const jsonStart = trimmed.lastIndexOf('\n{');
  const candidate = jsonStart >= 0 ? trimmed.slice(jsonStart + 1) : trimmed;
  let parsed;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    throw new Error(`Failed to parse agy JSON: ${trimmed.slice(0, 300)} | stderr: ${stderr.slice(0, 200)}`);
  }

  const cid = parsed.conversation_id || convId;
  const gens = cid ? readDbGenerations(cid) : [];
  return {
    convId: cid,
    sentAtMs,
    finishedAtMs,
    wallSec: Math.round((finishedAtMs - sentAtMs) / 100) / 10,
    status: parsed.status,
    latestGen: gens.at(-1) || null,
    genCount: gens.length
  };
}

const loadState = () => JSON.parse(readFileSync(STATE_PATH, 'utf8'));
const saveState = st => writeFileSync(STATE_PATH, JSON.stringify(st, null, 2) + '\n', 'utf8');
const sleepMs = ms => new Promise(r => setTimeout(r, ms));

async function probeWithMissCheck(session, label, prompt = 'Reply with a single dot: .') {
  const gapSec = session.lastEndMs ? Math.round((Date.now() - session.lastEndMs) / 1000) : 0;
  const res = await runAgyTurn({ convId: session.convId, prompt });
  const g = res.latestGen;
  const record = {
    label,
    atMs: res.finishedAtMs,
    actualGapSec: gapSec,
    wallSec: res.wallSec,
    totalIn: g?.totalInputTokens ?? null,
    cacheRead: g?.cacheReadTokens ?? null,
    uncachedIn: g?.inputTokens ?? null,
    hitPct: g?.hitPct ?? null,
    outTok: g?.outputTokens ?? null,
    ttftMs: g?.ttftMs ?? null,
    retries: []
  };
  session.events.push(record);
  session.lastEndMs = g?.endMs || res.finishedAtMs;
  console.log(`[${session.name}] ${label} (gap=${gapSec}s): hit=${record.hitPct}% (${record.cacheRead}/${record.totalIn}) out=${record.outTok} ttft=${record.ttftMs}ms`);

  if (record.totalIn > 0 && (record.cacheRead === 0 || record.hitPct < 75)) {
    for (const rIdx of [1, 2]) {
      await sleepMs(6000);
      const rGap = Math.round((Date.now() - session.lastEndMs) / 1000);
      const rr = await runAgyTurn({ convId: session.convId, prompt: 'Reply with a single dot: .' });
      const rg = rr.latestGen;
      const rRec = {
        retry: rIdx,
        gapSec: rGap,
        totalIn: rg?.totalInputTokens ?? null,
        cacheRead: rg?.cacheReadTokens ?? null,
        hitPct: rg?.hitPct ?? null,
        ttftMs: rg?.ttftMs ?? null
      };
      record.retries.push(rRec);
      session.lastEndMs = rg?.endMs || rr.finishedAtMs;
      console.log(`  -> [${session.name}] Retry-${rIdx} (+${rGap}s): hit=${rRec.hitPct}% (${rRec.cacheRead}/${rRec.totalIn}) ttft=${rRec.ttftMs}ms`);
    }
  }
  return record;
}

const cmd = process.argv[2];

if (cmd === 'init') {
  const specs = [
    { name: 'S_120s', kind: 'static', targetGaps: [120] },
    { name: 'S_180s', kind: 'static', targetGaps: [180] },
    { name: 'S_240s', kind: 'static', targetGaps: [240] },
    { name: 'S_300s', kind: 'static', targetGaps: [300] },
    { name: 'S_360s', kind: 'static', targetGaps: [360] },
    { name: 'S_480s', kind: 'static', targetGaps: [480] },
    { name: 'S_600s', kind: 'static', targetGaps: [600] },
    { name: 'K_180s', kind: 'keepalive', intervalSec: 180, targetGaps: [180, 360, 540, 720] },
    { name: 'K_240s', kind: 'keepalive', intervalSec: 240, targetGaps: [240, 480, 720] }
  ];
  const state = { runTag: RUN_TAG, startedAtMs: Date.now(), model: MODEL, effort: EFFORT, sessions: {} };

  for (let i = 0; i < specs.length; i += 3) {
    await Promise.all(specs.slice(i, i + 3).map(async spec => {
      const nonce = `${RUN_TAG}_${spec.name}_${Math.random().toString(36).slice(2, 8)}`;
      const rA = await runAgyTurn({ prompt: buildPayload(spec.name, nonce) });
      const gA = rA.latestGen;
      console.log(`[${spec.name}] Req-A warmup: in=${gA?.totalInputTokens} cache=${gA?.cacheReadTokens} out=${gA?.outputTokens}`);
      state.sessions[spec.name] = {
        ...spec,
        nonce,
        convId: rA.convId,
        lastEndMs: gA?.endMs || rA.finishedAtMs,
        doneSteps: [],
        events: [{ label: 'Req-A (warmup)', atMs: rA.finishedAtMs, actualGapSec: 0, totalIn: gA?.totalInputTokens ?? null, cacheRead: gA?.cacheReadTokens ?? null, hitPct: gA?.hitPct ?? null, outTok: gA?.outputTokens ?? null, ttftMs: gA?.ttftMs ?? null }]
      };
    }));
  }

  await sleepMs(10_000);
  for (let i = 0; i < specs.length; i += 3) {
    await Promise.all(specs.slice(i, i + 3).map(spec => probeWithMissCheck(state.sessions[spec.name], 'Req-B (baseline)')));
  }
  saveState(state);
  console.log('Init complete:', STATE_PATH);
} else if (cmd === 'run-due') {
  const targetSec = Number(process.argv[3] || 0);
  const state = loadState();
  for (const sess of Object.values(state.sessions)) {
    if (sess.kind === 'static' && sess.targetGaps[0] === targetSec && !sess.doneSteps.includes(targetSec)) {
      await probeWithMissCheck(sess, `Req-C (static ${targetSec}s)`);
      sess.doneSteps.push(targetSec);
      saveState(state);
    } else if (sess.kind === 'keepalive' && sess.targetGaps.includes(targetSec) && !sess.doneSteps.includes(targetSec)) {
      const idx = sess.targetGaps.indexOf(targetSec) + 1;
      await probeWithMissCheck(sess, `Probe-${idx} (t=${targetSec}s)`);
      sess.doneSteps.push(targetSec);
      saveState(state);
    }
  }
  if (targetSec === 720) {
    await sleepMs(15_000);
    for (const name of ['K_180s', 'K_240s']) {
      const sess = state.sessions[name];
      if (sess && !sess.doneSteps.includes('final')) {
        await probeWithMissCheck(sess, 'Final real follow-up', 'What is the first REC_0000 label name in our context? Reply with just that label.');
        sess.doneSteps.push('final');
        saveState(state);
      }
    }
  }
} else if (cmd === 'cleanup') {
  const state = loadState();
  let removed = 0;
  for (const sess of Object.values(state.sessions)) {
    if (!sess.convId) continue;
    for (const suffix of ['', '-wal', '-shm']) {
      const p = join(CLI_CONV_DIR, `${sess.convId}.db${suffix}`);
      if (existsSync(p)) {
        try { rmSync(p, { force: true }); removed++; } catch {}
      }
    }
  }
  console.log(`Cleaned up ${removed} temporary CLI test DB files.`);
} else if (cmd === 'summary') {
  console.log(JSON.stringify(loadState(), null, 2));
} else {
  console.error('Usage: cli-ttl-and-keepalive.mjs [init | run-due <sec> | summary | cleanup]');
  process.exit(1);
}
