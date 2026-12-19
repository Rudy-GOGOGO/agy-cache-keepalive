import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

function findPreloadJs(env = process.env) {
  const candidates = [
    env.ANTIGRAVITY_APP_DATA_DIR && join(env.ANTIGRAVITY_APP_DATA_DIR, 'lib', 'node_modules', 'sidecar_sdk', 'preload.js'),
    join(homedir(), '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'preload.js')
  ].filter(Boolean);
  for (const p of candidates) {
    if (existsSync(p)) {
      try { return readFileSync(p, 'utf8'); } catch {}
    }
  }
  return '';
}

function readJsonBody(req, maxBytes = 16384) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => {
      raw += chunk;
      if (raw.length > maxBytes) {
        reject(new Error('Body too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw.trim()) { resolve({}); return; }
      try { resolve(JSON.parse(raw)); }
      catch { reject(new Error('Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

function renderHtml(version) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Cache Keep-Alive</title>
  <script src="/preload.js"></script>
  <style>
    :root {
      color-scheme: dark light;
      --ka-bg: var(--background, #141518);
      --ka-fg: var(--foreground, #f2f4f8);
      --ka-card: var(--card, #1c1e23);
      --ka-surface: var(--secondary, rgba(255, 255, 255, 0.06));
      --ka-surface-hover: color-mix(in srgb, var(--ka-fg) 10%, transparent);
      --ka-border: var(--border, rgba(255, 255, 255, 0.12));
      --ka-muted: var(--muted-foreground, #9aa0ae);
      --ka-success: var(--success, #10b981);
      --ka-warning: var(--warning, #f59e0b);
      --ka-error: var(--error, #ef4444);
      --ka-accent: #10b981;
    }
    @media (prefers-color-scheme: light) {
      :root {
        --ka-bg: var(--background, #f6f7f9);
        --ka-fg: var(--foreground, #111827);
        --ka-card: var(--card, #ffffff);
        --ka-surface: var(--secondary, rgba(15, 23, 42, 0.04));
        --ka-border: var(--border, rgba(15, 23, 42, 0.12));
        --ka-muted: var(--muted-foreground, #64748b);
      }
    }
    * { box-sizing: border-box; }
    [hidden] { display: none !important; }
    html, body {
      margin: 0;
      padding: 0;
      min-height: 100%;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", sans-serif;
      font-size: 13px;
      background: var(--ka-bg);
      color: var(--ka-fg);
      line-height: 1.5;
      -webkit-font-smoothing: antialiased;
    }
    .wrap {
      max-width: 600px;
      margin: 0 auto;
      padding: 12px 14px 24px;
      display: flex;
      flex-direction: column;
      gap: 11px;
    }
    .wrap.is-global {
      max-width: 940px;
      padding: 16px 22px 28px;
    }
    .head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .head h1 {
      margin: 0;
      font-size: 15px;
      font-weight: 600;
      display: flex;
      align-items: center;
      gap: 7px;
      color: var(--ka-fg);
    }
    .seg-bar {
      display: flex;
      padding: 3px;
      border-radius: 10px;
      background: var(--ka-surface);
      border: 1px solid var(--ka-border);
      gap: 3px;
    }
    .seg-btn {
      flex: 1;
      border: 0;
      border-radius: 7px;
      padding: 6px 10px;
      font-size: 12.5px;
      font-weight: 500;
      background: transparent;
      color: var(--ka-muted);
      cursor: pointer;
      transition: background-color 120ms ease, color 120ms ease;
    }
    .seg-btn:hover { color: var(--ka-fg); }
    .seg-btn.is-active {
      background: var(--ka-card);
      color: var(--ka-fg);
      box-shadow: 0 1px 3px rgba(0, 0, 0, 0.22);
    }
    .sub-tabs {
      display: flex;
      gap: 4px;
      border-bottom: 1px solid var(--ka-border);
      padding-bottom: 6px;
      overflow-x: auto;
    }
    .sub-tab {
      border: 1px solid transparent;
      border-radius: 7px;
      padding: 4px 10px;
      font-size: 12px;
      font-weight: 500;
      background: transparent;
      color: var(--ka-muted);
      cursor: pointer;
      white-space: nowrap;
      transition: background-color 120ms ease, color 120ms ease, border-color 120ms ease;
    }
    .sub-tab:hover { color: var(--ka-fg); background: var(--ka-surface); }
    .sub-tab.is-active {
      background: color-mix(in srgb, var(--ka-success) 14%, transparent);
      border-color: color-mix(in srgb, var(--ka-success) 38%, transparent);
      color: var(--ka-success);
    }
    .badge {
      font-size: 10.5px;
      padding: 1.5px 6.5px;
      border-radius: 999px;
      background: color-mix(in srgb, var(--ka-success) 18%, transparent);
      color: var(--ka-success);
      font-weight: 500;
      white-space: nowrap;
    }
    .badge.muted { background: color-mix(in srgb, var(--ka-muted) 18%, transparent); color: var(--ka-muted); }
    .badge.warn { background: color-mix(in srgb, var(--ka-warning) 18%, transparent); color: var(--ka-warning); }
    .badge.err { background: color-mix(in srgb, var(--ka-error) 18%, transparent); color: var(--ka-error); }
    .card {
      background: color-mix(in srgb, var(--ka-card) 92%, var(--ka-fg) 3%);
      border: 1px solid var(--ka-border);
      border-radius: 11px;
      padding: 11px 13px;
      display: flex;
      flex-direction: column;
      gap: 9px;
    }
    .row { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
    .row.is-disabled { opacity: 0.55; }
    .meta { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1; }
    .title { font-weight: 500; color: var(--ka-fg); display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap; }
    .desc { font-size: 11.5px; color: var(--ka-muted); }
    .section-title { font-size: 11.5px; font-weight: 600; color: var(--ka-muted); }
    .divider { height: 1px; background: var(--ka-border); margin: 1px 0; }
    .ctrl-group { display: inline-flex; align-items: center; gap: 6px; flex-shrink: 0; }
    select {
      padding: 5px 8px;
      border-radius: 7px;
      border: 1px solid var(--ka-border);
      background: var(--ka-bg);
      color: var(--ka-fg);
      font-size: 12px;
      max-width: 100%;
      outline: none;
    }
    select:focus { border-color: color-mix(in srgb, var(--ka-success) 65%, transparent); }
    select option { background: var(--ka-card); color: var(--ka-fg); }
    select:disabled { cursor: not-allowed; opacity: 0.6; }
    .full-select { width: 100%; }
    input[type="checkbox"] {
      width: 16px;
      height: 16px;
      accent-color: var(--ka-accent);
      cursor: pointer;
    }
    .kpi-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
    .wrap.is-global .kpi-grid { grid-template-columns: repeat(4, minmax(0, 1fr)); }
    .kpi-box {
      padding: 8px 10px;
      border-radius: 9px;
      background: var(--ka-surface);
      border: 1px solid var(--ka-border);
      display: flex;
      flex-direction: column;
      gap: 2px;
      font-variant-numeric: tabular-nums;
    }
    .kpi-label { font-size: 10.5px; color: var(--ka-muted); }
    .kpi-val { font-size: 14px; font-weight: 600; color: var(--ka-fg); }
    .kpi-sub { font-size: 10.5px; color: var(--ka-muted); }
    .list-col { display: flex; flex-direction: column; gap: 7px; }
    .scroll-list { max-height: 360px; overflow-y: auto; }
    .item-box {
      padding: 8px 10px;
      border-radius: 8px;
      background: var(--ka-surface);
      border: 1px solid var(--ka-border);
      display: flex;
      flex-direction: column;
      gap: 4px;
      font-size: 12px;
      font-variant-numeric: tabular-nums;
    }
    .item-box.is-clickable { cursor: pointer; transition: border-color 120ms ease, background-color 120ms ease; }
    .item-box.is-clickable:hover { border-color: color-mix(in srgb, var(--ka-success) 48%, transparent); background: var(--ka-surface-hover); }
    .item-box.is-selected { border-color: color-mix(in srgb, var(--ka-success) 55%, transparent); }
    .btn {
      padding: 5px 10px;
      border-radius: 7px;
      border: 1px solid var(--ka-border);
      background: var(--ka-surface);
      color: var(--ka-fg);
      font-size: 12px;
      cursor: pointer;
      white-space: nowrap;
      transition: background-color 120ms ease, border-color 120ms ease;
    }
    .btn.sm { padding: 3px 8px; font-size: 11px; }
    .btn.primary {
      border-color: color-mix(in srgb, var(--ka-success) 48%, transparent);
      color: var(--ka-success);
      background: color-mix(in srgb, var(--ka-success) 14%, transparent);
    }
    .btn.danger {
      border-color: color-mix(in srgb, var(--ka-error) 48%, transparent);
      color: var(--ka-error);
      background: color-mix(in srgb, var(--ka-error) 12%, transparent);
    }
    .btn:hover:not(:disabled) { background: var(--ka-surface-hover); }
    .btn:disabled { opacity: 0.55; cursor: default; }
    .ov-tag {
      font-size: 10px;
      padding: 1px 5px;
      border-radius: 999px;
      background: color-mix(in srgb, var(--ka-success) 18%, transparent);
      color: var(--ka-success);
      font-weight: 500;
    }
    .field-reset {
      border: 1px solid var(--ka-border);
      background: transparent;
      color: var(--ka-muted);
      font-size: 11px;
      line-height: 1;
      padding: 3px 5px;
      border-radius: 5px;
      cursor: pointer;
    }
    .field-reset:hover { color: var(--ka-fg); border-color: var(--ka-muted); }
    .preview-row { display: flex; flex-wrap: wrap; gap: 8px; }
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 5px 10px;
      border-radius: 8px;
      background: var(--ka-surface);
      border: 1px solid var(--ka-border);
      font-variant-numeric: tabular-nums;
      font-size: 12.5px;
      font-weight: 500;
    }
    .probe-cost { font-weight: 600; white-space: nowrap; color: var(--ka-fg); }
    .probe-cost.is-miss { color: var(--ka-warning); }
    .probe-cost.is-error { color: var(--ka-error); }
    .link-inline {
      border: 0;
      padding: 0;
      background: transparent;
      color: var(--ka-fg);
      font: inherit;
      font-weight: 500;
      cursor: pointer;
      text-align: left;
    }
    .link-inline:hover { text-decoration: underline; color: var(--ka-success); }
    .status-line { font-size: 11.5px; color: var(--ka-muted); display: flex; justify-content: space-between; gap: 8px; padding-top: 2px; }
  </style>
</head>
<body>
  <div class="wrap" id="appWrap">
    <div class="head">
      <h1><span id="pageTitle">缓存保活</span> <span class="badge">v${version}</span></h1>
      <button id="refreshBtn" class="btn sm" type="button">刷新</button>
    </div>

    <div class="seg-bar">
      <button id="modeGlobalBtn" class="seg-btn" type="button">🌐 全局总览</button>
      <button id="modeConvBtn" class="seg-btn" type="button">💬 单对话视图</button>
    </div>

    <!-- Single-Conversation View -->
    <div id="convView" style="display:flex;flex-direction:column;gap:11px;" hidden>
      <select id="convSelect" class="full-select"></select>

      <div class="card" id="convHeroCard">
        <div class="row">
          <div class="meta">
            <div class="title" id="convHeroTitle">未选择对话</div>
            <div class="desc" id="convHeroMeta">在 Antigravity 中打开对话后可查看实时状态</div>
          </div>
          <div class="ctrl-group">
            <label style="display:inline-flex;align-items:center;gap:5px;font-size:12px;cursor:pointer;" title="开关本对话主动保活">
              <input id="convQuickKa" type="checkbox" />
              <span id="convQuickKaLabel">保活</span>
            </label>
            <button id="convActionBtn" class="btn sm primary" type="button">立即保活</button>
          </div>
        </div>
        <div id="convFeedback" class="desc" hidden></div>
        <div id="convKpis" class="kpi-grid"></div>
      </div>

      <div class="card">
        <div class="sub-tabs">
          <button class="sub-tab is-active" data-conv-tab="ledger" type="button" id="convTabLedger">本对话流水</button>
          <button class="sub-tab" data-conv-tab="policy" type="button" id="convTabPolicy">本对话策略</button>
        </div>
        <div id="convPaneLedger" class="list-col"></div>
        <div id="convPanePolicy" class="list-col" hidden></div>
      </div>
    </div>

    <!-- Global View -->
    <div id="globalView" style="display:flex;flex-direction:column;gap:11px;" hidden>
      <div class="card">
        <div class="row">
          <span class="section-title">全局保活总账（跨全部对话）</span>
          <span id="globalLedgerBadge" class="badge muted">0 条记录</span>
        </div>
        <div id="globalKpis" class="kpi-grid"></div>
      </div>

      <div class="card">
        <div class="sub-tabs">
          <button class="sub-tab is-active" data-global-tab="convs" type="button" id="gTabConvs">活跃对话</button>
          <button class="sub-tab" data-global-tab="ledger" type="button" id="gTabLedger">全量流水</button>
          <button class="sub-tab" data-global-tab="models" type="button" id="gTabModels">模型学习</button>
          <button class="sub-tab" data-global-tab="settings" type="button" id="gTabSettings">全局设置</button>
        </div>

        <div id="gPaneConvs" class="list-col"></div>
        <div id="gPaneLedger" class="list-col" hidden></div>
        <div id="gPaneModels" class="list-col" hidden></div>
        <div id="gPaneSettings" class="list-col" hidden></div>
      </div>
    </div>

    <div class="status-line">
      <span id="statusText">正在连接窗口…</span>
      <span id="saveHint"></span>
    </div>
  </div>

  <script>
    (() => {
      function syncColorScheme() {
        try {
          const bg = getComputedStyle(document.body).backgroundColor || '';
          const m = bg.match(/rgba?\\(\\s*(\\d+)\\s*,\\s*(\\d+)\\s*,\\s*(\\d+)/);
          if (!m) return;
          const lum = (0.2126 * Number(m[1]) + 0.7152 * Number(m[2]) + 0.0722 * Number(m[3])) / 255;
          document.documentElement.style.colorScheme = lum < 0.5 ? 'dark' : 'light';
        } catch {}
      }
      window.addEventListener('message', e => {
        if (e?.data?.type === 'theme-change') setTimeout(syncColorScheme, 0);
      });
      syncColorScheme();

      const injectedCfg = (typeof window.__ANTIGRAVITY_SIDECAR_CONFIG__ === 'object' && window.__ANTIGRAVITY_SIDECAR_CONFIG__) ? window.__ANTIGRAVITY_SIDECAR_CONFIG__ : null;
      const rawSearch = (typeof window.__ANTIGRAVITY_SIDECAR_SEARCH__ === 'string' && window.__ANTIGRAVITY_SIDECAR_SEARCH__) ? window.__ANTIGRAVITY_SIDECAR_SEARCH__ : (location.search || '');
      const searchParams = new URLSearchParams(rawSearch.startsWith('?') ? rawSearch : ('?' + rawSearch));
      const isGlobalEntry = searchParams.get('mode') === 'global';
      const initialConvHint = (injectedCfg && typeof injectedCfg.conversationId === 'string' && injectedCfg.conversationId)
        || searchParams.get('conversationId')
        || (window.sidecar && typeof window.sidecar.conversationId === 'string' ? window.sidecar.conversationId : '')
        || '';

      if (isGlobalEntry) {
        document.getElementById('appWrap')?.classList.add('is-global');
        const pt = document.getElementById('pageTitle');
        if (pt) pt.textContent = '缓存保活全局总览';
      }

      const token = (injectedCfg && typeof injectedCfg.token === 'string' && injectedCfg.token)
        || searchParams.get('token')
        || '';
      const headers = token ? { 'x-sidecar-token': token, 'Content-Type': 'application/json' } : { 'Content-Type': 'application/json' };
      const apiFetch = (url, opts = {}) => {
        if (window.sidecar && typeof window.sidecar.fetch === 'function') {
          return window.sidecar.fetch(url, opts);
        }
        return fetch(url, opts);
      };

      const FIELD_LABELS = {
        keepaliveEnabled: '主动保活',
        keepaliveAdaptive: '自适应',
        keepaliveIntervalSec: '保活周期',
        keepaliveMinContextTokens: '上下文门槛',
        keepaliveMaxIdleMin: '空闲休眠',
        ttlSec: '手动TTL',
        warnSec: '预警'
      };
      const KA_STATE_META = {
        armed: { text: '自动保活中', cls: '' },
        due: { text: '即将续期', cls: '' },
        probing: { text: '保活中…', cls: '' },
        cleaning_up: { text: '清理探针中', cls: 'warn' },
        paused_afk: { text: '空闲休眠', cls: 'muted' },
        below_min_tokens: { text: '上下文不足', cls: 'muted' },
        already_expired: { text: '估算过期', cls: 'warn' },
        deferred_typing: { text: '输入顺延', cls: 'warn' },
        deferred_busy: { text: '执行中', cls: 'muted' },
        breaker: { text: '已熔断', cls: 'err' },
        disabled: { text: '保活已关', cls: 'muted' },
        cold: { text: '未建缓存', cls: 'muted' }
      };

      let state = null;
      let viewMode = isGlobalEntry ? 'global' : 'conversation';
      let userPinnedMode = false;
      let selectedConvId = initialConvHint;
      let userPinnedConv = false;
      let convTab = 'ledger';
      let globalTab = 'convs';
      let probeBusy = false;
      let probeFeedback = '';

      function fmt(sec) {
        const s = Math.max(0, Math.floor(Number(sec) || 0));
        const m = Math.floor(s / 60), rem = s % 60;
        return m + ':' + String(rem).padStart(2, '0');
      }

      function fmtTokens(n) {
        const v = Number(n) || 0;
        if (v >= 1e6) return (v / 1e6).toFixed(2).replace(/\\.?0+$/, '') + 'M';
        if (v >= 1e3) return (v / 1e3).toFixed(1).replace(/\\.0$/, '') + 'K';
        return String(Math.round(v));
      }

      function fmtMoney(usd) {
        const cur = state?.prefs?.currency || { code: 'USD', symbol: '$', rate: 1, decimals: 2 };
        const amt = (Number(usd) || 0) * (Number(cur.rate) || 1);
        if (!Number.isFinite(amt)) return '-';
        const neg = amt < 0;
        const abs = Math.abs(amt);
        let body;
        if (cur.decimals === 0) body = cur.symbol + Math.round(abs).toLocaleString('en-US');
        else if (abs > 0 && abs < 0.01) body = cur.symbol + abs.toFixed(4);
        else if (abs > 0 && abs < 0.1) body = cur.symbol + abs.toFixed(3);
        else body = cur.symbol + abs.toFixed(2);
        return neg ? ('-' + body) : body;
      }

      function fmtSignedMoney(usd) {
        const n = Number(usd) || 0;
        if (n > 0) return '+' + fmtMoney(n);
        return fmtMoney(n);
      }

      function fmtTime(tsMs) {
        if (!Number.isFinite(tsMs) || tsMs <= 0) return '-';
        const d = new Date(tsMs);
        const mm = String(d.getMonth() + 1).padStart(2, '0');
        const dd = String(d.getDate()).padStart(2, '0');
        const hh = String(d.getHours()).padStart(2, '0');
        const mi = String(d.getMinutes()).padStart(2, '0');
        const ss = String(d.getSeconds()).padStart(2, '0');
        return mm + '-' + dd + ' ' + hh + ':' + mi + ':' + ss;
      }

      function convDisplayLabel(c) {
        const shortId = String(c?.conversationId || '').slice(0, 8);
        if (c?.title) {
          const clean = c.title.length > 26 ? c.title.slice(0, 26) + '…' : c.title;
          return clean + ' (' + shortId + ')';
        }
        return '对话 ' + shortId;
      }

      function formatOverrideValue(k, v) {
        if (typeof v === 'boolean') return v ? '开' : '关';
        if (k === 'keepaliveIntervalSec' || k === 'ttlSec') return Math.round(v / 60) + 'm';
        if (k === 'warnSec') return v === 0 ? '关' : v + 's';
        if (k === 'keepaliveMinContextTokens') return fmtTokens(v);
        if (k === 'keepaliveMaxIdleMin') return v + 'm';
        return String(v);
      }

      function buildKpiBoxes(container, items) {
        container.replaceChildren();
        for (const k of items) {
          const b = document.createElement('div');
          b.className = 'kpi-box';
          if (k.title) b.title = k.title;
          const lbl = document.createElement('span');
          lbl.className = 'kpi-label';
          lbl.textContent = k.label;
          const v = document.createElement('span');
          v.className = 'kpi-val';
          if (k.color) v.style.color = k.color;
          v.textContent = k.val;
          b.append(lbl, v);
          if (k.sub) {
            const s = document.createElement('span');
            s.className = 'kpi-sub';
            s.textContent = k.sub;
            b.appendChild(s);
          }
          container.appendChild(b);
        }
      }

      function buildProbeLedgerRows(container, probes, { showConvLink = false, emptyText = '' } = {}) {
        container.replaceChildren();
        const note = document.createElement('div');
        note.className = 'desc';
        note.textContent = '口径：「全会话缓存已省」含连续对话与工具调用的自然缓存命中；「保活挽救已省」仅统计经保活续期且静置超估算 TTL 后回归首轮避免的冷读差价；净收益 = 挽救 − 投入。';
        container.appendChild(note);

        if (!probes.length) {
          const empty = document.createElement('div');
          empty.className = 'desc';
          empty.textContent = emptyText || '暂无保活触发记录。';
          container.appendChild(empty);
          return;
        }

        const list = document.createElement('div');
        list.className = 'list-col scroll-list';
        for (const ev of probes) {
          const item = document.createElement('div');
          item.className = 'item-box';

          const top = document.createElement('div');
          top.className = 'row';
          const left = document.createElement('div');
          left.className = 'title';

          const statusBadge = document.createElement('span');
          statusBadge.className = 'badge' + (ev.status === 'miss' ? ' warn' : (ev.status === 'error' ? ' err' : ''));
          statusBadge.textContent = ev.status === 'hit'
            ? ('命中 ' + ev.hitPct + '%')
            : ev.status === 'miss'
              ? ('未命中 ' + ev.hitPct + '%')
              : '失败';
          left.appendChild(statusBadge);

          const modeBadge = document.createElement('span');
          modeBadge.className = 'badge muted';
          modeBadge.textContent = ev.mode === 'manual' ? '手动' : '自动';
          left.appendChild(modeBadge);

          if (showConvLink) {
            const link = document.createElement('button');
            link.type = 'button';
            link.className = 'link-inline';
            link.textContent = convDisplayLabel({ conversationId: ev.conversationId, title: ev.title });
            link.title = '查看该对话详情';
            link.addEventListener('click', () => openConversationView(ev.conversationId));
            left.appendChild(link);
          } else {
            const tm = document.createElement('span');
            tm.className = 'desc';
            tm.textContent = fmtTime(ev.ts);
            left.appendChild(tm);
          }

          const costEl = document.createElement('span');
          costEl.className = 'probe-cost' + (ev.status === 'miss' ? ' is-miss' : (ev.status === 'error' ? ' is-error' : ''));
          costEl.textContent = ev.status === 'error' ? '报错' : fmtMoney(ev.costUsd);
          top.append(left, costEl);

          const detail = document.createElement('div');
          detail.className = 'desc';
          const prefix = showConvLink ? (fmtTime(ev.ts) + ' · ') : '';
          if (ev.status === 'error') {
            detail.style.color = 'var(--ka-error)';
            detail.textContent = prefix + '间隔 ' + fmt(ev.gapSec || 0) + ' · ' + (ev.error || '探针执行失败');
          } else {
            const revertTxt = ev.reverted === false ? '未回滚（并发消息）' : '已静默回滚';
            detail.textContent = prefix
              + '间隔 ' + fmt(ev.gapSec || 0)
              + ' · 缓存读 ' + fmtTokens(ev.cacheReadTokens)
              + ' / 冷输入 ' + fmtTokens(ev.uncachedInputTokens)
              + ' / 输出 ' + fmtTokens(ev.outputTokens)
              + ' · ' + revertTxt;
          }
          item.append(top, detail);
          list.appendChild(item);
        }
        container.appendChild(list);
      }

      function buildPolicyForm(container, { scope, convId = '', policy, overrides = {}, globalSettings }) {
        container.replaceChildren();
        const isConv = scope === 'conversation';
        const ovKeys = Object.keys(overrides || {});
        const isAdaptive = Boolean(policy.keepaliveAdaptive);

        if (isConv) {
          const bar = document.createElement('div');
          bar.className = 'row';
          const hint = document.createElement('span');
          hint.className = 'desc';
          hint.textContent = ovKeys.length > 0
            ? ('已为本对话覆盖 ' + ovKeys.length + ' 项策略，其余跟随全局默认')
            : '当前全部策略均跟随全局默认；修改下方任意项将仅作用于本对话';
          bar.appendChild(hint);
          if (ovKeys.length > 0) {
            const rst = document.createElement('button');
            rst.type = 'button';
            rst.className = 'btn sm';
            rst.textContent = '恢复跟随全局';
            rst.addEventListener('click', () => void sendReset('conversation', convId));
            bar.appendChild(rst);
          }
          container.appendChild(bar);
        }

        const addRow = ({ key, title, desc, control, disabled = false }) => {
          const row = document.createElement('label');
          row.className = 'row' + (disabled ? ' is-disabled' : '');
          const meta = document.createElement('span');
          meta.className = 'meta';
          const tEl = document.createElement('span');
          tEl.className = 'title';
          tEl.textContent = title;
          if (isConv && Object.hasOwn(overrides, key)) {
            const tag = document.createElement('span');
            tag.className = 'ov-tag';
            tag.textContent = '已覆盖';
            tEl.appendChild(tag);
          }
          meta.appendChild(tEl);
          if (desc) {
            const dEl = document.createElement('span');
            dEl.className = 'desc';
            dEl.textContent = desc;
            meta.appendChild(dEl);
          }
          const ctrl = document.createElement('span');
          ctrl.className = 'ctrl-group';
          if (isConv && Object.hasOwn(overrides, key)) {
            const rBtn = document.createElement('button');
            rBtn.type = 'button';
            rBtn.className = 'field-reset';
            rBtn.textContent = '↺';
            rBtn.title = '恢复本项跟随全局默认';
            rBtn.addEventListener('click', e => {
              e.preventDefault();
              e.stopPropagation();
              void sendPatch({ [key]: null }, 'conversation', convId);
            });
            ctrl.appendChild(rBtn);
          }
          ctrl.appendChild(control);
          row.append(meta, ctrl);
          container.appendChild(row);
        };

        const addDivider = () => {
          const d = document.createElement('div');
          d.className = 'divider';
          container.appendChild(d);
        };

        const mkCheck = (key, checked, fieldScope = scope) => {
          const cb = document.createElement('input');
          cb.type = 'checkbox';
          cb.checked = Boolean(checked);
          cb.addEventListener('change', () => void sendPatch({ [key]: cb.checked }, fieldScope, convId));
          return cb;
        };

        const mkSelect = (key, value, options, { isNum = true, disabled = false, fieldScope = scope } = {}) => {
          const sel = document.createElement('select');
          sel.disabled = Boolean(disabled);
          for (const [val, label] of options) {
            const opt = document.createElement('option');
            opt.value = String(val);
            opt.textContent = label;
            if (String(val) === String(value)) opt.selected = true;
            sel.appendChild(opt);
          }
          sel.addEventListener('change', () => void sendPatch({ [key]: isNum ? Number(sel.value) : sel.value }, fieldScope, convId));
          return sel;
        };

        addRow({
          key: 'keepaliveEnabled',
          title: isConv ? '本对话启用主动保活' : '全局默认启用主动保活',
          desc: '定时在空闲会话执行极简续期并自动静默回滚，不修改工作区文件。',
          control: mkCheck('keepaliveEnabled', policy.keepaliveEnabled)
        });
        addDivider();
        addRow({
          key: 'keepaliveAdaptive',
          title: '自适应策略（AIMD 动态跟调）',
          desc: '按模型在线学习真实 TTL，防单次副本漂移误判。',
          control: mkCheck('keepaliveAdaptive', policy.keepaliveAdaptive)
        });
        addDivider();
        addRow({
          key: 'keepaliveIntervalSec',
          title: isAdaptive ? '保活周期上限（自适应）' : '固定保活周期（手动）',
          desc: isAdaptive ? '自适应模式下作为周期上限/基准（最高 8 分钟）。' : '固定间隔发送探针（最高 15 分钟）。',
          control: mkSelect('keepaliveIntervalSec', policy.keepaliveIntervalSec, [
            [180, '3 分钟'], [240, '4 分钟'], [300, '5 分钟'], [360, '6 分钟（推荐）'],
            [420, '7 分钟'], [480, '8 分钟'],
            ...(isAdaptive ? [] : [[600, '10 分钟'], [900, '15 分钟']])
          ])
        });
        addDivider();
        addRow({
          key: 'keepaliveMinContextTokens',
          title: '最小上下文门槛',
          desc: '仅对达到该上下文体量的会话保活，小对话不浪费配额。',
          control: mkSelect('keepaliveMinContextTokens', policy.keepaliveMinContextTokens, [
            [16000, '16K tokens'], [32000, '32K tokens（推荐）'], [50000, '50K tokens'], [80000, '80K tokens'], [100000, '100K tokens']
          ])
        });
        addDivider();
        addRow({
          key: 'keepaliveMaxIdleMin',
          title: '最大空闲保活时长',
          desc: '仅在主动保活开启后生效；不会延长单次缓存 TTL，超限自动休眠。',
          control: mkSelect('keepaliveMaxIdleMin', policy.keepaliveMaxIdleMin, [
            [10, '10 分钟'], [20, '20 分钟'], [25, '25 分钟（推荐）'], [45, '45 分钟'], [60, '60 分钟']
          ])
        });
        addDivider();
        addRow({
          key: 'ttlSec',
          title: isAdaptive ? '手动估算窗口（自适应中）' : '手动估算窗口',
          desc: '自适应开启时使用按模型学习的真实 TTL；关闭自适应后按此倒计时。',
          disabled: isAdaptive,
          control: mkSelect('ttlSec', policy.ttlSec, [
            [180, '3 分钟'], [300, '5 分钟'], [480, '8 分钟'], [540, '9 分钟（推荐）'], [600, '10 分钟'], [900, '15 分钟'], [3600, '1 小时']
          ], { disabled: isAdaptive })
        });
        addDivider();
        addRow({
          key: 'warnSec',
          title: '临近过期预警',
          desc: '临近估算窗口前变琥珀色；关闭则全程绿色。',
          control: mkSelect('warnSec', policy.warnSec, [
            [0, '关闭'], [30, '30 秒'], [45, '45 秒'], [60, '60 秒（默认）'], [90, '90 秒'], [120, '2 分钟']
          ])
        });

        if (!isConv && globalSettings) {
          addDivider();
          const secHead = document.createElement('div');
          secHead.className = 'row';
          secHead.style.paddingTop = '4px';
          const st = document.createElement('span');
          st.className = 'section-title';
          st.textContent = '底栏胶囊外观偏好（全局）';
          const rstBtn = document.createElement('button');
          rstBtn.type = 'button';
          rstBtn.className = 'btn sm';
          rstBtn.textContent = '恢复全局默认';
          rstBtn.addEventListener('click', () => void sendReset('global'));
          secHead.append(st, rstBtn);
          container.appendChild(secHead);

          addRow({
            key: 'enabled',
            title: '显示底栏缓存胶囊',
            desc: '仅控制输入框旁胶囊可见性，关闭不影响后台主动保活。',
            control: mkCheck('enabled', globalSettings.enabled, 'global')
          });

          const preview = document.createElement('div');
          preview.className = 'preview-row';
          const ttl = globalSettings.ttlSec || 540;
          const warn = globalSettings.warnSec || 0;
          const pItems = [
            { label: globalSettings.labelMode === 'status' ? '缓存有效' : globalSettings.labelMode === 'both' ? '有效 ' + fmt(Math.max(10, ttl - 45)) : fmt(Math.max(10, ttl - 45)), color: globalSettings.mutedColor ? 'var(--ka-muted)' : 'var(--ka-success)' },
            ...(warn > 0 ? [{ label: globalSettings.labelMode === 'status' ? '临近边界' : globalSettings.labelMode === 'both' ? '将到期 ' + fmt(Math.max(5, Math.min(warn, ttl - 1))) : fmt(Math.max(5, Math.min(warn, ttl - 1))), color: globalSettings.mutedColor ? 'var(--ka-muted)' : 'var(--ka-warning)' }] : []),
            { label: '过期?', color: globalSettings.mutedColor ? 'var(--ka-muted)' : 'var(--ka-error)' }
          ];
          for (const it of pItems) {
            const pill = document.createElement('span');
            pill.className = 'pill';
            pill.style.color = it.color;
            pill.textContent = globalSettings.iconOnly ? '⚡' : ('⚡ ' + it.label);
            preview.appendChild(pill);
          }
          container.appendChild(preview);

          addRow({
            key: 'labelMode',
            title: '底栏显示内容',
            control: mkSelect('labelMode', globalSettings.labelMode, [
              ['countdown', '仅倒计时（推荐）'], ['both', '状态 + 倒计时'], ['status', '仅状态文案']
            ], { isNum: false, fieldScope: 'global' })
          });
          addRow({
            key: 'popoverTrigger',
            title: '浮窗触发方式',
            control: mkSelect('popoverTrigger', globalSettings.popoverTrigger, [
              ['hover', '悬停展开'], ['click', '点击展开']
            ], { isNum: false, fieldScope: 'global' })
          });
          addRow({ key: 'hideWhenCold', title: '未建缓存时隐藏', control: mkCheck('hideWhenCold', globalSettings.hideWhenCold, 'global') });
          addRow({ key: 'iconOnly', title: '仅显示图标', control: mkCheck('iconOnly', globalSettings.iconOnly, 'global') });
          addRow({ key: 'mutedColor', title: '静谧灰配色', control: mkCheck('mutedColor', globalSettings.mutedColor, 'global') });
        }
      }

      function openConversationView(cid) {
        if (!cid) return;
        selectedConvId = cid;
        userPinnedConv = true;
        viewMode = 'conversation';
        userPinnedMode = true;
        probeFeedback = '';
        applyState(state);
      }

      function resolveSelectedConversation(data) {
        const convs = Array.isArray(data?.conversations) ? data.conversations : [];
        if (!convs.length) return null;
        if (selectedConvId && convs.some(c => c.conversationId === selectedConvId)) {
          return convs.find(c => c.conversationId === selectedConvId);
        }
        const focused = convs.find(c => c.focused);
        return focused || convs[0];
      }

      function renderSingleConvView(data) {
        const convs = Array.isArray(data.conversations) ? data.conversations : [];
        const sel = document.getElementById('convSelect');
        sel.replaceChildren();
        for (const c of convs) {
          const opt = document.createElement('option');
          opt.value = c.conversationId;
          const prefix = c.focused ? '[当前] ' : (c.hasOverrides ? '[已覆盖] ' : '');
          opt.textContent = prefix + convDisplayLabel(c);
          sel.appendChild(opt);
        }

        const active = resolveSelectedConversation(data);
        if (!active) {
          sel.hidden = true;
          document.getElementById('convHeroTitle').textContent = '暂无活跃对话';
          document.getElementById('convHeroMeta').textContent = '请先在 Antigravity 中打开或发送任意对话，或切换到上方「🌐 全局总览」查看全局账本。';
          document.getElementById('convQuickKa').disabled = true;
          document.getElementById('convActionBtn').disabled = true;
          buildKpiBoxes(document.getElementById('convKpis'), []);
          document.getElementById('convPaneLedger').replaceChildren();
          document.getElementById('convPanePolicy').replaceChildren();
          return;
        }
        sel.hidden = false;
        selectedConvId = active.conversationId;
        sel.value = active.conversationId;

        const snap = active.snapshot;
        const ka = snap?.keepalive || null;
        const eff = active.effective || data.globalSettings || data.settings;
        const kaState = ka?.state || (eff.keepaliveEnabled ? 'cold' : 'disabled');
        const stMeta = KA_STATE_META[kaState] || { text: '待命', cls: 'muted' };

        const titleEl = document.getElementById('convHeroTitle');
        titleEl.replaceChildren();
        const nameSpan = document.createElement('span');
        nameSpan.textContent = convDisplayLabel(active);
        const sBadge = document.createElement('span');
        sBadge.className = 'badge' + (stMeta.cls ? (' ' + stMeta.cls) : '');
        sBadge.textContent = stMeta.text;
        titleEl.append(nameSpan, sBadge);
        if (active.focused) {
          const fBadge = document.createElement('span');
          fBadge.className = 'badge';
          fBadge.textContent = '当前窗口';
          titleEl.appendChild(fBadge);
        }

        const metaParts = [];
        if (snap?.modelName) metaParts.push(snap.modelName);
        if (snap?.usedTokens > 0) metaParts.push(fmtTokens(snap.usedTokens) + ' tok');
        if (ka?.effectiveTtlSec) metaParts.push((ka.hasLearnedTtl ? '学习 TTL ' : '默认 TTL ') + fmt(ka.effectiveTtlSec));
        if (eff.keepaliveEnabled && ka?.idleRemainingSec != null) {
          metaParts.push('空闲余 ' + fmt(ka.idleRemainingSec) + '/' + eff.keepaliveMaxIdleMin + 'm');
        }
        document.getElementById('convHeroMeta').textContent = metaParts.join(' · ') || '尚未建立缓存';

        const qCb = document.getElementById('convQuickKa');
        qCb.disabled = false;
        qCb.checked = Boolean(eff.keepaliveEnabled);
        document.getElementById('convQuickKaLabel').textContent = eff.keepaliveEnabled ? '保活开' : '保活关';

        const actBtn = document.getElementById('convActionBtn');
        if (ka?.state === 'breaker') {
          actBtn.className = 'btn sm danger';
          actBtn.disabled = false;
          actBtn.textContent = '重置熔断';
          actBtn.dataset.action = 'reset-breaker';
          actBtn.dataset.modelKey = ka.modelKey || '';
        } else {
          actBtn.className = 'btn sm primary';
          actBtn.disabled = probeBusy || !(snap?.usedTokens > 0);
          actBtn.textContent = probeBusy ? '保活中…' : '立即保活';
          actBtn.dataset.action = 'trigger';
        }

        const fbEl = document.getElementById('convFeedback');
        const errMsg = ka?.state === 'breaker' && ka?.breakerReason
          ? ka.breakerReason
          : (ka?.lastError ? ('最近保活失败：' + ka.lastError) : '');
        if (probeFeedback || errMsg) {
          fbEl.hidden = false;
          fbEl.style.color = errMsg && !probeFeedback ? 'var(--ka-error)' : 'var(--ka-fg)';
          fbEl.textContent = probeFeedback || errMsg;
        } else {
          fbEl.hidden = true;
        }

        const savedUsd = Number(snap?.savedUsd) || 0;
        const kaSavedUsd = Number(ka?.sessionKeepaliveSavedUsd) || 0;
        const kaRescues = Number(ka?.sessionKeepaliveRescues) || 0;
        const kaCostUsd = Number(ka?.sessionProbeCostUsd) || 0;
        const kaNetUsd = kaSavedUsd - kaCostUsd;
        const pCount = Number(ka?.sessionProbeCount) || 0;
        const pHit = Number(ka?.sessionProbeHitCount) || 0;
        const pMiss = Number(ka?.sessionProbeMissCount) || 0;

        buildKpiBoxes(document.getElementById('convKpis'), [
          {
            label: '全会话缓存已省',
            val: fmtMoney(savedUsd),
            sub: '含连续对话与工具调用',
            color: savedUsd > 0 ? 'var(--ka-success)' : ''
          },
          {
            label: '保活挽救已省',
            val: fmtMoney(kaSavedUsd),
            sub: '超 TTL 回归 ' + kaRescues + ' 次',
            color: kaSavedUsd > 0 ? 'var(--ka-success)' : ''
          },
          {
            label: '保活累计投入',
            val: fmtMoney(kaCostUsd),
            sub: pCount > 0 ? (pCount + ' 次（中 ' + pHit + ' / 失 ' + pMiss + '）') : '尚未触发探针',
            color: kaCostUsd > 0 ? 'var(--ka-warning)' : ''
          },
          {
            label: '保活净收益',
            val: fmtSignedMoney(kaNetUsd),
            sub: '挽救 − 投入',
            color: kaNetUsd > 0 ? 'var(--ka-success)' : (kaNetUsd < 0 ? 'var(--ka-warning)' : '')
          }
        ]);

        const allProbes = Array.isArray(data.keepaliveSummary?.recentProbes) ? data.keepaliveSummary.recentProbes : [];
        const convProbes = allProbes.filter(ev => ev.conversationId === active.conversationId);
        const ovCount = Object.keys(active.overrides || {}).length;

        document.getElementById('convTabLedger').textContent = '本对话流水 (' + convProbes.length + ')';
        document.getElementById('convTabPolicy').textContent = ovCount > 0 ? ('本对话策略 · 覆盖 ' + ovCount + ' 项') : '本对话策略';
        document.getElementById('convTabLedger').classList.toggle('is-active', convTab === 'ledger');
        document.getElementById('convTabPolicy').classList.toggle('is-active', convTab === 'policy');
        document.getElementById('convPaneLedger').hidden = convTab !== 'ledger';
        document.getElementById('convPanePolicy').hidden = convTab !== 'policy';

        if (convTab === 'ledger') {
          buildProbeLedgerRows(document.getElementById('convPaneLedger'), convProbes, {
            showConvLink: false,
            emptyText: '本对话暂无保活触发记录；可点击上方「立即保活」测试，或等待自动保活触发。'
          });
        } else {
          buildPolicyForm(document.getElementById('convPanePolicy'), {
            scope: 'conversation',
            convId: active.conversationId,
            policy: eff,
            overrides: active.overrides || {},
            globalSettings: data.globalSettings || data.settings
          });
        }
      }

      function renderGlobalView(data) {
        const summary = data.keepaliveSummary || {};
        const probes = Array.isArray(summary.recentProbes) ? summary.recentProbes : [];
        const totals = summary.totals || {};
        const convs = Array.isArray(data.conversations) ? data.conversations : [];
        const models = Array.isArray(summary.models) ? summary.models : [];

        const recentHit = probes.filter(p => p.status === 'hit').length;
        const recentMiss = probes.filter(p => p.status === 'miss').length;
        const recentErr = probes.filter(p => p.status === 'error').length;
        const recentCostUsd = probes.reduce((acc, p) => acc + (Number(p.costUsd) || 0), 0);
        const displayCostUsd = (totals.costTrackedProbes || 0) > 0 ? totals.totalProbeCostUsd : recentCostUsd;
        const kaSavedUsd = Number(totals.totalKeepaliveSavedUsd) || 0;
        const kaRescues = Number(totals.totalKeepaliveRescues) || 0;
        const kaNetUsd = kaSavedUsd - displayCostUsd;

        document.getElementById('globalLedgerBadge').textContent = probes.length + ' 条流水';
        buildKpiBoxes(document.getElementById('globalKpis'), [
          {
            label: '已记录探针',
            val: probes.length + ' 次',
            sub: '中 ' + recentHit + ' / 失 ' + recentMiss + ' / 错 ' + recentErr,
            color: recentMiss > 0 || recentErr > 0 ? 'var(--ka-warning)' : 'var(--ka-success)'
          },
          {
            label: '全局保活投入',
            val: fmtMoney(displayCostUsd),
            sub: '缓存读 + 冷输入 + 输出',
            color: displayCostUsd > 0 ? 'var(--ka-warning)' : ''
          },
          {
            label: '全局保活挽救',
            val: fmtMoney(kaSavedUsd),
            sub: '超 TTL 回归 ' + kaRescues + ' 次',
            color: kaSavedUsd > 0 ? 'var(--ka-success)' : ''
          },
          {
            label: '全局保活净收益',
            val: fmtSignedMoney(kaNetUsd),
            sub: '挽救 − 投入',
            color: kaNetUsd > 0 ? 'var(--ka-success)' : (kaNetUsd < 0 ? 'var(--ka-warning)' : '')
          }
        ]);

        document.getElementById('gTabConvs').textContent = '活跃对话 (' + convs.length + ')';
        document.getElementById('gTabLedger').textContent = '全量流水 (' + probes.length + ')';
        document.getElementById('gTabModels').textContent = '模型学习 (' + models.length + ')';

        for (const btn of document.querySelectorAll('[data-global-tab]')) {
          btn.classList.toggle('is-active', btn.getAttribute('data-global-tab') === globalTab);
        }
        document.getElementById('gPaneConvs').hidden = globalTab !== 'convs';
        document.getElementById('gPaneLedger').hidden = globalTab !== 'ledger';
        document.getElementById('gPaneModels').hidden = globalTab !== 'models';
        document.getElementById('gPaneSettings').hidden = globalTab !== 'settings';

        if (globalTab === 'convs') {
          const pane = document.getElementById('gPaneConvs');
          pane.replaceChildren();
          const hasAnyOv = convs.some(c => c.hasOverrides);
          if (hasAnyOv) {
            const topBar = document.createElement('div');
            topBar.className = 'row';
            const h = document.createElement('span');
            h.className = 'desc';
            h.textContent = '点击任意对话可进入单对话详细账本与流水';
            const clr = document.createElement('button');
            clr.type = 'button';
            clr.className = 'btn sm';
            clr.textContent = '清空全部单对话覆盖';
            clr.addEventListener('click', () => void sendReset('all_conversations'));
            topBar.append(h, clr);
            pane.appendChild(topBar);
          }
          if (!convs.length) {
            const empty = document.createElement('div');
            empty.className = 'desc';
            empty.textContent = '近 6 小时内未检测到活跃对话。';
            pane.appendChild(empty);
          } else {
            const list = document.createElement('div');
            list.className = 'list-col scroll-list';
            for (const c of convs) {
              const item = document.createElement('div');
              item.className = 'item-box is-clickable';
              item.addEventListener('click', () => openConversationView(c.conversationId));

              const top = document.createElement('div');
              top.className = 'row';
              const left = document.createElement('div');
              left.className = 'meta';

              const tRow = document.createElement('div');
              tRow.className = 'title';
              const nameSpan = document.createElement('span');
              nameSpan.textContent = convDisplayLabel(c);
              tRow.appendChild(nameSpan);
              if (c.focused) {
                const f = document.createElement('span');
                f.className = 'badge';
                f.textContent = '当前';
                tRow.appendChild(f);
              }
              const kaView = c.snapshot?.keepalive;
              const stMeta = KA_STATE_META[kaView?.state || (c.effective.keepaliveEnabled ? 'cold' : 'disabled')];
              if (stMeta) {
                const s = document.createElement('span');
                s.className = 'badge' + (stMeta.cls ? (' ' + stMeta.cls) : '');
                s.textContent = stMeta.text;
                tRow.appendChild(s);
              }

              const sub = document.createElement('div');
              sub.className = 'desc';
              const parts = [];
              if (c.snapshot?.modelName) parts.push(c.snapshot.modelName);
              if (c.snapshot?.usedTokens > 0) parts.push(fmtTokens(c.snapshot.usedTokens) + ' tok');
              if ((c.snapshot?.savedUsd || 0) > 0) parts.push('全会话省 ' + fmtMoney(c.snapshot.savedUsd));
              if ((kaView?.sessionProbeCount || 0) > 0 || (kaView?.sessionKeepaliveSavedUsd || 0) > 0) {
                parts.push('保活 投 ' + fmtMoney(kaView.sessionProbeCostUsd) + ' / 挽救 ' + fmtMoney(kaView.sessionKeepaliveSavedUsd) + ' / 净 ' + fmtSignedMoney(kaView.sessionKeepaliveNetUsd));
              }
              const ovEntries = Object.entries(c.overrides || {});
              if (ovEntries.length > 0) {
                parts.push('覆盖：' + ovEntries.map(([k, v]) => (FIELD_LABELS[k] || k) + '=' + formatOverrideValue(k, v)).join('，'));
              }
              sub.textContent = parts.join(' · ') || '跟随全局默认';
              left.append(tRow, sub);
              if (kaView?.lastError) {
                const eSub = document.createElement('div');
                eSub.className = 'desc';
                eSub.style.color = 'var(--ka-error)';
                eSub.textContent = '最近失败：' + kaView.lastError;
                left.appendChild(eSub);
              }

              const actions = document.createElement('div');
              actions.className = 'ctrl-group';
              actions.addEventListener('click', e => e.stopPropagation());

              const kaLbl = document.createElement('label');
              kaLbl.style.display = 'inline-flex';
              kaLbl.style.alignItems = 'center';
              kaLbl.style.gap = '4px';
              kaLbl.style.fontSize = '11px';
              kaLbl.style.color = c.effective.keepaliveEnabled ? 'var(--ka-success)' : 'var(--ka-muted)';
              const cb = document.createElement('input');
              cb.type = 'checkbox';
              cb.checked = Boolean(c.effective.keepaliveEnabled);
              cb.addEventListener('change', () => void sendPatch({ keepaliveEnabled: cb.checked }, 'conversation', c.conversationId));
              const tx = document.createElement('span');
              tx.textContent = c.effective.keepaliveEnabled ? '开' : '关';
              kaLbl.append(cb, tx);

              const goBtn = document.createElement('button');
              goBtn.type = 'button';
              goBtn.className = 'btn sm';
              goBtn.textContent = '详情 →';
              goBtn.addEventListener('click', () => openConversationView(c.conversationId));

              actions.append(kaLbl, goBtn);
              top.append(left, actions);
              item.appendChild(top);
              list.appendChild(item);
            }
            pane.appendChild(list);
          }
        } else if (globalTab === 'ledger') {
          buildProbeLedgerRows(document.getElementById('gPaneLedger'), probes, {
            showConvLink: true,
            emptyText: '暂无保活触发记录。'
          });
        } else if (globalTab === 'models') {
          const pane = document.getElementById('gPaneModels');
          pane.replaceChildren();
          if (!models.length) {
            const empty = document.createElement('div');
            empty.className = 'desc';
            empty.textContent = '尚无已观测模型样本；在 Antigravity 中进行对话或触发保活后将自动学习。';
            pane.appendChild(empty);
          } else {
            for (const m of models) {
              const box = document.createElement('div');
              box.className = 'item-box';
              const top = document.createElement('div');
              top.className = 'row';
              const name = document.createElement('strong');
              name.textContent = m.modelName || m.modelKey;
              const rate = document.createElement('span');
              rate.style.color = m.breakerActive ? 'var(--ka-error)' : 'var(--ka-success)';
              rate.textContent = m.breakerActive ? '已熔断保护' : (m.recentHitRatePct != null ? ('近20次命中 ' + m.recentHitRatePct + '%') : '学习中');
              top.append(name, rate);

              const sub = document.createElement('div');
              sub.className = 'desc';
              const missed = Number.isInteger(m.missedProbes) ? m.missedProbes : Math.max(0, (m.totalProbes || 0) - (m.successfulProbes || 0));
              const failed = m.failedProbes || 0;
              sub.textContent = '估算 TTL: ' + fmt(m.estimatedTtlSec)
                + ' · 自适应周期: ' + fmt(m.currentIntervalSec)
                + ' · 保活: ' + m.totalProbes + ' 次（中 ' + (m.successfulProbes || 0) + ' / 失 ' + missed + (failed > 0 ? (' / 错 ' + failed) : '') + '）';
              box.append(top, sub);

              const costLine = document.createElement('div');
              costLine.className = 'desc';
              if ((m.costTrackedProbes || 0) > 0) {
                const legacyNote = m.costTrackedProbes < m.totalProbes ? ('（仅近 ' + m.costTrackedProbes + ' 次）') : '';
                costLine.textContent = '保活投入: ' + fmtMoney(m.totalProbeCostUsd)
                  + '（缓存读 ' + fmtMoney(m.totalProbeCacheReadUsd)
                  + ' · 冷输入 ' + fmtMoney(m.totalProbeUncachedInputUsd)
                  + ' · 输出 ' + fmtMoney(m.totalProbeOutputUsd) + '）' + legacyNote
                  + ' ｜ 挽救: ' + fmtMoney(m.totalKeepaliveSavedUsd)
                  + '（' + (m.totalKeepaliveRescues || 0) + ' 次）· 净收益: ' + fmtSignedMoney(m.totalKeepaliveNetUsd);
              } else if (m.totalProbes > 0) {
                costLine.textContent = '历史 ' + m.totalProbes + ' 次旧探针仅记输出 ' + m.totalProbeOutputTokens + ' tok（新探针起精确核算）';
              } else {
                costLine.textContent = '尚未触发主动保活探针';
              }
              box.appendChild(costLine);

              if (m.breakerActive) {
                const errRow = document.createElement('div');
                errRow.className = 'row';
                const reason = document.createElement('span');
                reason.style.color = 'var(--ka-error)';
                reason.style.fontSize = '11px';
                reason.textContent = m.breakerReason || '连续未命中触发熔断';
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = 'btn sm danger';
                btn.textContent = '重置熔断';
                btn.addEventListener('click', () => void resetBreaker(m.modelKey));
                errRow.append(reason, btn);
                box.appendChild(errRow);
              }
              pane.appendChild(box);
            }
          }
        } else if (globalTab === 'settings') {
          const g = data.globalSettings || data.settings;
          buildPolicyForm(document.getElementById('gPaneSettings'), {
            scope: 'global',
            policy: g,
            globalSettings: g
          });
        }
      }

      function applyState(data) {
        if (!data) return;
        state = data;
        const convs = Array.isArray(data.conversations) ? data.conversations : [];
        if (!userPinnedMode && !isGlobalEntry) {
          viewMode = convs.length > 0 ? 'conversation' : 'global';
        }
        if (!userPinnedConv) {
          const hinted = initialConvHint && convs.find(c => c.conversationId === initialConvHint);
          const focused = convs.find(c => c.focused);
          if (focused) selectedConvId = focused.conversationId;
          else if (hinted) selectedConvId = hinted.conversationId;
        }

        document.getElementById('modeGlobalBtn').classList.toggle('is-active', viewMode === 'global');
        document.getElementById('modeConvBtn').classList.toggle('is-active', viewMode === 'conversation');
        document.getElementById('globalView').hidden = viewMode !== 'global';
        document.getElementById('convView').hidden = viewMode !== 'conversation';

        if (viewMode === 'conversation') {
          renderSingleConvView(data);
        } else {
          renderGlobalView(data);
        }

        const h = data.health || {};
        document.getElementById('statusText').textContent = h.connectedWindows > 0
          ? ('已连接 ' + h.connectedWindows + ' 个 Antigravity 窗口（CDP :' + h.cdpPort + '）')
          : ('未检测到运行中的窗口' + (h.error ? '：' + h.error : ''));
      }

      async function load(isAutoPoll = false) {
        if (isAutoPoll) {
          const ae = document.activeElement;
          if (ae && (ae.tagName === 'SELECT' || ae.tagName === 'INPUT')) return;
        }
        const res = await apiFetch('/api/state', { headers });
        if (!res.ok) return;
        applyState(await res.json());
      }

      async function sendPatch(patchObj, scope, convId = '') {
        const hint = document.getElementById('saveHint');
        hint.textContent = '保存中…';
        const body = scope === 'conversation'
          ? { scope: 'conversation', conversationId: convId, patch: patchObj }
          : { scope: 'global', patch: patchObj };
        const res = await apiFetch('/api/settings', { method: 'POST', headers, body: JSON.stringify(body) });
        if (res.ok) {
          applyState(await res.json());
          hint.textContent = scope === 'conversation' ? '已对单对话生效' : '已对全局生效';
          setTimeout(() => { if (hint.textContent.startsWith('已对')) hint.textContent = ''; }, 1500);
        } else {
          hint.textContent = '保存失败';
        }
      }

      async function sendReset(scope, conversationId = '') {
        const hint = document.getElementById('saveHint');
        hint.textContent = '重置中…';
        const res = await apiFetch('/api/reset', { method: 'POST', headers, body: JSON.stringify({ scope, conversationId }) });
        if (res.ok) {
          applyState(await res.json());
          hint.textContent = '已重置';
          setTimeout(() => { if (hint.textContent === '已重置') hint.textContent = ''; }, 1500);
        } else {
          hint.textContent = '重置失败';
        }
      }

      async function resetBreaker(modelKey) {
        const res = await apiFetch('/api/keepalive/reset-breaker', { method: 'POST', headers, body: JSON.stringify({ modelKey }) });
        if (res.ok) applyState(await res.json());
      }

      async function triggerProbe(conversationId) {
        if (!conversationId || probeBusy) return;
        probeBusy = true;
        probeFeedback = '正在静默保活并回滚…';
        applyState(state);
        try {
          const res = await apiFetch('/api/keepalive/trigger', {
            method: 'POST',
            headers,
            body: JSON.stringify({ conversationId })
          });
          const data = await res.json().catch(() => ({}));
          if (data?.ok) {
            const isHit = data.status === 'hit' || Number(data.hitPct) >= 75;
            probeFeedback = '保活' + (isHit ? '命中 ' : '未命中(冷读) ') + data.hitPct + '% · 花费 ' + fmtMoney(data.costUsd) + (data.reverted ? ' · 已回滚' : '');
          } else {
            probeFeedback = data?.error || '保活失败';
          }
          if (data?.state) applyState(data.state);
          else await load(false);
        } catch (err) {
          probeFeedback = err?.message || '保活请求失败';
        } finally {
          probeBusy = false;
          applyState(state);
        }
      }

      document.getElementById('modeGlobalBtn').addEventListener('click', () => {
        viewMode = 'global';
        userPinnedMode = true;
        applyState(state);
      });
      document.getElementById('modeConvBtn').addEventListener('click', () => {
        viewMode = 'conversation';
        userPinnedMode = true;
        applyState(state);
      });
      document.getElementById('convSelect').addEventListener('change', e => {
        selectedConvId = e.target.value || '';
        userPinnedConv = true;
        probeFeedback = '';
        applyState(state);
      });
      document.getElementById('convQuickKa').addEventListener('change', e => {
        if (selectedConvId) void sendPatch({ keepaliveEnabled: e.target.checked }, 'conversation', selectedConvId);
      });
      document.getElementById('convActionBtn').addEventListener('click', e => {
        const btn = e.currentTarget;
        if (btn.dataset.action === 'reset-breaker') {
          void resetBreaker(btn.dataset.modelKey || '');
        } else if (selectedConvId) {
          void triggerProbe(selectedConvId);
        }
      });
      for (const btn of document.querySelectorAll('[data-conv-tab]')) {
        btn.addEventListener('click', () => {
          convTab = btn.getAttribute('data-conv-tab') || 'ledger';
          applyState(state);
        });
      }
      for (const btn of document.querySelectorAll('[data-global-tab]')) {
        btn.addEventListener('click', () => {
          globalTab = btn.getAttribute('data-global-tab') || 'convs';
          applyState(state);
        });
      }
      document.getElementById('refreshBtn').addEventListener('click', () => { void load(false); });

      load(false);
      setInterval(() => { void load(true); }, 6000);
    })();
  </script>
</body>
</html>`;
}

export function startWebUi({ version = '2.5.0', getPayload, onSetSettings, onResetSettings, onResetBreaker, onTriggerProbe, onLog = () => {} } = {}) {
  const token = String(process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || process.env.SIDECAR_TOKEN || '');
  const port = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || process.env.SIDECAR_PORT || 0);
  const preloadJs = findPreloadJs();

  const isAuthorized = req => {
    if (!token) return true;
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const rawHeader = req.headers['x-sidecar-token'];
    const candidate = String((Array.isArray(rawHeader) ? rawHeader[0] : rawHeader) || url.searchParams.get('token') || '');
    const a = Buffer.from(candidate);
    const b = Buffer.from(token);
    return a.length === b.length && timingSafeEqual(a, b);
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, version }));
      return;
    }
    if (url.pathname === '/preload.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(preloadJs);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderHtml(version));
      return;
    }
    if (!isAuthorized(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/state') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(getPayload()));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/settings') {
      try {
        const body = await readJsonBody(req);
        await onSetSettings(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(getPayload()));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err?.message || 'Bad request' }));
      }
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/reset') {
      try {
        const body = await readJsonBody(req);
        await onResetSettings(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(getPayload()));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err?.message || 'Bad request' }));
      }
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/keepalive/reset-breaker') {
      try {
        const body = await readJsonBody(req);
        await onResetBreaker?.(body?.modelKey || '');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(getPayload()));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err?.message || 'Bad request' }));
      }
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/keepalive/trigger') {
      try {
        const body = await readJsonBody(req);
        if (!body?.conversationId) throw new Error('Missing conversationId');
        const result = (await onTriggerProbe?.(body.conversationId)) || { ok: false, error: 'Trigger unavailable' };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ...result, state: getPayload() }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err?.message || 'Bad request' }));
      }
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'Not found' }));
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const boundPort = server.address()?.port;
      onLog(`web-ui listening on 127.0.0.1:${boundPort}`);
      resolve(() => new Promise(r => server.close(() => r())));
    });
  });
}
