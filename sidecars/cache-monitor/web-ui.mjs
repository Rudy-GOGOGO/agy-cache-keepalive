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
  <title>Cache Timer</title>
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
    .wrap { max-width: 520px; margin: 0 auto; display: flex; flex-direction: column; gap: 12px; }
    .head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .head h1 { margin: 0; font-size: 16px; font-weight: 600; display: flex; align-items: center; gap: 8px; }
    .badge { font-size: 11px; padding: 2px 7px; border-radius: 999px; background: rgba(16,185,129,0.14); color: var(--success); }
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
      <h1>缓存倒计时工具 <span class="badge">v${version}</span></h1>
      <button id="resetBtn" class="btn" type="button">恢复默认</button>
    </div>

    <div class="card">
      <label class="row">
        <span class="meta">
          <span class="title">激活底栏缓存倒计时</span>
          <span class="desc">独立伴生插件，完全脱离 Agy Powertools 更新周期，升级互不影响。</span>
        </span>
        <input id="f-enabled" type="checkbox" />
      </label>
    </div>

    <div class="card" id="previewCard">
      <div class="title" style="font-size:12px;color:var(--muted)">底栏胶囊实时预览</div>
      <div class="preview-row" id="previewRow"></div>
    </div>

    <div class="card" id="optionsCard">
      <label class="row">
        <span class="meta">
          <span class="title">缓存有效窗口</span>
          <span class="desc">本地估算前缀缓存保鲜期的时长，默认 5 分钟。</span>
        </span>
        <select id="f-ttlSec">
          <option value="180">3 分钟</option>
          <option value="300">5 分钟（默认）</option>
          <option value="600">10 分钟</option>
          <option value="900">15 分钟</option>
          <option value="3600">1 小时</option>
        </select>
      </label>
      <div class="divider"></div>
      <label class="row">
        <span class="meta">
          <span class="title">临近过期预警</span>
          <span class="desc">到期前变琥珀色倒计时；设为关闭则有效期内全程绿色直至过期。</span>
        </span>
        <select id="f-warnSec">
          <option value="0">关闭（全程绿色）</option>
          <option value="30">30 秒</option>
          <option value="45">45 秒（默认）</option>
          <option value="60">60 秒</option>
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
          <span class="desc">控制鼠标悬停即显，还是点击展开决策卡片。</span>
        </span>
        <select id="f-popoverTrigger">
          <option value="hover">悬停展开</option>
          <option value="click">点击展开</option>
        </select>
      </label>
      <div class="divider"></div>
      <label class="row">
        <span class="meta">
          <span class="title">未建立缓存时隐藏</span>
          <span class="desc">新会话尚未发出请求时不占底栏空间。</span>
        </span>
        <input id="f-hideWhenCold" type="checkbox" />
      </label>
      <div class="divider"></div>
      <label class="row">
        <span class="meta">
          <span class="title">仅显示图标</span>
          <span class="desc">隐藏内联文字，仅保留带进度圆弧的闪电图标。</span>
        </span>
        <input id="f-iconOnly" type="checkbox" />
      </label>
      <div class="divider"></div>
      <label class="row">
        <span class="meta">
          <span class="title">静谧灰配色</span>
          <span class="desc">使用中性灰色图标文字替代语义红黄绿配色。</span>
        </span>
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
        const muted = s.mutedColor;
        const iconOnly = s.iconOnly;
        const sampleOk = fmt(Math.max(15, Math.round(s.ttlSec * 0.82)));
        const sampleWarn = fmt(Math.max(5, Math.min(s.warnSec || 30, s.ttlSec - 10)));
        const okLbl = s.labelMode === 'status' ? '缓存有效' : s.labelMode === 'both' ? '有效 ' + sampleOk : sampleOk;
        const warnLbl = s.labelMode === 'status' ? '即将过期' : s.labelMode === 'both' ? '将过期 ' + sampleWarn : sampleWarn;
        const items = [
          { color: 'var(--success)', label: okLbl, sub: '有效期内' },
          ...(s.warnSec > 0 ? [{ color: 'var(--warning)', label: warnLbl, sub: '预警期' }] : []),
          { color: 'var(--error)', label: '过期', sub: '超期冷读' }
        ];
        for (const it of items) {
          const el = document.createElement('span');
          el.className = 'pill';
          el.style.color = muted ? 'var(--muted)' : it.color;
          const dot = document.createElement('span');
          dot.textContent = '⚡';
          el.appendChild(dot);
          if (!iconOnly) {
            const tx = document.createElement('span');
            tx.textContent = it.label;
            el.appendChild(tx);
          }
          const sub = document.createElement('span');
          sub.style.fontSize = '11px';
          sub.style.color = 'var(--muted)';
          sub.textContent = '(' + it.sub + ')';
          el.appendChild(sub);
          row.appendChild(el);
        }
      }

      function apply(data) {
        state = data.settings;
        document.getElementById('f-enabled').checked = Boolean(state.enabled);
        document.getElementById('f-ttlSec').value = String(state.ttlSec);
        document.getElementById('f-warnSec').value = String(state.warnSec);
        document.getElementById('f-labelMode').value = state.labelMode;
        document.getElementById('f-popoverTrigger').value = state.popoverTrigger;
        document.getElementById('f-hideWhenCold').checked = Boolean(state.hideWhenCold);
        document.getElementById('f-iconOnly').checked = Boolean(state.iconOnly);
        document.getElementById('f-mutedColor').checked = Boolean(state.mutedColor);
        document.getElementById('optionsCard').style.opacity = state.enabled ? '1' : '0.45';
        document.getElementById('previewCard').style.opacity = state.enabled ? '1' : '0.45';
        renderPreview(state);
        const h = data.health || {};
        document.getElementById('statusText').textContent = h.connectedWindows > 0
          ? '已挂载 ' + h.connectedWindows + ' 个 Antigravity 窗口 (CDP :' + h.cdpPort + ')'
          : (h.error ? '等待窗口连接：' + h.error : '等待 Antigravity 调试端口…');
      }

      async function load() {
        try {
          const res = await fetch('/api/status' + (token ? '?token=' + encodeURIComponent(token) : ''));
          if (res.ok) apply(await res.json());
        } catch {}
      }

      async function save(patch) {
        const hint = document.getElementById('saveHint');
        hint.textContent = '保存中…';
        try {
          const res = await fetch('/api/settings', { method: 'POST', headers, body: JSON.stringify(patch) });
          if (res.ok) {
            apply(await res.json());
            hint.textContent = '已即时生效';
            setTimeout(() => { if (hint.textContent === '已即时生效') hint.textContent = ''; }, 1500);
          } else {
            hint.textContent = '保存失败';
          }
        } catch {
          hint.textContent = '保存失败';
        }
      }

      document.getElementById('f-enabled').addEventListener('change', e => save({ enabled: e.target.checked }));
      document.getElementById('f-ttlSec').addEventListener('change', e => save({ ttlSec: Number(e.target.value) }));
      document.getElementById('f-warnSec').addEventListener('change', e => save({ warnSec: Number(e.target.value) }));
      document.getElementById('f-labelMode').addEventListener('change', e => save({ labelMode: e.target.value }));
      document.getElementById('f-popoverTrigger').addEventListener('change', e => save({ popoverTrigger: e.target.value }));
      document.getElementById('f-hideWhenCold').addEventListener('change', e => save({ hideWhenCold: e.target.checked }));
      document.getElementById('f-iconOnly').addEventListener('change', e => save({ iconOnly: e.target.checked }));
      document.getElementById('f-mutedColor').addEventListener('change', e => save({ mutedColor: e.target.checked }));
      document.getElementById('resetBtn').addEventListener('click', async () => {
        const res = await fetch('/api/reset', { method: 'POST', headers, body: '{}' });
        if (res.ok) apply(await res.json());
      });

      void load();
      setInterval(() => { if (!document.hidden) void load(); }, 4000);
    })();
  </script>
