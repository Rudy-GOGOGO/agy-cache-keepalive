import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createSettingsStore, DEFAULT_SETTINGS, normalizeSettings } from '../sidecars/cache-monitor/settings.mjs';
import { createSessionCacheReader, matchPrice } from '../sidecars/cache-monitor/session-cache.mjs';
import { startWebUi } from '../sidecars/cache-monitor/web-ui.mjs';
import { fields, milliseconds } from '../sidecars/cache-monitor/protobuf.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = dirname(__dirname);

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

function encodeField(fieldNum, wireType, payload) {
  const tag = encodeVarint((fieldNum << 3) | wireType);
  if (wireType === 0) return Buffer.concat([tag, encodeVarint(payload)]);
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  return Buffer.concat([tag, encodeVarint(buf.length), buf]);
}

function encodeTimestamp(ms) {
  const sec = Math.floor(ms / 1000);
  const nanos = Math.round((ms % 1000) * 1e6);
  return Buffer.concat([
    encodeField(1, 0, sec),
    encodeField(2, 0, nanos)
  ]);
}

test('plugin.json and sidecar.json adhere to companion plugin conventions', () => {
  const manifest = JSON.parse(readFileSync(join(rootDir, 'plugin.json'), 'utf8'));
  assert.match(manifest.name, /^agy-powertools-mods-[a-z0-9][a-z0-9-]{0,47}$/);
  assert.equal(manifest.logo, 'assets/logo.svg');
  assert.ok(existsSync(join(rootDir, manifest.logo)));

  const sidecar = JSON.parse(readFileSync(join(rootDir, 'sidecars/cache-monitor/sidecar.json'), 'utf8'));
  assert.equal(sidecar.command, 'node');
  assert.deepEqual(sidecar.args, ['main.mjs']);
  assert.equal(sidecar.has_web_ui, true);
});

