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

function readJsonBody(req, maxBytes = 8192) {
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
      color-scheme: light dark;
      --bg: #141518;
      --card: #1c1e23;
      --border: rgba(255,255,255,0.1);
      --fg: #f2f4f8;
      --muted: #9aa0ae;
      --success: #10b981;
      --warning: #f59e0b;
      --error: #ef4444;
      --accent: #10b981;
    }
    @media (prefers-color-scheme: light) {
      :root {
        --bg: #f6f7f9;
        --card: #ffffff;
        --border: rgba(15,23,42,0.1);
        --fg: #111827;
        --muted: #64748b;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 16px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      font-size: 13px;
      background: var(--bg);
      color: var(--fg);
      line-height: 1.5;
    }
    .wrap { max-width: 540px; margin: 0 auto; display: flex; flex-direction: column; gap: 12px; }
    .head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .head h1 { margin: 0; font-size: 16px; font-weight: 600; display: flex; align-items: center; gap: 8px; }
    .badge { font-size: 11px; padding: 2px 7px; border-radius: 999px; background: rgba(16,185,129,0.14); color: var(--success); }
    .section-title { font-size: 11.5px; font-weight: 600; color: var(--muted); text-transform: uppercase; letter-spacing: 0.03em; }
    .card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 12px 14px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .row { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
    .meta { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
    .title { font-weight: 500; }
    .desc { font-size: 11.5px; color: var(--muted); }
    .divider { height: 1px; background: var(--border); margin: 2px 0; }
    select {
      padding: 5px 8px;
      border-radius: 7px;
      border: 1px solid var(--border);
      background: var(--bg);
      color: var(--fg);
      font-size: 12px;
    }
    input[type="checkbox"] {
      width: 17px;
      height: 17px;
      accent-color: var(--accent);
      cursor: pointer;
    }
    .preview-row { display: flex; flex-wrap: wrap; gap: 8px; }
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 5px 10px;
      border-radius: 8px;
      background: var(--bg);
      border: 1px solid var(--border);
      font-variant-numeric: tabular-nums;
      font-size: 12.5px;
      font-weight: 500;
    }
    .model-item {
      padding: 8px 10px;
      border-radius: 8px;
      background: var(--bg);
      border: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      gap: 4px;
      font-size: 12px;
      font-variant-numeric: tabular-nums;
    }
    .btn {
      padding: 6px 11px;
      border-radius: 7px;
      border: 1px solid var(--border);
      background: var(--bg);
      color: var(--fg);
      font-size: 12px;
      cursor: pointer;
    }
    .btn:hover { opacity: 0.9; }
    .status-line { font-size: 11.5px; color: var(--muted); display: flex; justify-content: space-between; gap: 8px; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="head">
      <h1>缓存保活与倒计时 <span class="badge">v${version}</span></h1>
      <button id="resetBtn" class="btn" type="button">恢复默认</button>
    </div>

    <div class="card">
      <div class="section-title">核心：主动缓存保活（静默探针 + conversationOnly 回滚）</div>
      <label class="row">
        <span class="meta">
          <span class="title">启用主动保活</span>
          <span class="desc">定时在空闲会话执行极简续期并立即静默回滚，零聊天污染、绝不修改工作区文件。</span>
        </span>
        <input id="f-keepaliveEnabled" type="checkbox" />
      </label>
      <div class="divider"></div>
      <label class="row">
        <span class="meta">
          <span class="title">自适应策略（AIMD 动态跟调）</span>
          <span class="desc">自动从真实缓存命中学习各模型当前 TTL；连续 2 次过期自动缩短周期，单次副本漂移防误判。</span>
        </span>
        <input id="f-keepaliveAdaptive" type="checkbox" />
      </label>
      <div class="divider"></div>
      <label class="row">
        <span class="meta">
          <span class="title">保活间隔（基准 / 手动）</span>
          <span class="desc">默认 6 分钟（自适应模式下作为初始起点动态调节，上限 8 分钟）。</span>
        </span>
        <select id="f-keepaliveIntervalSec">
          <option value="180">3 分钟</option>
          <option value="240">4 分钟</option>
          <option value="300">5 分钟</option>
          <option value="360">6 分钟（推荐）</option>
          <option value="420">7 分钟</option>
          <option value="480">8 分钟</option>
        </select>
      </label>
      <div class="divider"></div>
      <label class="row">
        <span class="meta">
          <span class="title">最小上下文门槛</span>
          <span class="desc">仅对达到该上下文体量的会话保活，小对话不浪费配额。</span>
        </span>
        <select id="f-keepaliveMinContextTokens">
          <option value="16000">16K tokens</option>
          <option value="32000">32K tokens（推荐）</option>
          <option value="50000">50K tokens</option>
          <option value="80000">80K tokens</option>
          <option value="100000">100K tokens</option>
        </select>
      </label>
      <div class="divider"></div>
      <label class="row">
        <span class="meta">
          <span class="title">最大空闲保活时长</span>
          <span class="desc">离开会话超过该时长未发新消息时自动休眠，避免挂机空烧配额。</span>
        </span>
        <select id="f-keepaliveMaxIdleMin">
          <option value="10">10 分钟</option>
          <option value="20">20 分钟</option>
          <option value="25">25 分钟（推荐）</option>
          <option value="45">45 分钟</option>
          <option value="60">60 分钟</option>
        </select>
      </label>
    </div>

    <div class="card">
      <div class="row">
        <span class="section-title">自适应学习状态（按模型分桶）</span>
        <button id="refreshTelemetryBtn" class="btn" type="button">刷新</button>
      </div>
      <div id="telemetryList" style="display:flex;flex-direction:column;gap:8px;"></div>
    </div>

    <div class="card">
      <div class="section-title">底栏倒计时与显示偏好</div>
      <label class="row">
        <span class="meta">
          <span class="title">激活底栏缓存胶囊</span>
          <span class="desc">在对话底部输入框旁显示实时缓存倒计时与状态胶囊。</span>
        </span>
        <input id="f-enabled" type="checkbox" />
      </label>
      <div class="preview-row" id="previewRow"></div>
      <div class="divider"></div>
      <label class="row">
        <span class="meta">
          <span class="title">默认估算窗口（非自适应时使用）</span>
          <span class="desc">实测 Antigravity 通道高峰期窗口约 8–10 分钟，默认 9 分钟。</span>
        </span>
        <select id="f-ttlSec">
          <option value="180">3 分钟</option>
          <option value="300">5 分钟</option>
          <option value="480">8 分钟</option>
          <option value="540">9 分钟（推荐）</option>
          <option value="600">10 分钟</option>
          <option value="900">15 分钟</option>
          <option value="3600">1 小时</option>
        </select>
      </label>
      <div class="divider"></div>
      <label class="row">
        <span class="meta">
          <span class="title">临近过期预警</span>
          <span class="desc">到期前变琥珀色；关闭则有效期内全程绿色直至过期。</span>
        </span>
        <select id="f-warnSec">
          <option value="0">关闭（全程绿色）</option>
          <option value="30">30 秒</option>
          <option value="45">45 秒</option>
          <option value="60">60 秒（默认）</option>
          <option value="90">90 秒</option>
          <option value="120">2 分钟</option>
        </select>
      </label>
      <div class="divider"></div>
      <label class="row">
        <span class="meta">
          <span class="title">底栏显示内容</span>
          <span class="desc">默认有效期内显示绿色倒计时，超期显示红色「过期」。</span>
        </span>
        <select id="f-labelMode">
          <option value="countdown">仅倒计时（推荐）</option>
          <option value="both">状态 + 倒计时</option>
          <option value="status">仅状态文案</option>
        </select>
      </label>
      <div class="divider"></div>
      <label class="row">
        <span class="meta">
          <span class="title">浮窗触发方式</span>
          <span class="desc">控制鼠标悬停即显，还是点击展开决策与保活卡片。</span>
        </span>
        <select id="f-popoverTrigger">
          <option value="hover">悬停展开</option>
          <option value="click">点击展开</option>
        </select>
      </label>
      <div class="divider"></div>
      <label class="row">
        <span class="meta"><span class="title">未建立缓存时隐藏</span></span>
        <input id="f-hideWhenCold" type="checkbox" />
      </label>
      <label class="row">
        <span class="meta"><span class="title">仅显示图标</span></span>
        <input id="f-iconOnly" type="checkbox" />
      </label>
      <label class="row">
        <span class="meta"><span class="title">静谧灰配色</span></span>
        <input id="f-mutedColor" type="checkbox" />
      </label>
    </div>

    <div class="status-line">
      <span id="statusText">正在连接窗口…</span>
      <span id="saveHint"></span>
    </div>
  </div>

  <script>
    (() => {
      const token = new URLSearchParams(location.search).get('token') || '';
      const headers = token ? { 'x-sidecar-token': token, 'Content-Type': 'application/json' } : { 'Content-Type': 'application/json' };
      let state = null;

      function fmt(sec) {
        const m = Math.floor(sec / 60), s = sec % 60;
        return m + ':' + String(s).padStart(2, '0');
      }

      function renderPreview(s) {
        const row = document.getElementById('previewRow');
        row.replaceChildren();
        const items = [
          { label: s.labelMode === 'status' ? '缓存有效' : s.labelMode === 'both' ? '有效 ' + fmt(Math.max(10, s.ttlSec - 45)) : fmt(Math.max(10, s.ttlSec - 45)), color: s.mutedColor ? 'var(--muted)' : 'var(--success)' },
          ...(s.warnSec > 0 ? [{ label: s.labelMode === 'status' ? '即将过期' : s.labelMode === 'both' ? '将过期 ' + fmt(Math.max(5, Math.min(s.warnSec, s.ttlSec - 1))) : fmt(Math.max(5, Math.min(s.warnSec, s.ttlSec - 1))), color: s.mutedColor ? 'var(--muted)' : 'var(--warning)' }] : []),
          { label: '过期', color: s.mutedColor ? 'var(--muted)' : 'var(--error)' }
        ];
        for (const it of items) {
          const pill = document.createElement('span');
          pill.className = 'pill';
          pill.style.color = it.color;
          pill.textContent = s.iconOnly ? '⚡' : ('⚡ ' + it.label);
          row.appendChild(pill);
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
          rate.style.color = m.breakerActive ? 'var(--error)' : 'var(--success)';
          rate.textContent = m.breakerActive ? '已熔断保护' : (m.recentHitRatePct != null ? ('近20次命中 ' + m.recentHitRatePct + '%') : '学习中');
          top.append(name, rate);

          const sub = document.createElement('div');
          sub.className = 'desc';
          sub.textContent = '估算 TTL: ' + fmt(m.estimatedTtlSec)
            + ' · 当前保活周期: ' + fmt(m.currentIntervalSec)
            + ' · 累计保活: ' + m.totalProbes + ' 次（总输出 ' + m.totalProbeOutputTokens + ' tok）';
          box.append(top, sub);

          if (m.breakerActive) {
            const errRow = document.createElement('div');
            errRow.className = 'row';
            const reason = document.createElement('span');
            reason.style.color = 'var(--error)';
            reason.style.fontSize = '11px';
            reason.textContent = m.breakerReason || '连续未命中触发熔断';
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'btn';
            btn.textContent = '重置熔断';
            btn.addEventListener('click', () => resetBreaker(m.modelKey));
            errRow.append(reason, btn);
            box.appendChild(errRow);
          }
          list.appendChild(box);
        }
      }

      function applyState(data) {
        state = data;
        const s = data.settings;
        for (const k of ['enabled', 'keepaliveEnabled', 'keepaliveAdaptive', 'hideWhenCold', 'iconOnly', 'mutedColor']) {
          const el = document.getElementById('f-' + k);
          if (el) el.checked = Boolean(s[k]);
        }
        for (const k of ['keepaliveIntervalSec', 'keepaliveMinContextTokens', 'keepaliveMaxIdleMin', 'ttlSec', 'warnSec', 'labelMode', 'popoverTrigger']) {
          const el = document.getElementById('f-' + k);
          if (el) el.value = String(s[k]);
        }
        renderPreview(s);
        renderTelemetry(data.keepaliveSummary);
        const h = data.health || {};
        document.getElementById('statusText').textContent = h.connectedWindows > 0
          ? ('已连接 ' + h.connectedWindows + ' 个 Antigravity 窗口（CDP :' + h.cdpPort + '）')
          : ('未检测到运行中的窗口' + (h.error ? '：' + h.error : ''));
      }

      async function load() {
        const res = await fetch('/api/state', { headers });
        if (!res.ok) return;
        applyState(await res.json());
      }

      async function patch(body) {
        const hint = document.getElementById('saveHint');
        hint.textContent = '保存中…';
        const res = await fetch('/api/settings', { method: 'POST', headers, body: JSON.stringify(body) });
        if (res.ok) {
          applyState(await res.json());
          hint.textContent = '已即时生效';
          setTimeout(() => { if (hint.textContent === '已即时生效') hint.textContent = ''; }, 1500);
        } else {
          hint.textContent = '保存失败';
        }
      }

      async function resetBreaker(modelKey) {
        const res = await fetch('/api/keepalive/reset-breaker', { method: 'POST', headers, body: JSON.stringify({ modelKey }) });
        if (res.ok) applyState(await res.json());
      }

      for (const k of ['enabled', 'keepaliveEnabled', 'keepaliveAdaptive', 'hideWhenCold', 'iconOnly', 'mutedColor']) {
        document.getElementById('f-' + k).addEventListener('change', e => patch({ [k]: e.target.checked }));
      }
      for (const k of ['keepaliveIntervalSec', 'keepaliveMinContextTokens', 'keepaliveMaxIdleMin', 'ttlSec', 'warnSec']) {
        document.getElementById('f-' + k).addEventListener('change', e => patch({ [k]: Number(e.target.value) }));
      }
      for (const k of ['labelMode', 'popoverTrigger']) {
        document.getElementById('f-' + k).addEventListener('change', e => patch({ [k]: e.target.value }));
      }
      document.getElementById('resetBtn').addEventListener('click', async () => {
        const res = await fetch('/api/reset', { method: 'POST', headers, body: '{}' });
        if (res.ok) applyState(await res.json());
      });
      document.getElementById('refreshTelemetryBtn').addEventListener('click', () => { void load(); });

      load();
      setInterval(load, 6000);
    })();
  </script>
</body>
</html>`;
}

export function startWebUi({ version = '2.0.0', getPayload, onSetSettings, onResetSettings, onResetBreaker } = {}) {
  const token = String(process.env.SIDECAR_TOKEN || '');
  const port = Number(process.env.SIDECAR_PORT || 0);
  const preloadJs = findPreloadJs();

  const isAuthorized = req => {
    if (!token) return true;
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const candidate = String(req.headers['x-sidecar-token'] || url.searchParams.get('token') || '');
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
    if (!isAuthorized(req)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderHtml(version));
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
      await onResetSettings();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(getPayload()));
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
      resolve(() => new Promise(r => server.close(() => r())));
    });
  });
}
