#!/usr/bin/env node
/**
 * Desktop Antigravity 2.0 keep-alive channel comparison benchmark.
 * Tests three candidate channels on an isolated ~85K-token throwaway conversation:
 *   A. /btw side-question (trajectoryType: 22)
 *   B. Temporary forkConversation + delete
 *   D. Direct minimal turn + conversationOnly: true revert + post-revert follow-up
 *
 * Automatically deletes all throwaway conversations in finally{}.
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createSessionCacheReader } from '../sidecars/cache-monitor/session-cache.mjs';

const LS_ADDR = process.env.ANTIGRAVITY_LS_ADDRESS;
const CSRF = process.env.ANTIGRAVITY_CSRF_TOKEN;
if (!LS_ADDR || !CSRF) {
  throw new Error('Requires ANTIGRAVITY_LS_ADDRESS and ANTIGRAVITY_CSRF_TOKEN in environment.');
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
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

function buildPayload(nonce, approxWords = 18000) {
  const lines = [`[DESKTOP_CHANNEL_BENCH_${nonce}]`, 'Do not run any tools. Memorize this synthetic block and reply ONLY with: READY', ''];
  for (let i = 0; i < approxWords / 12; i++) {
    lines.push(`ref_${nonce}_${i}: alpha_${(i * 17) % 997} beta_${(i * 31) % 991} gamma_${(i * 43) % 983} delta_${(i * 59) % 977} sigma_${i % 101} omega_${(i * 7) % 887}`);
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

try {
  const nonce = `${Date.now()}`;
  const modelId = process.env.BENCH_MODEL_ID || 'gemini-4-neon-high';
  console.log(`=== Step 1: Warmup throwaway conversation (${modelId}) ===`);
  const created = await convApi('CreateConversation', {
    title: `[BENCH_CHANNEL_${nonce}]`,
    model: modelId,
    prompt: [{ text: buildPayload(nonce, 18000) }]
  });
  const convId = created.conversation.id;
  createdIds.push(convId);

  const warm = await waitForGenCount(convId, 1);
  const modelEnum = warm.modelEnum || 1532;
  console.log('Warmup:', { model: warm.modelName, enum: modelEnum, totalIn: warm.lastGen.totalInput, sessionId: warm.lastGen.sessionId, steps: warm.stepCount });

  // Candidate A: /btw (trajectoryType: 22)
  console.log('\n=== Step 2: Testing Candidate A (/btw trajectoryType=22) ===');
  await sleep(15000);
  const sqId = randomUUID();
  createdIds.push(sqId);
  await cdp.evalAsync(`(async () => {
    ${FIND_SVC}
    await svc.startCascade({
      cascadeId: ${JSON.stringify(sqId)},
      trajectoryType: 22,
      source: 1,
      baseTrajectoryIdentifier: { identifier: { case: 'cascadeId', value: ${JSON.stringify(convId)} } }
    });
    await svc.sendUserCascadeMessage({
      cascadeId: ${JSON.stringify(sqId)},
      items: [{ chunk: { case: 'text', value: 'Reply ONLY with: .' } }],
      cascadeConfig: { plannerConfig: { requestedModel: { model: { case: 'model', value: ${modelEnum} } } } }
    });
    return true;
  })()`);
  const sqSnap = await waitForGenCount(sqId, 2);
  console.log('/btw Gen 1:', { hitPct: sqSnap.lastGen.hitPct, cacheRead: sqSnap.lastGen.cacheReadTokens, totalIn: sqSnap.lastGen.totalInput, sessionId: sqSnap.lastGen.sessionId });
  await cdp.evalAsync(`(async () => { ${FIND_SVC} await svc.deleteCascadeTrajectory(${JSON.stringify(sqId)}); return true; })()`);

  // Candidate B: Temporary Fork
  console.log('\n=== Step 3: Testing Candidate B (forkConversation) ===');
  await sleep(15000);
  const forkId = await cdp.evalAsync(`(async () => {
    ${FIND_SVC}
    const resp = await svc.forkConversation({ sourceCascadeId: ${JSON.stringify(convId)}, forkAtStepIndex: -1, targetForkWorkspace: 1 });
    await svc.sendUserCascadeMessage({
      cascadeId: resp.newCascadeId,
      items: [{ chunk: { case: 'text', value: 'Reply ONLY with: .' } }],
      cascadeConfig: { plannerConfig: { requestedModel: { model: { case: 'model', value: ${modelEnum} } } } }
    });
    return resp.newCascadeId;
  })()`);
  createdIds.push(forkId);
  const forkSnap = await waitForGenCount(forkId, 2);
  console.log('Fork Gen 1:', { hitPct: forkSnap.lastGen.hitPct, cacheRead: forkSnap.lastGen.cacheReadTokens, totalIn: forkSnap.lastGen.totalInput, sessionId: forkSnap.lastGen.sessionId });
  await cdp.evalAsync(`(async () => { ${FIND_SVC} await svc.deleteCascadeTrajectory(${JSON.stringify(forkId)}); return true; })()`);

  // Candidate D: Direct Minimal Ping + conversationOnly Revert + Follow-up
  console.log('\n=== Step 4: Testing Candidate D (Ping + conversationOnly Revert + Follow-up) ===');
  await sleep(15000);
  const stepsBefore = reader.readConversation(convId, { bypassCache: true }).stepCount;
  await cdp.evalAsync(`(async () => {
    ${FIND_SVC}
    await svc.sendUserCascadeMessage({
      cascadeId: ${JSON.stringify(convId)},
      items: [{ chunk: { case: 'text', value: '[cache-keepalive] Reply ONLY with a single dot: .' } }],
      cascadeConfig: { plannerConfig: { requestedModel: { model: { case: 'model', value: ${modelEnum} } } } }
    });
    return true;
  })()`);
  const afterPing = await waitForGenCount(convId, 2);
  console.log('Ping Gen 1:', { hitPct: afterPing.lastGen.hitPct, cacheRead: afterPing.lastGen.cacheReadTokens, totalIn: afterPing.lastGen.totalInput, outTok: afterPing.lastGen.outputTokens, sessionId: afterPing.lastGen.sessionId, steps: afterPing.stepCount });

  await cdp.evalAsync(`(async () => {
    ${FIND_SVC}
    await stepHandler.revertToIndex(${JSON.stringify(convId)}, ${stepsBefore - 1}, { conversationOnly: true });
    return true;
  })()`);
  await sleep(1500);
  const afterRev = reader.readConversation(convId, { bypassCache: true });
  console.log('After conversationOnly revert:', { steps: afterRev.stepCount, genCount: afterRev.genCount });

  await sleep(15000);
  await cdp.evalAsync(`(async () => {
    ${FIND_SVC}
    await svc.sendUserCascadeMessage({
      cascadeId: ${JSON.stringify(convId)},
      items: [{ chunk: { case: 'text', value: 'Reply ONLY with: FOLLOWUP_OK' } }],
      cascadeConfig: { plannerConfig: { requestedModel: { model: { case: 'model', value: ${modelEnum} } } } }
    });
    return true;
  })()`);
  const postRev = await waitForGenCount(convId, afterRev.genCount + 1);
  console.log('Post-revert real turn:', { hitPct: postRev.lastGen.hitPct, cacheRead: postRev.lastGen.cacheReadTokens, totalIn: postRev.lastGen.totalInput, outTok: postRev.lastGen.outputTokens, sessionId: postRev.lastGen.sessionId });
} finally {
  for (const id of createdIds) {
    try { await convApi('DeleteConversation', { conversationId: id }); } catch {}
    try { await cdp.evalAsync(`(async () => { ${FIND_SVC} await svc.deleteCascadeTrajectory(${JSON.stringify(id)}); return true; })()`); } catch {}
  }
  cdp.close();
  console.log('\nCleanup complete.');
}