test('settings store validates, persists, and resets settings cleanly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cache-tool-settings-'));
  try {
    const store = createSettingsStore(dir);
    assert.deepEqual(store.get(), DEFAULT_SETTINGS);

    const updated = store.set({
      enabled: false,
      ttlSec: 600,
      warnSec: 0,
      labelMode: 'both',
      hideWhenCold: false,
      popoverTrigger: 'click',
      iconOnly: true,
      mutedColor: true
    });
    assert.equal(updated.enabled, false);
    assert.equal(updated.ttlSec, 600);
    assert.equal(updated.warnSec, 0);
    assert.equal(updated.labelMode, 'both');
    assert.equal(updated.popoverTrigger, 'click');

    // Reload from disk in a fresh store instance
    const reloaded = createSettingsStore(dir).get();
    assert.deepEqual(reloaded, updated);

    // Invalid values rejected
    assert.throws(() => store.set({ ttlSec: 15 }));
    assert.throws(() => store.set({ warnSec: -5 }));
    assert.throws(() => store.set({ labelMode: 'unknown' }));
    assert.throws(() => store.set({ popoverTrigger: 'focus' }));
    assert.throws(() => store.set({ unknownKey: true }));

    // Corrupted partial object normalized safely
    const norm = normalizeSettings({ ttlSec: 999999, labelMode: 'status' });
    assert.equal(norm.ttlSec, DEFAULT_SETTINGS.ttlSec);
    assert.equal(norm.labelMode, 'status');

    assert.deepEqual(store.reset(), DEFAULT_SETTINGS);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('protobuf wire reader decodes timestamps accurately', () => {
  const nowMs = 1797377647123;
  const buf = encodeTimestamp(nowMs);
  assert.equal(Math.round(milliseconds(buf)), nowMs);
  const parsed = fields(buf);
  assert.equal(parsed.get(1)[0], Math.floor(nowMs / 1000));
});

test('session cache reader parses synthetic Antigravity SQLite conversation DB', () => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'cache-tool-db-'));
  const prevAppData = process.env.ANTIGRAVITY_APP_DATA_DIR;
  try {
    const appData = join(fakeHome, '.gemini', 'antigravity');
    const convDir = join(appData, 'conversations');
    const cid = 'test-conv-12345';
    process.env.ANTIGRAVITY_APP_DATA_DIR = appData;

    const dbPath = join(convDir, `${cid}.db`);
    mkdirSync(convDir, { recursive: true });
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
    `);

    const reqTimeMs = Date.now() - 42_000;
    const stepMeta = encodeField(8, 2, encodeTimestamp(reqTimeMs));
    db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(1, stepMeta);

    const usage = Buffer.concat([
      encodeField(2, 0, 2000),   // inputTokens
      encodeField(3, 0, 500),    // outputTokens
      encodeField(5, 0, 98000)   // cacheReadTokens
    ]);
    const ctx = encodeField(1, 0, 100000);
    const start = encodeField(10, 2, ctx);
    const chat = Buffer.concat([
      encodeField(4, 2, usage),
      encodeField(9, 2, start),
      encodeField(21, 2, Buffer.from('Gemini 4 Neon (High)', 'utf8'))
    ]);
    const gen = Buffer.concat([
      encodeField(1, 2, chat),
      encodeField(2, 0, 1) // stepIndex = 1
    ]);
    db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(0, gen);
    db.close();

    const reader = createSessionCacheReader(fakeHome);
    const snap = reader.readConversation(cid);
    assert.ok(snap);
    assert.equal(snap.conversationId, cid);
    assert.equal(snap.lastRequestAtMs, reqTimeMs);
    assert.equal(snap.usedTokens, 100000);
    assert.equal(snap.modelName, 'Gemini 4 Neon (High)');
    assert.equal(snap.lastHitPct, 98);
    assert.equal(snap.requestCount, 1);

    const expectedSaved = (98000 * (3.0 - 0.15)) / 1e6;
    assert.ok(Math.abs(snap.savedUsd - expectedSaved) < 1e-5);
    assert.equal(matchPrice('Gemini 4 Neon (High)').key, 'neon');
  } finally {
    if (prevAppData === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevAppData;
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('standalone Web UI serves config page, enforces token auth, and updates settings', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cache-tool-web-'));
  const store = createSettingsStore(dir);
  const port = 58891;
  const token = 'unit-test-token';
  const close = await startWebUi({
    port,
    token,
    version: '1.0.0',
    getPayload: () => ({ version: '1.0.0', settings: store.get(), health: { connectedWindows: 1, cdpPort: 9222 } }),
    onSetSettings: async patch => store.set(patch),
    onResetSettings: async () => store.reset()
  });

  try {
    const htmlRes = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(htmlRes.status, 200);
    assert.ok((await htmlRes.text()).includes('缓存倒计时工具'));

    const unauth = await fetch(`http://127.0.0.1:${port}/api/status`);
    assert.equal(unauth.status, 401);

    const statusRes = await fetch(`http://127.0.0.1:${port}/api/status?token=${token}`);
    assert.equal(statusRes.status, 200);
    assert.equal((await statusRes.json()).settings.ttlSec, 300);

    const postRes = await fetch(`http://127.0.0.1:${port}/api/settings`, {
      method: 'POST',
      headers: { 'x-sidecar-token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ttlSec: 900, warnSec: 0, labelMode: 'status' })
    });
    assert.equal(postRes.status, 200);
    const body = await postRes.json();
    assert.equal(body.settings.ttlSec, 900);
    assert.equal(body.settings.warnSec, 0);
    assert.equal(body.settings.labelMode, 'status');

    const badPost = await fetch(`http://127.0.0.1:${port}/api/settings`, {
      method: 'POST',
      headers: { 'x-sidecar-token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ttlSec: 1 })
    });
    assert.equal(badPost.status, 400);

    const resetRes = await fetch(`http://127.0.0.1:${port}/api/reset`, {
      method: 'POST',
      headers: { 'x-sidecar-token': token, 'Content-Type': 'application/json' },
      body: '{}'
    });
    assert.equal(resetRes.status, 200);
    assert.equal((await resetRes.json()).settings.ttlSec, 300);
  } finally {
    await close();
    rmSync(dir, { recursive: true, force: true });
  }
});
