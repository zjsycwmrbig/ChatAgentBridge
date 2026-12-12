// ==UserScript==
// @name         Gemini Auto-Allow Banner
// @namespace    https://gemini.google.com/
// @version      1.1.0
// @description  自动点击 Gemini 页面确认横幅（gem-banner-container）中的“允許 / 允许 / Allow”按钮，支持多标签页同步、后台微任务即时触发、Worker 心跳兜底、单页暂停与规则过滤。
// @match        https://gemini.google.com/*
// @run-at       document-idle
// @noframes
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addValueChangeListener
// @grant        GM_registerMenuCommand
// @grant        GM_unregisterMenuCommand
// ==/UserScript==

(function () {
  'use strict';

  const STORAGE_KEYS = {
    enabled: 'gemini_auto_allow_enabled',
    allowUnsafe: 'gemini_auto_allow_unsafe',
  };
  const SESSION_KEYS = {
    tabPaused: 'gemini_auto_allow_tab_paused',
  };
  const SYNC_CHANNEL_NAME = 'gemini-auto-allow-sync-v1';

  const CONFIG = {
    // 前台标签页按钮变为可用后的延迟点击毫秒数（后台标签页改走微任务立即尝试，绕开 timer 节流）
    delayMs: 300,
    // 前台标签页 DOM 变更触发扫描的节流间隔（毫秒）
    mutationThrottleMs: 150,
    // 兜底定时扫描间隔（毫秒）
    scanIntervalMs: 1500,
    // 优先使用 Web Worker 驱动心跳，减轻 Chromium 后台标签页 timer 节流；遇 CSP 限制自动降级
    useWorkerHeartbeat: true,
    // 后台标签页是否仍强制要求 getBoundingClientRect() 宽高 > 0（false 可避免未排版帧误跳过）
    requireRectInBackground: false,
    // 单个按钮最多尝试点击次数（防止异常情况下死循环）
    maxAttemptsPerButton: 3,
    // 同一按钮再次重试的最小冷却时间（毫秒）
    retryCooldownMs: 2500,
    // 仅精确匹配这些主按钮文案（忽略大小写与首尾空白）
    allowTexts: ['允許', '允许', 'allow'],
    // 明确排除“不允許”按钮的 jslog 前缀
    denyJslogs: ['329111'],
    // 标题白名单；留空数组表示不限标题，例如：['執行指令', '执行命令', 'Run command']
    allowedTitles: [],
    // 命中任意正则时跳过自动点击（针对标题与正文/代码块内容）
    blockedPatterns: [
      // /\brm\s+-rf\b/i,
      // /\bgit\s+push\b[^\n]*(\s--force\b|\s-f\b)/i,
      // /\bgit\s+reset\s+--hard\b/i,
      // /\bdrop\s+(table|database)\b/i,
    ],
    // 当关闭“允许潜在风险提示”时，命中这些文本会跳过点击
    unsafeMarkers: [
      'flagged as potentially unsafe',
      'potentially unsafe',
      '可能不安全',
      '潛在風險',
      '潜在风险',
    ],
    // 是否仅在当前标签页可见时自动点击（false 允许后台标签页继续执行）
    onlyWhenTabVisible: false,
    // 是否在页面右下角显示快捷开关按钮
    showFloatingToggle: true,
    // 是否输出详细调试日志（开启后会记录后台跳过原因）
    debug: false,
  };

  const LOG_PREFIX = '[Gemini Auto-Allow]';
  const ALLOW_TEXT_SET = new Set(CONFIG.allowTexts.map((text) => normalizeText(text).toLowerCase()));
  const ALLOWED_TITLE_SET = new Set(CONFIG.allowedTitles.map((text) => normalizeText(text).toLowerCase()));
  const UNSAFE_MARKERS_LOWER = CONFIG.unsafeMarkers.map((text) => text.toLowerCase());
  const scheduleMicrotask =
    typeof queueMicrotask === 'function'
      ? queueMicrotask
      : (cb) => Promise.resolve().then(cb);

  const state = {
    enabled: loadSetting(STORAGE_KEYS.enabled, true),
    allowUnsafe: loadSetting(STORAGE_KEYS.allowUnsafe, true),
    tabPaused: loadSessionFlag(SESSION_KEYS.tabPaused, false),
    heartbeatMode: 'interval',
    approvedCount: 0,
    skippedCount: 0,
  };

  let buttonRecords = new WeakMap();
  let skippedBanners = new WeakMap();
  const pendingTimers = new Map();
  let pendingMicrotaskButtons = new WeakSet();
  let menuCommandIds = [];
  let scanTimer = null;
  let scanMicrotaskQueued = false;
  let fallbackIntervalId = null;
  let heartbeatWorker = null;
  let heartbeatWorkerUrl = null;
  let syncChannel = null;
  let badgeEl = null;

  function log(...args) {
    console.info(LOG_PREFIX, ...args);
  }

  function debugLog(...args) {
    if (CONFIG.debug) {
      console.debug(LOG_PREFIX, ...args);
    }
  }

  function normalizeText(text) {
    return String(text || '').replace(/\s+/g, ' ').trim();
  }

  function isTabHidden() {
    return document.visibilityState !== 'visible';
  }

  function isEffectivelyEnabled() {
    return state.enabled && !state.tabPaused;
  }

  function loadSetting(key, fallback) {
    try {
      if (typeof GM_getValue === 'function') {
        return Boolean(GM_getValue(key, fallback));
      }
      const raw = window.localStorage.getItem(key);
      return raw === null ? fallback : raw === 'true';
    } catch {
      return fallback;
    }
  }

  function saveSetting(key, value) {
    const boolVal = Boolean(value);
    try {
      if (typeof GM_setValue === 'function') {
        GM_setValue(key, boolVal);
      } else {
        window.localStorage.setItem(key, String(boolVal));
      }
    } catch {
      // 忽略受限环境下的存储异常
    }
    try {
      if (syncChannel) {
        syncChannel.postMessage({ key, value: boolVal });
      }
    } catch {
      // 忽略跨标签页广播异常
    }
  }

  function loadSessionFlag(key, fallback) {
    try {
      const raw = window.sessionStorage.getItem(key);
      return raw === null ? fallback : raw === 'true';
    } catch {
      return fallback;
    }
  }

  function saveSessionFlag(key, value) {
    try {
      window.sessionStorage.setItem(key, String(Boolean(value)));
    } catch {
      // 忽略受限环境下的 sessionStorage 异常
    }
  }

  function isDeniedButton(button) {
    if (button.closest('gem-button.secondary-button')) {
      return true;
    }
    const jslog = button.getAttribute('jslog') || '';
    return CONFIG.denyJslogs.some((id) => jslog === id || jslog.startsWith(`${id};`));
  }

  function isButtonEnabled(button) {
    if (!button || !button.isConnected) return false;
    if (button.disabled) return false;
    if (button.getAttribute('aria-disabled') === 'true') return false;
    if (button.classList.contains('mat-mdc-button-disabled')) return false;

    const host = button.closest('gem-button');
    if (host) {
      const hostDisabled = host.getAttribute('disabled');
      if (hostDisabled !== null && hostDisabled !== 'false') return false;
      if (host.getAttribute('aria-disabled') === 'true') return false;
      if (host.classList.contains('gem-button-disabled')) return false;
    }
    return true;
  }

  function getVisibilityBlockReason(el) {
    if (!el || !el.isConnected) return 'disconnected';
    if (typeof el.closest === 'function' && el.closest('[hidden], [inert]')) {
      return 'hidden-attr';
    }

    const selfStyle = window.getComputedStyle(el);
    if (selfStyle && selfStyle.pointerEvents === 'none') {
      return 'pointer-events-none';
    }

    let node = el;
    while (node && node.nodeType === 1) {
      const style = node === el ? selfStyle : window.getComputedStyle(node);
      if (
        style &&
        (style.display === 'none' ||
          style.visibility === 'hidden' ||
          style.visibility === 'collapse')
      ) {
        return 'hidden-style';
      }
      node = node.parentElement;
    }

    if (!isTabHidden() || CONFIG.requireRectInBackground) {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) {
        return 'rect-zero';
      }
    }
    return null;
  }

  function findAllowButton(banner) {
    const candidates = banner.querySelectorAll(
      'gem-button.primary-button button, .button-row .button-group button'
    );
    for (const button of candidates) {
      if (isDeniedButton(button)) continue;
      const labelEl = button.querySelector('.mdc-button__label') || button;
      const label = normalizeText(labelEl.textContent).toLowerCase();
      if (ALLOW_TEXT_SET.has(label)) {
        return button;
      }
    }
    return null;
  }

  function getBannerInfo(banner) {
    const titleEl = banner.querySelector(
      '[data-test-id="gem-banner-title-slot"], .banner-title, .header-text'
    );
    // 优先读取正文与详情块，避免把底部免责声明与按钮文字纳入规则匹配
    const contentEls = banner.querySelectorAll('.body-row, .detail-body');
    const title = normalizeText(titleEl ? titleEl.textContent : '');
    let body = '';
    if (contentEls.length > 0) {
      body = Array.from(contentEls, (el) => normalizeText(el.textContent))
        .filter(Boolean)
        .join('\n');
    } else {
      const descEl = banner.querySelector('[data-test-id="gem-banner-description-slot"]');
      body = normalizeText(descEl ? descEl.textContent : '');
    }
    return {
      title,
      body,
      fullText: title && body ? `${title}\n${body}` : title || body,
    };
  }

  function evaluateBanner(info) {
    if (ALLOWED_TITLE_SET.size > 0 && !ALLOWED_TITLE_SET.has(info.title.toLowerCase())) {
      return { ok: false, reason: `标题不在白名单: "${info.title}"` };
    }

    if (!state.allowUnsafe) {
      const lower = info.fullText.toLowerCase();
      const hitMarker = UNSAFE_MARKERS_LOWER.find((marker) => lower.includes(marker));
      if (hitMarker) {
        return { ok: false, reason: `命中风险提示词: "${hitMarker}"` };
      }
    }

    for (const pattern of CONFIG.blockedPatterns) {
      if (!(pattern instanceof RegExp)) continue;
      pattern.lastIndex = 0;
      if (pattern.test(info.fullText)) {
        return { ok: false, reason: `命中拦截正则: ${pattern}` };
      }
    }

    return { ok: true, reason: '' };
  }

  function recordSkip(banner, info, reason) {
    if (skippedBanners.get(banner) === reason) return;
    if (!skippedBanners.has(banner)) {
      state.skippedCount += 1;
      updateBadge();
    }
    skippedBanners.set(banner, reason);
    log(`已跳过 [${info.title || '无标题'}]：${reason}`);
  }

  function clearPendingClicks() {
    for (const timerId of pendingTimers.values()) {
      window.clearTimeout(timerId);
    }
    pendingTimers.clear();
    pendingMicrotaskButtons = new WeakSet();
  }

  function canRetryButton(button) {
    const now = Date.now();
    const record = buttonRecords.get(button) || { attempts: 0, lastClickAt: 0 };
    if (record.attempts >= CONFIG.maxAttemptsPerButton) {
      debugLog('已达到最大点击次数上限，跳过按钮');
      return false;
    }
    if (now - record.lastClickAt < CONFIG.retryCooldownMs) {
      debugLog('按钮处于重试冷却期内，跳过');
      return false;
    }
    return true;
  }

  function attemptClick(banner, button) {
    if (!isEffectivelyEnabled()) return;
    if (CONFIG.onlyWhenTabVisible && isTabHidden()) return;
    if (!isButtonEnabled(button)) {
      debugLog('跳过点击：按钮不可用');
      return;
    }
    const visReason = getVisibilityBlockReason(button);
    if (visReason) {
      debugLog(`跳过点击：可见性检查未通过 (${visReason})`);
      return;
    }

    const info = getBannerInfo(banner);
    const decision = evaluateBanner(info);
    if (!decision.ok) {
      recordSkip(banner, info, decision.reason);
      return;
    }

    if (!canRetryButton(button)) return;
    const current = buttonRecords.get(button) || { attempts: 0, lastClickAt: 0 };
    current.attempts += 1;
    current.lastClickAt = Date.now();
    buttonRecords.set(button, current);

    const labelEl = button.querySelector('.mdc-button__label') || button;
    const label = normalizeText(labelEl.textContent);
    const modeTag = isTabHidden() ? '后台' : '前台';
    button.click();

    if (current.attempts === 1) {
      state.approvedCount += 1;
      updateBadge();
    }
    log(`已自动点击 "${label}" [${info.title || '无标题'}]（${modeTag}，第 ${current.attempts} 次）`);
  }

  function scheduleClick(banner, button) {
    if (pendingTimers.has(button) || pendingMicrotaskButtons.has(button)) return;
    if (!canRetryButton(button)) return;

    // 后台标签页直接经微任务尝试，避免 setTimeout 被浏览器重度节流
    if (isTabHidden()) {
      pendingMicrotaskButtons.add(button);
      scheduleMicrotask(() => {
        pendingMicrotaskButtons.delete(button);
        attemptClick(banner, button);
      });
      return;
    }

    const timerId = window.setTimeout(() => {
      pendingTimers.delete(button);
      attemptClick(banner, button);
    }, CONFIG.delayMs);

    pendingTimers.set(button, timerId);
  }

  function scan() {
    scanTimer = null;
    if (CONFIG.showFloatingToggle) {
      ensureBadge();
    }
    if (!isEffectivelyEnabled()) return;
    if (CONFIG.onlyWhenTabVisible && isTabHidden()) return;

    const banners = document.querySelectorAll('section.gem-banner-container');
    for (const banner of banners) {
      const button = findAllowButton(banner);
      if (!button) continue;
      if (!isButtonEnabled(button)) {
        debugLog('扫描跳过：按钮不可用');
        continue;
      }
      const visReason = getVisibilityBlockReason(button);
      if (visReason) {
        debugLog(`扫描跳过：可见性检查未通过 (${visReason})`);
        continue;
      }

      const info = getBannerInfo(banner);
      const decision = evaluateBanner(info);
      if (!decision.ok) {
        recordSkip(banner, info, decision.reason);
        continue;
      }

      scheduleClick(banner, button);
    }
  }

  function scheduleScan(immediate = false) {
    if (immediate || isTabHidden()) {
      if (scanTimer !== null) {
        window.clearTimeout(scanTimer);
        scanTimer = null;
      }
      if (scanMicrotaskQueued) return;
      scanMicrotaskQueued = true;
      scheduleMicrotask(() => {
        scanMicrotaskQueued = false;
        scan();
      });
      return;
    }

    if (scanTimer !== null || scanMicrotaskQueued) return;
    scanTimer = window.setTimeout(scan, CONFIG.mutationThrottleMs);
  }

  function stopHeartbeat() {
    if (heartbeatWorker) {
      try {
        heartbeatWorker.terminate();
      } catch {}
      heartbeatWorker = null;
    }
    if (heartbeatWorkerUrl) {
      try {
        URL.revokeObjectURL(heartbeatWorkerUrl);
      } catch {}
      heartbeatWorkerUrl = null;
    }
    if (fallbackIntervalId !== null) {
      window.clearInterval(fallbackIntervalId);
      fallbackIntervalId = null;
    }
  }

  function startIntervalHeartbeat(reason) {
    stopHeartbeat();
    state.heartbeatMode = 'interval';
    fallbackIntervalId = window.setInterval(scan, CONFIG.scanIntervalMs);
    if (reason) {
      debugLog(`心跳已降级为 setInterval: ${reason}`);
    }
    updateBadge();
  }

  function startHeartbeat() {
    if (
      !CONFIG.useWorkerHeartbeat ||
      typeof Worker !== 'function' ||
      typeof Blob !== 'function' ||
      typeof URL === 'undefined' ||
      typeof URL.createObjectURL !== 'function'
    ) {
      startIntervalHeartbeat('环境不支持 Blob Worker');
      return;
    }

    stopHeartbeat();
    try {
      const code = `setInterval(function () { postMessage(0); }, ${Math.max(250, Number(CONFIG.scanIntervalMs) || 1500)});`;
      const blob = new Blob([code], { type: 'text/javascript' });
      heartbeatWorkerUrl = URL.createObjectURL(blob);
      const worker = new Worker(heartbeatWorkerUrl);
      worker.onmessage = () => {
        scan();
      };
      worker.onerror = (err) => {
        startIntervalHeartbeat(err && err.message ? err.message : 'Worker 运行异常');
      };
      heartbeatWorker = worker;
      state.heartbeatMode = 'worker';
      updateBadge();
      debugLog('已启用 Web Worker 后台心跳');
    } catch (err) {
      startIntervalHeartbeat(err && err.message ? err.message : 'CSP 阻止 Worker');
    }
  }

  // 仅使用 DOM API 构建浮标，避免触发 Gemini 的 Trusted Types CSP 限制
  function ensureBadge() {
    if (!document.body) return;
    if (badgeEl && badgeEl.isConnected) return;

    const existing = document.getElementById('gemini-auto-allow-toggle');
    if (existing) {
      badgeEl = existing;
      updateBadge();
      return;
    }

    const btn = document.createElement('button');
    btn.id = 'gemini-auto-allow-toggle';
    btn.type = 'button';
    Object.assign(btn.style, {
      position: 'fixed',
      right: '16px',
      bottom: '76px',
      zIndex: '2147483647',
      padding: '6px 12px',
      borderRadius: '999px',
      border: '1px solid rgba(255, 255, 255, 0.22)',
      color: '#ffffff',
      fontSize: '12px',
      fontWeight: '500',
      lineHeight: '1.2',
      fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
      cursor: 'pointer',
      boxShadow: '0 2px 8px rgba(0, 0, 0, 0.24)',
      opacity: '0.78',
      transition: 'opacity 0.15s ease, background-color 0.15s ease',
      userSelect: 'none',
    });

    btn.addEventListener('mouseenter', () => {
      btn.style.opacity = '1';
    });
    btn.addEventListener('mouseleave', () => {
      btn.style.opacity = '0.78';
    });
    btn.addEventListener('click', (event) => {
      if (event.altKey) {
        toggleTabPaused();
      } else {
        toggleEnabled();
      }
    });

    document.body.appendChild(btn);
    badgeEl = btn;
    updateBadge();
  }

  function updateBadge() {
    if (!badgeEl) return;
    let statusText = '自动允许: 关';
    let bgColor = 'rgba(60, 64, 67, 0.88)';
    if (state.enabled && state.tabPaused) {
      statusText = '自动允许: 本页暂停';
      bgColor = 'rgba(176, 96, 0, 0.92)';
    } else if (state.enabled) {
      statusText = '自动允许: 开';
      bgColor = 'rgba(11, 87, 208, 0.92)';
    }
    const countSuffix = state.approvedCount > 0 ? ` (${state.approvedCount})` : '';
    badgeEl.textContent = `${statusText}${countSuffix}`;
    badgeEl.setAttribute('aria-pressed', String(isEffectivelyEnabled()));
    badgeEl.style.backgroundColor = bgColor;
    badgeEl.title = [
      '点击切换全局自动允许；Alt+点击仅暂停/恢复当前标签页',
      `全局状态：${state.enabled ? '开' : '关'}（跨标签页同步）`,
      `当前标签页：${state.tabPaused ? '已暂停' : '运行中'}`,
      `潜在风险卡片自动允许：${state.allowUnsafe ? '开' : '关'}`,
      `后台心跳：${state.heartbeatMode}`,
      `本页已允许：${state.approvedCount}，已跳过：${state.skippedCount}`,
    ].join('\n');
  }

  function resetSkipCache() {
    skippedBanners = new WeakMap();
    state.skippedCount = 0;
  }

  function applyEnabledState(nextValue, sourceLabel) {
    const normalized = Boolean(nextValue);
    if (state.enabled === normalized) return;
    state.enabled = normalized;
    if (!state.enabled) {
      clearPendingClicks();
    } else {
      buttonRecords = new WeakMap();
      if (!state.tabPaused) {
        scheduleScan(true);
      }
    }
    updateBadge();
    registerMenus();
    log(`全局状态已${sourceLabel}为：${state.enabled ? '开启' : '关闭'}`);
  }

  function applyAllowUnsafeState(nextValue, sourceLabel) {
    const normalized = Boolean(nextValue);
    if (state.allowUnsafe === normalized) return;
    state.allowUnsafe = normalized;
    resetSkipCache();
    updateBadge();
    registerMenus();
    if (isEffectivelyEnabled()) {
      scheduleScan(true);
    }
    log(`潜在风险提示卡片自动允许已${sourceLabel}为：${state.allowUnsafe ? '开启' : '关闭'}`);
  }

  function toggleEnabled() {
    const next = !state.enabled;
    saveSetting(STORAGE_KEYS.enabled, next);
    applyEnabledState(next, '切换');
  }

  function toggleTabPaused() {
    state.tabPaused = !state.tabPaused;
    saveSessionFlag(SESSION_KEYS.tabPaused, state.tabPaused);
    if (state.tabPaused) {
      clearPendingClicks();
    } else if (state.enabled) {
      buttonRecords = new WeakMap();
      scheduleScan(true);
    }
    updateBadge();
    registerMenus();
    log(`当前标签页已${state.tabPaused ? '暂停' : '恢复'}自动允许`);
  }

  function toggleAllowUnsafe() {
    const next = !state.allowUnsafe;
    saveSetting(STORAGE_KEYS.allowUnsafe, next);
    applyAllowUnsafeState(next, '切换');
  }

  function setupCrossTabSync() {
    if (typeof GM_addValueChangeListener === 'function') {
      try {
        GM_addValueChangeListener(STORAGE_KEYS.enabled, (_name, _oldVal, newVal, remote) => {
          if (remote !== false) applyEnabledState(newVal, '同步');
        });
        GM_addValueChangeListener(STORAGE_KEYS.allowUnsafe, (_name, _oldVal, newVal, remote) => {
          if (remote !== false) applyAllowUnsafeState(newVal, '同步');
        });
      } catch {
        // 忽略管理器实现差异，交由 BroadcastChannel / storage 兜底
      }
    }

    if (typeof BroadcastChannel === 'function') {
      try {
        syncChannel = new BroadcastChannel(SYNC_CHANNEL_NAME);
        syncChannel.onmessage = (event) => {
          const data = event && event.data;
          if (!data || typeof data.key !== 'string') return;
          if (data.key === STORAGE_KEYS.enabled) applyEnabledState(data.value, '同步');
          else if (data.key === STORAGE_KEYS.allowUnsafe) applyAllowUnsafeState(data.value, '同步');
        };
      } catch {
        syncChannel = null;
      }
    }

    window.addEventListener('storage', (event) => {
      if (!event || typeof event.key !== 'string' || event.newValue === null) return;
      if (event.key === STORAGE_KEYS.enabled) {
        applyEnabledState(event.newValue === 'true', '同步');
      } else if (event.key === STORAGE_KEYS.allowUnsafe) {
        applyAllowUnsafeState(event.newValue === 'true', '同步');
      }
    });
  }

  function registerMenus() {
    if (typeof GM_registerMenuCommand !== 'function') return;
    if (typeof GM_unregisterMenuCommand === 'function') {
      for (const id of menuCommandIds) {
        try {
          GM_unregisterMenuCommand(id);
        } catch {
          // 忽略部分脚本管理器不支持注销的情况
        }
      }
      menuCommandIds = [];
    } else if (menuCommandIds.length > 0) {
      return;
    }

    menuCommandIds.push(
      GM_registerMenuCommand(
        `全局自动允许：${state.enabled ? '已开启（点击关闭）' : '已关闭（点击开启）'}`,
        toggleEnabled
      )
    );
    menuCommandIds.push(
      GM_registerMenuCommand(
        `当前标签页：${state.tabPaused ? '已暂停（点击恢复本页）' : '运行中（点击暂停本页）'}`,
        toggleTabPaused
      )
    );
    menuCommandIds.push(
      GM_registerMenuCommand(
        `潜在风险卡片：${state.allowUnsafe ? '自动允许（点击改为跳过）' : '跳过（点击改为允许）'}`,
        toggleAllowUnsafe
      )
    );
    menuCommandIds.push(GM_registerMenuCommand('立即扫描当前页面', () => scan()));
  }

  function isIgnoredMutation(mutation) {
    return Boolean(badgeEl && (mutation.target === badgeEl || badgeEl.contains(mutation.target)));
  }

  function init() {
    registerMenus();
    setupCrossTabSync();
    if (CONFIG.showFloatingToggle) {
      ensureBadge();
    }

    const observer = new MutationObserver((mutations) => {
      if (!isEffectivelyEnabled()) return;
      for (const mutation of mutations) {
        if (isIgnoredMutation(mutation)) continue;
        scheduleScan(false);
        return;
      }
    });

    const target = document.documentElement || document.body;
    if (target) {
      observer.observe(target, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['disabled', 'aria-disabled', 'class', 'hidden', 'inert', 'style'],
      });
    }

    startHeartbeat();

    const triggerImmediateWakeScan = () => {
      if (isEffectivelyEnabled()) {
        scheduleScan(true);
      }
    };
    document.addEventListener('visibilitychange', () => {
      if (!isTabHidden()) triggerImmediateWakeScan();
    });
    window.addEventListener('focus', triggerImmediateWakeScan);
    window.addEventListener('pageshow', (event) => {
      if (event && event.persisted) startHeartbeat();
      triggerImmediateWakeScan();
    });
    window.addEventListener('pagehide', stopHeartbeat);
    window.addEventListener('beforeunload', () => {
      stopHeartbeat();
      if (syncChannel) {
        try {
          syncChannel.close();
        } catch {}
      }
    });

    scheduleScan(true);
    log(`已启动（心跳模式：${state.heartbeatMode}）`);
  }

  init();
})();
