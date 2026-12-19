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
  <title>Cache Keep-Alive &amp; Timer</title>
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
      max-width: 580px;
      margin: 0 auto;
      padding: 14px 14px 22px;
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    .wrap.is-global {
      max-width: 920px;
      padding: 18px 22px 28px;
    }
    .wrap.is-global .kpi-grid {
      grid-template-columns: repeat(4, minmax(0, 1fr));
    }
    .head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .head h1 { margin: 0; font-size: 15.5px; font-weight: 600; display: flex; align-items: center; gap: 8px; color: var(--ka-fg); }
    .badge { font-size: 11px; padding: 2px 7px; border-radius: 999px; background: color-mix(in srgb, var(--ka-success) 18%, transparent); color: var(--ka-success); font-weight: 500; }
    .badge.muted { background: color-mix(in srgb, var(--ka-muted) 18%, transparent); color: var(--ka-muted); }
    .badge.warn { background: color-mix(in srgb, var(--ka-warning) 18%, transparent); color: var(--ka-warning); }
    .badge.err { background: color-mix(in srgb, var(--ka-error) 18%, transparent); color: var(--ka-error); }
    .section-title { font-size: 11.5px; font-weight: 600; color: var(--ka-muted); letter-spacing: 0.02em; }
    .card {
      background: color-mix(in srgb, var(--ka-card) 92%, var(--ka-fg) 3%);
      border: 1px solid var(--ka-border);
      border-radius: 11px;
      padding: 12px 13px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .card.is-scoped {
      border-color: color-mix(in srgb, var(--ka-success) 50%, transparent);
    }
    .row { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
    .row.is-disabled { opacity: 0.55; }
    .meta { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1; }
    .title { font-weight: 500; color: var(--ka-fg); display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap; }
    .desc { font-size: 11.5px; color: var(--ka-muted); }
    .divider { height: 1px; background: var(--ka-border); margin: 2px 0; }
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
    select:focus {
      border-color: color-mix(in srgb, var(--ka-success) 65%, transparent);
    }
    select option {
      background: var(--ka-card);
      color: var(--ka-fg);
    }
    select:disabled { cursor: not-allowed; opacity: 0.6; }
    .scope-select { width: 100%; }
    input[type="checkbox"] {
      width: 16px;
      height: 16px;
      accent-color: var(--ka-accent);
      cursor: pointer;
    }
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
    .model-item, .conv-item {
      padding: 8px 10px;
      border-radius: 8px;
      background: var(--ka-surface);
      border: 1px solid var(--ka-border);
      display: flex;
      flex-direction: column;
      gap: 5px;
      font-size: 12px;
      font-variant-numeric: tabular-nums;
    }
    .conv-item.is-selected {
      border-color: color-mix(in srgb, var(--ka-success) 55%, transparent);
    }
    .conv-actions { display: inline-flex; align-items: center; gap: 6px; flex-shrink: 0; }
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
    .btn:hover { background: var(--ka-surface-hover); }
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
    .scope-banner {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 7px 10px;
      border-radius: 8px;
      background: color-mix(in srgb, var(--ka-success) 12%, transparent);
      border: 1px solid color-mix(in srgb, var(--ka-success) 35%, transparent);
      color: var(--ka-fg);
      font-size: 11.5px;
    }
    .status-line { font-size: 11.5px; color: var(--ka-muted); display: flex; justify-content: space-between; gap: 8px; }
    .kpi-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
    .kpi-box {
      padding: 8px 10px;
      border-radius: 8px;
      background: var(--ka-surface);
      border: 1px solid var(--ka-border);
      display: flex;
      flex-direction: column;
      gap: 2px;
      font-variant-numeric: tabular-nums;
    }
    .kpi-label { font-size: 10.5px; color: var(--ka-muted); }
    .kpi-val { font-size: 13.5px; font-weight: 600; color: var(--ka-fg); }
    .probe-ledger {
      max-height: 280px;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .probe-item {
      padding: 8px 10px;
      border-radius: 8px;
      background: var(--ka-surface);
      border: 1px solid var(--ka-border);
      display: flex;
      flex-direction: column;
      gap: 3px;
      font-size: 11.5px;
      font-variant-numeric: tabular-nums;
    }
    .probe-cost { font-weight: 600; white-space: nowrap; color: var(--ka-fg); }
    .probe-cost.is-miss { color: var(--ka-warning); }
    .probe-cost.is-error { color: var(--ka-error); }
  </style>
</head>
<body>
  <div class="wrap" id="appWrap">
    <div class="head">
      <h1><span id="pageTitle">缓存保活与倒计时</span> <span class="badge">v${version}</span></h1>
      <button id="resetBtn" class="btn" type="button">恢复全局默认</button>
    </div>

    <div class="card">
      <div class="row">
        <span class="section-title">全局保活总览与代价账本（跨全部对话）</span>
        <span class="conv-actions">
          <span id="ledgerBadge" class="badge muted">0 条记录</span>
          <button id="refreshTelemetryBtn" class="btn sm" type="button">刷新</button>
        </span>
      </div>
      <div id="ledgerKpis" class="kpi-grid"></div>
      <div id="probeLedgerList" class="probe-ledger"></div>
    </div>

    <div class="card">
      <div class="row">
        <span class="section-title" id="convListTitle">全部活跃与已配置对话（近 6 小时）</span>
        <button id="clearAllConvsBtn" class="btn sm" type="button" style="display:none;">清空全部单对话配置</button>
      </div>
      <div id="convList" style="display:flex;flex-direction:column;gap:8px;"></div>
    </div>

    <div class="card">
      <div class="row">
        <span class="section-title">按模型自适应学习状态（跨对话共享）</span>
      </div>
      <div id="telemetryList" style="display:flex;flex-direction:column;gap:8px;"></div>
    </div>

    <div class="card" id="scopeCard">
      <div class="row">
        <span class="section-title">策略作用域（全局默认 + 单对话独立覆盖）</span>
        <span id="scopeBadge" class="badge muted">全局默认</span>
      </div>
      <select id="scopeSelect" class="scope-select"></select>
      <div id="scopeBanner" class="scope-banner" style="display:none;">
        <span id="scopeBannerText"></span>
        <span class="conv-actions">
          <button id="resetConvBtn" class="btn sm" type="button">恢复跟随全局</button>
          <button id="backGlobalBtn" class="btn sm" type="button">返回全局</button>
        </span>
      </div>
      <div id="globalHint" class="desc">保活与 TTL 策略支持按单对话覆盖（例如全局关闭保活时，可只为重点长对话单独开启）；界面外观偏好始终全局生效。</div>
    </div>

    <div class="card" id="kaCard">
      <div class="section-title" id="kaSectionTitle">保活与 TTL 策略（全局默认）</div>
      <label class="row" data-policy-field="keepaliveEnabled">
        <span class="meta">
          <span class="title">启用主动保活</span>
          <span class="desc">定时在空闲会话执行极简续期并立即静默回滚，零聊天污染、绝不修改工作区文件。</span>
        </span>
        <span class="ctrl-group">
          <input id="f-keepaliveEnabled" type="checkbox" />
        </span>
      </label>
      <div class="divider"></div>
      <label class="row" data-policy-field="keepaliveAdaptive">
        <span class="meta">
          <span class="title">自适应策略（AIMD 动态跟调）</span>
          <span class="desc">按模型在线学习真实 TTL；仅自适应自动探针在周期内连续 2 次失效才触发收缩，不受未保活对话自然过期串扰。</span>
        </span>
        <span class="ctrl-group">
          <input id="f-keepaliveAdaptive" type="checkbox" />
        </span>
      </label>
      <div class="divider"></div>
      <label class="row" data-policy-field="keepaliveIntervalSec">
        <span class="meta">
          <span class="title" id="intervalTitle">保活周期上限（自适应）</span>
          <span class="desc" id="intervalDesc">自适应模式下作为周期上限/基准（上限 8 分钟）；关闭自适应后作为固定保活间隔（最高 15 分钟）。</span>
        </span>
        <span class="ctrl-group">
          <select id="f-keepaliveIntervalSec">
            <option value="180">3 分钟</option>
            <option value="240">4 分钟</option>
            <option value="300">5 分钟</option>
            <option value="360">6 分钟（推荐）</option>
            <option value="420">7 分钟</option>
            <option value="480">8 分钟</option>
            <option value="600">10 分钟（仅手动）</option>
            <option value="900">15 分钟（仅手动）</option>
          </select>
        </span>
      </label>
      <div class="divider"></div>
      <label class="row" data-policy-field="keepaliveMinContextTokens">
        <span class="meta">
          <span class="title">最小上下文门槛</span>
          <span class="desc">仅对达到该上下文体量的会话保活，小对话不浪费配额。</span>
        </span>
        <span class="ctrl-group">
          <select id="f-keepaliveMinContextTokens">
            <option value="16000">16K tokens</option>
            <option value="32000">32K tokens（推荐）</option>
            <option value="50000">50K tokens</option>
            <option value="80000">80K tokens</option>
            <option value="100000">100K tokens</option>
          </select>
        </span>
      </label>
      <div class="divider"></div>
      <label class="row" data-policy-field="keepaliveMaxIdleMin">
        <span class="meta">
          <span class="title">最大空闲保活时长</span>
          <span class="desc">仅在「主动保活」开启后生效；不会延长单次缓存 TTL，离开超限时自动休眠停止续期。</span>
        </span>
        <span class="ctrl-group">
          <select id="f-keepaliveMaxIdleMin">
            <option value="10">10 分钟</option>
            <option value="20">20 分钟</option>
            <option value="25">25 分钟（推荐）</option>
            <option value="45">45 分钟</option>
            <option value="60">60 分钟</option>
          </select>
        </span>
      </label>
      <div class="divider"></div>
      <label class="row" id="ttlRow" data-policy-field="ttlSec">
        <span class="meta">
          <span class="title">手动估算窗口（非自适应时使用）</span>
          <span class="desc" id="ttlDesc">自适应开启时自动使用按模型学习的真实 TTL；关闭自适应后按此处窗口倒计时。</span>
        </span>
        <span class="ctrl-group">
          <select id="f-ttlSec">
            <option value="180">3 分钟</option>
            <option value="300">5 分钟</option>
            <option value="480">8 分钟</option>
            <option value="540">9 分钟（推荐）</option>
            <option value="600">10 分钟</option>
            <option value="900">15 分钟</option>
            <option value="3600">1 小时</option>
          </select>
        </span>
      </label>
      <div class="divider"></div>
      <label class="row" data-policy-field="warnSec">
        <span class="meta">
          <span class="title">临近过期预警</span>
          <span class="desc">到期前变琥珀色；关闭则有效期内全程绿色直至过期。</span>
        </span>
        <span class="ctrl-group">
          <select id="f-warnSec">
            <option value="0">关闭（全程绿色）</option>
            <option value="30">30 秒</option>
            <option value="45">45 秒</option>
            <option value="60">60 秒（默认）</option>
            <option value="90">90 秒</option>
            <option value="120">2 分钟</option>
          </select>
        </span>
      </label>
    </div>

    <div class="card">
      <div class="row">
        <span class="section-title">底栏外观与显示偏好</span>
        <span class="badge muted">全局生效</span>
      </div>
      <label class="row">
        <span class="meta">
          <span class="title">显示底栏缓存胶囊</span>
          <span class="desc">仅控制输入框旁倒计时胶囊的可见性，关闭不影响后台主动保活。</span>
        </span>
        <span class="ctrl-group">
          <input id="f-enabled" type="checkbox" />
        </span>
      </label>
      <div class="preview-row" id="previewRow"></div>
      <div class="divider"></div>
      <label class="row">
        <span class="meta">
          <span class="title">底栏显示内容</span>
          <span class="desc">默认有效期内显示绿色倒计时，超期显示红色「过期」。</span>
        </span>
        <span class="ctrl-group">
          <select id="f-labelMode">
            <option value="countdown">仅倒计时（推荐）</option>
            <option value="both">状态 + 倒计时</option>
            <option value="status">仅状态文案</option>
          </select>
        </span>
      </label>
      <div class="divider"></div>
      <label class="row">
        <span class="meta">
          <span class="title">浮窗触发方式</span>
          <span class="desc">控制鼠标悬停即显，还是点击展开决策与保活卡片。</span>
        </span>
        <span class="ctrl-group">
          <select id="f-popoverTrigger">
            <option value="hover">悬停展开</option>
            <option value="click">点击展开</option>
          </select>
        </span>
      </label>
      <div class="divider"></div>
      <label class="row">
        <span class="meta"><span class="title">未建立缓存时隐藏</span></span>
        <span class="ctrl-group"><input id="f-hideWhenCold" type="checkbox" /></span>
      </label>
      <label class="row">
        <span class="meta"><span class="title">仅显示图标</span></span>
        <span class="ctrl-group"><input id="f-iconOnly" type="checkbox" /></span>
      </label>
      <label class="row">
        <span class="meta"><span class="title">静谧灰配色</span></span>
        <span class="ctrl-group"><input id="f-mutedColor" type="checkbox" /></span>
      </label>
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

      const GLOBAL_SCOPE = '__global__';
      const injectedCfg = (typeof window.__ANTIGRAVITY_SIDECAR_CONFIG__ === 'object' && window.__ANTIGRAVITY_SIDECAR_CONFIG__) ? window.__ANTIGRAVITY_SIDECAR_CONFIG__ : null;
      const rawSearch = (typeof window.__ANTIGRAVITY_SIDECAR_SEARCH__ === 'string' && window.__ANTIGRAVITY_SIDECAR_SEARCH__) ? window.__ANTIGRAVITY_SIDECAR_SEARCH__ : (location.search || '');
      const searchParams = new URLSearchParams(rawSearch.startsWith('?') ? rawSearch : ('?' + rawSearch));
      const isGlobalMode = searchParams.get('mode') === 'global';
      if (isGlobalMode) {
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
        paused_afk: { text: '空闲休眠', cls: 'muted' },
        below_min_tokens: { text: '上下文不足', cls: 'muted' },
        already_expired: { text: '已过期', cls: 'warn' },
        deferred_typing: { text: '输入顺延', cls: 'warn' },
        deferred_busy: { text: '执行中', cls: 'muted' },
        breaker: { text: '已熔断', cls: 'err' },
        disabled: { text: '保活已关', cls: 'muted' },
        cold: { text: '未建缓存', cls: 'muted' }
      };
      let state = null;
      let selectedScope = GLOBAL_SCOPE;

      function fmt(sec) {
        const m = Math.floor(sec / 60), s = sec % 60;
        return m + ':' + String(s).padStart(2, '0');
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
        const shortId = String(c.conversationId || '').slice(0, 8);
        if (c.title) {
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

      function getSelectedConv() {
        if (!state || selectedScope === GLOBAL_SCOPE) return null;
        return (state.conversations || []).find(c => c.conversationId === selectedScope) || null;
      }

      function renderPreview(g, policy) {
        const row = document.getElementById('previewRow');
        row.replaceChildren();
        const ttl = policy.ttlSec || 540;
        const warn = policy.warnSec || 0;
        const items = [
          { label: g.labelMode === 'status' ? '缓存有效' : g.labelMode === 'both' ? '有效 ' + fmt(Math.max(10, ttl - 45)) : fmt(Math.max(10, ttl - 45)), color: g.mutedColor ? 'var(--ka-muted)' : 'var(--ka-success)' },
          ...(warn > 0 ? [{ label: g.labelMode === 'status' ? '即将过期' : g.labelMode === 'both' ? '将过期 ' + fmt(Math.max(5, Math.min(warn, ttl - 1))) : fmt(Math.max(5, Math.min(warn, ttl - 1))), color: g.mutedColor ? 'var(--ka-muted)' : 'var(--ka-warning)' }] : []),
          { label: '过期', color: g.mutedColor ? 'var(--ka-muted)' : 'var(--ka-error)' }
        ];
        for (const it of items) {
          const pill = document.createElement('span');
          pill.className = 'pill';
          pill.style.color = it.color;
          pill.textContent = g.iconOnly ? '⚡' : ('⚡ ' + it.label);
          row.appendChild(pill);
        }
      }

      function renderScopeControls(data) {
        const convs = Array.isArray(data.conversations) ? data.conversations : [];
        if (selectedScope !== GLOBAL_SCOPE && !convs.some(c => c.conversationId === selectedScope)) {
          selectedScope = GLOBAL_SCOPE;
        }
        const sel = document.getElementById('scopeSelect');
        sel.replaceChildren();

        const gOpt = document.createElement('option');
        gOpt.value = GLOBAL_SCOPE;
        gOpt.textContent = '🌐 全局默认策略（所有未单独配置的对话）';
        sel.appendChild(gOpt);

        for (const c of convs) {
          const opt = document.createElement('option');
          opt.value = c.conversationId;
          const prefix = c.focused ? '[当前窗口] ' : '[独立配置] ';
          const ovCount = Object.keys(c.overrides || {}).length;
          const suffix = ovCount > 0 ? (' · 覆盖 ' + ovCount + ' 项') : ' · 跟随全局';
          opt.textContent = prefix + convDisplayLabel(c) + suffix;
          sel.appendChild(opt);
        }
        sel.value = selectedScope;

        const activeConv = getSelectedConv();
        const isConv = Boolean(activeConv);
        const ovCount = isConv ? Object.keys(activeConv.overrides || {}).length : 0;

        document.getElementById('scopeCard').classList.toggle('is-scoped', isConv);
        document.getElementById('kaCard').classList.toggle('is-scoped', isConv);

        const badge = document.getElementById('scopeBadge');
        badge.textContent = isConv ? ('单对话模式 · 覆盖 ' + ovCount + ' 项') : '全局默认';
        badge.className = isConv ? 'badge' : 'badge muted';

        const banner = document.getElementById('scopeBanner');
        const globalHint = document.getElementById('globalHint');
        if (isConv) {
          banner.style.display = 'flex';
          globalHint.style.display = 'none';
          document.getElementById('scopeBannerText').textContent =
            '正在配置：' + convDisplayLabel(activeConv) + (ovCount > 0 ? ('（已覆盖 ' + ovCount + ' 项，其余跟随全局）') : '（当前跟随全局默认）');
          document.getElementById('resetConvBtn').style.display = ovCount > 0 ? '' : 'none';
          document.getElementById('resetBtn').textContent = '恢复本对话跟随全局';
          document.getElementById('kaSectionTitle').textContent = '单对话保活与 TTL 策略（仅对当前选中对话生效）';
        } else {
          banner.style.display = 'none';
          globalHint.style.display = '';
          document.getElementById('resetBtn').textContent = '恢复全局默认';
          document.getElementById('kaSectionTitle').textContent = '保活与 TTL 策略（全局默认）';
        }
      }

      function renderConversationList(data) {
        const list = document.getElementById('convList');
        list.replaceChildren();
        const convs = Array.isArray(data.conversations) ? data.conversations : [];
        const hasAnyOverride = convs.some(c => c.hasOverrides);
        document.getElementById('clearAllConvsBtn').style.display = hasAnyOverride ? '' : 'none';
        const titleEl = document.getElementById('convListTitle');
        if (titleEl) titleEl.textContent = '全部活跃与已配置对话（' + convs.length + ' 个）';

        if (!convs.length) {
          const empty = document.createElement('div');
          empty.className = 'desc';
          empty.textContent = '当前未检测到打开中的对话，也暂无已保存的单对话独立配置。在 Antigravity 对话底栏打开胶囊浮窗即可为任意对话单独开关保活或调整参数。';
          list.appendChild(empty);
          return;
        }

        for (const c of convs) {
          const item = document.createElement('div');
          item.className = 'conv-item' + (selectedScope === c.conversationId ? ' is-selected' : '');

          const top = document.createElement('div');
          top.className = 'row';

          const left = document.createElement('div');
          left.className = 'meta';
          const titleRow = document.createElement('div');
          titleRow.className = 'title';
          const nameSpan = document.createElement('span');
          nameSpan.textContent = convDisplayLabel(c);
          titleRow.appendChild(nameSpan);

          if (c.focused) {
            const fTag = document.createElement('span');
            fTag.className = 'badge';
            fTag.textContent = '当前窗口';
            titleRow.appendChild(fTag);
          }
          const kaState = c.snapshot?.keepalive?.state || (c.effective.keepaliveEnabled ? 'cold' : 'disabled');
          const stMeta = KA_STATE_META[kaState];
          if (stMeta) {
            const sTag = document.createElement('span');
            sTag.className = 'badge' + (stMeta.cls ? (' ' + stMeta.cls) : '');
            sTag.textContent = stMeta.text;
            titleRow.appendChild(sTag);
          }

          const sub = document.createElement('div');
          sub.className = 'desc';
          const parts = [];
          if (c.snapshot?.modelName) parts.push(c.snapshot.modelName);
          if (c.snapshot?.usedTokens > 0) parts.push(fmtTokens(c.snapshot.usedTokens) + ' tok');
          const kaView = c.snapshot?.keepalive;
          if ((c.snapshot?.savedUsd || 0) > 0) {
            parts.push('全会话省 ' + fmtMoney(c.snapshot.savedUsd));
          }
          if ((kaView?.sessionProbeCount || 0) > 0 || (kaView?.sessionKeepaliveSavedUsd || 0) > 0) {
            parts.push(
              '保活 ' + (kaView.sessionProbeCount || 0) + ' 次（投 ' + fmtMoney(kaView.sessionProbeCostUsd)
              + ' / 挽救 ' + fmtMoney(kaView.sessionKeepaliveSavedUsd)
              + ' / 净 ' + fmtSignedMoney(kaView.sessionKeepaliveNetUsd) + '）'
            );
          }
          const ovEntries = Object.entries(c.overrides || {});
          if (ovEntries.length > 0) {
            parts.push('独立覆盖：' + ovEntries.map(([k, v]) => (FIELD_LABELS[k] || k) + '=' + formatOverrideValue(k, v)).join('，'));
          } else {
            parts.push('跟随全局默认');
          }
          sub.textContent = parts.join(' · ');
          left.append(titleRow, sub);
          if (kaView?.lastError) {
            const errSub = document.createElement('div');
            errSub.className = 'desc';
            errSub.style.color = 'var(--ka-error)';
            errSub.textContent = '最近保活失败：' + kaView.lastError;
            left.appendChild(errSub);
          }

          const actions = document.createElement('div');
          actions.className = 'conv-actions';

          const kaLabel = document.createElement('label');
          kaLabel.style.display = 'inline-flex';
          kaLabel.style.alignItems = 'center';
          kaLabel.style.gap = '4px';
          kaLabel.style.fontSize = '11px';
          kaLabel.style.color = c.effective.keepaliveEnabled ? 'var(--ka-success)' : 'var(--ka-muted)';
          kaLabel.title = '快捷开关该对话的主动保活';
          const kaCb = document.createElement('input');
          kaCb.type = 'checkbox';
          kaCb.checked = Boolean(c.effective.keepaliveEnabled);
          kaCb.addEventListener('change', () => {
            void sendPatch({ keepaliveEnabled: kaCb.checked }, 'conversation', c.conversationId);
          });
          const kaText = document.createElement('span');
          kaText.textContent = c.effective.keepaliveEnabled ? '保活开' : '保活关';
          kaLabel.append(kaCb, kaText);
          actions.appendChild(kaLabel);

          const editBtn = document.createElement('button');
          editBtn.type = 'button';
          editBtn.className = 'btn sm' + (selectedScope === c.conversationId ? ' primary' : '');
          editBtn.textContent = selectedScope === c.conversationId ? '编辑中' : '配置';
          editBtn.addEventListener('click', () => {
            selectedScope = c.conversationId;
            applyState(state);
          });
          actions.appendChild(editBtn);

          if (c.hasOverrides) {
            const rstBtn = document.createElement('button');
            rstBtn.type = 'button';
            rstBtn.className = 'btn sm';
            rstBtn.textContent = '重置';
            rstBtn.title = '清除该对话的全部独立配置，恢复跟随全局';
            rstBtn.addEventListener('click', () => {
              void sendReset('conversation', c.conversationId);
            });
            actions.appendChild(rstBtn);
          }

          top.append(left, actions);
          item.appendChild(top);
          list.appendChild(item);
        }
      }

      function renderFieldOverrideBadges(activeConv) {
        const overrides = activeConv?.overrides || {};
        for (const row of document.querySelectorAll('[data-policy-field]')) {
          const key = row.getAttribute('data-policy-field');
          const titleEl = row.querySelector('.title');
          const ctrlGroup = row.querySelector('.ctrl-group');
          if (!titleEl || !ctrlGroup) continue;

          const oldTag = titleEl.querySelector('.ov-tag');
          if (oldTag) oldTag.remove();
          const oldBtn = ctrlGroup.querySelector('.field-reset');
          if (oldBtn) oldBtn.remove();

          if (activeConv && Object.hasOwn(overrides, key)) {
            const tag = document.createElement('span');
            tag.className = 'ov-tag';
            tag.textContent = '已覆盖';
            titleEl.appendChild(tag);

            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'field-reset';
            btn.textContent = '↺';
            btn.title = '恢复本项跟随全局默认';
            btn.addEventListener('click', e => {
              e.preventDefault();
              e.stopPropagation();
              void sendPatch({ [key]: null }, 'conversation', activeConv.conversationId);
            });
            ctrlGroup.insertBefore(btn, ctrlGroup.firstChild);
          }
        }
      }

      function renderTelemetry(summary) {
        const list = document.getElementById('telemetryList');
        list.replaceChildren();
        const models = summary && Array.isArray(summary.models) ? summary.models : [];
        if (!models.length) {
          const empty = document.createElement('div');
          empty.className = 'desc';
          empty.textContent = '尚无已观测模型样本；在 Antigravity 中进行对话或触发保活后将自动学习各模型的真实 TTL 与命中率。';
          list.appendChild(empty);
          return;
        }
        for (const m of models) {
          const box = document.createElement('div');
          box.className = 'model-item';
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
            const legacyNote = m.costTrackedProbes < m.totalProbes
              ? ('（仅含近 ' + m.costTrackedProbes + ' 次已记账探针）')
              : '';
            costLine.textContent = '保活投入: ' + fmtMoney(m.totalProbeCostUsd)
              + '（缓存读 ' + fmtMoney(m.totalProbeCacheReadUsd)
              + ' · 冷输入 ' + fmtMoney(m.totalProbeUncachedInputUsd)
              + ' · 输出 ' + fmtMoney(m.totalProbeOutputUsd) + '）' + legacyNote
              + ' ｜ 保活挽救: ' + fmtMoney(m.totalKeepaliveSavedUsd)
              + '（' + (m.totalKeepaliveRescues || 0) + ' 次）· 净收益: ' + fmtSignedMoney(m.totalKeepaliveNetUsd);
          } else if (m.totalProbes > 0) {
            costLine.textContent = '历史 ' + m.totalProbes + ' 次探针仅记录输出 ' + m.totalProbeOutputTokens + ' tok（升级后新探针起将精确核算缓存读与冷输入成本）';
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
            btn.className = 'btn sm';
            btn.textContent = '重置熔断';
            btn.addEventListener('click', () => resetBreaker(m.modelKey));
            errRow.append(reason, btn);
            box.appendChild(errRow);
          }
          list.appendChild(box);
        }
      }

      function renderProbeLedger(summary) {
        const badge = document.getElementById('ledgerBadge');
        const kpis = document.getElementById('ledgerKpis');
        const list = document.getElementById('probeLedgerList');
        kpis.replaceChildren();
        list.replaceChildren();

        const probes = summary && Array.isArray(summary.recentProbes) ? summary.recentProbes : [];
        const totals = summary?.totals || {};
        badge.textContent = probes.length + ' 条记录';

        const recentHit = probes.filter(p => p.status === 'hit').length;
        const recentMiss = probes.filter(p => p.status === 'miss').length;
        const recentErr = probes.filter(p => p.status === 'error').length;
        const recentCostUsd = probes.reduce((acc, p) => acc + (Number(p.costUsd) || 0), 0);
        const displayCostUsd = (totals.costTrackedProbes || 0) > 0 ? totals.totalProbeCostUsd : recentCostUsd;
        const kaSavedUsd = Number(totals.totalKeepaliveSavedUsd) || 0;
        const kaRescues = Number(totals.totalKeepaliveRescues) || 0;
        const kaNetUsd = kaSavedUsd - displayCostUsd;

        const kpiItems = [
          {
            label: '已记录探针（中 / 失 / 错）',
            val: probes.length + ' 次（' + recentHit + ' / ' + recentMiss + ' / ' + recentErr + '）',
            color: recentMiss > 0 || recentErr > 0 ? 'var(--ka-warning)' : 'var(--ka-success)'
          },
          {
            label: '保活累计投入',
            val: fmtMoney(displayCostUsd),
            color: displayCostUsd > 0 ? 'var(--ka-warning)' : ''
          },
          {
            label: '保活挽救已省（超 TTL 回归）',
            val: fmtMoney(kaSavedUsd) + '（' + kaRescues + ' 次）',
            color: kaSavedUsd > 0 ? 'var(--ka-success)' : ''
          },
          {
            label: '保活净收益（挽救 − 投入）',
            val: fmtSignedMoney(kaNetUsd),
            color: kaNetUsd > 0 ? 'var(--ka-success)' : (kaNetUsd < 0 ? 'var(--ka-warning)' : '')
          }
        ];
        for (const k of kpiItems) {
          const b = document.createElement('div');
          b.className = 'kpi-box';
          const lbl = document.createElement('span');
          lbl.className = 'kpi-label';
          lbl.textContent = k.label;
          const v = document.createElement('span');
          v.className = 'kpi-val';
          if (k.color) v.style.color = k.color;
          v.textContent = k.val;
          b.append(lbl, v);
          kpis.appendChild(b);
        }

        const note = document.createElement('div');
        note.className = 'desc';
        note.textContent = '口径区分：「全会话缓存已省」含连续对话与工具调用的自然缓存命中；「保活挽救已省」仅统计经保活续期、静置超估算 TTL 后回归首轮命中避免的冷读差价；净收益 = 保活挽救已省 − 保活累计投入。';
        list.appendChild(note);

        if (!probes.length) {
          const empty = document.createElement('div');
          empty.className = 'desc';
          empty.textContent = '暂无新触发的保活记录。之后每次自动或手动保活都会在这里记录时间、命中率、Token 构成、是否回滚、失败原因和真实估算花费。';
          list.appendChild(empty);
          return;
        }

        for (const ev of probes) {
          const item = document.createElement('div');
          item.className = 'probe-item';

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

          const convLbl = document.createElement('span');
          convLbl.textContent = convDisplayLabel({ conversationId: ev.conversationId, title: ev.title });
          left.appendChild(convLbl);

          const costEl = document.createElement('span');
          costEl.className = 'probe-cost' + (ev.status === 'miss' ? ' is-miss' : (ev.status === 'error' ? ' is-error' : ''));
          costEl.textContent = ev.status === 'error' ? '报错' : fmtMoney(ev.costUsd);
          top.append(left, costEl);

          const detail = document.createElement('div');
          detail.className = 'desc';
          if (ev.status === 'error') {
            detail.style.color = 'var(--ka-error)';
            detail.textContent = fmtTime(ev.ts) + ' · 间隔 ' + fmt(ev.gapSec || 0) + ' · ' + (ev.error || '探针执行失败');
          } else {
            const revertTxt = ev.reverted === false ? '未回滚（并发消息）' : '已静默回滚';
            detail.textContent = fmtTime(ev.ts)
              + ' · 间隔 ' + fmt(ev.gapSec || 0)
              + ' · 缓存读 ' + fmtTokens(ev.cacheReadTokens)
              + ' / 冷输入 ' + fmtTokens(ev.uncachedInputTokens)
              + ' / 输出 ' + fmtTokens(ev.outputTokens)
              + ' · ' + revertTxt;
          }

          item.append(top, detail);
          list.appendChild(item);
        }
      }

      function applyState(data) {
        if (!data) return;
        state = data;
        renderScopeControls(data);
        renderConversationList(data);

        const activeConv = getSelectedConv();
        const g = data.globalSettings || data.settings;
        const policy = activeConv ? activeConv.effective : g;

        for (const k of ['keepaliveEnabled', 'keepaliveAdaptive']) {
          const el = document.getElementById('f-' + k);
          if (el) el.checked = Boolean(policy[k]);
        }
        for (const k of ['keepaliveIntervalSec', 'keepaliveMinContextTokens', 'keepaliveMaxIdleMin', 'ttlSec', 'warnSec']) {
          const el = document.getElementById('f-' + k);
          if (el) el.value = String(policy[k]);
        }

        const isAdaptive = Boolean(policy.keepaliveAdaptive);
        document.getElementById('f-ttlSec').disabled = isAdaptive;
        document.getElementById('ttlRow').classList.toggle('is-disabled', isAdaptive);
        document.getElementById('intervalTitle').textContent = isAdaptive ? '保活周期上限（自适应）' : '固定保活周期（手动）';

        for (const k of ['enabled', 'hideWhenCold', 'iconOnly', 'mutedColor']) {
          const el = document.getElementById('f-' + k);
          if (el) el.checked = Boolean(g[k]);
        }
        for (const k of ['labelMode', 'popoverTrigger']) {
          const el = document.getElementById('f-' + k);
          if (el) el.value = String(g[k]);
        }

        renderFieldOverrideBadges(activeConv);
        renderPreview(g, policy);
        renderTelemetry(data.keepaliveSummary);
        renderProbeLedger(data.keepaliveSummary);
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

      async function sendPatch(patchObj, scopeOverride = null, convIdOverride = null) {
        const hint = document.getElementById('saveHint');
        hint.textContent = '保存中…';
        const scope = scopeOverride || (selectedScope === GLOBAL_SCOPE ? 'global' : 'conversation');
        const conversationId = convIdOverride || (scope === 'conversation' ? selectedScope : '');
        const body = scope === 'conversation'
          ? { scope: 'conversation', conversationId, patch: patchObj }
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
        const res = await apiFetch('/api/reset', {
          method: 'POST',
          headers,
          body: JSON.stringify({ scope, conversationId })
        });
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

      document.getElementById('scopeSelect').addEventListener('change', e => {
        selectedScope = e.target.value || GLOBAL_SCOPE;
        applyState(state);
      });
      document.getElementById('backGlobalBtn').addEventListener('click', () => {
        selectedScope = GLOBAL_SCOPE;
        applyState(state);
      });
      document.getElementById('resetConvBtn').addEventListener('click', () => {
        if (selectedScope !== GLOBAL_SCOPE) void sendReset('conversation', selectedScope);
      });
      document.getElementById('clearAllConvsBtn').addEventListener('click', () => {
        selectedScope = GLOBAL_SCOPE;
        void sendReset('all_conversations');
      });

      // Scoped policy controls (global or selected conversation)
      for (const k of ['keepaliveEnabled', 'keepaliveAdaptive']) {
        document.getElementById('f-' + k).addEventListener('change', e => void sendPatch({ [k]: e.target.checked }));
      }
      for (const k of ['keepaliveIntervalSec', 'keepaliveMinContextTokens', 'keepaliveMaxIdleMin', 'ttlSec', 'warnSec']) {
        document.getElementById('f-' + k).addEventListener('change', e => void sendPatch({ [k]: Number(e.target.value) }));
      }

      // Global-only UI chrome controls
      for (const k of ['enabled', 'hideWhenCold', 'iconOnly', 'mutedColor']) {
        document.getElementById('f-' + k).addEventListener('change', e => void sendPatch({ [k]: e.target.checked }, 'global'));
      }
      for (const k of ['labelMode', 'popoverTrigger']) {
        document.getElementById('f-' + k).addEventListener('change', e => void sendPatch({ [k]: e.target.value }, 'global'));
      }

      document.getElementById('resetBtn').addEventListener('click', () => {
        if (selectedScope !== GLOBAL_SCOPE) {
          void sendReset('conversation', selectedScope);
        } else {
          void sendReset('global');
        }
      });
      document.getElementById('refreshTelemetryBtn').addEventListener('click', () => { void load(false); });

      load(false);
      setInterval(() => { void load(true); }, 6000);
    })();
  </script>
</body>
</html>`;
}

export function startWebUi({ version = '2.4.0', getPayload, onSetSettings, onResetSettings, onResetBreaker, onLog = () => {} } = {}) {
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
