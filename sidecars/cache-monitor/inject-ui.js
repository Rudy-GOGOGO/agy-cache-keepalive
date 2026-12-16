(() => {
  const boot = globalThis.__agyCacheToolBoot || {};
  const VERSION = String(boot.version || '2.0.0');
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

  let settings = {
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
    ...(boot.settings && typeof boot.settings === 'object' ? boot.settings : {})
  };
  let prefs = {
    language: 'zh-CN',
    currency: { code: 'USD', symbol: '$', rate: 1, decimals: 2 },
    ...(boot.prefs && typeof boot.prefs === 'object' ? boot.prefs : {})
  };

  let disposed = false;
  let reqSeq = 0;
  const pendingReqs = new Map();
  const stateByConv = new Map();
  const inflightConv = new Set();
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

  let popWrap = null;
  let popCard = null;
  let popOpen = false;
  let popShowSettings = false;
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
    if (cur.decimals === 0) return `${cur.symbol}${Math.round(amt).toLocaleString('en-US')}`;
    if (amt > 0 && amt < 0.01) return `${cur.symbol}${amt.toFixed(4)}`;
    if (amt > 0 && amt < 0.1) return `${cur.symbol}${amt.toFixed(3)}`;
    return `${cur.symbol}${amt.toFixed(2)}`;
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
    if (data.settings && typeof data.settings === 'object') {
      settings = { ...settings, ...data.settings };
    }
    if (data.prefs && typeof data.prefs === 'object') {
      prefs = { ...prefs, ...data.prefs };
    }
    if (data.forceRefresh) {
      void fetchCurrentState(true);
    }
    syncUi();
    if (popOpen) renderPopoverContent();
  };

  // Mask transient [cache-keepalive] user bubble & trailing assistant bubble only during the ~2.5s probe flight.
  function maskTransientKeepAliveSteps() {
    const cid = currentConvId();
    const isProbingHere = Boolean(cid && activeProbes.has(cid));
    const userSteps = document.querySelectorAll('[data-testid="user-input-step"]');
    for (const el of userSteps) {
      const text = String(el.textContent || '');
      if (text.includes(KEEPALIVE_MARKER)) {
        const turnBox = el.closest('[data-step-index]') || el.parentElement;
        if (turnBox) {
          turnBox.setAttribute('data-ptmod-ka-hidden', isProbingHere ? '1' : '0');
          if (isProbingHere && turnBox.nextElementSibling) {
            turnBox.nextElementSibling.setAttribute('data-ptmod-ka-hidden', '1');
          }
        }
      }
    }
    if (!isProbingHere) {
      for (const el of document.querySelectorAll('[data-ptmod-ka-hidden="1"]')) {
        el.removeAttribute('data-ptmod-ka-hidden');
      }
    }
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
        width: 294px;
        max-width: calc(100vw - 16px);
        max-height: 80vh;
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
      .ptmod-cache-field {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        font-size: 11.5px;
      }
      .ptmod-cache-select {
        max-width: 138px;
        padding: 3px 6px;
        border-radius: 6px;
        font-size: 11.5px;
        color: var(--foreground, #eee);
        background: var(--secondary, #2a2a30);
        border: 1px solid var(--border, #444);
        outline: none;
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
    const snap = cid ? stateByConv.get(cid) : null;
    const ka = snap?.keepalive || null;
    const ttlSec = settings.keepaliveAdaptive && Number(snap?.effectiveTtlSec) >= 60
      ? Number(snap.effectiveTtlSec)
      : (Number.isInteger(settings.ttlSec) && settings.ttlSec >= 60 ? settings.ttlSec : 480);
    const warnRaw = Number.isInteger(settings.warnSec) && settings.warnSec >= 0 ? settings.warnSec : 60;
    const warnSec = warnRaw > 0 ? Math.min(warnRaw, Math.max(0, ttlSec - 1)) : 0;
    const reqTs = Number(snap?.effectiveLastWarmAtMs || snap?.lastRequestAtMs) || 0;
    const usedTok = Number(snap?.usedTokens) || 0;
    const isProbing = Boolean((cid && activeProbes.has(cid)) || ka?.state === 'probing');

    if (!cid || !(reqTs > 0) || !(usedTok > 0)) {
      return { cid, status: 'cold', remainingSec: null, progress: 0, ttlSec, warnSec, usedTok: 0, snap, ka, isProbing: false };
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
    return { cid, status, remainingSec, progress, ttlSec, warnSec, usedTok, snap, ka, isProbing };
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
    const width = Math.min(294, vw - 16);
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

  function updateSetting(patch) {
    settings = { ...settings, ...patch };
    syncUi();
    if (popOpen) renderPopoverContent();
    void sendHost('settings.set', { patch }).catch(() => {});
  }

  function describeKeepAliveState(ka) {
    if (!settings.keepaliveEnabled) return { label: txt('主动保活已关闭', 'Keep-Alive Off'), color: 'var(--muted-foreground, #888)' };
    if (!ka) return { label: txt('等待会话数据', 'Waiting for data'), color: 'var(--muted-foreground, #888)' };
    switch (ka.state) {
      case 'probing':
        return { label: txt('正在静默保活…', 'Keeping warm…'), color: 'var(--success, #10b981)' };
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
        return { label: txt(`上下文 < ${formatTokens(settings.keepaliveMinContextTokens)}，暂不保活`, `< ${formatTokens(settings.keepaliveMinContextTokens)} tok, skipped`), color: 'var(--muted-foreground, #888)' };
      case 'paused_afk':
        return { label: txt(`已达 ${settings.keepaliveMaxIdleMin}m 空闲上限，自动休眠`, `Idle > ${settings.keepaliveMaxIdleMin}m, sleeping`), color: 'var(--muted-foreground, #888)' };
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
        manualFeedback = txt(
          `保活成功：命中 ${res.hitPct}% · 输出 ${res.outputTokens} tok${res.reverted ? ' · 已静默回滚' : ''}`,
          `Renewed: ${res.hitPct}% hit · ${res.outputTokens} out tok${res.reverted ? ' · reverted' : ''}`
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
            title: txt('缓存有效', 'Cache Fresh'),
            desc: invRatio > 1
              ? txt(`趁热追问享 ${discountPct}% 折扣（原价 1/${invRatio}）`, `Next turn gets ${discountPct}% off (1/${invRatio}x)`)
              : txt('下轮输入可复用前缀缓存', 'Next turn can reuse prefix cache')
          }
        : st.status === 'expiring'
          ? {
              color: 'var(--warning, #f59e0b)',
              bg: 'color-mix(in srgb, var(--warning, #f59e0b) 13%, transparent)',
              title: txt('即将过期', 'Expiring Soon'),
              desc: txt(`临近 ${ttlLabel} 边界，超时后将按全价冷读`, `Approaching ${ttlLabel} TTL; expiry falls back to cold input`)
            }
          : st.status === 'expired'
            ? {
                color: 'var(--error, #ef4444)',
                bg: 'color-mix(in srgb, var(--error, #ef4444) 13%, transparent)',
                title: txt('缓存已过期', 'Cache Expired'),
                desc: txt(`已超 ${ttlLabel} 窗口，下轮将重新冷读`, `Past ${ttlLabel} TTL; next turn pays full cold input`)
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
    popCard.appendChild(statusBox);

    // Active Keep-Alive Status & Adaptive Telemetry Card
    const kaBox = document.createElement('div');
    kaBox.className = 'ptmod-cache-box';
    const kaInfo = describeKeepAliveState(ka);

    const kaTop = document.createElement('div');
    kaTop.className = 'ptmod-cache-row';
    const kaTitle = document.createElement('span');
    kaTitle.style.fontWeight = '600';
    kaTitle.style.color = kaInfo.color;
    kaTitle.textContent = kaInfo.label;

    const kaSwitch = document.createElement('input');
    kaSwitch.type = 'checkbox';
    kaSwitch.className = 'ptmod-cache-check';
    kaSwitch.checked = Boolean(settings.keepaliveEnabled);
    kaSwitch.title = txt('开关主动保活', 'Toggle active keep-alive');
    kaSwitch.addEventListener('change', () => {
      updateSetting({ keepaliveEnabled: kaSwitch.checked });
    });
    kaTop.append(kaTitle, kaSwitch);
    kaBox.appendChild(kaTop);

    if (ka) {
      const kaMetaRow = document.createElement('div');
      kaMetaRow.className = 'ptmod-cache-row';
      kaMetaRow.style.color = 'var(--muted-foreground, #888)';
      const leftMeta = document.createElement('span');
      leftMeta.textContent = settings.keepaliveAdaptive
        ? txt(`自适应周期 ${formatTtl(ka.effectiveIntervalSec)} · 学习 TTL ${formatTtl(ka.effectiveTtlSec)}`, `Adaptive ${formatTtl(ka.effectiveIntervalSec)} · TTL ~${formatTtl(ka.effectiveTtlSec)}`)
        : txt(`固定周期 ${formatTtl(ka.effectiveIntervalSec)}`, `Fixed ${formatTtl(ka.effectiveIntervalSec)}`);
      const rightRate = document.createElement('span');
      rightRate.textContent = ka.recentHitRatePct != null
        ? txt(`命中 ${ka.recentHitRatePct}%`, `${ka.recentHitRatePct}% hit`)
        : txt('学习中', 'Learning');
      kaMetaRow.append(leftMeta, rightRate);
      kaBox.appendChild(kaMetaRow);

      if (ka.lastProbeHitPct != null) {
        const lastRow = document.createElement('div');
        lastRow.className = 'ptmod-cache-row';
        lastRow.style.color = 'var(--muted-foreground, #888)';
        const l = document.createElement('span');
        l.textContent = txt(`最近保活命中 ${ka.lastProbeHitPct}%`, `Last probe ${ka.lastProbeHitPct}% hit`);
        const r = document.createElement('span');
        r.textContent = txt(`本会话 ${ka.convProbeCount} 次`, `${ka.convProbeCount} probes`);
        lastRow.append(l, r);
        kaBox.appendChild(lastRow);
      }

      if (ka.state === 'breaker' && ka.breakerReason) {
        const errEl = document.createElement('div');
        errEl.style.color = 'var(--error, #ef4444)';
        errEl.style.fontSize = '10.8px';
        errEl.textContent = ka.breakerReason;
        kaBox.appendChild(errEl);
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

      if (savedUsd > 0) {
        const r4 = document.createElement('div');
        r4.className = 'ptmod-cache-row';
        r4.style.paddingTop = '4px';
        r4.style.marginTop = '2px';
        r4.style.borderTop = '1px solid color-mix(in srgb, var(--border, #444) 60%, transparent)';
        const l4 = document.createElement('span');
        l4.style.color = 'var(--muted-foreground, #888)';
        l4.textContent = txt('本会话累计已省', 'Session saved');
        const v4 = document.createElement('span');
        v4.style.color = 'var(--success, #10b981)';
        v4.style.fontWeight = '600';
        v4.textContent = formatMoney(savedUsd);
        r4.append(l4, v4);
        costBox.appendChild(r4);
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
    settingsBtn.textContent = popShowSettings ? txt('收起', 'Close') : txt('设置', 'Settings');
    settingsBtn.addEventListener('click', () => {
      popShowSettings = !popShowSettings;
      renderPopoverContent();
      positionPopover();
    });
    actions.appendChild(settingsBtn);

    const disableBtn = document.createElement('button');
    disableBtn.type = 'button';
    disableBtn.className = 'ptmod-cache-action-btn';
    disableBtn.textContent = txt('隐藏', 'Hide');
    disableBtn.addEventListener('click', () => {
      closePopover();
      updateSetting({ enabled: false });
    });
    actions.appendChild(disableBtn);
    popCard.appendChild(actions);

    if (popShowSettings) {
      const box = document.createElement('div');
      box.className = 'ptmod-cache-settings';

      const addSelect = (label, key, value, items, isNum = false) => {
        const row = document.createElement('label');
        row.className = 'ptmod-cache-field';
        const lbl = document.createElement('span');
        lbl.textContent = label;
        const sel = document.createElement('select');
        sel.className = 'ptmod-cache-select';
        for (const [val, text] of items) {
          const opt = document.createElement('option');
          opt.value = String(val);
          opt.textContent = text;
          if (String(val) === String(value)) opt.selected = true;
          sel.appendChild(opt);
        }
        sel.addEventListener('change', () => {
          updateSetting({ [key]: isNum ? Number(sel.value) : sel.value });
        });
        row.append(lbl, sel);
        box.appendChild(row);
      };

      const addCheck = (label, key, checked) => {
        const row = document.createElement('label');
        row.className = 'ptmod-cache-field';
        const lbl = document.createElement('span');
        lbl.textContent = label;
        const inp = document.createElement('input');
        inp.type = 'checkbox';
        inp.className = 'ptmod-cache-check';
        inp.checked = Boolean(checked);
        inp.addEventListener('change', () => {
          updateSetting({ [key]: inp.checked });
        });
        row.append(lbl, inp);
        box.appendChild(row);
      };

      addCheck(txt('自适应策略（跟调 TTL）', 'Adaptive AIMD TTL'), 'keepaliveAdaptive', settings.keepaliveAdaptive);

      addSelect(txt('保活周期（基准）', 'Keep-alive interval'), 'keepaliveIntervalSec', settings.keepaliveIntervalSec, [
        [180, txt('3 分钟', '3 min')],
        [240, txt('4 分钟', '4 min')],
        [300, txt('5 分钟', '5 min')],
        [360, txt('6 分钟（推荐）', '6 min (Rec)')],
        [420, txt('7 分钟', '7 min')],
        [480, txt('8 分钟', '8 min')]
      ], true);

      addSelect(txt('最小上下文门槛', 'Min context tokens'), 'keepaliveMinContextTokens', settings.keepaliveMinContextTokens, [
        [16000, '16K tok'],
        [32000, '32K tok'],
        [50000, '50K tok'],
        [80000, '80K tok'],
        [100000, '100K tok']
      ], true);

      addSelect(txt('空闲自动休眠', 'Max idle cutoff'), 'keepaliveMaxIdleMin', settings.keepaliveMaxIdleMin, [
        [10, txt('10 分钟', '10 min')],
        [20, txt('20 分钟', '20 min')],
        [25, txt('25 分钟（推荐）', '25 min (Rec)')],
        [45, txt('45 分钟', '45 min')],
        [60, txt('60 分钟', '60 min')]
      ], true);

      addSelect(txt('显示内容', 'Label style'), 'labelMode', settings.labelMode, [
        ['countdown', txt('仅倒计时', 'Countdown')],
        ['both', txt('状态 + 倒计时', 'Status + time')],
        ['status', txt('仅状态', 'Status only')]
      ]);

      addSelect(txt('浮窗触发', 'Trigger'), 'popoverTrigger', settings.popoverTrigger, [
        ['hover', txt('悬停展开', 'Hover')],
        ['click', txt('点击展开', 'Click')]
      ]);

      addCheck(txt('未建缓存时隐藏', 'Hide when cold'), 'hideWhenCold', settings.hideWhenCold);
      addCheck(txt('仅显示图标', 'Icon only'), 'iconOnly', settings.iconOnly);
      addCheck(txt('静谧灰配色', 'Muted gray'), 'mutedColor', settings.mutedColor);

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
        if (settings.popoverTrigger !== 'click') {
          inCard = true;
          clearCloseTimer();
        }
      });
      popWrap.addEventListener('mouseleave', () => {
        if (settings.popoverTrigger !== 'click') {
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
  }

  function ensureMounted() {
    const found = findPrimaryComposerAnchor();
    if (!found) {
      unmountTrigger();
      return false;
    }
    if (!hostEl) {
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
        if (settings.popoverTrigger !== 'click') {
          inTrigger = true;
          openPopover();
        }
      });
      triggerBtn.addEventListener('mouseleave', () => {
        if (settings.popoverTrigger !== 'click') {
          inTrigger = false;
          scheduleClose();
        }
      });
      triggerBtn.addEventListener('click', e => {
        e.stopPropagation();
        if (settings.popoverTrigger === 'click') {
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

  function syncUi() {
    if (disposed) return;
    maskTransientKeepAliveSteps();
    if (!settings.enabled) {
      unmountTrigger();
      stopTick();
      return;
    }
    const st = computeState();
    if (settings.hideWhenCold && st.status === 'cold') {
      unmountTrigger();
      stopTick();
      return;
    }
    if (!ensureMounted()) {
      stopTick();
      return;
    }

    const color = settings.mutedColor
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
        ? txt('过期', 'Expired')
        : st.status === 'cold'
          ? txt('未缓存', 'No Cache')
          : settings.labelMode === 'status'
            ? (st.status === 'expiring' ? txt('即将过期', 'Expiring') : txt('缓存有效', 'Cache OK'))
            : settings.labelMode === 'both'
              ? `${st.status === 'expiring' ? txt('将过期', 'Warn') : txt('有效', 'OK')} ${countdownStr}`
              : countdownStr;

    const kaArmed = Boolean(settings.keepaliveEnabled && (st.ka?.state === 'armed' || st.ka?.state === 'due' || st.ka?.state === 'probing'));
    triggerBtn.style.color = color;
    triggerBtn.setAttribute('aria-label', labelText);
    triggerBtn.setAttribute('data-cache-status', st.status);
    triggerBtn.classList.toggle('is-icon-only', Boolean(settings.iconOnly));
    triggerBtn.classList.toggle('is-probing', Boolean(st.isProbing));

    iconWrap.replaceChildren(makeSvgIcon(st.status, st.progress, kaArmed));
    labelSpan.textContent = settings.iconOnly ? '' : labelText;
    labelSpan.style.display = settings.iconOnly ? 'none' : '';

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
    if (disposed || !settings.enabled) return;
    const cid = currentConvId();
    if (!cid) {
      syncUi();
      return;
    }
    const now = Date.now();
    if (!force && cid === lastPolledConv && now - lastPolledAt < 1800) return;
    if (inflightConv.has(cid)) return;
    inflightConv.add(cid);
    lastPolledConv = cid;
    lastPolledAt = now;
    try {
      const res = await sendHost('state', { conversationId: cid });
      if (disposed || !res?.ok) return;
      if (res.settings) settings = { ...settings, ...res.settings };
      if (res.prefs) prefs = { ...prefs, ...res.prefs };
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

  let domScanTimer = null;
  let lastPath = location.pathname;
  const scheduleDomSync = () => {
    if (disposed || domScanTimer) return;
    domScanTimer = setTimeout(() => {
      domScanTimer = null;
      if (disposed) return;
      const pathChanged = location.pathname !== lastPath;
      if (pathChanged) {
        lastPath = location.pathname;
        manualFeedback = '';
        closePopover();
        void fetchCurrentState(true);
      }
      syncUi();
    }, 120);
  };

  const observer = new MutationObserver(scheduleDomSync);
  observer.observe(document.body || document.documentElement, { childList: true, subtree: true });

  const pollTimer = setInterval(() => {
    if (disposed || document.hidden) return;
    void fetchCurrentState(false);
  }, 2500);

  void fetchCurrentState(true);
  syncUi();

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
      activeProbes.clear();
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
