#!/usr/bin/env node
/**
 * Parallel A/B keep-alive renewal benchmark for Antigravity 2.0 Desktop.
 * Warms two independent ~90K-token conversations simultaneously:
 *   - Test Group: periodic silent Ping + conversationOnly: true Revert every --interval seconds
 *   - Control Group: completely idle until --duration seconds
 *
 * Usage:
 *   node benchmarks/desktop-ab-renewal.mjs [--duration 660] [--interval 180] [--model gemini-4-neon-high]
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSessionCacheReader } from '../sidecars/cache-monitor/session-cache.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const LS_ADDR = process.env.ANTIGRAVITY_LS_ADDRESS;
const CSRF = process.env.ANTIGRAVITY_CSRF_TOKEN;
if (!LS_ADDR || !CSRF) {
  throw new Error('Requires ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN in environment.');
}

function parseArg(flag, fallback) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}

const DURATION_SEC = Number(parseArg('--duration', '660'));
const INTERVAL_SEC = Number(parseArg('--interval', '180'));
const MODEL_ID = parseArg('--model', 'gemini-4-neon-high');
const OUT_DIR = resolve(__dirname, '.out');
const OUT_FILE = join(OUT_DIR, `desktop-ab-${Date.now()}.json`);
mkdirSync(OUT_DIR, { recursive: true });

const sleep = ms => new Promise(r => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();
const reader = createSessionCacheReader();

function cdpPortFile() {
  if (process.env.ANTIGRAVITY_CDP_PORT_FILE) return process.env.ANTIGRAVITY_CDP_PORT_FILE;
  if (process.platform === 'darwin') return join(homedir(), 'Library/Application Support/Antigravity/DevToolsActivePort');
  if (process.platform === 'win32') return join(process.env.APPDATA || join(homedir(), 'AppData/Roaming'), 'Antigravity/DevToolsActivePort');
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'Antigravity/DevToolsActivePort');
}

async function convApi(method, body) {
  const res = await fetch(`http://${LS_ADDR}/product.v1.ConversationService/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1', 'x-antigravity-csrf-token': CSRF },
    body: JSON.stringify(body)
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} HTTP ${res.status}: ${text}`);
  return text ? JSON.parse(text) : {};
}

async function openCdp() {
  const portFile = cdpPortFile();
  if (!existsSync(portFile)) throw new Error(`DevToolsActivePort not found at ${portFile}`);
  const port = readFileSync(portFile, 'utf8').split(/\r?\n/)[0].trim();
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const hub = list.find(t => t.type === 'page' && t.webSocketDebuggerUrl && /^https?:\/\/(127\.0\.0\.1|localhost)/.test(t.url) && !/\/swarm\b/i.test(t.url));
  if (!hub) throw new Error('No Antigravity Hub page target found');
  const ws = new WebSocket(hub.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let seq = 0;
  const evalAsync = expr => new Promise((res, rej) => {
    const id = ++seq;
    const timer = setTimeout(() => { ws.removeEventListener('message', onMsg); rej(new Error('CDP eval timeout')); }, 30000);
    const onMsg = ev => {
      const m = JSON.parse(String(ev.data));
      if (m.id === id) {
        clearTimeout(timer);
        ws.removeEventListener('message', onMsg);
        if (m.error) rej(new Error(m.error.message));
        else if (m.result?.exceptionDetails) rej(new Error(m.result.exceptionDetails.exception?.description || m.result.exceptionDetails.text));
        else res(m.result?.result?.value);
      }
    };
    ws.addEventListener('message', onMsg);
    ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression: expr, awaitPromise: true, returnByValue: true } }));
  });
  return { evalAsync, close: () => ws.close() };
}

async function waitForGenCount(convId, targetCount, timeoutMs = 150000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snap = reader.readConversation(convId, { bypassCache: true });
    if (snap && snap.genCount >= targetCount) {
      try {
        const info = await convApi('GetConversation', { conversationId: convId });
        const rs = info?.state?.runState || info?.conversation?.state?.runState;
        if (!rs || rs === 'RUN_STATE_IDLE') return snap;
      } catch {
        return snap;
      }
    }
    await sleep(1000);
  }
  throw new Error(`Timeout waiting for ${convId} genCount >= ${targetCount}`);
}

function buildPayload(label, nonce, approxWords = 18000) {
  const lines = [`[${label}_NONCE_${nonce}]`, 'Do not run any tools. Memorize this synthetic block and reply ONLY with: READY', ''];
  for (let i = 0; i < approxWords / 12; i++) {
    lines.push(`${label}_${nonce}_${i}: a_${(i * 19) % 997} b_${(i * 37) % 991} c_${(i * 53) % 983} d_${(i * 71) % 977} e_${i % 103} f_${(i * 11) % 887}`);
  }
  lines.push('', 'Reply ONLY with: READY');
  return lines.join('\n');
}

const FIND_SVC = `
  const el = document.querySelector('[aria-label="Message input"],[data-agy-original-aria-label="Message input"]') || document.querySelector('#root')?.firstElementChild;
  let node = el?.[Object.keys(el).find(k => k.startsWith('__reactFiber$'))], svc = null, stepHandler = null;
  while (node) {
    if (node.tag === 10) {
      const v = node.memoizedProps?.value;
      if (!svc && typeof v?.forkConversation === 'function') svc = v;
      if (!stepHandler && typeof v?.stepHandler?.revertToIndex === 'function') stepHandler = v.stepHandler;
    }
    node = node.return;
  }
  if (!svc) throw new Error('Antigravity service not found');
`;

const cdp = await openCdp();
const createdIds = [];
const report = { startedAt: nowIso(), modelId: MODEL_ID, durationSec: DURATION_SEC, intervalSec: INTERVAL_SEC, testGroup: [], controlGroup: [] };
const save = () => writeFileSync(OUT_FILE, JSON.stringify(report, null, 2) + '\n', 'utf8');

async function sendTurn(convId, text, modelEnum) {
  await cdp.evalAsync(`(async () => {
    ${FIND_SVC}
    await svc.sendUserCascadeMessage({
      cascadeId: ${JSON.stringify(convId)},
      items: [{ chunk: { case: 'text', value: ${JSON.stringify(text)} } }],
      cascadeConfig: { plannerConfig: { requestedModel: { model: { case: 'model', value: ${Number(modelEnum)} } } } }
    });
    return true;
  })()`);
}

async function revertConvOnly(convId, stepIndex) {
  await cdp.evalAsync(`(async () => {
    ${FIND_SVC}
    await stepHandler.revertToIndex(${JSON.stringify(convId)}, ${Number(stepIndex)}, { conversationOnly: true });
    return true;
  })()`);
}

try {
  const nonceA = `KA_${Date.now()}`;
  const nonceB = `CTRL_${Date.now() + 1}`;
  console.log(`[${nowIso()}] Warming up parallel A/B sessions (${MODEL_ID}, duration=${DURATION_SEC}s, interval=${INTERVAL_SEC}s)...`);
  const [cA, cB] = await Promise.all([
    convApi('CreateConversation', { title: `[BENCH_AB_KA_${nonceA}]`, model: MODEL_ID, prompt: [{ text: buildPayload('TEST_KA', nonceA, 18000) }] }),
    convApi('CreateConversation', { title: `[BENCH_AB_CTRL_${nonceB}]`, model: MODEL_ID, prompt: [{ text: buildPayload('CTRL_IDLE', nonceB, 18000) }] })
  ]);
  const idA = cA.conversation.id;
  const idB = cB.conversation.id;
  createdIds.push(idA, idB);

  const [stA0, stB0] = await Promise.all([waitForGenCount(idA, 1), waitForGenCount(idB, 1)]);
  const t0 = Date.now();
  const modelEnum = stA0.modelEnum || 1532;
  const baseStepsA = stA0.stepCount;
  report.testGroup.push({ phase: 'warmup', elapsedSec: 0, steps: baseStepsA, gen: stA0.lastGen });
  report.controlGroup.push({ phase: 'warmup', elapsedSec: 0, steps: stB0.stepCount, gen: stB0.lastGen });
  save();
  console.log(`[${nowIso()}] Warmup done: KA=${stA0.lastGen.totalInput} tok, CTRL=${stB0.lastGen.totalInput} tok (modelEnum=${modelEnum})`);

  for (let nextSec = INTERVAL_SEC; nextSec < DURATION_SEC - 30; nextSec += INTERVAL_SEC) {
    const waitMs = Math.max(0, t0 + nextSec * 1000 - Date.now());
    await sleep(waitMs);
    const before = reader.readConversation(idA, { bypassCache: true });
    const elapsedSec = Math.round((Date.now() - t0) / 1000);
    await sendTurn(idA, '[cache-keepalive] Reply ONLY with a single dot: .', modelEnum);
    const afterPing = await waitForGenCount(idA, before.genCount + 1);
    await revertConvOnly(idA, baseStepsA - 1);
    await sleep(1500);
    const afterRev = reader.readConversation(idA, { bypassCache: true });
    report.testGroup.push({ phase: `probe_${nextSec}s`, elapsedSec, steps: `${before.stepCount}->${afterPing.stepCount}->${afterRev.stepCount}`, gen: afterPing.lastGen });
    save();
    console.log(`[${nowIso()}] Probe @${elapsedSec}s: hit=${afterPing.lastGen.hitPct}% (${afterPing.lastGen.cacheReadTokens}/${afterPing.lastGen.totalInput}) out=${afterPing.lastGen.outputTokens} steps=${before.stepCount}->${afterPing.stepCount}->${afterRev.stepCount}`);
  }

  await sleep(Math.max(0, t0 + DURATION_SEC * 1000 - Date.now()));
  const finalSec = Math.round((Date.now() - t0) / 1000);
  const preA = reader.readConversation(idA, { bypassCache: true });
  const preB = reader.readConversation(idB, { bypassCache: true });
  await Promise.all([
    sendTurn(idA, 'Do not run any tools. Reply ONLY with: FINAL_KA_OK', modelEnum),
    sendTurn(idB, 'Do not run any tools. Reply ONLY with: FINAL_CTRL_OK', modelEnum)
  ]);
  const [finA, finB] = await Promise.all([
    waitForGenCount(idA, preA.genCount + 1),
    waitForGenCount(idB, preB.genCount + 1)
  ]);
  report.testGroup.push({ phase: 'final', elapsedSec: finalSec, preSteps: preA.stepCount, gen: finA.lastGen });
  report.controlGroup.push({ phase: 'final', elapsedSec: finalSec, preSteps: preB.stepCount, gen: finB.lastGen });
  report.finishedAt = nowIso();
  save();

  console.log(`\n=== FINAL A/B RESULT @${finalSec}s ===`);
  console.log(`TEST (Keep-Alive): hit=${finA.lastGen.hitPct}% (${finA.lastGen.cacheReadTokens}/${finA.lastGen.totalInput}) preSteps=${preA.stepCount}`);
  console.log(`CONTROL (Idle):    hit=${finB.lastGen.hitPct}% (${finB.lastGen.cacheReadTokens}/${finB.lastGen.totalInput}) preSteps=${preB.stepCount}`);
  console.log(`Saved JSON report: ${OUT_FILE}`);
} finally {
  for (const id of createdIds) {
    try { await convApi('DeleteConversation', { conversationId: id }); } catch {}
    try { await cdp.evalAsync(`(async () => { ${FIND_SVC} await svc.deleteCascadeTrajectory(${JSON.stringify(id)}); return true; })()`); } catch {}
  }
  cdp.close();
  console.log(`[${nowIso()}] Cleanup complete.`);
}
