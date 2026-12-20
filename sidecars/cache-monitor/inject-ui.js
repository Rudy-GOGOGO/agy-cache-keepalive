(() => {
  const boot = globalThis.__agyCacheToolBoot || {};
  const VERSION = String(boot.version || '2.5.0');
  const BUNDLE_HASH = String(boot.bundleHash || '');

  if (globalThis.__agyCacheTool?.version === VERSION && (!BUNDLE_HASH || globalThis.__agyCacheTool?.bundleHash === BUNDLE_HASH)) {
    return;
  }
  try { globalThis.__agyCacheTool?.dispose?.(); } catch {}

  const STYLE_ID = 'ptmod-cache-tool-style';
  const EXT_ROOT_ATTR = 'data-agy-ext-root';
  const EXT_ROOT_VAL = 'cache-tool';
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const KEEPALIVE_MARKER = '[cache-keepalive]';

  const MODEL_PRICES = [
    { key: 'carbon', match: /carbon|argon/i, name: 'Gemini 4 Carbon', input: 4.0, cache: 0.20, output: 20.0 },
    { key: 'neon', match: /neon/i, name: 'Gemini 4 Neon', input: 3.0, cache: 0.15, output: 15.0 },
    { key: 'hydrogen', match: /hydrogen/i, name: 'Gemini 4 Hydrogen', input: 1.5, cache: 0.075, output: 7.5 },
    { key: 'opus', match: /opus/i, name: 'Claude Opus 5.5', input: 4.0, cache: 0.20, output: 20.0 },
    { key: 'sonnet', match: /sonnet/i, name: 'Claude Sonnet 5.5', input: 2.0, cache: 0.10, output: 10.0 },
    { key: 'orchestrator', match: /orchestrator/i, name: 'Orchestrator', input: 4.0, cache: 0.20, output: 20.0 }
  ];

  let globalSettings = {
    enabled: true,
    keepaliveEnabled: true,
    keepaliveAdaptive: true,
    keepaliveIntervalSec: 360,
    keepaliveMinContextTokens: 32000,
    keepaliveMaxIdleMin: 25,
    ttlSec: 540,
    warnSec: 60,
    labelMode: 'countdown',
    hideWhenCold: true,
    popoverTrigger: 'hover',
    iconOnly: false,
    mutedColor: false,
    ...(boot.globalSettings && typeof boot.globalSettings === 'object'
      ? boot.globalSettings
      : (boot.settings && typeof boot.settings === 'object' ? boot.settings : {}))
  };
  let conversationOverrides = boot.conversationOverrides && typeof boot.conversationOverrides === 'object'
    ? { ...boot.conversationOverrides }
    : {};
  let prefs = {
    language: 'zh-CN',
    currency: { code: 'USD', symbol: '$', rate: 1, decimals: 2 },
    ...(boot.prefs && typeof boot.prefs === 'object' ? boot.prefs : {})
  };

  let disposed = false;
  let reqSeq = 0;
  let settingsEpoch = 0;
  const pendingReqs = new Map();
  const stateByConv = new Map();
  const inflightConv = new Set();
  const pendingForceRefresh = new Set();
  const activeProbes = new Set();
  let manualTriggerBusy = false;
  let manualFeedback = '';
  let lastPolledConv = '';
  let lastPolledAt = 0;

  let hostEl = null;
  let triggerBtn = null;
  let iconWrap = null;
  let labelSpan = null;
  let mountedAnchor = null;
  let hasMaskedKeepAliveSteps = false;
  let lastRender = {
    color: '',
    ariaLabel: null,
    status: '',
    iconOnly: null,
    isProbing: null,
    iconKey: '',
    labelText: null,
    labelDisplay: null
  };

  function resetRenderCache() {
    lastRender = {
      color: '',
      ariaLabel: null,
      status: '',
      iconOnly: null,
      isProbing: null,
      iconKey: '',
      labelText: null,
      labelDisplay: null
    };
  }

  let popWrap = null;
  let popCard = null;
  let popOpen = false;
  let popShowSettings = false;
  let popSettingsScope = 'conversation';
  let popCloseTimer = null;
  let inTrigger = false;
  let inCard = false;
  let tickTimer = null;

  const isZh = () => String(prefs.language || 'zh-CN').toLowerCase().startsWith('zh');
  const txt = (zh, en) => (isZh() ? zh : en);

  function currentConvId() {
    const m = location.pathname.match(/^\/(?:c|conversation|conversations)\/([a-zA-Z0-9_-]+)/);
    return m ? m[1] : '';
  }

  function getConvOverrides(cid = currentConvId()) {
    if (!cid) return {};
    const ov = conversationOverrides[cid];
    return ov && typeof ov === 'object' ? ov : {};
  }

  function getEffectiveSettings(cid = currentConvId()) {
    const ov = getConvOverrides(cid);
    return { ...globalSettings, ...ov };
  }

  function applyHostSettingsPayload(data) {
    if (!data || typeof data !== 'object') return;
    if (data.globalSettings && typeof data.globalSettings === 'object') {
      globalSettings = { ...globalSettings, ...data.globalSettings };
    } else if (data.settings && typeof data.settings === 'object') {
      globalSettings = { ...globalSettings, ...data.settings };
    }
    if (data.conversationOverrides && typeof data.conversationOverrides === 'object') {
      conversationOverrides = { ...data.conversationOverrides };
    }
    if (data.prefs && typeof data.prefs === 'object') {
      prefs = { ...prefs, ...data.prefs };
    }
  }

  function matchPrice(modelStr) {
    const s = String(modelStr || '').trim();
    for (const item of MODEL_PRICES) {
      if (item.match.test(s)) return item;
    }
    return MODEL_PRICES[0];
  }

  function formatTokens(n) {
    const v = Number(n) || 0;
    if (v >= 1e6) return `${(v / 1e6).toFixed(2).replace(/\.?0+$/, '')}M`;
    if (v >= 1e3) return `${(v / 1e3).toFixed(1).replace(/\.0$/, '')}K`;
    return String(Math.round(v));
  }

  function formatMoney(usd) {
    const cur = prefs.currency || { code: 'USD', symbol: '$', rate: 1, decimals: 2 };
    const amt = (Number(usd) || 0) * (Number(cur.rate) || 1);
    if (!Number.isFinite(amt)) return '-';
    const neg = amt < 0;
    const abs = Math.abs(amt);
    let body;
    if (cur.decimals === 0) body = `${cur.symbol}${Math.round(abs).toLocaleString('en-US')}`;
    else if (abs > 0 && abs < 0.01) body = `${cur.symbol}${abs.toFixed(4)}`;
    else if (abs > 0 && abs < 0.1) body = `${cur.symbol}${abs.toFixed(3)}`;
    else body = `${cur.symbol}${abs.toFixed(2)}`;
    return neg ? `-${body}` : body;
  }

  function formatSignedMoney(usd) {
    const n = Number(usd) || 0;
    if (n > 0) return `+${formatMoney(n)}`;
    return formatMoney(n);
  }

  function formatCountdown(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    if (s >= 3600) {
      const hrs = Math.floor(s / 3600);
      const mins = Math.floor((s % 3600) / 60);
      return `${hrs}h${String(mins).padStart(2, '0')}m`;
    }
    const mins = Math.floor(s / 60);
    const rem = s % 60;
    return `${mins}:${String(rem).padStart(2, '0')}`;
  }

  function formatTtl(sec) {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    if (s >= 3600 && s % 3600 === 0) return txt(`${s / 3600} 小时`, `${s / 3600}h`);
    if (s >= 60 && s % 60 === 0) return txt(`${s / 60} 分钟`, `${s / 60}m`);
    if (s >= 60) {
      const m = Math.floor(s / 60);
      const r = s % 60;
      return txt(`${m}分${r}秒`, `${m}m${r}s`);
    }
    return txt(`${s} 秒`, `${s}s`);
  }

  function formatClockTime(tsMs) {
    if (!Number.isFinite(tsMs) || tsMs <= 0) return '';
    const d = new Date(tsMs);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }

  function sendHost(method, params = {}, timeoutMs = 8000) {
    return new Promise((resolve, reject) => {
      if (disposed || typeof globalThis.__agyCacheToolHost !== 'function') {
        reject(new Error('Host unavailable'));
        return;
      }
      const id = ++reqSeq;
      const timer = setTimeout(() => {
        pendingReqs.delete(id);
        reject(new Error('Timeout'));
      }, timeoutMs);
      pendingReqs.set(id, { resolve, reject, timer });
      try {
        globalThis.__agyCacheToolHost(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        pendingReqs.delete(id);
        reject(err);
      }
    });
  }

  globalThis.__agyCacheToolReceive = (id, payload) => {
    const entry = pendingReqs.get(id);
    if (!entry) return;
    pendingReqs.delete(id);
    clearTimeout(entry.timer);
    entry.resolve(payload);
  };

  globalThis.__agyCacheToolSync = data => {
    if (disposed || !data || typeof data !== 'object') return;
    if (data.settingsChanged) {
      settingsEpoch += 1;
      applyHostSettingsPayload(data);
    } else if (data.prefs) {
      prefs = { ...prefs, ...data.prefs };
    }
    if (data.forceRefresh) {
      void fetchCurrentState(true);
    }
    syncUi();
    // Avoid clobbering open <select> menus on background probe refresh broadcasts.
    if (popOpen && (!popShowSettings || data.settingsChanged)) {
      renderPopoverContent();
    }
  };

  // Mask transient [cache-keepalive] user bubble & trailing assistant bubble only during the ~2.5s probe flight.
  function maskTransientKeepAliveSteps() {
    const cid = currentConvId();
    const isProbingHere = Boolean(cid && activeProbes.has(cid));
    if (!isProbingHere && !hasMaskedKeepAliveSteps) return;
    if (isProbingHere) {
      const userSteps = document.querySelectorAll('[data-testid="user-input-step"]');
      for (const el of userSteps) {
        const text = String(el.textContent || '');
        if (text.includes(KEEPALIVE_MARKER)) {
          const turnBox = el.closest('[data-step-index]') || el.parentElement;
          if (turnBox) {
            if (turnBox.getAttribute('data-ptmod-ka-hidden') !== '1') {
              turnBox.setAttribute('data-ptmod-ka-hidden', '1');
            }
            if (turnBox.nextElementSibling && turnBox.nextElementSibling.getAttribute('data-ptmod-ka-hidden') !== '1') {
              turnBox.nextElementSibling.setAttribute('data-ptmod-ka-hidden', '1');
            }
            hasMaskedKeepAliveSteps = true;
          }
        }
      }
      return;
    }
    for (const el of document.querySelectorAll('[data-ptmod-ka-hidden="1"]')) {
      el.removeAttribute('data-ptmod-ka-hidden');
    }
    hasMaskedKeepAliveSteps = false;
  }

  globalThis.__agyCacheToolProbeState = info => {
    if (disposed || !info?.convId) return;
    if (info.active) activeProbes.add(info.convId);
    else activeProbes.delete(info.convId);
    maskTransientKeepAliveSteps();
    syncUi();
    if (popOpen && !popShowSettings) renderPopoverContent();
  };

  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
      [data-ptmod-ka-hidden="1"] {
        display: none !important;
      }
      @keyframes ptmod-ka-pulse {
        0%, 100% { opacity: 1; }
        50% { opacity: 0.45; }
      }
      .ptmod-cache-host {
        display: inline-flex;
        align-items: center;
        flex-shrink: 0;
        margin-left: 2px;
      }
      .ptmod-cache-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 4px;
        height: 28px;
        padding: 0 7px;
        border: 0;
        border-radius: 7px;
        background: transparent;
        color: var(--muted-foreground, #888);
        font-size: 13px;
        font-weight: 500;
        line-height: 1;
        font-variant-numeric: tabular-nums;
        cursor: pointer;
        white-space: nowrap;
        transition: background-color 120ms ease, color 120ms ease;
      }
      .ptmod-cache-btn.is-icon-only {
        width: 28px;
        padding: 0;
      }
      .ptmod-cache-btn.is-probing {
        animation: ptmod-ka-pulse 1.1s ease-in-out infinite;
      }
      .ptmod-cache-btn:hover {
        background: color-mix(in srgb, var(--foreground, #fff) 7%, transparent);
      }
      .ptmod-cache-pop-wrap {
        position: fixed;
        z-index: 9998;
        pointer-events: auto;
      }
      .ptmod-cache-pop {
        width: 312px;
        max-width: calc(100vw - 16px);
        max-height: 82vh;
        overflow-y: auto;
        padding: 10px;
        border-radius: 12px;
        border: 1px solid color-mix(in srgb, var(--border, #333) 95%, transparent);
        background: var(--popover, var(--card, #1e1e22));
        color: var(--popover-foreground, var(--foreground, #f5f5f5));
        box-shadow: 0 12px 30px rgba(0, 0, 0, 0.22), 0 1px 4px rgba(0, 0, 0, 0.12);
        font-size: 12px;
        line-height: 1.4;
        box-sizing: border-box;
      }
      .ptmod-cache-status-box {
        padding: 8px 10px;
        border-radius: 9px;
        border: 1px solid transparent;
      }
      .ptmod-cache-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
      }
      .ptmod-cache-bar-track {
        height: 4px;
        border-radius: 999px;
        margin-top: 6px;
        background: color-mix(in srgb, var(--border, #444) 70%, transparent);
        overflow: hidden;
      }
      .ptmod-cache-bar-fill {
        height: 100%;
        border-radius: 999px;
        transition: width 0.35s linear;
      }
      .ptmod-cache-box {
        margin-top: 8px;
        padding: 7px 9px;
        border-radius: 8px;
        background: color-mix(in srgb, var(--secondary, #2a2a30) 55%, transparent);
        display: flex;
        flex-direction: column;
        gap: 4px;
        font-size: 11.2px;
        font-variant-numeric: tabular-nums;
      }
      .ptmod-cache-badge {
        display: inline-flex;
        align-items: center;
        padding: 1px 5px;
        border-radius: 999px;
        font-size: 10px;
        font-weight: 500;
        line-height: 1.3;
        background: color-mix(in srgb, var(--muted-foreground, #888) 16%, transparent);
        color: var(--muted-foreground, #999);
        flex-shrink: 0;
      }
      .ptmod-cache-badge.is-local {
        background: color-mix(in srgb, var(--success, #10b981) 16%, transparent);
        color: var(--success, #10b981);
      }
      .ptmod-cache-probe-list {
        margin-top: 3px;
        padding-top: 4px;
        border-top: 1px dashed color-mix(in srgb, var(--border, #444) 55%, transparent);
        display: flex;
        flex-direction: column;
        gap: 3px;
      }
      .ptmod-cache-probe-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
        font-size: 10.6px;
        color: var(--muted-foreground, #888);
      }
      .ptmod-cache-probe-left {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .ptmod-cache-probe-tag {
        padding: 0 4px;
        border-radius: 4px;
        font-size: 9.8px;
        font-weight: 600;
        flex-shrink: 0;
      }
      .ptmod-cache-probe-tag.is-hit {
        background: color-mix(in srgb, var(--success, #10b981) 15%, transparent);
        color: var(--success, #10b981);
      }
      .ptmod-cache-probe-tag.is-miss {
        background: color-mix(in srgb, var(--warning, #f59e0b) 16%, transparent);
        color: var(--warning, #f59e0b);
      }
      .ptmod-cache-probe-tag.is-error {
        background: color-mix(in srgb, var(--error, #ef4444) 16%, transparent);
        color: var(--error, #ef4444);
      }
      .ptmod-cache-actions {
        margin-top: 8px;
        display: flex;
        align-items: center;
        gap: 6px;
      }
      .ptmod-cache-action-btn {
        flex: 1;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 4px;
        padding: 5px 8px;
        border-radius: 7px;
        font-size: 11.5px;
        font-weight: 500;
        color: var(--secondary-foreground, var(--foreground, #ddd));
        background: color-mix(in srgb, var(--secondary, #2a2a30) 80%, transparent);
        border: 1px solid color-mix(in srgb, var(--border, #444) 75%, transparent);
        cursor: pointer;
      }
      .ptmod-cache-action-btn:hover:not(:disabled) {
        background: color-mix(in srgb, var(--foreground, #fff) 10%, transparent);
      }
      .ptmod-cache-action-btn:disabled {
        opacity: 0.55;
        cursor: default;
      }
      .ptmod-cache-action-btn.is-primary {
        color: var(--success, #10b981);
        border-color: color-mix(in srgb, var(--success, #10b981) 40%, transparent);
        background: color-mix(in srgb, var(--success, #10b981) 12%, transparent);
      }
      .ptmod-cache-settings {
        margin-top: 8px;
        padding-top: 8px;
        border-top: 1px solid color-mix(in srgb, var(--border, #444) 70%, transparent);
        display: flex;
        flex-direction: column;
        gap: 7px;
      }
      .ptmod-cache-subhead {
        margin-top: 3px;
        padding-top: 6px;
        border-top: 1px dashed color-mix(in srgb, var(--border, #444) 60%, transparent);
        font-size: 10.5px;
        font-weight: 600;
        color: var(--muted-foreground, #888);
      }
      .ptmod-cache-scope-tabs {
        display: flex;
        padding: 2px;
        border-radius: 8px;
        background: color-mix(in srgb, var(--secondary, #2a2a30) 80%, transparent);
        border: 1px solid color-mix(in srgb, var(--border, #444) 65%, transparent);
        gap: 2px;
      }
      .ptmod-cache-scope-tab {
        flex: 1;
        border: 0;
        border-radius: 6px;
        padding: 4px 6px;
        font-size: 11px;
        font-weight: 500;
        background: transparent;
        color: var(--muted-foreground, #888);
        cursor: pointer;
        transition: background-color 120ms ease, color 120ms ease;
      }
      .ptmod-cache-scope-tab.is-active {
        background: var(--popover, var(--card, #1e1e22));
        color: var(--foreground, #f5f5f5);
        box-shadow: 0 1px 2px rgba(0, 0, 0, 0.16);
      }
      .ptmod-cache-scope-note {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
        font-size: 10.6px;
        color: var(--muted-foreground, #888);
      }
      .ptmod-cache-link-btn {
        border: 0;
        background: transparent;
        color: var(--success, #10b981);
        font-size: 10.6px;
        font-weight: 500;
        padding: 1px 4px;
        border-radius: 4px;
        cursor: pointer;
        flex-shrink: 0;
      }
      .ptmod-cache-link-btn:hover {
        background: color-mix(in srgb, var(--success, #10b981) 12%, transparent);
      }
      .ptmod-cache-field {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        font-size: 11.5px;
      }
      .ptmod-cache-field.is-disabled {
        opacity: 0.55;
      }
      .ptmod-cache-field-lbl {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        min-width: 0;
      }
      .ptmod-cache-ov-dot {
        width: 5px;
        height: 5px;
        border-radius: 999px;
        background: var(--success, #10b981);
        flex-shrink: 0;
      }
      .ptmod-cache-field-ctrl {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        flex-shrink: 0;
      }
      .ptmod-cache-field-reset {
        border: 0;
        background: transparent;
        color: var(--muted-foreground, #888);
        font-size: 11px;
        line-height: 1;
        padding: 2px 3px;
        border-radius: 4px;
        cursor: pointer;
      }
      .ptmod-cache-field-reset:hover {
        color: var(--foreground, #eee);
        background: color-mix(in srgb, var(--foreground, #fff) 10%, transparent);
      }
      .ptmod-cache-select {
        max-width: 136px;
        padding: 3px 6px;
        border-radius: 6px;
        font-size: 11.5px;
        color: var(--foreground, #eee);
        background: var(--secondary, #2a2a30);
        border: 1px solid var(--border, #444);
        outline: none;
      }
      .ptmod-cache-select:disabled {
        cursor: not-allowed;
      }
      .ptmod-cache-check {
        width: 15px;
        height: 15px;
        accent-color: var(--primary, #10b981);
        cursor: pointer;
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  function makeSvgIcon(status, progress, kaArmed) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('width', '16');
    svg.setAttribute('height', '16');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    svg.style.flexShrink = '0';

    const r = 9.5;
    const circ = 2 * Math.PI * r;
    const track = document.createElementNS(SVG_NS, 'circle');
    track.setAttribute('cx', '12');
    track.setAttribute('cy', '12');
    track.setAttribute('r', String(r));
    track.setAttribute('stroke-width', '2');
    track.setAttribute('stroke-opacity', status === 'expired' ? '0.32' : '0.18');
    svg.appendChild(track);

    if (status === 'valid' || status === 'expiring' || status === 'probing') {
      const arc = Math.max(0.04, Math.min(1, status === 'probing' ? 0.72 : progress)) * circ;
      const ring = document.createElementNS(SVG_NS, 'circle');
      ring.setAttribute('cx', '12');
      ring.setAttribute('cy', '12');
      ring.setAttribute('r', String(r));
      ring.setAttribute('stroke-width', '2.15');
      ring.setAttribute('stroke-dasharray', `${arc.toFixed(2)} ${circ.toFixed(2)}`);
      ring.setAttribute('transform', 'rotate(-90 12 12)');
      svg.appendChild(ring);
    }

    const bolt = document.createElementNS(SVG_NS, 'path');
    bolt.setAttribute('d', 'M13.2 6.5L9.2 12.3h3.5l-1.1 5.2 4.2-5.8h-3.5l0.9-5.2Z');
    bolt.setAttribute('fill', 'currentColor');
    bolt.setAttribute('stroke', 'none');
    svg.appendChild(bolt);

    if (kaArmed) {
      const dot = document.createElementNS(SVG_NS, 'circle');
      dot.setAttribute('cx', '19.5');
      dot.setAttribute('cy', '4.5');
      dot.setAttribute('r', '2.4');
      dot.setAttribute('fill', 'currentColor');
      dot.setAttribute('stroke', 'none');
      svg.appendChild(dot);
    }
    return svg;
  }

  function computeState() {
    const cid = currentConvId();
    const eff = getEffectiveSettings(cid);
    const overrides = getConvOverrides(cid);
    const snap = cid ? stateByConv.get(cid) : null;
    const ka = snap?.keepalive || null;
    const ttlSec = eff.keepaliveAdaptive && ka?.hasLearnedTtl && Number(snap?.effectiveTtlSec) >= 60
      ? Number(snap.effectiveTtlSec)
      : (Number.isInteger(eff.ttlSec) && eff.ttlSec >= 60 ? eff.ttlSec : 540);
    const warnRaw = Number.isInteger(eff.warnSec) && eff.warnSec >= 0 ? eff.warnSec : 60;
    const warnSec = warnRaw > 0 ? Math.min(warnRaw, Math.max(0, ttlSec - 1)) : 0;
    const reqTs = Number(snap?.effectiveLastWarmAtMs || snap?.lastRequestAtMs) || 0;
    const usedTok = Number(snap?.usedTokens) || 0;
    const isProbing = Boolean((cid && activeProbes.has(cid)) || ka?.state === 'probing');

    if (!cid || !(reqTs > 0) || !(usedTok > 0)) {
      return { cid, eff, overrides, status: 'cold', remainingSec: null, progress: 0, ttlSec, warnSec, usedTok: 0, snap, ka, isProbing: false };
    }
    const elapsedSec = Math.max(0, Math.floor((Date.now() - reqTs) / 1000));
    const remainingSec = Math.max(0, ttlSec - elapsedSec);
    const progress = ttlSec > 0 ? Math.max(0, Math.min(1, remainingSec / ttlSec)) : 0;
    const status = isProbing
      ? 'probing'
      : elapsedSec >= ttlSec
        ? 'expired'
        : (warnSec > 0 && remainingSec <= warnSec)
          ? 'expiring'
          : 'valid';
    return { cid, eff, overrides, status, remainingSec, progress, ttlSec, warnSec, usedTok, snap, ka, isProbing };
  }

  function findPrimaryComposerAnchor() {
    const triggers = document.querySelectorAll('[data-testid="model-selector-trigger"]');
    for (const model of triggers) {
      const card = model.closest('.surface-composer-card');
      if (!card) continue;
      if (card.closest('[data-testid="side-question-tab-conversation"],[data-testid="agy-inline-edit-host"]')) continue;
      if (typeof model.getClientRects === 'function' && model.getClientRects().length === 0) continue;
      let anchor = model;
      while (anchor.parentElement && getComputedStyle(anchor.parentElement).display !== 'flex') {
        anchor = anchor.parentElement;
      }
      if (anchor.parentElement) {
        return { model, anchor, parent: anchor.parentElement };
      }
    }
    return null;
  }

  function clearCloseTimer() {
    if (popCloseTimer) {
      clearTimeout(popCloseTimer);
      popCloseTimer = null;
    }
  }

  function closePopover() {
    clearCloseTimer();
    inTrigger = false;
    inCard = false;
    popOpen = false;
    if (popWrap) {
      popWrap.remove();
      popWrap = null;
      popCard = null;
    }
    if (triggerBtn) triggerBtn.setAttribute('aria-expanded', 'false');
  }

  function scheduleClose() {
    clearCloseTimer();
    popCloseTimer = setTimeout(() => {
      popCloseTimer = null;
      if (!inTrigger && !inCard) closePopover();
    }, 170);
  }

  function positionPopover() {
    if (!popWrap || !triggerBtn || !triggerBtn.isConnected) {
      closePopover();
      return;
    }
    const rect = triggerBtn.getBoundingClientRect();
    const vw = window.innerWidth || 1024;
    const vh = window.innerHeight || 768;
    const width = Math.min(312, vw - 16);
    const right = Math.max(8, Math.min(vw - width - 8, Math.round(vw - rect.right)));
    const spaceAbove = rect.top - 12;
    const spaceBelow = vh - rect.bottom - 12;
    popWrap.style.right = `${right}px`;
    if (spaceAbove >= 240 || spaceAbove >= spaceBelow) {
      popWrap.style.top = '';
      popWrap.style.bottom = `${Math.max(8, Math.round(vh - rect.top))}px`;
      popWrap.style.paddingBottom = '8px';
      popWrap.style.paddingTop = '0px';
    } else {
      popWrap.style.bottom = '';
      popWrap.style.top = `${Math.max(8, Math.round(rect.bottom))}px`;
      popWrap.style.paddingTop = '8px';
      popWrap.style.paddingBottom = '0px';
    }
  }

  function updateSetting(patch, scope = 'conversation') {
    const cid = currentConvId();
    const targetScope = scope === 'conversation' && cid ? 'conversation' : 'global';
    settingsEpoch += 1;
    const myEpoch = settingsEpoch;

    if (targetScope === 'conversation') {
      const nextOv = { ...getConvOverrides(cid) };
      for (const [k, v] of Object.entries(patch)) {
        if (v === null || v === undefined || v === globalSettings[k]) delete nextOv[k];
        else nextOv[k] = v;
      }
      if (Object.keys(nextOv).length === 0) {
        delete conversationOverrides[cid];
      } else {
        conversationOverrides[cid] = nextOv;
      }
    } else {
      globalSettings = { ...globalSettings, ...patch };
    }
    syncUi();
    if (popOpen) renderPopoverContent();
    void sendHost('settings.set', {
      scope: targetScope,
      conversationId: cid,
      patch
    }).then(res => {
      if (disposed || !res?.ok || myEpoch !== settingsEpoch) return;
      applyHostSettingsPayload(res);
      syncUi();
      if (popOpen) renderPopoverContent();
      void fetchCurrentState(true);
    }).catch(() => {});
  }

  function resetConversationSettings(cid = currentConvId()) {
    if (!cid) return;
    settingsEpoch += 1;
    const myEpoch = settingsEpoch;
    delete conversationOverrides[cid];
    syncUi();
    if (popOpen) renderPopoverContent();
    void sendHost('settings.reset', {
      scope: 'conversation',
      conversationId: cid
    }).then(res => {
      if (disposed || !res?.ok || myEpoch !== settingsEpoch) return;
      applyHostSettingsPayload(res);
      syncUi();
      if (popOpen) renderPopoverContent();
      void fetchCurrentState(true);
    }).catch(() => {});
  }

  function describeKeepAliveState(ka, eff, overrides) {
    if (!eff.keepaliveEnabled) {
      const isLocalOff = Object.hasOwn(overrides, 'keepaliveEnabled') && overrides.keepaliveEnabled === false;
      return {
        label: isLocalOff
          ? txt('本对话已关闭保活', 'Off (This chat)')
          : txt('主动保活已关闭', 'Keep-Alive Off'),
        color: 'var(--muted-foreground, #888)'
      };
    }
    if (!ka || ka.state === 'disabled') {
      return { label: txt('正在更新状态…', 'Updating…'), color: 'var(--muted-foreground, #888)' };
    }
    switch (ka.state) {
      case 'probing':
        return { label: txt('正在静默保活…', 'Keeping warm…'), color: 'var(--success, #10b981)' };
      case 'cleaning_up':
        return { label: txt('正在清理上次探针…', 'Cleaning up previous probe…'), color: 'var(--warning, #f59e0b)' };
      case 'armed':
      case 'due': {
        const rem = ka.nextProbeAtMs ? Math.max(0, Math.ceil((ka.nextProbeAtMs - Date.now()) / 1000)) : 0;
        return {
          label: rem > 0 ? txt(`自动保活 · ${formatCountdown(rem)} 后续期`, `Armed · probe in ${formatCountdown(rem)}`) : txt('自动保活就绪', 'Armed · due now'),
          color: 'var(--success, #10b981)'
        };
      }
      case 'deferred_typing':
        return { label: txt('检测到输入草稿，已顺延', 'Paused while typing'), color: 'var(--warning, #f59e0b)' };
      case 'deferred_busy':
        return { label: txt('对话执行中，自动顺延', 'Conversation running'), color: 'var(--muted-foreground, #888)' };
      case 'below_min_tokens':
        return { label: txt(`上下文 < ${formatTokens(eff.keepaliveMinContextTokens)}，暂不保活`, `< ${formatTokens(eff.keepaliveMinContextTokens)} tok, skipped`), color: 'var(--muted-foreground, #888)' };
      case 'paused_afk':
        return { label: txt(`已达 ${eff.keepaliveMaxIdleMin}m 空闲上限，自动休眠`, `Idle > ${eff.keepaliveMaxIdleMin}m, sleeping`), color: 'var(--muted-foreground, #888)' };
      case 'already_expired':
        return { label: txt('缓存已过期，发新消息后恢复保活', 'Expired; resumes on next turn'), color: 'var(--muted-foreground, #888)' };
      case 'breaker':
        return { label: txt('已熔断保护（可手动重置）', 'Circuit breaker active'), color: 'var(--error, #ef4444)' };
      default:
        return { label: txt('自动保活待命', 'Keep-Alive Standby'), color: 'var(--muted-foreground, #888)' };
    }
  }

  async function triggerManualKeepAlive() {
    const cid = currentConvId();
    if (!cid || manualTriggerBusy) return;
    manualTriggerBusy = true;
    manualFeedback = txt('正在静默保活并回滚…', 'Probing & reverting…');
    renderPopoverContent();
    try {
      const res = await sendHost('keepalive.trigger', { conversationId: cid }, 55000);
      if (res?.snapshot) stateByConv.set(cid, res.snapshot);
      if (res?.ok) {
        const isHit = res.status === 'hit' || Number(res.hitPct) >= 75;
        const costStr = res.costUsd != null ? ` · ${txt('花费', 'cost')} ${formatMoney(res.costUsd)}` : '';
        manualFeedback = txt(
          `保活${isHit ? '命中' : '未命中(冷读)'} ${res.hitPct}%${costStr} · 输出 ${res.outputTokens} tok${res.reverted ? ' · 已回滚' : ''}`,
          `Probe ${isHit ? 'hit' : 'miss'} ${res.hitPct}%${costStr} · ${res.outputTokens} out tok${res.reverted ? ' · reverted' : ''}`
        );
      } else {
        manualFeedback = res?.error || txt('保活失败', 'Probe failed');
      }
    } catch (err) {
      manualFeedback = err?.message || txt('请求超时', 'Request timed out');
    } finally {
      manualTriggerBusy = false;
      syncUi();
      if (popOpen) renderPopoverContent();
    }
  }

  function renderPopoverContent() {
    if (!popCard) return;
    popCard.replaceChildren();
    const st = computeState();
    const eff = st.eff;
    const overrides = st.overrides;
    const overrideCount = Object.keys(overrides).length;
    const ka = st.ka;
    const activeModelEl = mountedAnchor?.model;
    const modelLabel = (activeModelEl?.textContent || '').trim() || st.snap?.modelName || '';
    const price = matchPrice(modelLabel);
    const warmUsd = (st.usedTok / 1e6) * price.cache;
    const coldUsd = (st.usedTok / 1e6) * price.input;
    const deltaUsd = Math.max(0, coldUsd - warmUsd);
    const savedUsd = Number(st.snap?.savedUsd) || 0;
    const discountPct = price.input > 0 ? Math.round((1 - price.cache / price.input) * 100) : 0;
    const invRatio = price.cache > 0 ? Math.round(price.input / price.cache) : 0;
    const ttlLabel = formatTtl(st.ttlSec);
    const shouldTick = st.status === 'valid' || st.status === 'expiring';

    const isProbeWarm = ka?.warmSource === 'probe';
    const meta = st.status === 'probing'
      ? {
          color: 'var(--success, #10b981)',
          bg: 'color-mix(in srgb, var(--success, #10b981) 14%, transparent)',
          title: txt('静默保活中', 'Keeping Cache Warm'),
          desc: txt('正在续期前缀缓存并自动静默回滚，不污染聊天记录', 'Refreshing prefix cache with silent conversation-only revert')
        }
      : st.status === 'valid'
        ? {
            color: 'var(--success, #10b981)',
            bg: 'color-mix(in srgb, var(--success, #10b981) 12%, transparent)',
            title: isProbeWarm ? txt('保活有效（探针续期）', 'Warm (Probe Renewed)') : txt('缓存有效（估算）', 'Cache Fresh (Est.)'),
            desc: invRatio > 1
              ? txt(`估算处于 ${ttlLabel} 窗口内，趁热追问享 ${discountPct}% 折扣（原价 1/${invRatio}）`, `Within ${ttlLabel} est. window; next turn gets ${discountPct}% off (1/${invRatio}x)`)
              : txt('下轮输入可复用前缀缓存', 'Next turn can reuse prefix cache')
          }
        : st.status === 'expiring'
          ? {
              color: 'var(--warning, #f59e0b)',
              bg: 'color-mix(in srgb, var(--warning, #f59e0b) 13%, transparent)',
              title: txt('临近估算边界', 'Near Est. TTL'),
              desc: txt(`临近 ${ttlLabel} 估算边界（仅本地计时，实际存活随上游波动）`, `Approaching ${ttlLabel} local estimate; actual upstream TTL varies`)
            }
          : st.status === 'expired'
            ? {
                color: 'var(--error, #ef4444)',
                bg: 'color-mix(in srgb, var(--error, #ef4444) 13%, transparent)',
                title: txt('估算可能过期（未探测）', 'Likely Expired (Est.)'),
                desc: txt(`已超 ${ttlLabel} 本地计时窗口；上游是否真淘汰需下轮或手动保活验证`, `Past ${ttlLabel} local timer; real upstream status is verified on next turn or probe`)
              }
            : {
                color: 'var(--muted-foreground, #888)',
                bg: 'var(--secondary, #2a2a30)',
                title: txt('尚未建立缓存', 'No Active Cache'),
                desc: txt(`发出首条消息后建立 ${ttlLabel} 前缀缓存`, `Send a message to populate ${ttlLabel} cache`)
              };

    const statusBox = document.createElement('div');
    statusBox.className = 'ptmod-cache-status-box';
    statusBox.style.background = meta.bg;
    statusBox.style.borderColor = `color-mix(in srgb, ${meta.color} 30%, transparent)`;

    const topRow = document.createElement('div');
    topRow.className = 'ptmod-cache-row';
    const titleEl = document.createElement('span');
    titleEl.style.fontWeight = '600';
    titleEl.style.color = meta.color;
    titleEl.style.fontSize = '12.5px';
    titleEl.textContent = `● ${meta.title}`;
    topRow.appendChild(titleEl);

    const rightMeta = document.createElement('span');
    rightMeta.style.display = 'inline-flex';
    rightMeta.style.alignItems = 'center';
    rightMeta.style.gap = '8px';
    rightMeta.style.fontVariantNumeric = 'tabular-nums';
    if (shouldTick && st.remainingSec != null) {
      const cd = document.createElement('span');
      cd.style.fontWeight = '700';
      cd.style.color = meta.color;
      cd.textContent = formatCountdown(st.remainingSec);
      rightMeta.appendChild(cd);
    }
    if (st.usedTok > 0) {
      const tk = document.createElement('span');
      tk.style.fontSize = '11px';
      tk.style.color = 'var(--muted-foreground, #888)';
      tk.textContent = `${formatTokens(st.usedTok)} tok`;
      rightMeta.appendChild(tk);
    }
    topRow.appendChild(rightMeta);
    statusBox.appendChild(topRow);

    if (st.status !== 'cold') {
      const track = document.createElement('div');
      track.className = 'ptmod-cache-bar-track';
      const fill = document.createElement('div');
      fill.className = 'ptmod-cache-bar-fill';
      fill.style.width = `${Math.round(st.progress * 100)}%`;
      fill.style.background = meta.color;
      track.appendChild(fill);
      statusBox.appendChild(track);
    }

    const descEl = document.createElement('div');
    descEl.style.fontSize = '11px';
    descEl.style.marginTop = '5px';
    descEl.style.color = 'var(--secondary-foreground, var(--foreground, #ccc))';
    descEl.textContent = meta.desc;
    statusBox.appendChild(descEl);

    if (st.snap?.lastHitPct != null && st.snap.lastHitPct < 50 && st.status !== 'cold') {
      const realMissNote = document.createElement('div');
      realMissNote.style.fontSize = '10.6px';
      realMissNote.style.marginTop = '4px';
      realMissNote.style.color = 'var(--warning, #f59e0b)';
      realMissNote.textContent = txt(
        `实测提示：上一轮真实请求命中仅 ${st.snap.lastHitPct}%（发生了冷读）`,
        `Observed: last real turn hit only ${st.snap.lastHitPct}% (cold read)`
      );
      statusBox.appendChild(realMissNote);
    }
    popCard.appendChild(statusBox);

    // Active Keep-Alive Status & Per-Conversation Quick Toggle Card
    const kaBox = document.createElement('div');
    kaBox.className = 'ptmod-cache-box';
    const kaInfo = describeKeepAliveState(ka, eff, overrides);

    const kaTop = document.createElement('div');
    kaTop.className = 'ptmod-cache-row';

    const kaLeft = document.createElement('span');
    kaLeft.style.display = 'inline-flex';
    kaLeft.style.alignItems = 'center';
    kaLeft.style.gap = '5px';
    kaLeft.style.minWidth = '0';

    const kaTitle = document.createElement('span');
    kaTitle.style.fontWeight = '600';
    kaTitle.style.color = kaInfo.color;
    kaTitle.textContent = kaInfo.label;
    kaLeft.appendChild(kaTitle);

    if (st.cid) {
      const hasLocalKa = Object.hasOwn(overrides, 'keepaliveEnabled');
      const scopeBadge = document.createElement('span');
      scopeBadge.className = `ptmod-cache-badge${hasLocalKa ? ' is-local' : ''}`;
      scopeBadge.textContent = hasLocalKa ? txt('本对话', 'This chat') : txt('全局', 'Global');
      scopeBadge.title = hasLocalKa
        ? txt('已为当前对话单独覆盖保活开关', 'Keep-alive switch overridden for this conversation')
        : txt('当前跟随全局默认开关；切换开关将仅作用于本对话', 'Inheriting global default; toggling applies to this conversation only');
      kaLeft.appendChild(scopeBadge);
    }

    const kaSwitch = document.createElement('input');
    kaSwitch.type = 'checkbox';
    kaSwitch.className = 'ptmod-cache-check';
    kaSwitch.checked = Boolean(eff.keepaliveEnabled);
    kaSwitch.title = st.cid
      ? txt('仅开关当前对话的主动保活（不影响其他对话）', 'Toggle keep-alive for this conversation only')
      : txt('开关全局主动保活', 'Toggle global active keep-alive');
    kaSwitch.addEventListener('change', () => {
      updateSetting({ keepaliveEnabled: kaSwitch.checked }, st.cid ? 'conversation' : 'global');
    });
    kaTop.append(kaLeft, kaSwitch);
    kaBox.appendChild(kaTop);

    if (!eff.keepaliveEnabled) {
      const offHint = document.createElement('div');
      offHint.style.color = 'var(--muted-foreground, #888)';
      offHint.style.fontSize = '10.6px';
      offHint.textContent = txt(
        `未开启保活：${eff.keepaliveMaxIdleMin}m 空闲上限仅在开启后生效，当前仅按 ${ttlLabel} 估算倒计时`,
        `Off: ${eff.keepaliveMaxIdleMin}m idle window applies only when enabled; timer uses ${ttlLabel} est. TTL`
      );
      kaBox.appendChild(offHint);
    }

    if (ka) {
      const kaMetaRow = document.createElement('div');
      kaMetaRow.className = 'ptmod-cache-row';
      kaMetaRow.style.color = 'var(--muted-foreground, #888)';
      const leftMeta = document.createElement('span');
      const ttlTag = ka.hasLearnedTtl ? txt('学习 TTL', 'Learned TTL') : txt('默认 TTL', 'Default TTL');
      leftMeta.textContent = eff.keepaliveAdaptive
        ? txt(`周期 ${formatTtl(ka.effectiveIntervalSec)} · ${ttlTag} ${formatTtl(ka.effectiveTtlSec)}`, `Interval ${formatTtl(ka.effectiveIntervalSec)} · ${ttlTag} ${formatTtl(ka.effectiveTtlSec)}`)
        : txt(`固定周期 ${formatTtl(ka.effectiveIntervalSec)} · 手动 TTL ${formatTtl(ka.effectiveTtlSec)}`, `Fixed ${formatTtl(ka.effectiveIntervalSec)} · TTL ${formatTtl(ka.effectiveTtlSec)}`);
      const rightRate = document.createElement('span');
      rightRate.textContent = ka.recentHitRatePct != null
        ? txt(`命中 ${ka.recentHitRatePct}%`, `${ka.recentHitRatePct}% hit`)
        : txt('学习中', 'Learning');
      kaMetaRow.append(leftMeta, rightRate);
      kaBox.appendChild(kaMetaRow);

      if (eff.keepaliveEnabled && ka.idleRemainingSec != null && st.status !== 'cold') {
        const idleRow = document.createElement('div');
        idleRow.className = 'ptmod-cache-row';
        idleRow.style.color = 'var(--muted-foreground, #888)';
        const il = document.createElement('span');
        il.textContent = txt(`空闲保活窗口（上限 ${eff.keepaliveMaxIdleMin}m）`, `Idle budget (${eff.keepaliveMaxIdleMin}m max)`);
        const ir = document.createElement('span');
        ir.textContent = ka.idleRemainingSec > 0
          ? txt(`剩 ${formatCountdown(ka.idleRemainingSec)}`, `${formatCountdown(ka.idleRemainingSec)} left`)
          : txt('已达上限休眠', 'Budget elapsed');
        idleRow.append(il, ir);
        kaBox.appendChild(idleRow);
      }

      if ((ka.sessionProbeCount || 0) > 0 || (ka.sessionProbeErrorCount || 0) > 0) {
        const sessRow = document.createElement('div');
        sessRow.className = 'ptmod-cache-row';
        sessRow.style.color = 'var(--muted-foreground, #888)';
        const sl = document.createElement('span');
        const errPart = ka.sessionProbeErrorCount > 0 ? txt(`/错${ka.sessionProbeErrorCount}`, `/${ka.sessionProbeErrorCount}e`) : '';
        sl.textContent = txt(
          `本会话保活 ${ka.sessionProbeCount} 次（中${ka.sessionProbeHitCount}/失${ka.sessionProbeMissCount}${errPart}）`,
          `Session: ${ka.sessionProbeCount} probes (${ka.sessionProbeHitCount}h/${ka.sessionProbeMissCount}m${errPart})`
        );
        const sr = document.createElement('span');
        sr.style.fontWeight = '600';
        sr.style.color = ka.sessionProbeMissCount > 0 ? 'var(--warning, #f59e0b)' : 'var(--foreground, #ddd)';
        sr.textContent = txt(`投入 ${formatMoney(ka.sessionProbeCostUsd)}`, `Cost ${formatMoney(ka.sessionProbeCostUsd)}`);
        sessRow.append(sl, sr);
        kaBox.appendChild(sessRow);
      }

      if (ka.lastError) {
        const errEl = document.createElement('div');
        errEl.style.color = 'var(--error, #ef4444)';
        errEl.style.fontSize = '10.6px';
        errEl.textContent = txt(`最近保活失败：${ka.lastError}`, `Last probe error: ${ka.lastError}`);
        kaBox.appendChild(errEl);
      }

      if (ka.state === 'breaker' && ka.breakerReason) {
        const errEl = document.createElement('div');
        errEl.style.color = 'var(--error, #ef4444)';
        errEl.style.fontSize = '10.8px';
        errEl.textContent = ka.breakerReason;
        kaBox.appendChild(errEl);
      }

      if (Array.isArray(ka.recentProbes) && ka.recentProbes.length > 0) {
        const listEl = document.createElement('div');
        listEl.className = 'ptmod-cache-probe-list';
        for (const ev of ka.recentProbes.slice(0, 3)) {
          const prow = document.createElement('div');
          prow.className = 'ptmod-cache-probe-row';
          const pLeft = document.createElement('span');
          pLeft.className = 'ptmod-cache-probe-left';

          const timeSpan = document.createElement('span');
          timeSpan.textContent = formatClockTime(ev.ts);

          const tag = document.createElement('span');
          tag.className = `ptmod-cache-probe-tag is-${ev.status}`;
          tag.textContent = ev.status === 'hit'
            ? txt(`命中 ${ev.hitPct}%`, `Hit ${ev.hitPct}%`)
            : ev.status === 'miss'
              ? txt(`未中 ${ev.hitPct}%`, `Miss ${ev.hitPct}%`)
              : txt('失败', 'Err');

          const detail = document.createElement('span');
          detail.style.overflow = 'hidden';
          detail.style.textOverflow = 'ellipsis';
          if (ev.status === 'error') {
            detail.textContent = ev.error || txt('探针超时/错误', 'Probe failed');
          } else {
            const modeTxt = ev.mode === 'manual' ? txt('手动', 'Man') : txt('自动', 'Auto');
            detail.textContent = `${modeTxt} · ${txt('隔', 'gap ')}${formatCountdown(ev.gapSec)}${ev.reverted === false ? txt(' · 未回滚', ' · kept') : ''}`;
          }

          pLeft.append(timeSpan, tag, detail);

          const pRight = document.createElement('span');
          pRight.style.flexShrink = '0';
          pRight.style.fontWeight = '500';
          pRight.style.color = ev.status === 'miss'
            ? 'var(--warning, #f59e0b)'
            : ev.status === 'error'
              ? 'var(--error, #ef4444)'
              : 'var(--secondary-foreground, #ccc)';
          pRight.textContent = ev.status === 'error' ? '-' : formatMoney(ev.costUsd);

          prow.append(pLeft, pRight);
          listEl.appendChild(prow);
        }
        kaBox.appendChild(listEl);
      }
    }

    if (manualFeedback) {
      const fbEl = document.createElement('div');
      fbEl.style.color = 'var(--foreground, #ddd)';
      fbEl.style.fontSize = '10.8px';
      fbEl.style.paddingTop = '2px';
      fbEl.textContent = manualFeedback;
      kaBox.appendChild(fbEl);
    }
    popCard.appendChild(kaBox);

    if (st.usedTok > 0) {
      const costBox = document.createElement('div');
      costBox.className = 'ptmod-cache-box';

      const r1 = document.createElement('div');
      r1.className = 'ptmod-cache-row';
      const mName = document.createElement('span');
      mName.style.fontWeight = '500';
      mName.style.overflow = 'hidden';
      mName.style.textOverflow = 'ellipsis';
      mName.style.whiteSpace = 'nowrap';
      mName.textContent = modelLabel || price.name;
      r1.appendChild(mName);
      if (st.snap?.lastHitPct != null) {
        const hit = document.createElement('span');
        hit.style.color = 'var(--muted-foreground, #888)';
        hit.textContent = `${txt('上轮命中', 'Last hit')} ${st.snap.lastHitPct}%`;
        r1.appendChild(hit);
      }
      costBox.appendChild(r1);

      const r2 = document.createElement('div');
      r2.className = 'ptmod-cache-row';
      const l2 = document.createElement('span');
      l2.style.color = 'var(--muted-foreground, #888)';
      l2.textContent = txt('趁热发 vs 冷读', 'Warm vs Cold');
      const v2 = document.createElement('span');
      const wSpan = document.createElement('strong');
      wSpan.style.color = 'var(--success, #10b981)';
      wSpan.textContent = formatMoney(warmUsd);
      const vsSpan = document.createElement('span');
      vsSpan.style.color = 'var(--muted-foreground, #888)';
      vsSpan.textContent = ' vs ';
      const cSpan = document.createElement('span');
      cSpan.style.color = 'var(--error, #ef4444)';
      cSpan.textContent = formatMoney(coldUsd);
      v2.append(wSpan, vsSpan, cSpan);
      r2.append(l2, v2);
      costBox.appendChild(r2);

      if (deltaUsd > 0) {
        const r3 = document.createElement('div');
        r3.className = 'ptmod-cache-row';
        const l3 = document.createElement('span');
        l3.style.color = 'var(--muted-foreground, #888)';
        l3.textContent = txt('本轮命中可省', 'Save next turn');
        const v3 = document.createElement('span');
        v3.style.color = 'var(--success, #10b981)';
        v3.style.fontWeight = '600';
        v3.textContent = formatMoney(deltaUsd);
        r3.append(l3, v3);
        costBox.appendChild(r3);
      }

      const estUncached = Math.min(st.usedTok, Math.max(1500, Math.round(st.usedTok * 0.015)));
      const estHitProbeUsd = ka?.estimatedHitProbeCostUsd > 0
        ? ka.estimatedHitProbeCostUsd
        : (((st.usedTok - estUncached) * price.cache + estUncached * price.input + 25 * price.output) / 1e6);
      const estMissProbeUsd = ka?.estimatedMissProbeCostUsd > 0
        ? ka.estimatedMissProbeCostUsd
        : ((st.usedTok * price.input + 25 * price.output) / 1e6);

      const rProbe = document.createElement('div');
      rProbe.className = 'ptmod-cache-row';
      const lp = document.createElement('span');
      lp.style.color = 'var(--muted-foreground, #888)';
      lp.textContent = txt('单次保活代价', 'Probe cost est.');
      const vp = document.createElement('span');
      const hpSpan = document.createElement('span');
      hpSpan.style.color = 'var(--foreground, #ddd)';
      hpSpan.textContent = `${txt('命中 ~', 'Hit ~')}${formatMoney(estHitProbeUsd)}`;
      const sepSpan = document.createElement('span');
      sepSpan.style.color = 'var(--muted-foreground, #888)';
      sepSpan.textContent = ' / ';
      const mpSpan = document.createElement('span');
      mpSpan.style.color = 'var(--warning, #f59e0b)';
      mpSpan.textContent = `${txt('未中 ', 'Miss ')}${formatMoney(estMissProbeUsd)}`;
      vp.append(hpSpan, sepSpan, mpSpan);
      rProbe.append(lp, vp);
      costBox.appendChild(rProbe);

      const kaProbeCostUsd = Number(ka?.sessionProbeCostUsd) || 0;
      const kaSavedUsd = Number(ka?.sessionKeepaliveSavedUsd) || 0;
      const kaRescues = Number(ka?.sessionKeepaliveRescues) || 0;
      const kaNetUsd = kaSavedUsd - kaProbeCostUsd;
      const hasKeepaliveActivity = kaProbeCostUsd > 0 || kaSavedUsd > 0 || (ka?.sessionProbeCount || 0) > 0;

      if (savedUsd > 0 || hasKeepaliveActivity) {
        const sep = document.createElement('div');
        sep.style.height = '1px';
        sep.style.margin = '3px 0 1px';
        sep.style.background = 'color-mix(in srgb, var(--border, #444) 60%, transparent)';
        costBox.appendChild(sep);

        if (savedUsd > 0) {
          const rAll = document.createElement('div');
          rAll.className = 'ptmod-cache-row';
          rAll.title = txt('本会话全部真实请求（含连续对话与工具调用）因 Prompt Cache 命中省下的总额', 'Total Prompt Cache savings across all real turns in this conversation');
          const lAll = document.createElement('span');
          lAll.style.color = 'var(--muted-foreground, #888)';
          lAll.textContent = txt('全会话缓存已省', 'All cache saved');
          const vAll = document.createElement('span');
          vAll.style.color = 'var(--success, #10b981)';
          vAll.style.fontWeight = '600';
          vAll.textContent = formatMoney(savedUsd);
          rAll.append(lAll, vAll);
          costBox.appendChild(rAll);
        }

        if (hasKeepaliveActivity || eff.keepaliveEnabled) {
          const rKaSave = document.createElement('div');
          rKaSave.className = 'ptmod-cache-row';
          rKaSave.title = txt('仅统计经保活续期且静置超估算 TTL 后，回归首轮命中避免的冷读差价', 'Only credits returning turns that hit cache after idling past estimated TTL');
          const lKaSave = document.createElement('span');
          lKaSave.style.color = 'var(--muted-foreground, #888)';
          lKaSave.textContent = kaRescues > 0
            ? txt(`保活挽救已省（${kaRescues}次）`, `Keep-alive saved (${kaRescues})`)
            : txt('保活挽救已省', 'Keep-alive saved');
          const vKaSave = document.createElement('span');
          vKaSave.style.color = kaSavedUsd > 0 ? 'var(--success, #10b981)' : 'var(--muted-foreground, #888)';
          vKaSave.style.fontWeight = kaSavedUsd > 0 ? '600' : '500';
          vKaSave.textContent = formatMoney(kaSavedUsd);
          rKaSave.append(lKaSave, vKaSave);
          costBox.appendChild(rKaSave);
        }

        if (hasKeepaliveActivity) {
          const rKaNet = document.createElement('div');
          rKaNet.className = 'ptmod-cache-row';
          rKaNet.title = txt('保活净收益 = 保活挽救已省 − 保活探针累计投入', 'Net ROI = Keep-alive rescued savings − Probe spend');
          const lKaNet = document.createElement('span');
          lKaNet.style.color = 'var(--muted-foreground, #888)';
          lKaNet.textContent = txt('保活投入 / 净收益', 'Probe cost / Net');
          const vKaNet = document.createElement('span');
          const spendSpan = document.createElement('span');
          spendSpan.style.color = 'var(--warning, #f59e0b)';
          spendSpan.textContent = formatMoney(kaProbeCostUsd);
          const slashSpan = document.createElement('span');
          slashSpan.style.color = 'var(--muted-foreground, #888)';
          slashSpan.textContent = ' / ';
          const netSpan = document.createElement('strong');
          netSpan.style.color = kaNetUsd > 0
            ? 'var(--success, #10b981)'
            : (kaNetUsd < 0 ? 'var(--warning, #f59e0b)' : 'var(--muted-foreground, #888)');
          netSpan.textContent = formatSignedMoney(kaNetUsd);
          vKaNet.append(spendSpan, slashSpan, netSpan);
          rKaNet.append(lKaNet, vKaNet);
          costBox.appendChild(rKaNet);
        }
      }
      popCard.appendChild(costBox);
    }

    const actions = document.createElement('div');
    actions.className = 'ptmod-cache-actions';

    if (ka?.state === 'breaker') {
      const resetBtn = document.createElement('button');
      resetBtn.type = 'button';
      resetBtn.className = 'ptmod-cache-action-btn is-primary';
      resetBtn.textContent = txt('重置熔断', 'Reset breaker');
      resetBtn.addEventListener('click', () => {
        void sendHost('keepalive.resetBreaker', { modelKey: ka.modelKey }).then(() => fetchCurrentState(true)).catch(() => {});
      });
      actions.appendChild(resetBtn);
    } else if (st.usedTok > 0) {
      const probeBtn = document.createElement('button');
      probeBtn.type = 'button';
      probeBtn.className = 'ptmod-cache-action-btn is-primary';
      probeBtn.disabled = manualTriggerBusy || st.isProbing;
      probeBtn.textContent = manualTriggerBusy || st.isProbing ? txt('保活中…', 'Probing…') : txt('立即保活', 'Keep Warm');
      probeBtn.addEventListener('click', () => { void triggerManualKeepAlive(); });
      actions.appendChild(probeBtn);
    }

    const settingsBtn = document.createElement('button');
    settingsBtn.type = 'button';
    settingsBtn.className = 'ptmod-cache-action-btn';
    settingsBtn.textContent = popShowSettings
      ? txt('收起', 'Close')
      : (overrideCount > 0 ? txt(`设置 (${overrideCount})`, `Settings (${overrideCount})`) : txt('设置', 'Settings'));
    settingsBtn.addEventListener('click', () => {
      popShowSettings = !popShowSettings;
      if (popShowSettings) {
        popSettingsScope = st.cid ? 'conversation' : 'global';
      }
      renderPopoverContent();
      positionPopover();
    });
    actions.appendChild(settingsBtn);

    const disableBtn = document.createElement('button');
    disableBtn.type = 'button';
    disableBtn.className = 'ptmod-cache-action-btn';
    disableBtn.textContent = txt('隐藏', 'Hide');
    disableBtn.title = txt('隐藏底栏胶囊（不影响后台保活；可在侧栏恢复）', 'Hide bottom-bar pill (keep-alive continues; restore in side pane)');
    disableBtn.addEventListener('click', () => {
      closePopover();
      updateSetting({ enabled: false }, 'global');
    });
    actions.appendChild(disableBtn);
    popCard.appendChild(actions);

    if (popShowSettings) {
      const box = document.createElement('div');
      box.className = 'ptmod-cache-settings';

      const activeScope = st.cid && popSettingsScope === 'conversation' ? 'conversation' : 'global';
      const targetValues = activeScope === 'conversation' ? eff : globalSettings;
      const isAdaptive = Boolean(targetValues.keepaliveAdaptive);

      if (st.cid) {
        const tabs = document.createElement('div');
        tabs.className = 'ptmod-cache-scope-tabs';

        const convTab = document.createElement('button');
        convTab.type = 'button';
        convTab.className = `ptmod-cache-scope-tab${activeScope === 'conversation' ? ' is-active' : ''}`;
        convTab.textContent = overrideCount > 0
          ? txt(`当前对话 · ${overrideCount}`, `This chat · ${overrideCount}`)
          : txt('当前对话', 'This chat');
        convTab.addEventListener('click', () => {
          popSettingsScope = 'conversation';
          renderPopoverContent();
          positionPopover();
        });

        const globalTab = document.createElement('button');
        globalTab.type = 'button';
        globalTab.className = `ptmod-cache-scope-tab${activeScope === 'global' ? ' is-active' : ''}`;
        globalTab.textContent = txt('全局默认', 'Global');
        globalTab.addEventListener('click', () => {
          popSettingsScope = 'global';
          renderPopoverContent();
          positionPopover();
        });

        tabs.append(convTab, globalTab);
        box.appendChild(tabs);
      }

      const noteRow = document.createElement('div');
      noteRow.className = 'ptmod-cache-scope-note';
      const noteText = document.createElement('span');
      if (activeScope === 'conversation') {
        noteText.textContent = overrideCount > 0
          ? txt(`已独立配置 ${overrideCount} 项，其余跟随全局`, `${overrideCount} overridden; others follow global`)
          : txt('保活与 TTL 策略仅作用于本对话', 'Keep-alive & TTL settings for this chat only');
      } else {
        noteText.textContent = txt('全局默认策略与外观偏好', 'Global defaults & display preferences');
      }
      noteRow.appendChild(noteText);
      if (activeScope === 'conversation' && overrideCount > 0) {
        const resetConvBtn = document.createElement('button');
        resetConvBtn.type = 'button';
        resetConvBtn.className = 'ptmod-cache-link-btn';
        resetConvBtn.textContent = txt('恢复跟随全局', 'Follow global');
        resetConvBtn.addEventListener('click', () => {
          resetConversationSettings(st.cid);
        });
        noteRow.appendChild(resetConvBtn);
      }
      box.appendChild(noteRow);

      const makeLabel = (label, key, scopeForField) => {
        const wrap = document.createElement('span');
        wrap.className = 'ptmod-cache-field-lbl';
        const isOverridden = scopeForField === 'conversation' && Object.hasOwn(overrides, key);
        if (isOverridden) {
          const dot = document.createElement('span');
          dot.className = 'ptmod-cache-ov-dot';
          dot.title = txt('本对话已独立配置', 'Overridden for this conversation');
          wrap.appendChild(dot);
        }
        const span = document.createElement('span');
        span.textContent = label;
        wrap.appendChild(span);
        return { wrap, isOverridden };
      };

      const makeFieldResetBtn = key => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'ptmod-cache-field-reset';
        btn.textContent = '↺';
        btn.title = txt('清除本项覆盖，恢复跟随全局', 'Reset this setting to global default');
        btn.addEventListener('click', e => {
          e.preventDefault();
          e.stopPropagation();
          updateSetting({ [key]: null }, 'conversation');
        });
        return btn;
      };

      const addSelect = (label, key, value, items, { isNum = false, scopeForField = activeScope, disabled = false, title = '' } = {}) => {
        const row = document.createElement('label');
        row.className = `ptmod-cache-field${disabled ? ' is-disabled' : ''}`;
        if (title) row.title = title;
        const { wrap, isOverridden } = makeLabel(label, key, scopeForField);
        const ctrl = document.createElement('span');
        ctrl.className = 'ptmod-cache-field-ctrl';
        if (isOverridden) ctrl.appendChild(makeFieldResetBtn(key));

        const sel = document.createElement('select');
        sel.className = 'ptmod-cache-select';
        sel.disabled = Boolean(disabled);
        for (const [val, text] of items) {
          const opt = document.createElement('option');
          opt.value = String(val);
          opt.textContent = text;
          if (String(val) === String(value)) opt.selected = true;
          sel.appendChild(opt);
        }
        sel.addEventListener('change', () => {
          updateSetting({ [key]: isNum ? Number(sel.value) : sel.value }, scopeForField);
        });
        ctrl.appendChild(sel);
        row.append(wrap, ctrl);
        box.appendChild(row);
      };

      const addCheck = (label, key, checked, { scopeForField = activeScope } = {}) => {
        const row = document.createElement('label');
        row.className = 'ptmod-cache-field';
        const { wrap, isOverridden } = makeLabel(label, key, scopeForField);
        const ctrl = document.createElement('span');
        ctrl.className = 'ptmod-cache-field-ctrl';
        if (isOverridden) ctrl.appendChild(makeFieldResetBtn(key));

        const inp = document.createElement('input');
        inp.type = 'checkbox';
        inp.className = 'ptmod-cache-check';
        inp.checked = Boolean(checked);
        inp.addEventListener('change', () => {
          updateSetting({ [key]: inp.checked }, scopeForField);
        });
        ctrl.appendChild(inp);
        row.append(wrap, ctrl);
        box.appendChild(row);
      };

      addCheck(
        activeScope === 'conversation' ? txt('本对话启用主动保活', 'Keep-alive (This chat)') : txt('全局默认启用主动保活', 'Default keep-alive'),
        'keepaliveEnabled',
        targetValues.keepaliveEnabled
      );

      addCheck(txt('自适应策略（跟调 TTL）', 'Adaptive AIMD TTL'), 'keepaliveAdaptive', targetValues.keepaliveAdaptive);

      addSelect(
        isAdaptive ? txt('保活周期上限', 'Interval ceiling') : txt('固定保活周期', 'Fixed interval'),
        'keepaliveIntervalSec',
        targetValues.keepaliveIntervalSec,
        [
          [180, txt('3 分钟', '3 min')],
          [240, txt('4 分钟', '4 min')],
          [300, txt('5 分钟', '5 min')],
          [360, txt('6 分钟（推荐）', '6 min (Rec)')],
          [420, txt('7 分钟', '7 min')],
          [480, txt('8 分钟', '8 min')],
          ...(isAdaptive ? [] : [[600, txt('10 分钟', '10 min')], [900, txt('15 分钟', '15 min')]])
        ],
        { isNum: true }
      );

      addSelect(txt('最小上下文门槛', 'Min context tokens'), 'keepaliveMinContextTokens', targetValues.keepaliveMinContextTokens, [
        [16000, '16K tok'],
        [32000, '32K tok'],
        [50000, '50K tok'],
        [80000, '80K tok'],
        [100000, '100K tok']
      ], { isNum: true });

      addSelect(txt('空闲自动休眠', 'Max idle cutoff'), 'keepaliveMaxIdleMin', targetValues.keepaliveMaxIdleMin, [
        [10, txt('10 分钟', '10 min')],
        [20, txt('20 分钟', '20 min')],
        [25, txt('25 分钟（推荐）', '25 min (Rec)')],
        [45, txt('45 分钟', '45 min')],
        [60, txt('60 分钟', '60 min')]
      ], { isNum: true });

      addSelect(
        isAdaptive ? txt('手动 TTL（自适应中）', 'Manual TTL (Auto)') : txt('手动估算 TTL', 'Manual TTL'),
        'ttlSec',
        targetValues.ttlSec,
        [
          [180, txt('3 分钟', '3 min')],
          [300, txt('5 分钟', '5 min')],
          [480, txt('8 分钟', '8 min')],
          [540, txt('9 分钟（推荐）', '9 min (Rec)')],
          [600, txt('10 分钟', '10 min')],
          [900, txt('15 分钟', '15 min')],
          [3600, txt('1 小时', '1 hour')]
        ],
        {
          isNum: true,
          disabled: isAdaptive,
          title: isAdaptive ? txt('自适应模式自动学习模型 TTL；关闭自适应后可手动设定', 'Auto-learned in adaptive mode; disable adaptive to set manually') : ''
        }
      );

      addSelect(txt('临近过期预警', 'Expiry warning'), 'warnSec', targetValues.warnSec, [
        [0, txt('关闭', 'Off')],
        [30, txt('30 秒', '30s')],
        [45, txt('45 秒', '45s')],
        [60, txt('60 秒', '60s')],
        [90, txt('90 秒', '90s')],
        [120, txt('2 分钟', '2m')]
      ], { isNum: true });

      if (activeScope === 'global') {
        const sub = document.createElement('div');
        sub.className = 'ptmod-cache-subhead';
        sub.textContent = txt('界面外观偏好（全局）', 'Display Preferences (Global)');
        box.appendChild(sub);

        addSelect(txt('显示内容', 'Label style'), 'labelMode', globalSettings.labelMode, [
          ['countdown', txt('仅倒计时', 'Countdown')],
          ['both', txt('状态 + 倒计时', 'Status + time')],
          ['status', txt('仅状态', 'Status only')]
        ], { scopeForField: 'global' });

        addSelect(txt('浮窗触发', 'Trigger'), 'popoverTrigger', globalSettings.popoverTrigger, [
          ['hover', txt('悬停展开', 'Hover')],
          ['click', txt('点击展开', 'Click')]
        ], { scopeForField: 'global' });

        addCheck(txt('未建缓存时隐藏', 'Hide when cold'), 'hideWhenCold', globalSettings.hideWhenCold, { scopeForField: 'global' });
        addCheck(txt('仅显示图标', 'Icon only'), 'iconOnly', globalSettings.iconOnly, { scopeForField: 'global' });
        addCheck(txt('静谧灰配色', 'Muted gray'), 'mutedColor', globalSettings.mutedColor, { scopeForField: 'global' });
      }

      popCard.appendChild(box);
    }
  }

  function openPopover() {
    clearCloseTimer();
    if (!popWrap) {
      popWrap = document.createElement('div');
      popWrap.className = 'ptmod-cache-pop-wrap';
      popWrap.setAttribute(EXT_ROOT_ATTR, EXT_ROOT_VAL);
      popWrap.addEventListener('mouseenter', () => {
        if (globalSettings.popoverTrigger !== 'click') {
          inCard = true;
          clearCloseTimer();
        }
      });
      popWrap.addEventListener('mouseleave', () => {
        if (globalSettings.popoverTrigger !== 'click') {
          inCard = false;
          scheduleClose();
        }
      });
      popCard = document.createElement('div');
      popCard.className = 'ptmod-cache-pop';
      popCard.setAttribute('role', 'dialog');
      popCard.setAttribute('data-testid', 'ptmod-cache-popover');
      popWrap.appendChild(popCard);
      document.body.appendChild(popWrap);
    }
    popOpen = true;
    if (triggerBtn) triggerBtn.setAttribute('aria-expanded', 'true');
    renderPopoverContent();
    positionPopover();
  }

  function unmountTrigger() {
    closePopover();
    if (hostEl) {
      hostEl.remove();
      hostEl = null;
      triggerBtn = null;
      iconWrap = null;
      labelSpan = null;
    }
    mountedAnchor = null;
    resetRenderCache();
  }

  function ensureMounted({ forceRescan = false } = {}) {
    let found = null;
    if (
      !forceRescan
      && hostEl
      && hostEl.isConnected
      && mountedAnchor
      && mountedAnchor.model?.isConnected
      && mountedAnchor.anchor?.isConnected
      && mountedAnchor.parent?.isConnected
      && hostEl.parentElement === mountedAnchor.parent
    ) {
      found = mountedAnchor;
    } else {
      found = findPrimaryComposerAnchor();
    }
    if (!found) {
      unmountTrigger();
      return false;
    }
    if (!hostEl) {
      resetRenderCache();
      hostEl = document.createElement('span');
      hostEl.className = 'ptmod-cache-host';
      hostEl.setAttribute(EXT_ROOT_ATTR, EXT_ROOT_VAL);

      triggerBtn = document.createElement('button');
      triggerBtn.type = 'button';
      triggerBtn.className = 'ptmod-cache-btn';
      triggerBtn.setAttribute('data-testid', 'ptmod-cache-trigger');
      triggerBtn.setAttribute('aria-expanded', 'false');

      iconWrap = document.createElement('span');
      iconWrap.style.display = 'inline-flex';
      iconWrap.style.alignItems = 'center';

      labelSpan = document.createElement('span');
      triggerBtn.append(iconWrap, labelSpan);
      hostEl.appendChild(triggerBtn);

      triggerBtn.addEventListener('mouseenter', () => {
        if (globalSettings.popoverTrigger !== 'click') {
          inTrigger = true;
          openPopover();
        }
      });
      triggerBtn.addEventListener('mouseleave', () => {
        if (globalSettings.popoverTrigger !== 'click') {
          inTrigger = false;
          scheduleClose();
        }
      });
      triggerBtn.addEventListener('click', e => {
        e.stopPropagation();
        if (globalSettings.popoverTrigger === 'click') {
          if (popOpen) closePopover();
          else openPopover();
        } else if (!popOpen) {
          openPopover();
        }
      });
    }

    const ptRing = found.parent.querySelector(':scope > [data-agy-powertools-root="ring"]');
    const refNode = ptRing ? ptRing.nextSibling : found.anchor.nextSibling;
    if (hostEl.parentElement !== found.parent || (refNode !== hostEl && hostEl.nextSibling !== refNode)) {
      found.parent.insertBefore(hostEl, refNode || null);
    }
    mountedAnchor = found;
    return true;
  }

  function syncUi({ forceRescan = false } = {}) {
    if (disposed) return;
    maskTransientKeepAliveSteps();
    if (!globalSettings.enabled) {
      unmountTrigger();
      stopTick();
      return;
    }
    const st = computeState();
    const eff = st.eff;
    if (globalSettings.hideWhenCold && st.status === 'cold') {
      unmountTrigger();
      stopTick();
      return;
    }
    if (!ensureMounted({ forceRescan })) {
      stopTick();
      return;
    }

    const color = globalSettings.mutedColor
      ? 'var(--muted-foreground, #888)'
      : st.status === 'valid' || st.status === 'probing'
        ? 'var(--success, #10b981)'
        : st.status === 'expiring'
          ? 'var(--warning, #f59e0b)'
          : st.status === 'expired'
            ? 'var(--error, #ef4444)'
            : 'var(--muted-foreground, #888)';

    const countdownStr = (st.status === 'valid' || st.status === 'expiring') && st.remainingSec != null
      ? formatCountdown(st.remainingSec)
      : '';
    const labelText = st.status === 'probing'
      ? txt('保活中', 'Warming')
      : st.status === 'expired'
        ? (globalSettings.labelMode === 'status' ? txt('可能过期', 'Est. Exp') : txt('过期?', 'Exp?'))
        : st.status === 'cold'
          ? txt('未缓存', 'No Cache')
          : globalSettings.labelMode === 'status'
            ? (st.status === 'expiring' ? txt('临近边界', 'Near TTL') : txt('缓存有效', 'Cache OK'))
            : globalSettings.labelMode === 'both'
              ? `${st.status === 'expiring' ? txt('将到期', 'Warn') : txt('有效', 'OK')} ${countdownStr}`
              : countdownStr;

    const iconOnly = Boolean(globalSettings.iconOnly);
    const isProbing = Boolean(st.isProbing);
    const kaArmed = Boolean(eff.keepaliveEnabled && (st.ka?.state === 'armed' || st.ka?.state === 'due' || st.ka?.state === 'probing'));
    const arcBucket = (st.status === 'valid' || st.status === 'expiring')
      ? Math.round(st.progress * 200)
      : (st.status === 'probing' ? 'p' : '0');
    const iconKey = `${st.status}|${arcBucket}|${kaArmed ? 1 : 0}`;
    const nextLabel = iconOnly ? '' : labelText;
    const nextDisplay = iconOnly ? 'none' : '';

    if (color !== lastRender.color) {
      triggerBtn.style.color = color;
      lastRender.color = color;
    }
    if (labelText !== lastRender.ariaLabel) {
      triggerBtn.setAttribute('aria-label', labelText);
      lastRender.ariaLabel = labelText;
    }
    if (st.status !== lastRender.status) {
      triggerBtn.setAttribute('data-cache-status', st.status);
      lastRender.status = st.status;
    }
    if (iconOnly !== lastRender.iconOnly) {
      triggerBtn.classList.toggle('is-icon-only', iconOnly);
      lastRender.iconOnly = iconOnly;
    }
    if (isProbing !== lastRender.isProbing) {
      triggerBtn.classList.toggle('is-probing', isProbing);
      lastRender.isProbing = isProbing;
    }
    if (iconKey !== lastRender.iconKey) {
      iconWrap.replaceChildren(makeSvgIcon(st.status, st.progress, kaArmed));
      lastRender.iconKey = iconKey;
    }
    if (nextLabel !== lastRender.labelText) {
      labelSpan.textContent = nextLabel;
      lastRender.labelText = nextLabel;
    }
    if (nextDisplay !== lastRender.labelDisplay) {
      labelSpan.style.display = nextDisplay;
      lastRender.labelDisplay = nextDisplay;
    }

    if (st.status === 'valid' || st.status === 'expiring' || st.status === 'probing') startTick();
    else stopTick();
  }

  function startTick() {
    if (tickTimer || disposed) return;
    tickTimer = setInterval(() => {
      if (disposed || document.hidden) return;
      syncUi();
      if (popOpen && !popShowSettings) renderPopoverContent();
    }, 1000);
  }

  function stopTick() {
    if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
  }

  async function fetchCurrentState(force = false) {
    if (disposed) return;
    const cid = currentConvId();
    if (!cid) {
      syncUi();
      return;
    }
    if (!force && !globalSettings.enabled) return;
    const now = Date.now();
    if (!force && cid === lastPolledConv && now - lastPolledAt < 1800) return;
    if (inflightConv.has(cid)) {
      if (force) pendingForceRefresh.add(cid);
      return;
    }
    inflightConv.add(cid);
    const reqEpoch = settingsEpoch;
    lastPolledConv = cid;
    lastPolledAt = now;
    try {
      const res = await sendHost('state', { conversationId: cid });
      if (disposed || !res?.ok) return;
      // Guard against stale in-flight polls reverting newer optimistic setting changes.
      if (reqEpoch === settingsEpoch) {
        applyHostSettingsPayload(res);
      } else if (res.prefs) {
        prefs = { ...prefs, ...res.prefs };
      }
      if (res.snapshot) {
        stateByConv.set(cid, res.snapshot);
        if (stateByConv.size > 32) stateByConv.delete(stateByConv.keys().next().value);
      }
      syncUi();
      if (popOpen && !popShowSettings) renderPopoverContent();
    } catch {
      // Ignore transient host disconnects.
    } finally {
      inflightConv.delete(cid);
      if (!disposed && pendingForceRefresh.has(cid)) {
        pendingForceRefresh.delete(cid);
        void fetchCurrentState(true);
      }
    }
  }

  const onDocPointerDown = e => {
    if (!popOpen) return;
    const target = e?.target;
    if (!target) return;
    if (hostEl?.contains?.(target) || popWrap?.contains?.(target)) return;
    closePopover();
  };
  const onKeyDown = e => {
    if (popOpen && e?.key === 'Escape') closePopover();
  };
  const onResizeOrScroll = () => {
    if (popOpen) positionPopover();
  };

  injectStyle();
  document.addEventListener('pointerdown', onDocPointerDown, true);
  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('resize', onResizeOrScroll, { passive: true });
  window.addEventListener('scroll', onResizeOrScroll, { capture: true, passive: true });

  const OBSERVER_IGNORE_SELECTOR = [
    `[${EXT_ROOT_ATTR}="${EXT_ROOT_VAL}"]`,
    '[data-agy-powertools-root]',
    '[contenteditable]',
    '[data-markdown-root]',
    '[data-testid="holiday-frost-overlay"]',
    '[data-testid="holiday-snow-overlay"]'
  ].join(',');

  function nodeContainsAny(node, targetA, targetB) {
    if (!node) return false;
    if (node === targetA || node === targetB) return true;
    if (node.nodeType === 1 && typeof node.contains === 'function') {
      if (targetA && node.contains(targetA)) return true;
      if (targetB && node.contains(targetB)) return true;
    }
    return false;
  }

  function isIgnoredMutationRecord(record) {
    if (!record) return true;
    if (record.type === 'childList' && record.removedNodes?.length) {
      const watchModel = mountedAnchor?.model || null;
      for (const node of record.removedNodes) {
        if (nodeContainsAny(node, hostEl, watchModel)) return false;
      }
    }
    const targetEl = record.target?.nodeType === 1 ? record.target : record.target?.parentElement;
    if (targetEl?.closest?.(OBSERVER_IGNORE_SELECTOR)) return true;
    if (record.type === 'childList') {
      const added = record.addedNodes ? [...record.addedNodes] : [];
      const removed = record.removedNodes ? [...record.removedNodes] : [];
      const nodes = [...added, ...removed];
      if (
        nodes.length > 0
        && nodes.every(n => n?.nodeType === 1 && n.matches?.(`[${EXT_ROOT_ATTR}="${EXT_ROOT_VAL}"]`))
      ) {
        return true;
      }
    }
    return false;
  }

  let domScanTimer = null;
  let pendingForceRescan = false;
  let lastPath = location.pathname;
  const scheduleDomSync = (forceRescan = false) => {
    if (disposed) return;
    if (forceRescan) pendingForceRescan = true;
    if (domScanTimer) return;
    domScanTimer = setTimeout(() => {
      domScanTimer = null;
      const shouldRescan = pendingForceRescan;
      pendingForceRescan = false;
      if (disposed) return;
      const pathChanged = location.pathname !== lastPath;
      if (pathChanged) {
        lastPath = location.pathname;
        manualFeedback = '';
        popSettingsScope = currentConvId() ? 'conversation' : 'global';
        closePopover();
        void fetchCurrentState(true);
      }
      syncUi({ forceRescan: shouldRescan || pathChanged });
    }, 120);
  };

  const onPopState = () => { scheduleDomSync(true); };
  window.addEventListener('popstate', onPopState);

  const observer = new MutationObserver(records => {
    if (disposed) return;
    if (location.pathname !== lastPath) {
      scheduleDomSync(true);
      return;
    }
    for (const record of records) {
      if (!isIgnoredMutationRecord(record)) {
        scheduleDomSync(true);
        return;
      }
    }
  });
  observer.observe(document.body || document.documentElement, { childList: true, subtree: true });

  const pollTimer = setInterval(() => {
    if (disposed || document.hidden) return;
    if (location.pathname !== lastPath) {
      scheduleDomSync(true);
      return;
    }
    void fetchCurrentState(false);
  }, 2500);

  void fetchCurrentState(true);
  syncUi({ forceRescan: true });

  globalThis.__agyCacheTool = {
    version: VERSION,
    bundleHash: BUNDLE_HASH,
    dispose() {
      disposed = true;
      stopTick();
      clearInterval(pollTimer);
      if (domScanTimer) clearTimeout(domScanTimer);
      observer.disconnect();
      document.removeEventListener('pointerdown', onDocPointerDown, true);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', onResizeOrScroll);
      window.removeEventListener('scroll', onResizeOrScroll, true);
      window.removeEventListener('popstate', onPopState);
      activeProbes.clear();
      pendingForceRefresh.clear();
      maskTransientKeepAliveSteps();
      unmountTrigger();
      document.getElementById(STYLE_ID)?.remove();
      for (const { timer } of pendingReqs.values()) clearTimeout(timer);
      pendingReqs.clear();
      delete globalThis.__agyCacheTool;
      delete globalThis.__agyCacheToolReceive;
      delete globalThis.__agyCacheToolSync;
      delete globalThis.__agyCacheToolProbeState;
    }
  };
})();