</body>
</html>`;
}

export function startWebUi({
  port = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || 0),
  token = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '',
  version = '1.0.0',
  getPayload,
  onSetSettings,
  onResetSettings
} = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return Promise.resolve(async () => {});
  }
  const preloadJs = findPreloadJs();
  const cleanToken = String(token || '').trim();
  const authorized = (req, url) => {
    if (!cleanToken) return true;
    const raw = req.headers['x-sidecar-token'];
    const provided = String((Array.isArray(raw) ? raw[0] : raw) || url.searchParams.get('token') || '');
    const a = Buffer.from(provided, 'utf8');
    const b = Buffer.from(cleanToken, 'utf8');
    return a.length === b.length && timingSafeEqual(a, b);
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://127.0.0.1:${port}`);
    if (req.method === 'GET' && url.pathname === '/preload.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(preloadJs);
      return;
    }
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(renderHtml(version));
      return;
    }
    if (!authorized(req, url)) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/status') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(getPayload()));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/settings') {
      try {
        const patch = await readJsonBody(req);
        await onSetSettings(patch);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(getPayload()));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: err?.message || 'Invalid settings' }));
      }
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/reset') {
      await onResetSettings();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(getPayload()));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      resolve(() => new Promise(done => server.close(() => done())));
    });
  });
}
