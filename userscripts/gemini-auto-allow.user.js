// ==UserScript==
// @name         Gemini Auto-Allow Banner
// @namespace    https://gemini.google.com/
// @version      1.0.0
// @description  自动点击 Gemini 页面确认横幅（gem-banner-container）中的“允許 / 允许 / Allow”按钮，支持开关与规则过滤。
// @match        https://gemini.google.com/*
// @run-at       document-idle
// @noframes
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        GM_unregisterMenuCommand
// ==/UserScript==

(function () {
  'use strict';

  const STORAGE_KEYS = {
    enabled: 'gemini_auto_allow_enabled',
    allowUnsafe: 'gemini_auto_allow_unsafe',
  };

  const CONFIG = {
    // 按钮变为可用后延迟点击的毫秒数，留出事件绑定和短暂缓冲时间
    delayMs: 300,
    // DOM 变更触发扫描的节流间隔（毫秒）
    mutationThrottleMs: 150,
    // 兜底定时扫描间隔（毫秒）
    scanIntervalMs: 1500,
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
    // 是否输出详细调试日志
    debug: false,
  };

  const LOG_PREFIX = '[Gemini Auto-Allow]';
  const ALLOW_TEXT_SET = new Set(CONFIG.allowTexts.map((text) => normalizeText(text).toLowerCase()));
  const ALLOWED_TITLE_SET = new Set(CONFIG.allowedTitles.map((text) => normalizeText(text).toLowerCase()));
  const UNSAFE_MARKERS_LOWER = CONFIG.unsafeMarkers.map((text) => text.toLowerCase());

  const state = {
    enabled: loadSetting(STORAGE_KEYS.enabled, true),
    allowUnsafe: loadSetting(STORAGE_KEYS.allowUnsafe, true),
    approvedCount: 0,
    skippedCount: 0,
  };

  let buttonRecords = new WeakMap();
  let skippedBanners = new WeakMap();
  const pendingTimers = new Map();
  let menuCommandIds = [];
  let scanTimer = null;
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
    try {
      if (typeof GM_setValue === 'function') {
        GM_setValue(key, Boolean(value));
      } else {
        window.localStorage.setItem(key, String(Boolean(value)));
      }
    } catch {
      // 忽略受限环境下的存储异常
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

  function isElementVisible(el) {
    if (!el || !el.isConnected) return false;
    const style = window.getComputedStyle(el);
    if (
      style.display === 'none' ||
      style.visibility === 'hidden' ||
      style.pointerEvents === 'none'
    ) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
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

  function clearPendingTimers() {
    for (const timerId of pendingTimers.values()) {
      window.clearTimeout(timerId);
    }
    pendingTimers.clear();
  }

  function scheduleClick(banner, button) {
    if (pendingTimers.has(button)) return;

    const now = Date.now();
    const record = buttonRecords.get(button) || { attempts: 0, lastClickAt: 0 };
    if (record.attempts >= CONFIG.maxAttemptsPerButton) {
      debugLog('已达到最大点击次数上限，跳过按钮');
      return;
    }
    if (now - record.lastClickAt < CONFIG.retryCooldownMs) {
      return;
    }

    const timerId = window.setTimeout(() => {
      pendingTimers.delete(button);

      if (!state.enabled) return;
      if (CONFIG.onlyWhenTabVisible && document.visibilityState !== 'visible') return;
      if (!isButtonEnabled(button) || !isElementVisible(button)) return;

      const info = getBannerInfo(banner);
      const decision = evaluateBanner(info);
      if (!decision.ok) {
        recordSkip(banner, info, decision.reason);
        return;
      }

      const current = buttonRecords.get(button) || { attempts: 0, lastClickAt: 0 };
      if (current.attempts >= CONFIG.maxAttemptsPerButton) return;

      current.attempts += 1;
      current.lastClickAt = Date.now();
      buttonRecords.set(button, current);

      const labelEl = button.querySelector('.mdc-button__label') || button;
      const label = normalizeText(labelEl.textContent);
      button.click();

      if (current.attempts === 1) {
        state.approvedCount += 1;
        updateBadge();
      }
      log(`已自动点击 "${label}" [${info.title || '无标题'}]（第 ${current.attempts} 次）`);
    }, CONFIG.delayMs);

    pendingTimers.set(button, timerId);
  }

  function scan() {
    scanTimer = null;
    if (CONFIG.showFloatingToggle) {
      ensureBadge();
    }
    if (!state.enabled) return;
    if (CONFIG.onlyWhenTabVisible && document.visibilityState !== 'visible') return;

    const banners = document.querySelectorAll('section.gem-banner-container');
    for (const banner of banners) {
      const button = findAllowButton(banner);
      if (!button) continue;
      if (!isButtonEnabled(button) || !isElementVisible(button)) continue;

      const info = getBannerInfo(banner);
      const decision = evaluateBanner(info);
      if (!decision.ok) {
        recordSkip(banner, info, decision.reason);
        continue;
      }

      scheduleClick(banner, button);
    }
  }

  function scheduleScan() {
    if (scanTimer !== null) return;
    scanTimer = window.setTimeout(scan, CONFIG.mutationThrottleMs);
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
    btn.addEventListener('click', () => {
      toggleEnabled();
    });

    document.body.appendChild(btn);
    badgeEl = btn;
    updateBadge();
  }

  function updateBadge() {
    if (!badgeEl) return;
    const statusText = state.enabled ? '自动允许: 开' : '自动允许: 关';
    const countSuffix = state.approvedCount > 0 ? ` (${state.approvedCount})` : '';
    badgeEl.textContent = `${statusText}${countSuffix}`;
    badgeEl.setAttribute('aria-pressed', String(state.enabled));
    badgeEl.style.backgroundColor = state.enabled
      ? 'rgba(11, 87, 208, 0.92)'
      : 'rgba(60, 64, 67, 0.88)';
    badgeEl.title = [
      '点击切换 Gemini 自动允许状态',
      `潜在风险卡片自动允许：${state.allowUnsafe ? '开' : '关'}`,
      `本次会话已允许：${state.approvedCount}，已跳过：${state.skippedCount}`,
    ].join('\n');
  }

  function resetSkipCache() {
    skippedBanners = new WeakMap();
    state.skippedCount = 0;
  }

  function toggleEnabled() {
    state.enabled = !state.enabled;
    saveSetting(STORAGE_KEYS.enabled, state.enabled);
    if (!state.enabled) {
      clearPendingTimers();
    } else {
      buttonRecords = new WeakMap();
      scheduleScan();
    }
    updateBadge();
    registerMenus();
    log(`状态已切换为：${state.enabled ? '开启' : '关闭'}`);
  }

  function toggleAllowUnsafe() {
    state.allowUnsafe = !state.allowUnsafe;
    saveSetting(STORAGE_KEYS.allowUnsafe, state.allowUnsafe);
    resetSkipCache();
    updateBadge();
    registerMenus();
    if (state.enabled) {
      scheduleScan();
    }
    log(`潜在风险提示卡片自动允许：${state.allowUnsafe ? '开启' : '关闭'}`);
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
        `自动允许：${state.enabled ? '已开启（点击关闭）' : '已关闭（点击开启）'}`,
        toggleEnabled
      )
    );
    menuCommandIds.push(
      GM_registerMenuCommand(
        `潜在风险卡片：${state.allowUnsafe ? '自动允许（点击改为跳过）' : '跳过（点击改为允许）'}`,
        toggleAllowUnsafe
      )
    );
    menuCommandIds.push(GM_registerMenuCommand('立即扫描当前页面', scan));
  }

  function init() {
    registerMenus();
    if (CONFIG.showFloatingToggle) {
      ensureBadge();
    }

    const observer = new MutationObserver((mutations) => {
      if (!state.enabled) return;
      for (const mutation of mutations) {
        if (badgeEl && mutation.target === badgeEl) continue;
        scheduleScan();
        return;
      }
    });

    const target = document.documentElement || document.body;
    if (target) {
      observer.observe(target, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['disabled', 'aria-disabled', 'class'],
      });
    }

    window.setInterval(scan, CONFIG.scanIntervalMs);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        scheduleScan();
      }
    });

    scheduleScan();
    log('已启动');
  }

  init();
})();
