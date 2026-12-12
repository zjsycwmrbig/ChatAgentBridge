// ==UserScript==
// @name         Gemini Auto-Allow & Spaces
// @namespace    https://gemini.google.com/
// @version      2.0.0
// @description  Gemini 工作区侧边抽屉：支持按 Google 账号本地隔离的对话分区与无刷新重定位、多标签页活跃状态联动、后台/失焦渲染保活与确认横幅自动允许。
// @match        https://gemini.google.com/*
// @run-at       document-start
// @noframes
// @grant        unsafeWindow
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addValueChangeListener
// @grant        GM_registerMenuCommand
// @grant        GM_unregisterMenuCommand
// ==/UserScript==

(function () {
  'use strict';

  const VERSION = '2.0.0';
  const LOG_PREFIX = '[Gemini Helper]';
  const SYNC_CHANNEL_NAME = 'gemini-helper-sync-v2';
  const ROOT_ID = 'gemini-helper-drawer-root';
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const TOMBSTONE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
  const PRESENCE_INTERVAL_MS = 8000;
  const PRESENCE_TTL_MS = 22000;
  const BATCH_OPEN_CONFIRM_THRESHOLD = 6;

  // 沿用 1.x 自动允许存储键，平滑升级不丢设置
  const STORAGE_KEYS = {
    enabled: 'gemini_auto_allow_enabled',
    allowUnsafe: 'gemini_auto_allow_unsafe',
    keepAliveRender: 'gemini_auto_allow_keep_alive_render',
    audioKeepAlive: 'gemini_auto_allow_audio_keep_alive',
    debug: 'gemini_auto_allow_debug',
    hoverOpen: 'gemini_helper_hover_open',
    handlePos: 'gemini_helper_handle_pos',
    spaces: 'gemini_ws_spaces_v1',
    visits: 'gemini_ws_visits_v1',
  };

  const SESSION_KEYS = {
    tabPaused: 'gemini_auto_allow_tab_paused',
    pinnedDrawer: 'gemini_helper_drawer_pinned',
    activeTab: 'gemini_helper_active_tab',
    pendingNav: 'gemini_helper_pending_nav',
  };

  const FOLDER_COLORS = [
    '#8ab4f8',
    '#34d399',
    '#fbbf24',
    '#f472b6',
    '#a78bfa',
    '#fb7185',
    '#38bdf8',
    '#94a3b8',
  ];

  const CONFIG = {
    delayMs: 260,
    mutationThrottleMs: 140,
    scanIntervalMs: 1200,
    bgRafIntervalMs: 250,
    sidebarScanIntervalMs: 3000,
    workerHandshakeTimeoutMs: 4000,
    useWorkerHeartbeat: true,
    requireRectInBackground: false,
    maxAttemptsPerButton: 3,
    retryCooldownMs: 2200,
    maxHistoryItems: 5,
    allowTexts: ['允許', '允许', 'allow'],
    denyTexts: ['不允許', '不允许', 'deny', 'decline', 'cancel', '取消', '拒绝', '拒絕'],
    denyJslogs: ['329111'],
    allowedTitles: [],
    blockedPatterns: [
      // /\brm\s+-rf\b/i,
      // /\bgit\s+push\b[^\n]*(\s--force\b|\s-f\b)/i,
      // /\bgit\s+reset\s+--hard\b/i,
      // /\bdrop\s+(table|database)\b/i,
    ],
    unsafeMarkers: [
      'flagged as potentially unsafe',
      'potentially unsafe',
      '可能不安全',
      '潛在風險',
      '潜在风险',
    ],
    onlyWhenTabVisible: false,
    showDrawer: true,
  };

  const ICONS = {
    chevronLeft: 'M15 18l-6-6 6-6',
    chevronRight: 'M9 18l6-6-6-6',
    chevronDown: 'M6 9l6 6 6-6',
    pin: 'M12 17v5M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16h14v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1V4H8v2a1 1 0 0 1 1 1z',
    close: 'M18 6L6 18M6 6l12 12',
    search: 'M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16zm10 2-4.35-4.35',
    plus: 'M12 5v14M5 12h14',
    folder: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
    edit: 'M12 20h9M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4z',
    trash: 'M3 6h18M8 6V4h8v2m-9 0 1 14h8l1-14',
    external: 'M14 3h7v7m0-7L10 14M21 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5',
    refresh: 'M21 12a9 9 0 1 1-2.64-6.36M21 3v6h-6',
    download: 'M12 3v12m0 0 4-4m-4 4-4-4M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2',
    upload: 'M12 15V3m0 0 4 4m-4-4-4 4M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2',
    up: 'M18 15l-6-6-6 6',
    down: 'M6 9l6 6 6-6',
    check: 'M20 6L9 17l-5-5',
    spark: 'M12 3l2.2 6.2L20.5 11l-6.3 1.8L12 19l-2.2-6.2L3.5 11l6.3-1.8z',
  };

  const pageWin = typeof unsafeWindow !== 'undefined' && unsafeWindow ? unsafeWindow : window;
  const pageDoc = pageWin.document || document;

  function getPropDescriptor(obj, prop) {
    let cur = obj;
    while (cur) {
      const desc = Object.getOwnPropertyDescriptor(cur, prop);
      if (desc) return desc;
      cur = Object.getPrototypeOf(cur);
    }
    return null;
  }

  const origVisibilityDesc = getPropDescriptor(pageDoc, 'visibilityState');
  const origHiddenDesc = getPropDescriptor(pageDoc, 'hidden');
  const origWebkitVisibilityDesc = getPropDescriptor(pageDoc, 'webkitVisibilityState');
  const origWebkitHiddenDesc = getPropDescriptor(pageDoc, 'webkitHidden');
  const origHasFocus = typeof pageDoc.hasFocus === 'function' ? pageDoc.hasFocus : null;
  const origRAF =
    typeof pageWin.requestAnimationFrame === 'function'
      ? pageWin.requestAnimationFrame.bind(pageWin)
      : null;
  const origCAF =
    typeof pageWin.cancelAnimationFrame === 'function'
      ? pageWin.cancelAnimationFrame.bind(pageWin)
      : null;

  const scheduleMicrotask =
    typeof queueMicrotask === 'function'
      ? queueMicrotask
      : (cb) => Promise.resolve().then(cb);

  const ALLOW_TEXT_SET = new Set(CONFIG.allowTexts.map((t) => normalizeText(t).toLowerCase()));
  const DENY_TEXT_SET = new Set(CONFIG.denyTexts.map((t) => normalizeText(t).toLowerCase()));
  const ALLOWED_TITLE_SET = new Set(CONFIG.allowedTitles.map((t) => normalizeText(t).toLowerCase()));
  const UNSAFE_MARKERS_LOWER = CONFIG.unsafeMarkers.map((t) => t.toLowerCase());
  const BANNER_SELECTOR = 'gem-banner-container, .gem-banner-container';
  const TAB_ID = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;

  function normalizeText(text) {
    return String(text || '').replace(/\s+/g, ' ').trim();
  }

  function genId(prefix) {
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  }

  // 紧凑纯 JS SHA-256（同步执行，冷启动隔离账号零闪烁）
  function sha256Hex(asciiOrUtf8) {
    const str = unescape(encodeURIComponent(String(asciiOrUtf8)));
    const words = [];
    for (let i = 0; i < str.length; i += 1) {
      words[i >> 2] |= str.charCodeAt(i) << (24 - (i % 4) * 8);
    }
    const bitLen = str.length * 8;
    words[bitLen >> 5] |= 0x80 << (24 - (bitLen % 32));
    words[(((bitLen + 64) >> 9) << 4) + 15] = bitLen;

    const k = [
      0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
      0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
      0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
      0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
      0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
      0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
      0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
      0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    ];
    let h0 = 0x6a09e667;
    let h1 = 0xbb67ae85;
    let h2 = 0x3c6ef372;
    let h3 = 0xa54ff53a;
    let h4 = 0x510e527f;
    let h5 = 0x9b05688c;
    let h6 = 0x1f83d9ab;
    let h7 = 0x5be0cd19;
    const rotr = (v, n) => (v >>> n) | (v << (32 - n));
    const w = new Array(64);

    for (let i = 0; i < words.length; i += 16) {
      for (let t = 0; t < 16; t += 1) w[t] = words[i + t] | 0;
      for (let t = 16; t < 64; t += 1) {
        const s0 = rotr(w[t - 15], 7) ^ rotr(w[t - 15], 18) ^ (w[t - 15] >>> 3);
        const s1 = rotr(w[t - 2], 17) ^ rotr(w[t - 2], 19) ^ (w[t - 2] >>> 10);
        w[t] = (w[t - 16] + s0 + w[t - 7] + s1) | 0;
      }
      let a = h0;
      let b = h1;
      let c = h2;
      let d = h3;
      let e = h4;
      let f = h5;
      let g = h6;
      let h = h7;
      for (let t = 0; t < 64; t += 1) {
        const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
        const ch = (e & f) ^ (~e & g);
        const temp1 = (h + S1 + ch + k[t] + w[t]) | 0;
        const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const temp2 = (S0 + maj) | 0;
        h = g;
        g = f;
        f = e;
        e = (d + temp1) | 0;
        d = c;
        c = b;
        b = a;
        a = (temp1 + temp2) | 0;
      }
      h0 = (h0 + a) | 0;
      h1 = (h1 + b) | 0;
      h2 = (h2 + c) | 0;
      h3 = (h3 + d) | 0;
      h4 = (h4 + e) | 0;
      h5 = (h5 + f) | 0;
      h6 = (h6 + g) | 0;
      h7 = (h7 + h) | 0;
    }
    return [h0, h1, h2, h3, h4, h5, h6, h7]
      .map((x) => (x >>> 0).toString(16).padStart(8, '0'))
      .join('');
  }

  function maskEmail(email) {
    const parts = String(email || '').trim().split('@');
    if (parts.length !== 2) return '';
    const local = parts[0];
    const head = local.length <= 2 ? local[0] || '' : local.slice(0, 2);
    return `${head}***@${parts[1]}`;
  }

  function loadRaw(key, fallback) {
    try {
      if (typeof GM_getValue === 'function') {
        const val = GM_getValue(key, undefined);
        return val === undefined ? fallback : val;
      }
      const raw = window.localStorage.getItem(key);
      if (raw === null) return fallback;
      try {
        return JSON.parse(raw);
      } catch {
        return raw;
      }
    } catch {
      return fallback;
    }
  }

  function loadBool(key, fallback) {
    const val = loadRaw(key, fallback);
    if (typeof val === 'boolean') return val;
    if (val === 'true') return true;
    if (val === 'false') return false;
    return fallback;
  }

  function saveRaw(key, value, broadcast = true) {
    try {
      if (typeof GM_setValue === 'function') {
        GM_setValue(key, value);
      } else {
        window.localStorage.setItem(key, typeof value === 'string' ? value : JSON.stringify(value));
      }
    } catch {}
    if (broadcast && syncChannel) {
      try {
        syncChannel.postMessage({ type: 'storage', key, value });
      } catch {}
    }
  }

  function loadSession(key, fallback) {
    try {
      const raw = window.sessionStorage.getItem(key);
      return raw === null ? fallback : raw;
    } catch {
      return fallback;
    }
  }

  function saveSession(key, value) {
    try {
      if (value === null || value === undefined) window.sessionStorage.removeItem(key);
      else window.sessionStorage.setItem(key, String(value));
    } catch {}
  }

  function loadHandlePos() {
    const raw = loadRaw(STORAGE_KEYS.handlePos, null);
    try {
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (
        parsed &&
        (parsed.side === 'left' || parsed.side === 'right') &&
        typeof parsed.topRatio === 'number' &&
        Number.isFinite(parsed.topRatio)
      ) {
        return { side: parsed.side, topRatio: Math.min(0.88, Math.max(0.12, parsed.topRatio)) };
      }
    } catch {}
    return { side: 'right', topRatio: 0.48 };
  }

  function getRealVisibilityState() {
    try {
      if (origVisibilityDesc && typeof origVisibilityDesc.get === 'function') {
        return origVisibilityDesc.get.call(pageDoc);
      }
      if (origHiddenDesc && typeof origHiddenDesc.get === 'function') {
        return origHiddenDesc.get.call(pageDoc) ? 'hidden' : 'visible';
      }
    } catch {}
    return 'visible';
  }

  function isRealTabHidden() {
    return getRealVisibilityState() !== 'visible';
  }

  // ===== 1. 路由、账号识别与对话规范键 =====

  function getAuthUserPrefix(pathname) {
    const p = typeof pathname === 'string' ? pathname : window.location.pathname || '';
    const m = p.match(/^(\/u\/\d+)(?=\/|$)/);
    return m ? m[1] : '';
  }

  function getSlotAccountKey(pathname) {
    const prefix = getAuthUserPrefix(pathname);
    return prefix ? `slot:u${prefix.slice(3)}` : 'slot:u0';
  }

  function parseConversationUrl(input) {
    if (!input) return null;
    let pathname = '';
    try {
      const url = new URL(String(input), 'https://gemini.google.com');
      if (url.hostname && url.hostname !== 'gemini.google.com') return null;
      pathname = url.pathname;
    } catch {
      pathname = String(input).split(/[?#]/)[0];
    }
    const stripped = pathname.replace(/^\/u\/\d+(?=\/|$)/, '');
    const appMatch = stripped.match(/^\/app\/([A-Za-z0-9_-]{4,})(?:\/|$)/);
    if (appMatch) {
      return {
        key: `app:${appMatch[1]}`,
        type: 'app',
        convId: appMatch[1],
        gemId: '',
        canonicalPath: `/app/${appMatch[1]}`,
      };
    }
    const gemMatch = stripped.match(/^\/gem\/([A-Za-z0-9_-]{2,})\/([A-Za-z0-9_-]{4,})(?:\/|$)/);
    if (gemMatch) {
      return {
        key: `gem:${gemMatch[1]}:${gemMatch[2]}`,
        type: 'gem',
        convId: gemMatch[2],
        gemId: gemMatch[1],
        canonicalPath: `/gem/${gemMatch[1]}/${gemMatch[2]}`,
      };
    }
    return null;
  }

  function buildConversationHref(conv) {
    const prefix = getAuthUserPrefix();
    const path =
      conv.type === 'gem' && conv.gemId
        ? `/gem/${conv.gemId}/${conv.convId}`
        : `/app/${conv.convId}`;
    return `${prefix}${path}`;
  }

  function detectAccountEmail() {
    const emailRe = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
    const selectors = [
      'a[aria-label*="@"]',
      'button[aria-label*="@"]',
      '[data-email*="@"]',
      'img[alt*="@"]',
    ];
    for (const sel of selectors) {
      const nodes = document.querySelectorAll(sel);
      for (const node of nodes) {
        if (ui && ui.host && ui.host.contains(node)) continue;
        const text =
          node.getAttribute('data-email') ||
          node.getAttribute('aria-label') ||
          node.getAttribute('alt') ||
          '';
        const match = text.match(emailRe);
        if (match) return match[0].toLowerCase();
      }
    }
    return '';
  }

  function getCurrentPageTitle(convKey) {
    if (convKey) {
      const link = findSidebarLink(convKey);
      if (link) {
        const text = normalizeText(link.getAttribute('title') || link.textContent);
        if (text && text.length >= 2) return text;
      }
    }
    const docTitle = normalizeText(document.title)
      .replace(/^(Google\s+)?Gemini\s*[-–—|·]\s*/i, '')
      .replace(/\s*[-–—|·]\s*(Google\s+)?Gemini$/i, '')
      .trim();
    if (docTitle && !/^(Google\s+)?Gemini$/i.test(docTitle)) return docTitle;
    return '未命名对话';
  }

  // ===== 2. 分键本地存储与字段级 LWW 并发合并 =====

  function emptyStore() {
    return { schemaVersion: 1, accounts: {} };
  }

  function emptyAccount(label) {
    return { label: label || '', folders: [], conversations: {}, tombstones: {} };
  }

  function normalizeStore(raw) {
    let parsed = raw;
    if (typeof parsed === 'string') {
      try {
        parsed = JSON.parse(parsed);
      } catch {
        return emptyStore();
      }
    }
    if (!parsed || typeof parsed !== 'object' || typeof parsed.accounts !== 'object') {
      return emptyStore();
    }
    return { schemaVersion: 1, accounts: parsed.accounts };
  }

  function pruneTombstones(tombstones, now) {
    const out = {};
    for (const [k, ts] of Object.entries(tombstones || {})) {
      if (typeof ts === 'number' && now - ts < TOMBSTONE_TTL_MS) out[k] = ts;
    }
    return out;
  }

  function mergeAccountData(baseAcc, incomingAcc, now = Date.now()) {
    const a = baseAcc || emptyAccount('');
    const b = incomingAcc || emptyAccount('');
    const tombstones = pruneTombstones({ ...(a.tombstones || {}) }, now);
    for (const [k, ts] of Object.entries(b.tombstones || {})) {
      if (typeof ts === 'number' && now - ts < TOMBSTONE_TTL_MS) {
        tombstones[k] = Math.max(tombstones[k] || 0, ts);
      }
    }

    const folderMap = new Map();
    for (const f of [...(a.folders || []), ...(b.folders || [])]) {
      if (!f || !f.id) continue;
      const delTs = tombstones[`folder:${f.id}`] || 0;
      const upd = Number(f.updatedAt) || 0;
      if (delTs > upd) continue;
      const prev = folderMap.get(f.id);
      if (!prev || upd >= (Number(prev.updatedAt) || 0)) {
        folderMap.set(f.id, {
          id: String(f.id),
          name: normalizeText(f.name) || '未命名分区',
          color: typeof f.color === 'string' ? f.color : FOLDER_COLORS[0],
          order: Number.isFinite(f.order) ? f.order : 0,
          collapsed: Boolean(f.collapsed),
          updatedAt: upd,
        });
      }
    }
    const folders = Array.from(folderMap.values()).sort(
      (x, y) => x.order - y.order || x.id.localeCompare(y.id)
    );
    const validFolderIds = new Set(folders.map((f) => f.id));

    const conversations = {};
    const keys = new Set([
      ...Object.keys(a.conversations || {}),
      ...Object.keys(b.conversations || {}),
    ]);
    for (const key of keys) {
      const ca = a.conversations && a.conversations[key];
      const cb = b.conversations && b.conversations[key];
      const delTs = tombstones[`conv:${key}`] || 0;
      const ua = ca ? Number(ca.updatedAt) || 0 : -1;
      const ub = cb ? Number(cb.updatedAt) || 0 : -1;
      const winner = ub >= ua ? cb : ca;
      const winTs = Math.max(ua, ub);
      if (!winner || delTs > winTs || !winner.convId) continue;
      const folderId = winner.folderId && validFolderIds.has(winner.folderId) ? winner.folderId : '';
      conversations[key] = {
        key,
        type: winner.type === 'gem' ? 'gem' : 'app',
        convId: String(winner.convId),
        gemId: winner.gemId ? String(winner.gemId) : '',
        title: normalizeText(winner.title) || '未命名对话',
        alias: normalizeText(winner.alias || ''),
        folderId,
        pinned: Boolean(winner.pinned),
        missing: Boolean(winner.missing),
        updatedAt: winTs,
      };
    }

    return {
      label: b.label || a.label || '',
      folders,
      conversations,
      tombstones,
    };
  }

  function hasAccountEntries(acc) {
    return Boolean(
      acc &&
        ((acc.folders && acc.folders.length > 0) ||
          (acc.conversations && Object.keys(acc.conversations).length > 0))
    );
  }

  function readSpacesStore() {
    return normalizeStore(loadRaw(STORAGE_KEYS.spaces, emptyStore()));
  }

  function readVisitsStore() {
    const raw = loadRaw(STORAGE_KEYS.visits, {});
    return raw && typeof raw === 'object' ? raw : {};
  }

  function mutateCurrentAccount(mutator, { broadcast = true, render = true } = {}) {
    const latest = readSpacesStore();
    const acctKey = state.accountKey;
    const base = latest.accounts[acctKey]
      ? mergeAccountData(latest.accounts[acctKey], null)
      : emptyAccount(state.accountLabel);
    base.label = state.accountLabel || base.label;
    const changed = mutator(base, Date.now());
    if (changed === false) return false;
    latest.accounts[acctKey] = base;
    saveRaw(STORAGE_KEYS.spaces, latest, broadcast);
    state.accountData = base;
    if (render) renderUI();
    return true;
  }

  function recordVisit(convKey) {
    if (!convKey || !state.accountKey) return;
    const visits = readVisitsStore();
    const bucket = visits[state.accountKey] && typeof visits[state.accountKey] === 'object'
      ? { ...visits[state.accountKey] }
      : {};
    const now = Date.now();
    bucket[convKey] = now;
    visits[state.accountKey] = bucket;
    saveRaw(STORAGE_KEYS.visits, visits, false);
    state.visits = bucket;
  }

  function refreshAccountContext() {
    const slotKey = getSlotAccountKey();
    const email = domInitialized ? detectAccountEmail() : '';
    const nextKey = email ? `acct_${sha256Hex(email).slice(0, 16)}` : slotKey;
    const nextLabel = email ? maskEmail(email) : `槽位 ${slotKey.slice(5).toUpperCase()}`;

    const store = readSpacesStore();
    let changed = nextKey !== state.accountKey || nextLabel !== state.accountLabel;

    // 识别到真实邮箱后，若对应槽位有旧缓存则自动认领合并（避免 /u/N 漂移）
    if (email && store.accounts[slotKey] && hasAccountEntries(store.accounts[slotKey])) {
      const merged = mergeAccountData(store.accounts[slotKey], store.accounts[nextKey]);
      merged.label = nextLabel;
      store.accounts[nextKey] = merged;
      delete store.accounts[slotKey];
      saveRaw(STORAGE_KEYS.spaces, store, true);
      state.accountData = merged;
      state.accountKey = nextKey;
      state.accountLabel = nextLabel;
      changed = true;
      showToast('已将旧槽位分区自动关联到当前账号');
    } else {
      state.accountKey = nextKey;
      state.accountLabel = nextLabel;
      state.accountData = store.accounts[nextKey]
        ? mergeAccountData(store.accounts[nextKey], null)
        : emptyAccount(nextLabel);
    }

    const visits = readVisitsStore();
    state.visits = visits[state.accountKey] || {};
    if (changed && domInitialized) {
      broadcastPresence(true);
      renderUI();
    }
  }

  // ===== 3. 全局状态 =====

  const state = {
    enabled: loadBool(STORAGE_KEYS.enabled, true),
    allowUnsafe: loadBool(STORAGE_KEYS.allowUnsafe, true),
    keepAliveRender: loadBool(STORAGE_KEYS.keepAliveRender, true),
    audioKeepAlive: loadBool(STORAGE_KEYS.audioKeepAlive, false),
    debug: loadBool(STORAGE_KEYS.debug, false),
    hoverOpen: loadBool(STORAGE_KEYS.hoverOpen, false),
    handlePos: loadHandlePos(),
    tabPaused: loadSession(SESSION_KEYS.tabPaused, 'false') === 'true',
    drawerPinned: loadSession(SESSION_KEYS.pinnedDrawer, 'false') === 'true',
    activeTab: loadSession(SESSION_KEYS.activeTab, 'spaces') === 'auto' ? 'auto' : 'spaces',
    drawerOpen: false,
    darkTheme: true,
    visibilityPatched: false,
    rafPatched: false,
    lockHeld: false,
    heartbeatMode: 'interval',
    audioState: 'off',
    approvedCount: 0,
    skippedCount: 0,
    bgRafFlushes: 0,
    history: [],
    // 分区状态
    accountKey: getSlotAccountKey(),
    accountLabel: `槽位 ${getSlotAccountKey().slice(5).toUpperCase()}`,
    accountData: emptyAccount(''),
    visits: {},
    currentConv: parseConversationUrl(window.location.href),
    searchQuery: '',
    uncatCollapsed: false,
    folderForm: null, // { mode: 'create'|'edit', id?, name, color, assignCurrent? }
    aliasEditKey: null,
    movePickerKey: null,
    confirmAction: null, // { id, label, expiresAt }
    pendingImport: null, // normalized account data waiting merge/replace choice
    dragConvKey: null,
    peerTabs: new Map(), // tabId -> { acctKey, convKey, autoActive, ts }
    toast: null,
    edgeFlash: null,
  };

  function isEffectivelyEnabled() {
    return state.enabled && !state.tabPaused;
  }

  function shouldSpoofVisibility() {
    return isEffectivelyEnabled() && state.keepAliveRender && !CONFIG.onlyWhenTabVisible;
  }

  let buttonRecords = new WeakMap();
  let skippedBanners = new WeakMap();
  const pendingTimers = new Map();
  let pendingMicrotaskButtons = new WeakSet();
  let menuCommandIds = [];
  let scanTimer = null;
  let scanMicrotaskQueued = false;
  let lastScanTickAt = 0;
  let lastSidebarTickAt = 0;
  let lastPresenceAt = 0;
  let lastHref = window.location.href;
  let nextRafId = 1;
  const nativeRafMap = new Map();
  const bgRafQueue = new Map();
  let heartbeatWorker = null;
  let heartbeatWorkerUrl = null;
  let workerHandshakeTimer = null;
  let fallbackTickTimer = null;
  let lockReleaseFn = null;
  let audioCtx = null;
  let audioUnlockBound = false;
  let syncChannel = null;
  let toastTimer = null;
  let edgeFlashTimer = null;
  let hoverOpenTimer = null;
  let hoverCloseTimer = null;
  let domInitialized = false;
  let themeObserver = null;
  let ui = null;
  let lastStructureSig = '';

  function log(...args) {
    console.info(LOG_PREFIX, ...args);
  }

  function debugLog(...args) {
    if (state.debug) console.debug(LOG_PREFIX, ...args);
  }

  function formatTime(ts) {
    const d = new Date(ts);
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function showToast(text) {
    state.toast = text;
    if (toastTimer !== null) window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => {
      state.toast = null;
      toastTimer = null;
      renderDynamicUI();
    }, 2200);
    renderDynamicUI();
  }

  function triggerEdgeFlash(text) {
    state.edgeFlash = text;
    if (ui && ui.handle) {
      ui.handle.classList.remove('pulse');
      void ui.handle.offsetWidth;
      ui.handle.classList.add('pulse');
    }
    if (edgeFlashTimer !== null) window.clearTimeout(edgeFlashTimer);
    edgeFlashTimer = window.setTimeout(() => {
      state.edgeFlash = null;
      edgeFlashTimer = null;
      renderDynamicUI();
    }, 2000);
    renderDynamicUI();
  }

  function pushHistory(kind, title, detail, inBackground) {
    state.history.unshift({
      kind,
      title: title || '确认横幅',
      detail,
      bg: Boolean(inBackground),
      at: Date.now(),
    });
    if (state.history.length > CONFIG.maxHistoryItems) {
      state.history.length = CONFIG.maxHistoryItems;
    }
    lastStructureSig = '';
    renderUI();
  }

  // ===== 4. 后台/失焦渲染保活垫片（document-start） =====

  function migrateNativeRafToBackground() {
    if (nativeRafMap.size === 0) return;
    const entries = Array.from(nativeRafMap.entries());
    nativeRafMap.clear();
    for (const [id, entry] of entries) {
      if (origCAF) {
        try {
          origCAF(entry.nativeId);
        } catch {}
      }
      bgRafQueue.set(id, entry.callback);
    }
  }

  function flushBackgroundRafQueue() {
    if (bgRafQueue.size === 0) return;
    const entries = Array.from(bgRafQueue.entries());
    bgRafQueue.clear();
    const now =
      pageWin.performance && typeof pageWin.performance.now === 'function'
        ? pageWin.performance.now()
        : Date.now();
    state.bgRafFlushes += 1;
    for (const [, cb] of entries) {
      try {
        cb(now);
      } catch (err) {
        window.setTimeout(() => {
          throw err;
        }, 0);
      }
    }
    if (state.drawerOpen && state.activeTab === 'auto') renderDynamicUI();
  }

  function handoffRafQueueToNative() {
    if (!origRAF || bgRafQueue.size === 0) return;
    const entries = Array.from(bgRafQueue.entries());
    bgRafQueue.clear();
    for (const [id, cb] of entries) {
      const nativeId = origRAF((ts) => {
        nativeRafMap.delete(id);
        cb(ts);
      });
      nativeRafMap.set(id, { nativeId, callback: cb });
    }
  }

  function installVisibilityAndRafShims() {
    const defineGetter = (proto, prop, getter) => {
      try {
        const desc = getPropDescriptor(proto, prop);
        if (desc && desc.configurable === false) return false;
        Object.defineProperty(proto, prop, { configurable: true, enumerable: true, get: getter });
        return true;
      } catch {
        return false;
      }
    };

    const docProto = Object.getPrototypeOf(pageDoc) || pageDoc;
    const okVis = defineGetter(docProto, 'visibilityState', function () {
      if (shouldSpoofVisibility()) return 'visible';
      return origVisibilityDesc && origVisibilityDesc.get
        ? origVisibilityDesc.get.call(this)
        : 'visible';
    });
    const okHidden = defineGetter(docProto, 'hidden', function () {
      if (shouldSpoofVisibility()) return false;
      return origHiddenDesc && origHiddenDesc.get ? origHiddenDesc.get.call(this) : false;
    });
    if (origWebkitVisibilityDesc) {
      defineGetter(docProto, 'webkitVisibilityState', function () {
        if (shouldSpoofVisibility()) return 'visible';
        return origWebkitVisibilityDesc.get ? origWebkitVisibilityDesc.get.call(this) : 'visible';
      });
    }
    if (origWebkitHiddenDesc) {
      defineGetter(docProto, 'webkitHidden', function () {
        if (shouldSpoofVisibility()) return false;
        return origWebkitHiddenDesc.get ? origWebkitHiddenDesc.get.call(this) : false;
      });
    }
    if (origHasFocus) {
      try {
        pageDoc.hasFocus = function () {
          if (shouldSpoofVisibility()) return true;
          return origHasFocus.call(this);
        };
      } catch {}
    }
    state.visibilityPatched = Boolean(okVis || okHidden);

    const interceptEvent = (event) => {
      const hiddenNow = isRealTabHidden();
      if (event.type === 'visibilitychange' || event.type === 'webkitvisibilitychange') {
        if (hiddenNow && shouldSpoofVisibility()) {
          event.stopImmediatePropagation();
          migrateNativeRafToBackground();
          flushBackgroundRafQueue();
          if (domInitialized) scheduleScan(true);
          return;
        }
        if (!hiddenNow) {
          handoffRafQueueToNative();
          if (domInitialized && isEffectivelyEnabled()) scheduleScan(true);
        }
        return;
      }
      if (event.type === 'blur' && shouldSpoofVisibility()) {
        if (event.target === pageWin || event.target === pageDoc) {
          event.stopImmediatePropagation();
          if (domInitialized) scheduleScan(true);
        }
      }
    };

    try {
      pageDoc.addEventListener('visibilitychange', interceptEvent, true);
      pageDoc.addEventListener('webkitvisibilitychange', interceptEvent, true);
      pageWin.addEventListener('blur', interceptEvent, true);
    } catch {}

    if (origRAF && origCAF) {
      try {
        pageWin.requestAnimationFrame = function (callback) {
          if (typeof callback !== 'function') return origRAF(callback);
          const id = nextRafId++;
          if (isRealTabHidden() && shouldSpoofVisibility()) {
            bgRafQueue.set(id, callback);
            return id;
          }
          const nativeId = origRAF((ts) => {
            nativeRafMap.delete(id);
            callback(ts);
          });
          nativeRafMap.set(id, { nativeId, callback });
          return id;
        };
        pageWin.cancelAnimationFrame = function (id) {
          if (bgRafQueue.delete(id)) return;
          const entry = nativeRafMap.get(id);
          if (entry !== undefined) {
            nativeRafMap.delete(id);
            origCAF(entry.nativeId);
            return;
          }
          origCAF(id);
        };
        state.rafPatched = true;
      } catch {
        state.rafPatched = false;
      }
    }
  }

  installVisibilityAndRafShims();

  // ===== 5. 心跳、Web Lock 与可选静音保活 =====

  function acquireKeepAliveLock() {
    if (lockReleaseFn) return;
    const locks = pageWin.navigator && pageWin.navigator.locks;
    if (!locks || typeof locks.request !== 'function') return;
    try {
      locks
        .request(`gemini_helper_keepalive_${TAB_ID}`, () => {
          state.lockHeld = true;
          renderDynamicUI();
          return new Promise((resolve) => {
            lockReleaseFn = () => {
              lockReleaseFn = null;
              state.lockHeld = false;
              resolve();
            };
          });
        })
        .catch(() => {
          lockReleaseFn = null;
          state.lockHeld = false;
        });
    } catch {}
  }

  function releaseKeepAliveLock() {
    if (lockReleaseFn) {
      try {
        lockReleaseFn();
      } catch {}
    }
  }

  function syncKeepAliveLock() {
    if (isEffectivelyEnabled() && state.keepAliveRender) acquireKeepAliveLock();
    else {
      releaseKeepAliveLock();
      renderDynamicUI();
    }
  }

  function onEngineTick() {
    if (isRealTabHidden() && shouldSpoofVisibility()) {
      flushBackgroundRafQueue();
    }
    if (window.location.href !== lastHref) {
      handleRouteChange();
    }
    const now = Date.now();
    if (now - lastScanTickAt >= CONFIG.scanIntervalMs) {
      lastScanTickAt = now;
      scanBanners();
    }
    if (now - lastSidebarTickAt >= CONFIG.sidebarScanIntervalMs) {
      lastSidebarTickAt = now;
      if (state.accountKey.startsWith('slot:')) refreshAccountContext();
      if (!isRealTabHidden() || state.drawerOpen) syncSidebarConversations();
      checkPendingNavMissing();
    }
    if (now - lastPresenceAt >= PRESENCE_INTERVAL_MS) {
      broadcastPresence(false);
      prunePeerTabs();
    }
  }

  function stopHeartbeat() {
    if (workerHandshakeTimer !== null) {
      window.clearTimeout(workerHandshakeTimer);
      workerHandshakeTimer = null;
    }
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
    if (fallbackTickTimer !== null) {
      window.clearInterval(fallbackTickTimer);
      fallbackTickTimer = null;
    }
  }

  function startIntervalHeartbeat(reason) {
    stopHeartbeat();
    state.heartbeatMode = 'interval';
    fallbackTickTimer = window.setInterval(onEngineTick, Math.max(150, CONFIG.bgRafIntervalMs));
    if (reason) debugLog(`心跳降级为 setInterval: ${reason}`);
    renderDynamicUI();
  }

  function startHeartbeat() {
    const tickMs = Math.max(150, CONFIG.bgRafIntervalMs);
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
      const code = `postMessage(1); setInterval(function(){ postMessage(0); }, ${tickMs});`;
      heartbeatWorkerUrl = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
      const worker = new Worker(heartbeatWorkerUrl);
      let alive = false;
      worker.onmessage = () => {
        if (!alive) {
          alive = true;
          if (workerHandshakeTimer !== null) {
            window.clearTimeout(workerHandshakeTimer);
            workerHandshakeTimer = null;
          }
          state.heartbeatMode = 'worker';
          renderDynamicUI();
        }
        onEngineTick();
      };
      worker.onerror = (err) => {
        startIntervalHeartbeat(err && err.message ? err.message : 'Worker 异常');
      };
      heartbeatWorker = worker;
      state.heartbeatMode = 'worker';
      workerHandshakeTimer = window.setTimeout(() => {
        if (!alive) startIntervalHeartbeat('Worker 握手超时');
      }, CONFIG.workerHandshakeTimeoutMs);
    } catch (err) {
      startIntervalHeartbeat(err && err.message ? err.message : 'CSP 阻止 Worker');
    }
  }

  function stopAudioKeepAlive() {
    if (audioCtx) {
      try {
        audioCtx.close();
      } catch {}
      audioCtx = null;
    }
    state.audioState = 'off';
    renderDynamicUI();
  }

  function ensureAudioKeepAlive(fromGesture = false) {
    if (!state.audioKeepAlive || !isEffectivelyEnabled()) {
      stopAudioKeepAlive();
      return;
    }
    const AudioCtor = pageWin.AudioContext || pageWin.webkitAudioContext;
    if (typeof AudioCtor !== 'function') {
      state.audioState = 'unsupported';
      renderDynamicUI();
      return;
    }
    try {
      if (!audioCtx || audioCtx.state === 'closed') {
        audioCtx = new AudioCtor();
        const buf = audioCtx.createBuffer(1, 1, 22050);
        const src = audioCtx.createBufferSource();
        src.buffer = buf;
        src.loop = true;
        const gain = audioCtx.createGain();
        gain.gain.value = 0;
        src.connect(gain);
        gain.connect(audioCtx.destination);
        src.start();
      }
      if (audioCtx.state === 'running') {
        state.audioState = 'active';
        renderDynamicUI();
        return;
      }
      state.audioState = 'armed';
      renderDynamicUI();
      const p = audioCtx.resume();
      if (p && typeof p.then === 'function') {
        p.then(() => {
          if (audioCtx && audioCtx.state === 'running' && state.audioKeepAlive) {
            state.audioState = 'active';
            renderDynamicUI();
          }
        }).catch(() => {
          if (!fromGesture) bindAudioUnlockGesture();
        });
      }
    } catch {
      state.audioState = 'armed';
      if (!fromGesture) bindAudioUnlockGesture();
      renderDynamicUI();
    }
  }

  function bindAudioUnlockGesture() {
    if (audioUnlockBound) return;
    audioUnlockBound = true;
    const unlock = () => {
      if (state.audioKeepAlive && isEffectivelyEnabled() && state.audioState !== 'active') {
        ensureAudioKeepAlive(true);
      }
    };
    window.addEventListener('pointerdown', unlock, true);
    window.addEventListener('keydown', unlock, true);
  }

  // ===== 6. 横幅扫描与阶梯式点击 =====

  function collectBanners() {
    const raw = Array.from(document.querySelectorAll(BANNER_SELECTOR));
    if (raw.length === 0) {
      const queue = [document.body || document.documentElement];
      const visited = new Set();
      while (queue.length > 0 && visited.size < 400) {
        const root = queue.shift();
        if (!root || visited.has(root)) continue;
        visited.add(root);
        const els = root.querySelectorAll ? root.querySelectorAll('*') : [];
        for (const node of els) {
          if (node.id === ROOT_ID) continue;
          if (node.shadowRoot && node.tagName && node.tagName.includes('-')) {
            for (const h of node.shadowRoot.querySelectorAll(BANNER_SELECTOR)) raw.push(h);
            queue.push(node.shadowRoot);
          }
        }
      }
    }
    if (raw.length <= 1) return raw;
    const set = new Set(raw);
    return raw.filter((node) => {
      let p = node.parentElement;
      while (p) {
        if (set.has(p)) return false;
        p = p.parentElement;
      }
      return true;
    });
  }

  function isDeniedButton(button) {
    if (typeof button.closest === 'function' && button.closest('gem-button.secondary-button')) {
      return true;
    }
    const jslog = button.getAttribute('jslog') || '';
    if (CONFIG.denyJslogs.some((id) => jslog === id || jslog.startsWith(`${id};`))) return true;
    const labelEl = button.querySelector('.mdc-button__label') || button;
    return DENY_TEXT_SET.has(normalizeText(labelEl.textContent).toLowerCase());
  }

  function isButtonEnabled(button) {
    if (!button || !button.isConnected || button.disabled) return false;
    if (button.getAttribute('aria-disabled') === 'true') return false;
    if (button.classList && button.classList.contains('mat-mdc-button-disabled')) return false;
    const host = typeof button.closest === 'function' ? button.closest('gem-button') : null;
    if (host) {
      const hd = host.getAttribute('disabled');
      if (hd !== null && hd !== 'false') return false;
      if (host.getAttribute('aria-disabled') === 'true') return false;
      if (host.classList && host.classList.contains('gem-button-disabled')) return false;
    }
    return true;
  }

  function getVisibilityBlockReason(node) {
    if (!node || !node.isConnected) return 'disconnected';
    if (typeof node.closest === 'function' && node.closest('[hidden], [inert]')) return 'hidden-attr';
    const selfStyle = window.getComputedStyle(node);
    if (selfStyle && selfStyle.pointerEvents === 'none') return 'pointer-events-none';
    let cur = node;
    while (cur && cur.nodeType === 1) {
      const style = cur === node ? selfStyle : window.getComputedStyle(cur);
      if (
        style &&
        (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse')
      ) {
        return 'hidden-style';
      }
      cur = cur.parentElement;
    }
    if (!isRealTabHidden() || CONFIG.requireRectInBackground) {
      const rect = node.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return 'rect-zero';
    }
    return null;
  }

  function findAllowButton(banner) {
    const pick = (list) => {
      for (const button of list) {
        if (isDeniedButton(button)) continue;
        const labelEl = button.querySelector('.mdc-button__label') || button;
        if (ALLOW_TEXT_SET.has(normalizeText(labelEl.textContent).toLowerCase())) return button;
      }
      return null;
    };
    return (
      pick(banner.querySelectorAll('gem-button.primary-button button, .button-row .button-group button')) ||
      pick(banner.querySelectorAll('button, [role="button"]'))
    );
  }

  function getBannerInfo(banner) {
    const titleEl = banner.querySelector(
      '[data-test-id="gem-banner-title-slot"], .banner-title, .header-text'
    );
    const contentEls = banner.querySelectorAll('.body-row, .detail-body');
    const title = normalizeText(titleEl ? titleEl.textContent : '');
    let body = '';
    if (contentEls.length > 0) {
      body = Array.from(contentEls, (n) => normalizeText(n.textContent)).filter(Boolean).join('\n');
    } else {
      const descEl = banner.querySelector('[data-test-id="gem-banner-description-slot"]');
      body = normalizeText(descEl ? descEl.textContent : '');
    }
    return { title, body, fullText: title && body ? `${title}\n${body}` : title || body };
  }

  function evaluateBanner(info) {
    if (ALLOWED_TITLE_SET.size > 0 && !ALLOWED_TITLE_SET.has(info.title.toLowerCase())) {
      return { ok: false, reason: '标题不在白名单' };
    }
    if (!state.allowUnsafe) {
      const lower = info.fullText.toLowerCase();
      const hit = UNSAFE_MARKERS_LOWER.find((m) => lower.includes(m));
      if (hit) return { ok: false, reason: `潜在风险 (${hit})` };
    }
    for (const pattern of CONFIG.blockedPatterns) {
      if (!(pattern instanceof RegExp)) continue;
      pattern.lastIndex = 0;
      if (pattern.test(info.fullText)) return { ok: false, reason: '匹配拦截规则' };
    }
    return { ok: true, reason: '' };
  }

  function clearPendingClicks() {
    for (const id of pendingTimers.values()) window.clearTimeout(id);
    pendingTimers.clear();
    pendingMicrotaskButtons = new WeakSet();
  }

  function canRetryButton(button) {
    const rec = buttonRecords.get(button) || { attempts: 0, lastClickAt: 0 };
    if (rec.attempts >= CONFIG.maxAttemptsPerButton) return false;
    return Date.now() - rec.lastClickAt >= CONFIG.retryCooldownMs;
  }

  function dispatchClick(button, attempt) {
    if (attempt >= 3 && typeof button.focus === 'function') {
      try {
        button.focus({ preventScroll: true });
      } catch {}
    }
    if (attempt >= 2 && typeof button.dispatchEvent === 'function') {
      const init = { bubbles: true, cancelable: true, composed: true, button: 0, buttons: 1 };
      for (const [ctor, type, buttons] of [
        ['PointerEvent', 'pointerdown', 1],
        ['MouseEvent', 'mousedown', 1],
        ['PointerEvent', 'pointerup', 0],
        ['MouseEvent', 'mouseup', 0],
      ]) {
        if (typeof pageWin[ctor] === 'function') {
          try {
            button.dispatchEvent(new pageWin[ctor](type, { ...init, buttons }));
          } catch {}
        }
      }
    }
    button.click();
  }

  function attemptClick(banner, button) {
    if (!isEffectivelyEnabled()) return;
    if (CONFIG.onlyWhenTabVisible && isRealTabHidden()) return;
    if (!isButtonEnabled(button)) return;
    const visReason = getVisibilityBlockReason(button);
    if (visReason) {
      debugLog(`跳过点击 (${visReason})`);
      return;
    }
    const info = getBannerInfo(banner);
    const decision = evaluateBanner(info);
    if (!decision.ok) {
      if (skippedBanners.get(banner) !== decision.reason) {
        if (!skippedBanners.has(banner)) state.skippedCount += 1;
        skippedBanners.set(banner, decision.reason);
        pushHistory('skip', info.title, decision.reason, isRealTabHidden());
      }
      return;
    }
    if (!canRetryButton(button)) return;
    const current = buttonRecords.get(button) || { attempts: 0, lastClickAt: 0 };
    current.attempts += 1;
    current.lastClickAt = Date.now();
    buttonRecords.set(button, current);

    const hidden = isRealTabHidden();
    const labelEl = button.querySelector('.mdc-button__label') || button;
    const label = normalizeText(labelEl.textContent);
    dispatchClick(button, current.attempts);
    if (current.attempts === 1) {
      state.approvedCount += 1;
      pushHistory('allow', info.title, `点击“${label}”`, hidden);
      triggerEdgeFlash(`已允许 · ${info.title || label}`);
    }
    log(`已自动点击 "${label}" [${info.title || '无标题'}]（${hidden ? '后台' : '前台'}，第 ${current.attempts} 次）`);
  }

  function scheduleClick(banner, button) {
    if (pendingTimers.has(button) || pendingMicrotaskButtons.has(button)) return;
    if (!canRetryButton(button)) return;
    if (isRealTabHidden()) {
      pendingMicrotaskButtons.add(button);
      scheduleMicrotask(() => {
        pendingMicrotaskButtons.delete(button);
        attemptClick(banner, button);
      });
      return;
    }
    pendingTimers.set(
      button,
      window.setTimeout(() => {
        pendingTimers.delete(button);
        attemptClick(banner, button);
      }, CONFIG.delayMs)
    );
  }

  function scanBanners() {
    scanTimer = null;
    if (CONFIG.showDrawer) ensureUI();
    if (!isEffectivelyEnabled()) return;
    if (CONFIG.onlyWhenTabVisible && isRealTabHidden()) return;
    for (const banner of collectBanners()) {
      const button = findAllowButton(banner);
      if (!button || !isButtonEnabled(button)) continue;
      const visReason = getVisibilityBlockReason(button);
      if (visReason) {
        debugLog(`扫描跳过 (${visReason})`);
        continue;
      }
      const info = getBannerInfo(banner);
      const decision = evaluateBanner(info);
      if (!decision.ok) {
        if (skippedBanners.get(banner) !== decision.reason) {
          if (!skippedBanners.has(banner)) state.skippedCount += 1;
          skippedBanners.set(banner, decision.reason);
          pushHistory('skip', info.title, decision.reason, isRealTabHidden());
        }
        continue;
      }
      scheduleClick(banner, button);
    }
  }

  function scheduleScan(immediate = false) {
    if (!domInitialized) return;
    if (immediate || isRealTabHidden()) {
      if (scanTimer !== null) {
        window.clearTimeout(scanTimer);
        scanTimer = null;
      }
      if (scanMicrotaskQueued) return;
      scanMicrotaskQueued = true;
      scheduleMicrotask(() => {
        scanMicrotaskQueued = false;
        scanBanners();
      });
      return;
    }
    if (scanTimer !== null || scanMicrotaskQueued) return;
    scanTimer = window.setTimeout(scanBanners, CONFIG.mutationThrottleMs);
  }

  // ===== 7. 对话发现、分区操作与平滑重定位 =====

  function findSidebarLink(convKey) {
    const parsed = state.accountData.conversations[convKey];
    const convId = parsed ? parsed.convId : convKey.split(':').pop();
    if (!convId) return null;
    const links = document.querySelectorAll('a[href*="/app/"], a[href*="/gem/"]');
    for (const a of links) {
      if (ui && ui.host && ui.host.contains(a)) continue;
      const info = parseConversationUrl(a.getAttribute('href'));
      if (info && info.key === convKey && info.convId === convId) return a;
    }
    return null;
  }

  function syncSidebarConversations() {
    const links = document.querySelectorAll('a[href*="/app/"], a[href*="/gem/"]');
    const discovered = [];
    const seen = new Set();
    for (const a of links) {
      if (ui && ui.host && ui.host.contains(a)) continue;
      const info = parseConversationUrl(a.getAttribute('href'));
      if (!info || seen.has(info.key)) continue;
      seen.add(info.key);
      const title = normalizeText(a.getAttribute('title') || a.textContent);
      if (!title || title.length < 1) continue;
      discovered.push({ ...info, title });
    }
    if (discovered.length === 0) return;

    mutateCurrentAccount((acc, now) => {
      let dirty = false;
      for (const item of discovered) {
        if (acc.tombstones[`conv:${item.key}`]) continue;
        const existing = acc.conversations[item.key];
        if (!existing) {
          acc.conversations[item.key] = {
            key: item.key,
            type: item.type,
            convId: item.convId,
            gemId: item.gemId,
            title: item.title,
            alias: '',
            folderId: '',
            pinned: false,
            missing: false,
            updatedAt: now,
          };
          dirty = true;
        } else if (
          (item.title && item.title !== '未命名对话' && existing.title !== item.title) ||
          existing.missing
        ) {
          existing.title = item.title;
          existing.missing = false;
          existing.updatedAt = now;
          dirty = true;
        }
      }
      return dirty;
    }, { broadcast: false, render: true });
  }

  function ensureCurrentConversationTracked() {
    const cur = state.currentConv;
    if (!cur) return;
    recordVisit(cur.key);
    const title = getCurrentPageTitle(cur.key);
    mutateCurrentAccount((acc, now) => {
      const existing = acc.conversations[cur.key];
      if (!existing) {
        delete acc.tombstones[`conv:${cur.key}`];
        acc.conversations[cur.key] = {
          key: cur.key,
          type: cur.type,
          convId: cur.convId,
          gemId: cur.gemId,
          title,
          alias: '',
          folderId: '',
          pinned: false,
          missing: false,
          updatedAt: now,
        };
        return true;
      }
      let dirty = false;
      if (title !== '未命名对话' && existing.title !== title) {
        existing.title = title;
        dirty = true;
      }
      if (existing.missing) {
        existing.missing = false;
        dirty = true;
      }
      if (dirty) existing.updatedAt = now;
      return dirty;
    }, { broadcast: false, render: true });
  }

  function checkPendingNavMissing() {
    const raw = loadSession(SESSION_KEYS.pendingNav, null);
    if (!raw) return;
    let pending;
    try {
      pending = JSON.parse(raw);
    } catch {
      saveSession(SESSION_KEYS.pendingNav, null);
      return;
    }
    const age = Date.now() - Number(pending.at || 0);
    if (state.currentConv && state.currentConv.key === pending.key) {
      saveSession(SESSION_KEYS.pendingNav, null);
      return;
    }
    if (age > 1800 && age < 15000 && !state.currentConv) {
      saveSession(SESSION_KEYS.pendingNav, null);
      mutateCurrentAccount((acc, now) => {
        const c = acc.conversations[pending.key];
        if (!c) return false;
        c.missing = true;
        c.updatedAt = now;
        return true;
      });
      showToast('目标对话未打开，已标记为可能失效');
    } else if (age >= 15000) {
      saveSession(SESSION_KEYS.pendingNav, null);
    }
  }

  function navigateToConversation(conv, openInNewTab = false) {
    if (!conv) return;
    const href = buildConversationHref(conv);
    recordVisit(conv.key);
    if (openInNewTab) {
      window.open(href, '_blank', 'noopener');
      showToast('已在新标签页打开');
      return;
    }
    if (state.currentConv && state.currentConv.key === conv.key) {
      if (!state.drawerPinned) setDrawerOpen(false);
      return;
    }
    saveSession(SESSION_KEYS.pendingNav, JSON.stringify({ key: conv.key, at: Date.now() }));
    const link = findSidebarLink(conv.key);
    if (link) {
      link.click();
      if (!state.drawerPinned) setDrawerOpen(false);
      window.setTimeout(handleRouteChange, 180);
      return;
    }
    window.location.assign(href);
  }

  function handleRouteChange() {
    lastHref = window.location.href;
    state.currentConv = parseConversationUrl(lastHref);
    state.movePickerKey = null;
    refreshAccountContext();
    ensureCurrentConversationTracked();
    checkPendingNavMissing();
    broadcastPresence(true);
    window.setTimeout(() => {
      if (state.currentConv) ensureCurrentConversationTracked();
    }, 900);
    lastStructureSig = '';
    renderUI();
  }

  function hookHistoryApi() {
    const wrap = (method) => {
      const orig = pageWin.history && pageWin.history[method];
      if (typeof orig !== 'function') return;
      try {
        pageWin.history[method] = function (...args) {
          const ret = orig.apply(this, args);
          scheduleMicrotask(handleRouteChange);
          return ret;
        };
      } catch {}
    };
    wrap('pushState');
    wrap('replaceState');
    window.addEventListener('popstate', handleRouteChange);
  }

  function assignConversationFolder(convKey, folderId) {
    const curInfo = state.currentConv && state.currentConv.key === convKey ? state.currentConv : null;
    mutateCurrentAccount((acc, now) => {
      let c = acc.conversations[convKey];
      if (!c && curInfo) {
        c = {
          key: curInfo.key,
          type: curInfo.type,
          convId: curInfo.convId,
          gemId: curInfo.gemId,
          title: getCurrentPageTitle(curInfo.key),
          alias: '',
          folderId: '',
          pinned: false,
          missing: false,
          updatedAt: now,
        };
        acc.conversations[convKey] = c;
      }
      if (!c || c.folderId === folderId) return false;
      delete acc.tombstones[`conv:${convKey}`];
      c.folderId = folderId || '';
      c.updatedAt = now;
      return true;
    });
    const folder = state.accountData.folders.find((f) => f.id === folderId);
    showToast(folder ? `已移至「${folder.name}」` : '已移回未分类');
    state.movePickerKey = null;
    lastStructureSig = '';
    renderUI();
  }

  function toggleConversationPin(convKey) {
    const curInfo = state.currentConv && state.currentConv.key === convKey ? state.currentConv : null;
    let nextPinned = false;
    mutateCurrentAccount((acc, now) => {
      let c = acc.conversations[convKey];
      if (!c && curInfo) {
        c = {
          key: curInfo.key,
          type: curInfo.type,
          convId: curInfo.convId,
          gemId: curInfo.gemId,
          title: getCurrentPageTitle(curInfo.key),
          alias: '',
          folderId: '',
          pinned: false,
          missing: false,
          updatedAt: now,
        };
        acc.conversations[convKey] = c;
      }
      if (!c) return false;
      c.pinned = !c.pinned;
      nextPinned = c.pinned;
      c.updatedAt = now;
      return true;
    });
    showToast(nextPinned ? '已置顶对话' : '已取消置顶');
  }

  function saveConversationAlias(convKey, alias) {
    const cleaned = normalizeText(alias);
    state.aliasEditKey = null;
    lastStructureSig = '';
    mutateCurrentAccount((acc, now) => {
      const c = acc.conversations[convKey];
      if (!c) return false;
      c.alias = cleaned;
      c.updatedAt = now;
      return true;
    });
    if (state.drawerOpen) renderSpacesContent();
    showToast(cleaned ? '已更新备注名' : '已恢复原标题');
  }

  function removeConversationRecord(convKey) {
    mutateCurrentAccount((acc, now) => {
      if (!acc.conversations[convKey]) return false;
      delete acc.conversations[convKey];
      acc.tombstones[`conv:${convKey}`] = now;
      return true;
    });
    showToast('已从索引中移除');
  }

  function submitFolderForm(nameInput, color) {
    const name = normalizeText(nameInput);
    const form = state.folderForm;
    if (!form) return;
    if (!name) {
      showToast('请输入分区名称');
      return;
    }
    let createdId = '';
    mutateCurrentAccount((acc, now) => {
      if (form.mode === 'edit' && form.id) {
        const target = acc.folders.find((f) => f.id === form.id);
        if (!target) return false;
        target.name = name;
        target.color = color || target.color;
        target.updatedAt = now;
        return true;
      }
      createdId = genId('fld');
      const maxOrder = acc.folders.reduce((m, f) => Math.max(m, f.order), -1);
      acc.folders.push({
        id: createdId,
        name,
        color: color || FOLDER_COLORS[acc.folders.length % FOLDER_COLORS.length],
        order: maxOrder + 1,
        collapsed: false,
        updatedAt: now,
      });
      if (form.assignCurrent && state.currentConv) {
        const cur = state.currentConv;
        const existing = acc.conversations[cur.key] || {
          key: cur.key,
          type: cur.type,
          convId: cur.convId,
          gemId: cur.gemId,
          title: getCurrentPageTitle(cur.key),
          alias: '',
          pinned: false,
          missing: false,
        };
        existing.folderId = createdId;
        existing.updatedAt = now;
        acc.conversations[cur.key] = existing;
      }
      return true;
    });
    state.folderForm = null;
    lastStructureSig = '';
    renderUI();
    showToast(form.mode === 'edit' ? `已更新「${name}」` : `已创建「${name}」`);
  }

  function toggleFolderCollapsed(folderId) {
    mutateCurrentAccount((acc, now) => {
      const f = acc.folders.find((x) => x.id === folderId);
      if (!f) return false;
      f.collapsed = !f.collapsed;
      f.updatedAt = now;
      return true;
    }, { broadcast: false, render: false });
    if (ui) {
      const sec = ui.shadow.querySelector(`[data-folder-section="${folderId}"]`);
      if (sec) {
        const f = state.accountData.folders.find((x) => x.id === folderId);
        sec.setAttribute('data-collapsed', String(Boolean(f && f.collapsed)));
      }
    }
    lastStructureSig = computeStructureSig();
  }

  function reorderFolder(folderId, delta) {
    mutateCurrentAccount((acc, now) => {
      const list = [...acc.folders].sort((a, b) => a.order - b.order);
      const idx = list.findIndex((f) => f.id === folderId);
      const nextIdx = idx + delta;
      if (idx < 0 || nextIdx < 0 || nextIdx >= list.length) return false;
      const [moved] = list.splice(idx, 1);
      list.splice(nextIdx, 0, moved);
      list.forEach((f, i) => {
        f.order = i;
        f.updatedAt = now;
      });
      acc.folders = list;
      return true;
    });
  }

  function deleteFolder(folderId) {
    let name = '';
    mutateCurrentAccount((acc, now) => {
      const target = acc.folders.find((f) => f.id === folderId);
      if (!target) return false;
      name = target.name;
      acc.folders = acc.folders.filter((f) => f.id !== folderId);
      acc.tombstones[`folder:${folderId}`] = now;
      for (const c of Object.values(acc.conversations)) {
        if (c.folderId === folderId) {
          c.folderId = '';
          c.updatedAt = now;
        }
      }
      return true;
    });
    state.confirmAction = null;
    if (name) showToast(`已删除「${name}」，对话已移回未分类`);
  }

  function openFolderInTabs(folderId, items) {
    if (items.length === 0) {
      showToast('该分区暂无对话');
      return;
    }
    const cid = `open_folder_${folderId}`;
    if (items.length >= BATCH_OPEN_CONFIRM_THRESHOLD && !consumeConfirm(cid, `再点确认打开 ${items.length} 页`)) {
      return;
    }
    for (const c of items) {
      window.open(buildConversationHref(c), '_blank', 'noopener');
    }
    showToast(`已新开 ${items.length} 个标签页`);
  }

  function consumeConfirm(id, promptText) {
    const now = Date.now();
    if (state.confirmAction && state.confirmAction.id === id && state.confirmAction.expiresAt > now) {
      state.confirmAction = null;
      return true;
    }
    state.confirmAction = { id, expiresAt: now + 3500 };
    showToast(promptText);
    lastStructureSig = '';
    renderUI();
    window.setTimeout(() => {
      if (state.confirmAction && state.confirmAction.id === id && Date.now() >= state.confirmAction.expiresAt) {
        state.confirmAction = null;
        lastStructureSig = '';
        renderUI();
      }
    }, 3600);
    return false;
  }

  function exportAccountJson() {
    const payload = {
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      accountLabel: state.accountLabel,
      data: state.accountData,
    };
    const blob = new Blob([`${JSON.stringify(payload, null, 2)}\n`], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    a.href = url;
    a.download = `gemini-spaces-${stamp}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast('已导出当前账号分区备份');
  }

  function parseImportedAccount(rawText) {
    const parsed = JSON.parse(rawText);
    const candidate = parsed && parsed.data && typeof parsed.data === 'object' ? parsed.data : parsed;
    if (!candidate || (!Array.isArray(candidate.folders) && (!candidate.conversations || typeof candidate.conversations !== 'object'))) {
      throw new Error('无效的分区备份格式');
    }
    return mergeAccountData(emptyAccount(state.accountLabel), candidate);
  }

  function applyPendingImport(mode) {
    const incoming = state.pendingImport;
    if (!incoming) return;
    mutateCurrentAccount((acc, now) => {
      if (mode === 'replace') {
        acc.folders = incoming.folders.map((f, i) => ({ ...f, order: i, updatedAt: now }));
        acc.conversations = {};
        for (const [k, c] of Object.entries(incoming.conversations)) {
          acc.conversations[k] = { ...c, updatedAt: now };
        }
        acc.tombstones = {};
      } else {
        const merged = mergeAccountData(acc, incoming, now);
        acc.folders = merged.folders;
        acc.conversations = merged.conversations;
        acc.tombstones = merged.tombstones;
      }
      return true;
    });
    state.pendingImport = null;
    showToast(mode === 'replace' ? '已覆盖导入当前账号分区' : '已合并导入分区数据');
  }

  // ===== 8. 多标签页 Live Presence =====

  function broadcastPresence(askPeers = false) {
    lastPresenceAt = Date.now();
    if (!syncChannel) return;
    try {
      syncChannel.postMessage({
        type: 'presence',
        tabId: TAB_ID,
        acctKey: state.accountKey,
        convKey: state.currentConv ? state.currentConv.key : '',
        autoActive: isEffectivelyEnabled(),
        ts: lastPresenceAt,
        askPeers,
      });
    } catch {}
  }

  function broadcastBye() {
    if (!syncChannel) return;
    try {
      syncChannel.postMessage({ type: 'presence-bye', tabId: TAB_ID });
    } catch {}
  }

  function prunePeerTabs() {
    const now = Date.now();
    let changed = false;
    for (const [id, info] of state.peerTabs.entries()) {
      if (now - info.ts > PRESENCE_TTL_MS) {
        state.peerTabs.delete(id);
        changed = true;
      }
    }
    if (changed && state.drawerOpen && state.activeTab === 'spaces') {
      lastStructureSig = '';
      renderUI();
    }
  }

  function getPeerStatus(convKey) {
    let opened = false;
    let autoActive = false;
    const now = Date.now();
    for (const info of state.peerTabs.values()) {
      if (now - info.ts > PRESENCE_TTL_MS) continue;
      if (info.acctKey === state.accountKey && info.convKey === convKey) {
        opened = true;
        if (info.autoActive) autoActive = true;
      }
    }
    return { opened, autoActive };
  }

  // ===== 9. 侧边隐藏手柄 + 悬浮圆角玻璃抽屉 UI =====

  function detectDarkTheme() {
    try {
      for (const node of [document.body, document.documentElement]) {
        if (!node) continue;
        const bg = window.getComputedStyle(node).backgroundColor || '';
        const m = bg.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)/);
        if (!m || (m[4] !== undefined && Number(m[4]) === 0)) continue;
        return 0.2126 * Number(m[1]) + 0.7152 * Number(m[2]) + 0.0722 * Number(m[3]) < 140;
      }
      if (typeof window.matchMedia === 'function') {
        return window.matchMedia('(prefers-color-scheme: dark)').matches;
      }
    } catch {}
    return true;
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function iconSvg(name, size = 14) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.9');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', ICONS[name] || '');
    svg.appendChild(path);
    return svg;
  }

  function buildStyles() {
    return `
      :host {
        all: initial;
        position: fixed;
        inset: 0;
        pointer-events: none;
        z-index: 2147483647;
        font-family: -apple-system, BlinkMacSystemFont, "Google Sans", "SF Pro Text", "Segoe UI", system-ui, sans-serif;
        -webkit-font-smoothing: antialiased;
      }
      * { box-sizing: border-box; }
      .shell {
        --ease: cubic-bezier(0.22, 1, 0.36, 1);
        --bg: rgba(24, 25, 28, 0.84);
        --bg-solid: #1e1f23;
        --handle-bg: rgba(30, 31, 35, 0.72);
        --card: rgba(255, 255, 255, 0.045);
        --card-hover: rgba(255, 255, 255, 0.085);
        --active-bg: rgba(138, 180, 248, 0.14);
        --border: rgba(255, 255, 255, 0.09);
        --border-strong: rgba(255, 255, 255, 0.18);
        --text: #e8eaed;
        --muted: #9aa0a6;
        --primary: #8ab4f8;
        --on: #34d399;
        --on-soft: rgba(52, 211, 153, 0.16);
        --pause: #fbbf24;
        --pause-soft: rgba(251, 191, 36, 0.16);
        --danger: #f87171;
        --danger-soft: rgba(248, 113, 113, 0.16);
        --off: #7c828a;
        --switch-bg: rgba(255, 255, 255, 0.18);
        --switch-thumb: #ffffff;
        --switch-thumb-on: #0b1c36;
        --shadow: 0 20px 56px rgba(0, 0, 0, 0.48), 0 4px 16px rgba(0, 0, 0, 0.28), 0 0 0 0.5px var(--border) inset;
        --shadow-sm: 0 4px 16px rgba(0, 0, 0, 0.32), 0 0 0 0.5px var(--border) inset;
        position: fixed;
        inset: 0;
        color: var(--text);
        font-size: 12.5px;
        line-height: 1.4;
        user-select: none;
      }
      .shell[data-theme="light"] {
        --bg: rgba(252, 252, 254, 0.86);
        --bg-solid: #ffffff;
        --handle-bg: rgba(255, 255, 255, 0.78);
        --card: rgba(15, 23, 42, 0.04);
        --card-hover: rgba(15, 23, 42, 0.075);
        --active-bg: rgba(26, 115, 232, 0.10);
        --border: rgba(15, 23, 42, 0.085);
        --border-strong: rgba(15, 23, 42, 0.17);
        --text: #1f1f1f;
        --muted: #5f6368;
        --primary: #1a73e8;
        --on: #0f9d58;
        --on-soft: rgba(15, 157, 88, 0.12);
        --pause: #c77700;
        --pause-soft: rgba(199, 119, 0, 0.12);
        --danger: #d93025;
        --danger-soft: rgba(217, 48, 37, 0.12);
        --off: #80868b;
        --switch-bg: rgba(15, 23, 42, 0.16);
        --switch-thumb: #ffffff;
        --switch-thumb-on: #ffffff;
        --shadow: 0 18px 48px rgba(15, 23, 42, 0.16), 0 4px 12px rgba(15, 23, 42, 0.08), 0 0 0 0.5px var(--border) inset;
        --shadow-sm: 0 4px 14px rgba(15, 23, 42, 0.12), 0 0 0 0.5px var(--border) inset;
      }

      /* 侧边隐藏磁吸手柄 */
      .handle-anchor {
        position: fixed;
        top: 48%;
        transform: translateY(-50%);
        display: flex;
        align-items: center;
        gap: 8px;
        pointer-events: none;
        transition: opacity 0.22s var(--ease), transform 0.28s var(--ease);
      }
      .shell[data-side="right"] .handle-anchor { right: 0; flex-direction: row-reverse; }
      .shell[data-side="left"] .handle-anchor { left: 0; flex-direction: row; }
      .shell[data-open="true"] .handle-anchor {
        opacity: 0;
        transform: translateY(-50%) scale(0.86);
      }
      .shell[data-open="true"] .handle { pointer-events: none; }

      .handle {
        position: relative;
        appearance: none;
        border: 0;
        margin: 0;
        padding: 0;
        width: 10px;
        height: 62px;
        background: var(--handle-bg);
        color: var(--text);
        backdrop-filter: blur(18px) saturate(160%);
        -webkit-backdrop-filter: blur(18px) saturate(160%);
        box-shadow: var(--shadow-sm);
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 4px;
        overflow: hidden;
        cursor: pointer;
        pointer-events: auto;
        opacity: 0.72;
        touch-action: none;
        transition: width 0.24s var(--ease), height 0.24s var(--ease), padding 0.24s var(--ease), opacity 0.18s ease, box-shadow 0.2s ease;
      }
      .shell[data-side="right"] .handle { border-radius: 12px 0 0 12px; }
      .shell[data-side="left"] .handle { border-radius: 0 12px 12px 0; }
      .handle:hover {
        width: 44px;
        height: 44px;
        padding: 0 8px;
        opacity: 1;
        box-shadow: var(--shadow-sm), 0 0 0 1px var(--border-strong) inset;
      }
      .handle.has-count:hover { width: 58px; }
      .shell[data-dragging="true"] .handle {
        transition: none;
        cursor: grabbing;
        opacity: 1;
      }

      .bar {
        width: 3px;
        height: 24px;
        border-radius: 999px;
        background: var(--off);
        flex: none;
        transition: width 0.22s var(--ease), height 0.22s var(--ease), background 0.2s ease, box-shadow 0.2s ease;
      }
      .shell[data-status="on"] .bar {
        background: var(--on);
        box-shadow: 0 0 10px var(--on-soft);
        animation: breathe 3.2s ease-in-out infinite;
      }
      .shell[data-status="paused"] .bar { background: var(--pause); }
      .handle:hover .bar { width: 6px; height: 6px; animation: none; }
      .shell[data-status="on"] .handle:hover .bar { box-shadow: 0 0 0 3px var(--on-soft); }
      .shell[data-status="paused"] .handle:hover .bar { box-shadow: 0 0 0 3px var(--pause-soft); }

      .handle-peek {
        display: inline-flex;
        align-items: center;
        gap: 3px;
        max-width: 0;
        opacity: 0;
        overflow: hidden;
        transform: translateX(4px);
        transition: max-width 0.24s var(--ease), opacity 0.18s ease 0.04s, transform 0.24s var(--ease);
        font-size: 10.5px;
        font-weight: 600;
        font-variant-numeric: tabular-nums;
      }
      .shell[data-side="left"] .handle-peek { transform: translateX(-4px); }
      .handle:hover .handle-peek { max-width: 42px; opacity: 1; transform: translateX(0); }

      .handle.pulse::after {
        content: "";
        position: absolute;
        inset: 0;
        border-radius: inherit;
        background: var(--on);
        opacity: 0;
        animation: flashPulse 0.75s var(--ease);
        pointer-events: none;
      }
      .edge-flash {
        padding: 5px 10px;
        border-radius: 999px;
        background: var(--bg);
        color: var(--text);
        backdrop-filter: blur(18px) saturate(160%);
        -webkit-backdrop-filter: blur(18px) saturate(160%);
        box-shadow: var(--shadow-sm);
        font-size: 11px;
        font-weight: 500;
        white-space: nowrap;
        max-width: 220px;
        overflow: hidden;
        text-overflow: ellipsis;
        opacity: 0;
        transform: translateX(10px) scale(0.96);
        transition: opacity 0.2s var(--ease), transform 0.24s var(--ease);
      }
      .shell[data-side="left"] .edge-flash { transform: translateX(-10px) scale(0.96); }
      .edge-flash[data-show="true"] { opacity: 1; transform: translateX(0) scale(1); }

      @keyframes breathe {
        0%, 100% { opacity: 0.68; transform: scaleY(0.96); }
        50% { opacity: 1; transform: scaleY(1.04); }
      }
      @keyframes flashPulse {
        0% { opacity: 0.48; }
        100% { opacity: 0; }
      }
      @keyframes liveDot {
        0%, 100% { box-shadow: 0 0 0 0 rgba(52, 211, 153, 0.45); }
        50% { box-shadow: 0 0 0 4px rgba(52, 211, 153, 0); }
      }
      @keyframes slideFadeIn {
        from { opacity: 0; transform: translateY(4px); }
        to { opacity: 1; transform: translateY(0); }
      }

      /* 悬浮玻璃抽屉 */
      .drawer {
        position: fixed;
        top: 12px;
        bottom: 12px;
        width: 320px;
        max-width: calc(100vw - 24px);
        border-radius: 20px;
        background: var(--bg);
        backdrop-filter: blur(28px) saturate(180%);
        -webkit-backdrop-filter: blur(28px) saturate(180%);
        box-shadow: var(--shadow);
        display: flex;
        flex-direction: column;
        overflow: hidden;
        pointer-events: none;
        opacity: 0;
        transition: transform 0.34s var(--ease), opacity 0.22s ease;
        will-change: transform, opacity;
      }
      .shell[data-side="right"] .drawer {
        right: 12px;
        transform: translate3d(calc(100% + 28px), 0, 0) scale(0.985);
      }
      .shell[data-side="left"] .drawer {
        left: 12px;
        transform: translate3d(calc(-100% - 28px), 0, 0) scale(0.985);
      }
      .shell[data-open="true"] .drawer {
        pointer-events: auto;
        opacity: 1;
        transform: translate3d(0, 0, 0) scale(1);
      }

      .head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 13px 14px 10px;
        gap: 8px;
        flex: none;
      }
      .brand { display: flex; flex-direction: column; min-width: 0; }
      .brand-row { display: flex; align-items: center; gap: 6px; }
      .brand-title { font-size: 13.5px; font-weight: 650; letter-spacing: -0.01em; }
      .brand-ver { font-size: 10px; color: var(--muted); }
      .acct-label {
        font-size: 10.5px;
        color: var(--muted);
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .head-actions { display: inline-flex; align-items: center; gap: 3px; flex: none; }

      .icon-btn {
        appearance: none;
        border: 0;
        margin: 0;
        padding: 0;
        width: 26px;
        height: 26px;
        border-radius: 8px;
        background: transparent;
        color: var(--muted);
        display: inline-flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        flex: none;
        transition: background 0.15s ease, color 0.15s ease, transform 0.14s var(--ease);
      }
      .icon-btn:hover { background: var(--card-hover); color: var(--text); }
      .icon-btn:active { transform: scale(0.92); }
      .icon-btn[data-active="true"] { background: var(--active-bg); color: var(--primary); }
      .icon-btn.danger:hover, .icon-btn.danger[data-confirm="true"] {
        background: var(--danger-soft);
        color: var(--danger);
      }
      .icon-btn.sm { width: 22px; height: 22px; border-radius: 6px; }

      /* 分段切换胶囊 */
      .tabs {
        position: relative;
        margin: 0 14px 10px;
        padding: 3px;
        border-radius: 11px;
        background: var(--card);
        display: grid;
        grid-template-columns: 1fr 1fr;
        flex: none;
      }
      .tab-slider {
        position: absolute;
        top: 3px;
        left: 3px;
        width: calc(50% - 3px);
        height: calc(100% - 6px);
        border-radius: 8.5px;
        background: var(--bg-solid);
        box-shadow: 0 1px 4px rgba(0, 0, 0, 0.18), 0 0 0 0.5px var(--border) inset;
        transition: transform 0.26s var(--ease);
      }
      .shell[data-tab="auto"] .tab-slider { transform: translateX(100%); }
      .tab-btn {
        position: relative;
        z-index: 1;
        appearance: none;
        border: 0;
        background: transparent;
        color: var(--muted);
        height: 28px;
        font: 500 12px/1 inherit;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
        cursor: pointer;
        transition: color 0.18s ease;
      }
      .shell[data-tab="spaces"] .tab-btn[data-id="spaces"],
      .shell[data-tab="auto"] .tab-btn[data-id="auto"] { color: var(--text); }
      .status-dot {
        width: 6px;
        height: 6px;
        border-radius: 50%;
        background: var(--off);
        transition: background 0.18s ease, box-shadow 0.18s ease;
      }
      .shell[data-status="on"] .status-dot { background: var(--on); box-shadow: 0 0 0 2.5px var(--on-soft); }
      .shell[data-status="paused"] .status-dot { background: var(--pause); box-shadow: 0 0 0 2.5px var(--pause-soft); }
      .mini-badge {
        font-size: 10px;
        padding: 1px 5px;
        border-radius: 999px;
        background: var(--card-hover);
        color: var(--muted);
        font-variant-numeric: tabular-nums;
      }
      .mini-badge[hidden] { display: none; }

      .body {
        flex: 1;
        min-height: 0;
        overflow-y: auto;
        overflow-x: hidden;
        padding: 0 14px 12px;
        scrollbar-width: thin;
        scrollbar-color: var(--border-strong) transparent;
      }
      .view { display: none; flex-direction: column; gap: 10px; }
      .shell[data-tab="spaces"] .view[data-view="spaces"],
      .shell[data-tab="auto"] .view[data-view="auto"] {
        display: flex;
        animation: slideFadeIn 0.2s var(--ease);
      }

      /* 当前对话一键归类卡 */
      .cur-card {
        background: var(--card);
        border: 0.5px solid var(--border);
        border-radius: 13px;
        padding: 9px 10px;
        display: flex;
        flex-direction: column;
        gap: 7px;
      }
      .cur-top { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
      .cur-meta { min-width: 0; display: flex; flex-direction: column; }
      .cur-kicker { font-size: 10px; color: var(--muted); }
      .cur-title {
        font-size: 12px;
        font-weight: 600;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .chips { display: flex; flex-wrap: wrap; gap: 5px; }
      .chip {
        appearance: none;
        border: 0.5px solid var(--border);
        background: transparent;
        color: var(--muted);
        height: 23px;
        padding: 0 8px;
        border-radius: 999px;
        font: 500 11px/1 inherit;
        display: inline-flex;
        align-items: center;
        gap: 5px;
        cursor: pointer;
        max-width: 140px;
        transition: background 0.15s ease, color 0.15s ease, border-color 0.15s ease, transform 0.12s var(--ease);
      }
      .chip:hover { background: var(--card-hover); color: var(--text); }
      .chip:active { transform: scale(0.95); }
      .chip[data-active="true"] {
        background: var(--active-bg);
        border-color: var(--primary);
        color: var(--text);
      }
      .chip span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .c-dot { width: 6.5px; height: 6.5px; border-radius: 50%; flex: none; }

      /* 搜索行 */
      .search-row { display: flex; align-items: center; gap: 6px; }
      .search-box {
        flex: 1;
        display: flex;
        align-items: center;
        gap: 6px;
        height: 31px;
        padding: 0 9px;
        border-radius: 10px;
        background: var(--card);
        border: 0.5px solid transparent;
        color: var(--muted);
        transition: border-color 0.16s ease, background 0.16s ease;
      }
      .search-box:focus-within { border-color: var(--primary); background: var(--bg-solid); color: var(--text); }
      .search-input, .text-input {
        flex: 1;
        min-width: 0;
        border: 0;
        outline: 0;
        background: transparent;
        color: var(--text);
        font: 400 12px/1.3 inherit;
        user-select: text;
      }
      .text-input {
        height: 30px;
        padding: 0 9px;
        border-radius: 8px;
        background: var(--bg-solid);
        border: 0.5px solid var(--border-strong);
      }
      .text-input:focus { border-color: var(--primary); }
      .kbd {
        font-size: 9.5px;
        color: var(--muted);
        padding: 1px 4px;
        border-radius: 4px;
        border: 0.5px solid var(--border);
        flex: none;
      }

      /* 内联表单（新建/编辑分区、导入确认） */
      .inline-card {
        background: var(--card);
        border: 0.5px solid var(--border-strong);
        border-radius: 12px;
        padding: 10px;
        display: flex;
        flex-direction: column;
        gap: 8px;
        animation: slideFadeIn 0.18s var(--ease);
      }
      .swatches { display: flex; align-items: center; gap: 7px; }
      .swatch {
        appearance: none;
        border: 0;
        width: 17px;
        height: 17px;
        border-radius: 50%;
        cursor: pointer;
        padding: 0;
        transition: transform 0.14s var(--ease), box-shadow 0.14s ease;
      }
      .swatch:hover { transform: scale(1.14); }
      .swatch[data-selected="true"] {
        transform: scale(1.12);
        box-shadow: 0 0 0 2px var(--bg-solid), 0 0 0 3.5px var(--text);
      }
      .btn-row { display: flex; align-items: center; justify-content: flex-end; gap: 6px; }
      .btn {
        appearance: none;
        border: 0;
        height: 26px;
        padding: 0 10px;
        border-radius: 8px;
        font: 500 11px/1 inherit;
        display: inline-flex;
        align-items: center;
        gap: 5px;
        cursor: pointer;
        background: var(--card-hover);
        color: var(--text);
        transition: opacity 0.14s ease, background 0.14s ease, transform 0.12s var(--ease);
      }
      .btn:hover { opacity: 0.92; }
      .btn:active { transform: scale(0.96); }
      .btn.primary { background: var(--primary); color: var(--switch-thumb-on); }
      .btn.danger { background: var(--danger-soft); color: var(--danger); }

      /* 分区折叠卡片（grid-template-rows 丝滑过渡） */
      .section {
        border-radius: 12px;
        background: var(--card);
        border: 0.5px solid transparent;
        transition: border-color 0.16s ease, background 0.16s ease, transform 0.16s var(--ease);
      }
      .section[data-drop-over="true"] {
        border-color: var(--primary);
        background: var(--active-bg);
        transform: scale(1.01);
      }
      .sec-head {
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 7px 8px;
        cursor: pointer;
      }
      .sec-chev {
        color: var(--muted);
        display: inline-flex;
        transition: transform 0.22s var(--ease);
        flex: none;
      }
      .section[data-collapsed="true"] .sec-chev { transform: rotate(-90deg); }
      .sec-name {
        flex: 1;
        min-width: 0;
        font-size: 12px;
        font-weight: 600;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .sec-count { font-size: 10.5px; color: var(--muted); font-variant-numeric: tabular-nums; }
      .sec-tools {
        display: inline-flex;
        align-items: center;
        gap: 1px;
        opacity: 0;
        max-width: 0;
        overflow: hidden;
        transition: opacity 0.15s ease, max-width 0.2s var(--ease);
      }
      .sec-head:hover .sec-tools,
      .sec-head[data-keep-tools="true"] .sec-tools { opacity: 1; max-width: 112px; }
      .sec-collapse {
        display: grid;
        grid-template-rows: 1fr;
        transition: grid-template-rows 0.24s var(--ease);
      }
      .section[data-collapsed="true"] .sec-collapse { grid-template-rows: 0fr; }
      .sec-inner {
        overflow: hidden;
        opacity: 1;
        transition: opacity 0.18s ease;
      }
      .section[data-collapsed="true"] .sec-inner { opacity: 0; }
      .conv-list { display: flex; flex-direction: column; gap: 2px; padding: 0 5px 6px; }
      .empty-tip { font-size: 11px; color: var(--muted); padding: 6px 8px 8px; text-align: center; }

      /* 对话条目 */
      .conv {
        position: relative;
        display: flex;
        flex-direction: column;
        gap: 4px;
        padding: 6px 7px;
        border-radius: 8.5px;
        cursor: pointer;
        border-left: 2px solid transparent;
        transition: background 0.14s ease, border-color 0.14s ease, opacity 0.14s ease;
      }
      .conv:hover { background: var(--card-hover); }
      .conv[data-current="true"] { background: var(--active-bg); border-left-color: var(--primary); }
      .conv[data-missing="true"] { opacity: 0.56; }
      .conv[data-dragging-item="true"] { opacity: 0.4; }
      .conv-main { display: flex; align-items: center; gap: 6px; min-width: 0; }
      .live-dot {
        width: 6px;
        height: 6px;
        border-radius: 50%;
        flex: none;
        background: var(--primary);
      }
      .live-dot.auto { background: var(--on); animation: liveDot 2.2s infinite; }
      .conv-title {
        flex: 1;
        min-width: 0;
        font-size: 11.8px;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .conv-tag {
        font-size: 9.5px;
        padding: 0 4px;
        border-radius: 4px;
        background: var(--pause-soft);
        color: var(--pause);
        flex: none;
      }
      .conv-tools {
        display: inline-flex;
        align-items: center;
        gap: 1px;
        opacity: 0;
        transform: translateX(4px);
        max-width: 0;
        overflow: hidden;
        transition: opacity 0.14s ease, transform 0.16s var(--ease), max-width 0.18s var(--ease);
        flex: none;
      }
      .conv:hover .conv-tools,
      .conv[data-keep-tools="true"] .conv-tools {
        opacity: 1;
        transform: translateX(0);
        max-width: 118px;
      }
      .move-bar {
        display: flex;
        flex-wrap: wrap;
        gap: 4px;
        padding-top: 3px;
        animation: slideFadeIn 0.14s var(--ease);
      }
      .alias-row { display: flex; gap: 4px; align-items: center; }

      /* 自动允许视图 */
      .stats { display: grid; grid-template-columns: 1fr 1fr 1.45fr; gap: 6px; }
      .stat {
        background: var(--card);
        border-radius: 11px;
        padding: 8px 9px;
        display: flex;
        flex-direction: column;
        gap: 2px;
        min-width: 0;
      }
      .stat-val {
        font-size: 13px;
        font-weight: 650;
        font-variant-numeric: tabular-nums;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .stat-key { font-size: 10px; color: var(--muted); }
      .group {
        background: var(--card);
        border-radius: 12px;
        padding: 2px 11px;
        display: flex;
        flex-direction: column;
      }
      .row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        padding: 8px 0;
        border-top: 0.5px solid var(--border);
        cursor: pointer;
      }
      .row:first-child { border-top: 0; }
      .row-text { display: flex; flex-direction: column; min-width: 0; }
      .row-label { font-size: 12px; font-weight: 500; }
      .row-sub {
        font-size: 10.5px;
        color: var(--muted);
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .switch {
        appearance: none;
        border: 0;
        padding: 0;
        position: relative;
        width: 32px;
        height: 18px;
        border-radius: 999px;
        background: var(--switch-bg);
        flex: none;
        cursor: pointer;
        transition: background 0.18s ease;
      }
      .switch::after {
        content: "";
        position: absolute;
        top: 2px;
        left: 2px;
        width: 14px;
        height: 14px;
        border-radius: 50%;
        background: var(--switch-thumb);
        box-shadow: 0 1px 3px rgba(0, 0, 0, 0.28);
        transition: transform 0.2s var(--ease), background 0.18s ease;
      }
      .switch[aria-checked="true"] { background: var(--primary); }
      .switch[aria-checked="true"]::after {
        transform: translateX(14px);
        background: var(--switch-thumb-on);
      }

      .hist-list { display: flex; flex-direction: column; gap: 5px; padding: 2px; }
      .hist-item { display: flex; align-items: center; gap: 6px; font-size: 10.8px; color: var(--muted); min-width: 0; }
      .hist-tag {
        flex: none;
        padding: 1px 5px;
        border-radius: 4px;
        font-size: 9.5px;
        font-weight: 500;
        background: var(--on-soft);
        color: var(--on);
      }
      .hist-tag.skip { background: var(--pause-soft); color: var(--pause); }
      .hist-title { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: var(--text); }

      /* 底栏 & Toast */
      .foot {
        flex: none;
        padding: 8px 14px 10px;
        border-top: 0.5px solid var(--border);
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
      }
      .foot-group { display: inline-flex; align-items: center; gap: 4px; }
      .toast {
        position: absolute;
        left: 14px;
        right: 14px;
        bottom: 50px;
        padding: 7px 11px;
        border-radius: 10px;
        background: var(--bg-solid);
        color: var(--text);
        border: 0.5px solid var(--border-strong);
        box-shadow: var(--shadow-sm);
        font-size: 11px;
        text-align: center;
        pointer-events: none;
        opacity: 0;
        transform: translateY(8px) scale(0.97);
        transition: opacity 0.18s var(--ease), transform 0.22s var(--ease);
      }
      .toast[data-show="true"] { opacity: 1; transform: translateY(0) scale(1); }

      @media (prefers-reduced-motion: reduce) {
        *, *::before, *::after { animation-duration: 0.01ms !important; transition-duration: 0.01ms !important; }
      }
    `;
  }

  function setDrawerOpen(open) {
    const next = Boolean(open);
    if (state.drawerOpen === next) return;
    state.drawerOpen = next;
    if (next) {
      state.darkTheme = detectDarkTheme();
      refreshAccountContext();
      ensureCurrentConversationTracked();
      syncSidebarConversations();
      broadcastPresence(true);
      lastStructureSig = '';
      renderUI();
    } else {
      state.movePickerKey = null;
      state.aliasEditKey = null;
      renderDynamicUI();
    }
  }

  function setActiveTab(tab) {
    if (state.activeTab === tab) return;
    state.activeTab = tab;
    saveSession(SESSION_KEYS.activeTab, tab);
    renderUI();
  }

  function toggleDrawerPinned() {
    state.drawerPinned = !state.drawerPinned;
    saveSession(SESSION_KEYS.pinnedDrawer, String(state.drawerPinned));
    renderDynamicUI();
    showToast(state.drawerPinned ? '已钉住侧边抽屉' : '已取消钉住');
  }

  function applyHandlePosition() {
    if (!ui) return;
    ui.handleAnchor.style.top = `${Math.round(state.handlePos.topRatio * 1000) / 10}%`;
    ui.shell.setAttribute('data-side', state.handlePos.side);
    while (ui.handleArrow.firstChild) ui.handleArrow.removeChild(ui.handleArrow.firstChild);
    ui.handleArrow.appendChild(iconSvg(state.handlePos.side === 'right' ? 'chevronLeft' : 'chevronRight', 13));
  }

  function bindHandleEvents() {
    const { handle, drawer, shell } = ui;
    let startX = 0;
    let startY = 0;
    let moved = false;
    let pid = null;

    handle.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      pid = e.pointerId;
      startX = e.clientX;
      startY = e.clientY;
      moved = false;
      if (typeof handle.setPointerCapture === 'function') {
        try {
          handle.setPointerCapture(pid);
        } catch {}
      }
    });
    handle.addEventListener('pointermove', (e) => {
      if (pid === null || e.pointerId !== pid) return;
      if (!moved && Math.hypot(e.clientX - startX, e.clientY - startY) < 5) return;
      moved = true;
      shell.setAttribute('data-dragging', 'true');
      const vh = window.innerHeight || 720;
      const vw = window.innerWidth || 1280;
      state.handlePos.topRatio = Math.min(0.88, Math.max(0.12, e.clientY / vh));
      state.handlePos.side = e.clientX < vw / 2 ? 'left' : 'right';
      applyHandlePosition();
    });
    const endDrag = (e) => {
      if (pid === null || e.pointerId !== pid) return;
      pid = null;
      shell.removeAttribute('data-dragging');
      if (moved) {
        saveRaw(STORAGE_KEYS.handlePos, { ...state.handlePos }, false);
        handle.dataset.skipClick = '1';
        window.setTimeout(() => delete handle.dataset.skipClick, 0);
      }
    };
    handle.addEventListener('pointerup', endDrag);
    handle.addEventListener('pointercancel', endDrag);

    handle.addEventListener('click', (e) => {
      e.stopPropagation();
      if (handle.dataset.skipClick) return;
      if (e.altKey) {
        toggleTabPaused();
        return;
      }
      setDrawerOpen(true);
    });

    handle.addEventListener('mouseenter', () => {
      if (hoverCloseTimer !== null) {
        window.clearTimeout(hoverCloseTimer);
        hoverCloseTimer = null;
      }
      if (!state.hoverOpen || state.drawerOpen) return;
      hoverOpenTimer = window.setTimeout(() => {
        hoverOpenTimer = null;
        setDrawerOpen(true);
      }, 220);
    });
    handle.addEventListener('mouseleave', () => {
      if (hoverOpenTimer !== null) {
        window.clearTimeout(hoverOpenTimer);
        hoverOpenTimer = null;
      }
    });
    drawer.addEventListener('mouseenter', () => {
      if (hoverCloseTimer !== null) {
        window.clearTimeout(hoverCloseTimer);
        hoverCloseTimer = null;
      }
    });
    drawer.addEventListener('mouseleave', () => {
      if (!state.hoverOpen || !state.drawerOpen || state.drawerPinned) return;
      if (state.folderForm || state.aliasEditKey || state.pendingImport) return;
      hoverCloseTimer = window.setTimeout(() => {
        hoverCloseTimer = null;
        setDrawerOpen(false);
      }, 420);
    });
  }

  function createSwitchRow(label, sub, onClick) {
    const row = el('div', 'row');
    const txt = el('div', 'row-text');
    txt.appendChild(el('span', 'row-label', label));
    const subEl = el('span', 'row-sub', sub);
    txt.appendChild(subEl);
    const sw = el('button', 'switch');
    sw.type = 'button';
    sw.setAttribute('role', 'switch');
    sw.setAttribute('aria-label', label);
    row.appendChild(txt);
    row.appendChild(sw);
    row.addEventListener('click', (e) => {
      e.stopPropagation();
      onClick();
    });
    return { row, sw, subEl };
  }

  function ensureUI() {
    if (!document.body) return;
    if (ui && ui.host.isConnected) return;
    const old = document.getElementById(ROOT_ID);
    if (old) old.remove();

    const host = document.createElement('div');
    host.id = ROOT_ID;
    const shadow = typeof host.attachShadow === 'function' ? host.attachShadow({ mode: 'open' }) : host;
    const styleEl = document.createElement('style');
    styleEl.textContent = buildStyles();
    shadow.appendChild(styleEl);

    const shell = el('div', 'shell');

    // 侧边隐藏手柄 + 短暂放行提示芯片
    const handleAnchor = el('div', 'handle-anchor');
    const handle = el('button', 'handle');
    handle.type = 'button';
    handle.setAttribute('aria-label', '打开 Gemini 工作区抽屉（可拖动贴边，Alt+点击暂停本页）');
    const bar = el('span', 'bar');
    const handlePeek = el('span', 'handle-peek');
    const handleArrow = el('span');
    const handleCount = el('span');
    handlePeek.appendChild(handleArrow);
    handlePeek.appendChild(handleCount);
    handle.appendChild(bar);
    handle.appendChild(handlePeek);
    const edgeFlash = el('div', 'edge-flash');
    handleAnchor.appendChild(handle);
    handleAnchor.appendChild(edgeFlash);

    // 侧边抽屉骨架
    const drawer = el('aside', 'drawer');
    drawer.addEventListener('click', (e) => e.stopPropagation());

    const head = el('div', 'head');
    const brand = el('div', 'brand');
    const brandRow = el('div', 'brand-row');
    brandRow.appendChild(el('span', 'brand-title', 'Workspace'));
    brandRow.appendChild(el('span', 'brand-ver', `v${VERSION}`));
    const acctLabel = el('span', 'acct-label');
    brand.appendChild(brandRow);
    brand.appendChild(acctLabel);

    const headActions = el('div', 'head-actions');
    const pinBtn = el('button', 'icon-btn');
    pinBtn.type = 'button';
    pinBtn.title = '钉住抽屉';
    pinBtn.appendChild(iconSvg('pin', 13));
    pinBtn.addEventListener('click', toggleDrawerPinned);
    const closeBtn = el('button', 'icon-btn');
    closeBtn.type = 'button';
    closeBtn.title = '收起 (Esc)';
    closeBtn.appendChild(iconSvg('close', 14));
    closeBtn.addEventListener('click', () => setDrawerOpen(false));
    headActions.appendChild(pinBtn);
    headActions.appendChild(closeBtn);
    head.appendChild(brand);
    head.appendChild(headActions);

    // 分段切换
    const tabs = el('div', 'tabs');
    tabs.appendChild(el('div', 'tab-slider'));
    const tabSpaces = el('button', 'tab-btn', '分区');
    tabSpaces.type = 'button';
    tabSpaces.setAttribute('data-id', 'spaces');
    tabSpaces.addEventListener('click', () => setActiveTab('spaces'));
    const tabAuto = el('button', 'tab-btn');
    tabAuto.type = 'button';
    tabAuto.setAttribute('data-id', 'auto');
    tabAuto.appendChild(el('span', 'status-dot'));
    tabAuto.appendChild(el('span', '', '自动允许'));
    const tabAutoCount = el('span', 'mini-badge');
    tabAutoCount.hidden = true;
    tabAuto.appendChild(tabAutoCount);
    tabAuto.addEventListener('click', () => setActiveTab('auto'));
    tabs.appendChild(tabSpaces);
    tabs.appendChild(tabAuto);

    const body = el('div', 'body');

    // 分区视图（保留搜索输入框 DOM 实例避免输入失焦）
    const spacesView = el('div', 'view');
    spacesView.setAttribute('data-view', 'spaces');
    const currentSlot = el('div');

    const searchRow = el('div', 'search-row');
    const searchBox = el('div', 'search-box');
    searchBox.appendChild(iconSvg('search', 13));
    const searchInput = el('input', 'search-input');
    searchInput.type = 'text';
    searchInput.placeholder = '搜索对话、备注或分区…';
    searchInput.addEventListener('input', () => {
      state.searchQuery = searchInput.value;
      clearSearchBtn.hidden = !state.searchQuery;
      lastStructureSig = '';
      renderSpacesContent();
    });
    const clearSearchBtn = el('button', 'icon-btn sm');
    clearSearchBtn.type = 'button';
    clearSearchBtn.hidden = true;
    clearSearchBtn.appendChild(iconSvg('close', 11));
    clearSearchBtn.addEventListener('click', () => {
      state.searchQuery = '';
      searchInput.value = '';
      clearSearchBtn.hidden = true;
      lastStructureSig = '';
      renderSpacesContent();
      searchInput.focus();
    });
    const kbdHint = el('span', 'kbd', '⌥K');
    searchBox.appendChild(searchInput);
    searchBox.appendChild(clearSearchBtn);
    searchBox.appendChild(kbdHint);

    const addFolderBtn = el('button', 'icon-btn');
    addFolderBtn.type = 'button';
    addFolderBtn.title = '新建分区';
    addFolderBtn.style.background = 'var(--card)';
    addFolderBtn.style.width = '31px';
    addFolderBtn.style.height = '31px';
    addFolderBtn.style.borderRadius = '10px';
    addFolderBtn.appendChild(iconSvg('plus', 15));
    addFolderBtn.addEventListener('click', () => {
      state.folderForm = state.folderForm && state.folderForm.mode === 'create'
        ? null
        : {
            mode: 'create',
            name: '',
            color: FOLDER_COLORS[state.accountData.folders.length % FOLDER_COLORS.length],
            assignCurrent: false,
          };
      lastStructureSig = '';
      renderSpacesContent();
    });
    searchRow.appendChild(searchBox);
    searchRow.appendChild(addFolderBtn);

    const spacesDynamic = el('div');
    spacesDynamic.style.display = 'flex';
    spacesDynamic.style.flexDirection = 'column';
    spacesDynamic.style.gap = '8px';

    spacesView.appendChild(currentSlot);
    spacesView.appendChild(searchRow);
    spacesView.appendChild(spacesDynamic);

    // 自动允许视图
    const autoView = el('div', 'view');
    autoView.setAttribute('data-view', 'auto');
    const stats = el('div', 'stats');
    const mkStat = (k) => {
      const box = el('div', 'stat');
      const v = el('span', 'stat-val', '0');
      const l = el('span', 'stat-key', k);
      box.appendChild(v);
      box.appendChild(l);
      return { box, v, l };
    };
    const stApproved = mkStat('已允许');
    const stSkipped = mkStat('已跳过');
    const stEngine = mkStat('后台补帧 0');
    stats.appendChild(stApproved.box);
    stats.appendChild(stSkipped.box);
    stats.appendChild(stEngine.box);

    const grpMain = el('div', 'group');
    const swEnabled = createSwitchRow('全局自动允许', '所有标签页实时同步', toggleEnabled);
    const swTabPaused = createSwitchRow('暂停当前标签页', '不影响其他并行对话', toggleTabPaused);
    const swUnsafe = createSwitchRow('允许潜在风险卡片', '自动放行风险提示横幅', toggleAllowUnsafe);
    grpMain.appendChild(swEnabled.row);
    grpMain.appendChild(swTabPaused.row);
    grpMain.appendChild(swUnsafe.row);

    const grpBg = el('div', 'group');
    const swKeepAlive = createSwitchRow('后台渲染保活', '防遮挡与失焦暂停渲染', toggleKeepAliveRender);
    const swAudio = createSwitchRow('静音强力保活', '抗浏览器深度休眠', toggleAudioKeepAlive);
    grpBg.appendChild(swKeepAlive.row);
    grpBg.appendChild(swAudio.row);

    const grpUx = el('div', 'group');
    const swHover = createSwitchRow('悬停边缘自动展开', '移入侧边手柄自动拉出', toggleHoverOpen);
    const swDebug = createSwitchRow('调试日志', '在控制台输出跳过原因', toggleDebug);
    grpUx.appendChild(swHover.row);
    grpUx.appendChild(swDebug.row);

    const histBox = el('div', 'group');
    const histList = el('div', 'hist-list');
    histBox.appendChild(histList);

    autoView.appendChild(stats);
    autoView.appendChild(grpMain);
    autoView.appendChild(grpBg);
    autoView.appendChild(grpUx);
    autoView.appendChild(histBox);

    body.appendChild(spacesView);
    body.appendChild(autoView);

    // 底栏 + 隐藏导入框
    const foot = el('div', 'foot');
    const footLeft = el('div', 'foot-group');
    const syncBtn = el('button', 'icon-btn');
    syncBtn.type = 'button';
    syncBtn.title = '立即同步侧边栏并扫描横幅';
    syncBtn.appendChild(iconSvg('refresh', 13));
    syncBtn.addEventListener('click', () => {
      flushBackgroundRafQueue();
      refreshAccountContext();
      syncSidebarConversations();
      scanBanners();
      showToast('已同步并完成扫描');
    });
    const exportBtn = el('button', 'icon-btn');
    exportBtn.type = 'button';
    exportBtn.title = '导出分区 JSON';
    exportBtn.appendChild(iconSvg('download', 13));
    exportBtn.addEventListener('click', exportAccountJson);

    const fileInput = document.createElement('input');
    fileInput.type = 'file';
    fileInput.accept = 'application/json';
    fileInput.hidden = true;
    fileInput.addEventListener('change', () => {
      const file = fileInput.files && fileInput.files[0];
      fileInput.value = '';
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        try {
          state.pendingImport = parseImportedAccount(String(reader.result || ''));
          setActiveTab('spaces');
          lastStructureSig = '';
          renderSpacesContent();
        } catch (err) {
          showToast(err && err.message ? err.message : '导入失败');
        }
      };
      reader.readAsText(file);
    });
    const importBtn = el('button', 'icon-btn');
    importBtn.type = 'button';
    importBtn.title = '导入分区 JSON';
    importBtn.appendChild(iconSvg('upload', 13));
    importBtn.addEventListener('click', () => fileInput.click());

    footLeft.appendChild(syncBtn);
    footLeft.appendChild(exportBtn);
    footLeft.appendChild(importBtn);
    footLeft.appendChild(fileInput);

    const footRight = el('button', 'btn');
    footRight.type = 'button';
    footRight.addEventListener('click', toggleTabPaused);

    foot.appendChild(footLeft);
    foot.appendChild(footRight);

    const toast = el('div', 'toast');

    drawer.appendChild(head);
    drawer.appendChild(tabs);
    drawer.appendChild(body);
    drawer.appendChild(foot);
    drawer.appendChild(toast);

    shell.appendChild(handleAnchor);
    shell.appendChild(drawer);
    shadow.appendChild(shell);
    document.body.appendChild(host);

    ui = {
      host,
      shadow,
      shell,
      handleAnchor,
      handle,
      handleArrow,
      handleCount,
      edgeFlash,
      drawer,
      acctLabel,
      pinBtn,
      tabAutoCount,
      currentSlot,
      searchInput,
      spacesDynamic,
      stApproved,
      stSkipped,
      stEngine,
      swEnabled,
      swTabPaused,
      swUnsafe,
      swKeepAlive,
      swAudio,
      swHover,
      swDebug,
      histBox,
      histList,
      footRight,
      toast,
    };

    state.darkTheme = detectDarkTheme();
    applyHandlePosition();
    bindHandleEvents();
    lastStructureSig = '';
    renderUI();
  }

  function buildFolderFormCard() {
    const form = state.folderForm;
    const card = el('div', 'inline-card');
    const input = el('input', 'text-input');
    input.type = 'text';
    input.placeholder = form.mode === 'edit' ? '分区新名称' : '输入新分区名称（如 项目 / 调研）';
    input.value = form.name;
    let selectedColor = form.color || FOLDER_COLORS[0];

    const swatches = el('div', 'swatches');
    for (const c of FOLDER_COLORS) {
      const btn = el('button', 'swatch');
      btn.type = 'button';
      btn.style.background = c;
      btn.setAttribute('data-selected', String(c === selectedColor));
      btn.addEventListener('click', () => {
        selectedColor = c;
        form.color = c;
        for (const s of swatches.children) {
          s.setAttribute('data-selected', String(s === btn));
        }
      });
      swatches.appendChild(btn);
    }

    const actions = el('div', 'btn-row');
    const cancel = el('button', 'btn', '取消');
    cancel.type = 'button';
    cancel.addEventListener('click', () => {
      state.folderForm = null;
      lastStructureSig = '';
      renderSpacesContent();
    });
    const save = el('button', 'btn primary', form.mode === 'edit' ? '保存' : '创建');
    save.type = 'button';
    const commit = () => submitFolderForm(input.value, selectedColor);
    save.addEventListener('click', commit);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        commit();
      } else if (e.key === 'Escape') {
        e.stopPropagation();
        cancel.click();
      }
    });
    actions.appendChild(cancel);
    actions.appendChild(save);

    card.appendChild(input);
    card.appendChild(swatches);
    card.appendChild(actions);
    window.setTimeout(() => input.focus(), 20);
    return card;
  }

  function buildConversationRow(conv, folders) {
    const isCurrent = Boolean(state.currentConv && state.currentConv.key === conv.key);
    const peer = getPeerStatus(conv.key);
    const isMoving = state.movePickerKey === conv.key;
    const isRenaming = state.aliasEditKey === conv.key;
    const row = el('div', 'conv');
    row.draggable = !isRenaming;
    row.setAttribute('data-current', String(isCurrent));
    row.setAttribute('data-missing', String(Boolean(conv.missing)));
    if (isMoving) row.setAttribute('data-keep-tools', 'true');

    row.addEventListener('dragstart', (e) => {
      state.dragConvKey = conv.key;
      row.setAttribute('data-dragging-item', 'true');
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', conv.key);
      }
    });
    row.addEventListener('dragend', () => {
      state.dragConvKey = null;
      row.removeAttribute('data-dragging-item');
      for (const s of ui.shadow.querySelectorAll('[data-drop-over="true"]')) {
        s.removeAttribute('data-drop-over');
      }
    });

    if (isRenaming) {
      const editRow = el('div', 'alias-row');
      editRow.addEventListener('click', (e) => e.stopPropagation());
      const input = el('input', 'text-input');
      input.type = 'text';
      input.value = conv.alias || conv.title;
      input.placeholder = conv.title;
      const ok = el('button', 'icon-btn sm');
      ok.type = 'button';
      ok.appendChild(iconSvg('check', 12));
      const commit = () => saveConversationAlias(conv.key, input.value === conv.title ? '' : input.value);
      ok.addEventListener('click', commit);
      const cancel = el('button', 'icon-btn sm');
      cancel.type = 'button';
      cancel.appendChild(iconSvg('close', 12));
      cancel.addEventListener('click', () => {
        state.aliasEditKey = null;
        lastStructureSig = '';
        renderSpacesContent();
      });
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          commit();
        } else if (e.key === 'Escape') {
          e.stopPropagation();
          cancel.click();
        }
      });
      editRow.appendChild(input);
      editRow.appendChild(ok);
      editRow.appendChild(cancel);
      row.appendChild(editRow);
      window.setTimeout(() => {
        input.focus();
        input.select();
      }, 15);
      return row;
    }

    const main = el('div', 'conv-main');
    if (peer.opened) {
      const ld = el('span', peer.autoActive ? 'live-dot auto' : 'live-dot');
      ld.title = peer.autoActive ? '已在其他标签页打开（自动允许运行中）' : '已在其他标签页打开';
      main.appendChild(ld);
    }
    const display = conv.alias || conv.title;
    const titleEl = el('span', 'conv-title', display);
    titleEl.title = conv.alias ? `${conv.alias}（原标题：${conv.title}）` : conv.title;
    main.appendChild(titleEl);
    if (conv.missing) {
      main.appendChild(el('span', 'conv-tag', '可能失效'));
    }

    const tools = el('div', 'conv-tools');
    tools.addEventListener('click', (e) => e.stopPropagation());

    const mkTool = (ic, tip, fn, extra = {}) => {
      const b = el('button', `icon-btn sm${extra.danger ? ' danger' : ''}`);
      b.type = 'button';
      b.title = tip;
      if (extra.active) b.setAttribute('data-active', 'true');
      b.appendChild(iconSvg(ic, 11.5));
      b.addEventListener('click', fn);
      return b;
    };
    tools.appendChild(
      mkTool('folder', '移动到分区', () => {
        state.movePickerKey = isMoving ? null : conv.key;
        lastStructureSig = '';
        renderSpacesContent();
      }, { active: isMoving })
    );
    tools.appendChild(
      mkTool('pin', conv.pinned ? '取消置顶' : '置顶', () => toggleConversationPin(conv.key), {
        active: conv.pinned,
      })
    );
    tools.appendChild(
      mkTool('edit', '修改备注名', () => {
        state.aliasEditKey = conv.key;
        state.movePickerKey = null;
        lastStructureSig = '';
        renderSpacesContent();
      })
    );
    tools.appendChild(
      mkTool('external', '新标签页打开', () => navigateToConversation(conv, true))
    );
    tools.appendChild(
      mkTool('trash', '从本地索引移除', () => removeConversationRecord(conv.key), { danger: true })
    );
    main.appendChild(tools);
    row.appendChild(main);

    row.addEventListener('click', (e) => {
      navigateToConversation(conv, Boolean(e.metaKey || e.ctrlKey));
    });
    row.addEventListener('auxclick', (e) => {
      if (e.button === 1) {
        e.preventDefault();
        navigateToConversation(conv, true);
      }
    });

    if (isMoving) {
      const bar = el('div', 'move-bar');
      bar.addEventListener('click', (e) => e.stopPropagation());
      for (const f of folders) {
        const chip = el('button', 'chip');
        chip.type = 'button';
        chip.setAttribute('data-active', String(conv.folderId === f.id));
        const dot = el('span', 'c-dot');
        dot.style.background = f.color;
        chip.appendChild(dot);
        chip.appendChild(el('span', '', f.name));
        chip.addEventListener('click', () => assignConversationFolder(conv.key, f.id));
        bar.appendChild(chip);
      }
      if (conv.folderId) {
        const un = el('button', 'chip', '移回未分类');
        un.type = 'button';
        un.addEventListener('click', () => assignConversationFolder(conv.key, ''));
        bar.appendChild(un);
      }
      row.appendChild(bar);
    }
    return row;
  }

  function bindDropTarget(sectionEl, targetFolderId) {
    sectionEl.addEventListener('dragover', (e) => {
      if (!state.dragConvKey) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
      sectionEl.setAttribute('data-drop-over', 'true');
    });
    sectionEl.addEventListener('dragleave', (e) => {
      if (!sectionEl.contains(e.relatedTarget)) {
        sectionEl.removeAttribute('data-drop-over');
      }
    });
    sectionEl.addEventListener('drop', (e) => {
      e.preventDefault();
      sectionEl.removeAttribute('data-drop-over');
      const key = state.dragConvKey || (e.dataTransfer && e.dataTransfer.getData('text/plain'));
      state.dragConvKey = null;
      if (key) assignConversationFolder(key, targetFolderId);
    });
  }

  function buildSection({ id, name, color, icon, collapsed, items, folders, onToggle, headTools, dropFolderId }) {
    const sec = el('section', 'section');
    sec.setAttribute('data-collapsed', String(Boolean(collapsed)));
    if (id) sec.setAttribute('data-folder-section', id);
    if (dropFolderId !== undefined) bindDropTarget(sec, dropFolderId);

    const head = el('div', 'sec-head');
    const chev = el('span', 'sec-chev');
    chev.appendChild(iconSvg('chevronDown', 12));
    head.appendChild(chev);
    if (color) {
      const dot = el('span', 'c-dot');
      dot.style.background = color;
      head.appendChild(dot);
    } else if (icon) {
      const ic = iconSvg(icon, 12);
      ic.style.color = 'var(--muted)';
      ic.style.flex = 'none';
      head.appendChild(ic);
    }
    head.appendChild(el('span', 'sec-name', name));
    head.appendChild(el('span', 'sec-count', String(items.length)));

    if (headTools && headTools.length > 0) {
      const wrap = el('div', 'sec-tools');
      wrap.addEventListener('click', (e) => e.stopPropagation());
      for (const t of headTools) {
        if (t.getAttribute('data-confirm') === 'true') head.setAttribute('data-keep-tools', 'true');
        wrap.appendChild(t);
      }
      head.appendChild(wrap);
    }
    head.addEventListener('click', onToggle);

    const collapse = el('div', 'sec-collapse');
    const inner = el('div', 'sec-inner');
    if (items.length === 0) {
      inner.appendChild(el('div', 'empty-tip', '拖入对话或通过上方卡片归类'));
    } else {
      const list = el('div', 'conv-list');
      for (const c of items) list.appendChild(buildConversationRow(c, folders));
      inner.appendChild(list);
    }
    collapse.appendChild(inner);
    sec.appendChild(head);
    sec.appendChild(collapse);
    return sec;
  }

  function renderSpacesContent() {
    if (!ui) return;
    const acc = state.accountData;
    const folders = [...acc.folders].sort((a, b) => a.order - b.order);
    const allConvs = Object.values(acc.conversations).sort((a, b) => {
      const va = Math.max(state.visits[a.key] || 0, a.updatedAt || 0);
      const vb = Math.max(state.visits[b.key] || 0, b.updatedAt || 0);
      return vb - va;
    });

    // 顶部“当前对话”一键归类卡片
    while (ui.currentSlot.firstChild) ui.currentSlot.removeChild(ui.currentSlot.firstChild);
    if (state.currentConv) {
      const curRec = acc.conversations[state.currentConv.key] || {
        key: state.currentConv.key,
        title: getCurrentPageTitle(state.currentConv.key),
        alias: '',
        folderId: '',
        pinned: false,
      };
      const card = el('div', 'cur-card');
      const top = el('div', 'cur-top');
      const meta = el('div', 'cur-meta');
      meta.appendChild(el('span', 'cur-kicker', '当前对话'));
      meta.appendChild(el('span', 'cur-title', curRec.alias || curRec.title));
      const pinBtn = el('button', 'icon-btn sm');
      pinBtn.type = 'button';
      pinBtn.title = curRec.pinned ? '取消置顶' : '置顶当前对话';
      pinBtn.setAttribute('data-active', String(Boolean(curRec.pinned)));
      pinBtn.appendChild(iconSvg('pin', 12));
      pinBtn.addEventListener('click', () => toggleConversationPin(curRec.key));
      top.appendChild(meta);
      top.appendChild(pinBtn);

      const chips = el('div', 'chips');
      for (const f of folders) {
        const chip = el('button', 'chip');
        chip.type = 'button';
        const active = curRec.folderId === f.id;
        chip.setAttribute('data-active', String(active));
        const dot = el('span', 'c-dot');
        dot.style.background = f.color;
        chip.appendChild(dot);
        chip.appendChild(el('span', '', f.name));
        chip.addEventListener('click', () => assignConversationFolder(curRec.key, active ? '' : f.id));
        chips.appendChild(chip);
      }
      const addChip = el('button', 'chip');
      addChip.type = 'button';
      addChip.appendChild(iconSvg('plus', 11));
      addChip.appendChild(el('span', '', '新分区'));
      addChip.addEventListener('click', () => {
        state.folderForm = {
          mode: 'create',
          name: '',
          color: FOLDER_COLORS[folders.length % FOLDER_COLORS.length],
          assignCurrent: true,
        };
        lastStructureSig = '';
        renderSpacesContent();
      });
      chips.appendChild(addChip);

      card.appendChild(top);
      card.appendChild(chips);
      ui.currentSlot.appendChild(card);
    }

    while (ui.spacesDynamic.firstChild) ui.spacesDynamic.removeChild(ui.spacesDynamic.firstChild);

    if (state.pendingImport) {
      const card = el('div', 'inline-card');
      const fCount = state.pendingImport.folders.length;
      const cCount = Object.keys(state.pendingImport.conversations).length;
      card.appendChild(el('div', 'row-label', `准备导入 ${fCount} 个分区、${cCount} 条对话`));
      const row = el('div', 'btn-row');
      const cancel = el('button', 'btn', '取消');
      cancel.type = 'button';
      cancel.addEventListener('click', () => {
        state.pendingImport = null;
        renderSpacesContent();
      });
      const replace = el('button', 'btn danger', '覆盖当前');
      replace.type = 'button';
      replace.addEventListener('click', () => applyPendingImport('replace'));
      const merge = el('button', 'btn primary', '合并导入');
      merge.type = 'button';
      merge.addEventListener('click', () => applyPendingImport('merge'));
      row.appendChild(cancel);
      row.appendChild(replace);
      row.appendChild(merge);
      card.appendChild(row);
      ui.spacesDynamic.appendChild(card);
    }

    if (state.folderForm) {
      ui.spacesDynamic.appendChild(buildFolderFormCard());
    }

    const q = normalizeText(state.searchQuery).toLowerCase();
    const matchesConv = (c, folderName = '') => {
      if (!q) return true;
      return (
        c.title.toLowerCase().includes(q) ||
        (c.alias && c.alias.toLowerCase().includes(q)) ||
        folderName.toLowerCase().includes(q)
      );
    };

    const pinned = allConvs.filter((c) => c.pinned && matchesConv(c));
    if (pinned.length > 0) {
      ui.spacesDynamic.appendChild(
        buildSection({
          id: '__pinned',
          name: '已置顶',
          icon: 'pin',
          collapsed: false,
          items: pinned,
          folders,
          onToggle: () => {},
        })
      );
    }

    folders.forEach((f, idx) => {
      const folderMatched = q && f.name.toLowerCase().includes(q);
      const items = allConvs.filter(
        (c) => c.folderId === f.id && (folderMatched || matchesConv(c, f.name))
      );
      if (q && !folderMatched && items.length === 0) return;

      const tools = [];
      const mk = (ic, tip, fn, opts = {}) => {
        const b = el('button', `icon-btn sm${opts.danger ? ' danger' : ''}`);
        b.type = 'button';
        b.title = tip;
        if (opts.confirm) b.setAttribute('data-confirm', 'true');
        b.appendChild(iconSvg(ic, 11));
        b.addEventListener('click', fn);
        return b;
      };
      if (items.length > 0) {
        tools.push(mk('external', '在新标签页打开本组', () => openFolderInTabs(f.id, items)));
      }
      if (idx > 0) tools.push(mk('up', '上移', () => reorderFolder(f.id, -1)));
      if (idx < folders.length - 1) tools.push(mk('down', '下移', () => reorderFolder(f.id, 1)));
      tools.push(
        mk('edit', '编辑分区', () => {
          state.folderForm = { mode: 'edit', id: f.id, name: f.name, color: f.color };
          lastStructureSig = '';
          renderSpacesContent();
        })
      );
      const delCid = `del_folder_${f.id}`;
      const isConfirming = Boolean(state.confirmAction && state.confirmAction.id === delCid);
      tools.push(
        mk(
          'trash',
          isConfirming ? '再次点击确认删除' : '删除分区',
          () => {
            if (consumeConfirm(delCid, `再点一次删除「${f.name}」（对话移回未分类）`)) {
              deleteFolder(f.id);
            }
          },
          { danger: true, confirm: isConfirming }
        )
      );

      ui.spacesDynamic.appendChild(
        buildSection({
          id: f.id,
          name: f.name,
          color: f.color,
          collapsed: q ? false : f.collapsed,
          items,
          folders,
          headTools: tools,
          dropFolderId: f.id,
          onToggle: () => toggleFolderCollapsed(f.id),
        })
      );
    });

    const uncat = allConvs.filter((c) => !c.folderId && matchesConv(c));
    if (!q || uncat.length > 0) {
      ui.spacesDynamic.appendChild(
        buildSection({
          id: '__uncat',
          name: '未分类',
          icon: 'folder',
          collapsed: q ? false : state.uncatCollapsed,
          items: uncat,
          folders,
          dropFolderId: '',
          onToggle: () => {
            state.uncatCollapsed = !state.uncatCollapsed;
            const sec = ui.shadow.querySelector('[data-folder-section="__uncat"]');
            if (sec) sec.setAttribute('data-collapsed', String(state.uncatCollapsed));
          },
        })
      );
    }

    if (folders.length === 0 && allConvs.length === 0 && !state.folderForm) {
      ui.spacesDynamic.appendChild(
        el('div', 'empty-tip', '点右上角 + 创建第一个分区，打开左侧栏或进入对话后会自动收集标题。')
      );
    }
  }

  function renderDynamicUI() {
    if (!ui || !ui.host.isConnected) return;
    const statusKey = !state.enabled ? 'off' : state.tabPaused ? 'paused' : 'on';
    ui.shell.setAttribute('data-theme', state.darkTheme ? 'dark' : 'light');
    ui.shell.setAttribute('data-status', statusKey);
    ui.shell.setAttribute('data-open', String(state.drawerOpen));
    ui.shell.setAttribute('data-tab', state.activeTab);
    ui.shell.setAttribute('data-side', state.handlePos.side);

    ui.handleCount.textContent = state.approvedCount > 0 ? String(state.approvedCount) : '';
    ui.handle.classList.toggle('has-count', state.approvedCount > 0);
    ui.edgeFlash.textContent = state.edgeFlash || '';
    ui.edgeFlash.setAttribute('data-show', String(Boolean(state.edgeFlash && !state.drawerOpen)));

    ui.acctLabel.textContent = state.accountLabel;
    ui.pinBtn.setAttribute('data-active', String(state.drawerPinned));
    ui.pinBtn.title = state.drawerPinned ? '取消钉住抽屉' : '钉住抽屉';
    ui.tabAutoCount.textContent = String(state.approvedCount);
    ui.tabAutoCount.hidden = state.approvedCount === 0;

    ui.stApproved.v.textContent = String(state.approvedCount);
    ui.stSkipped.v.textContent = String(state.skippedCount);
    const eng = state.heartbeatMode === 'worker' ? 'Worker' : 'Timer';
    ui.stEngine.v.textContent = state.lockHeld ? `${eng}+Lock` : eng;
    ui.stEngine.l.textContent = `后台补帧 ${state.bgRafFlushes}`;

    ui.swEnabled.sw.setAttribute('aria-checked', String(state.enabled));
    ui.swTabPaused.sw.setAttribute('aria-checked', String(state.tabPaused));
    ui.swUnsafe.sw.setAttribute('aria-checked', String(state.allowUnsafe));
    ui.swKeepAlive.sw.setAttribute('aria-checked', String(state.keepAliveRender));
    ui.swKeepAlive.subEl.textContent = state.keepAliveRender
      ? state.visibilityPatched && state.rafPatched
        ? '已注入可见性与 rAF 代理'
        : '部分受限（已启用降级）'
      : '已关闭，后台可能暂停渲染';

    ui.swAudio.sw.setAttribute('aria-checked', String(state.audioKeepAlive));
    const audioLabels = {
      off: '可选：抗浏览器深度休眠',
      armed: '等待页内任意点击后激活',
      active: '静音通道运行中',
      unsupported: '当前环境不支持',
    };
    ui.swAudio.subEl.textContent = audioLabels[state.audioState] || audioLabels.off;
    ui.swHover.sw.setAttribute('aria-checked', String(state.hoverOpen));
    ui.swDebug.sw.setAttribute('aria-checked', String(state.debug));

    ui.footRight.textContent = state.tabPaused ? '恢复本页自动允许' : '暂停本页自动允许';
    ui.toast.textContent = state.toast || '';
    ui.toast.setAttribute('data-show', String(Boolean(state.toast)));
  }

  function renderAutoHistory() {
    if (!ui) return;
    while (ui.histList.firstChild) ui.histList.removeChild(ui.histList.firstChild);
    if (state.history.length === 0) {
      ui.histBox.hidden = true;
      return;
    }
    ui.histBox.hidden = false;
    for (const item of state.history) {
      const line = el('div', 'hist-item');
      line.appendChild(
        el('span', `hist-tag ${item.kind}`, `${item.bg ? '后台' : '前台'}${item.kind === 'allow' ? '允许' : '跳过'}`)
      );
      line.appendChild(el('span', 'hist-title', item.title));
      line.appendChild(el('span', '', formatTime(item.at)));
      line.title = `${item.title} · ${item.detail}`;
      ui.histList.appendChild(line);
    }
  }

  function computeStructureSig() {
    const peers = Array.from(state.peerTabs.values())
      .filter((p) => p.acctKey === state.accountKey && p.convKey)
      .map((p) => `${p.convKey}:${p.autoActive ? 1 : 0}`)
      .sort()
      .join(',');
    const fSig = state.accountData.folders
      .map((f) => `${f.id}:${f.name}:${f.color}:${f.order}:${f.collapsed ? 1 : 0}`)
      .join('|');
    const cSig = Object.values(state.accountData.conversations)
      .map((c) => `${c.key}:${c.folderId}:${c.pinned ? 1 : 0}:${c.alias}:${c.title}:${c.missing ? 1 : 0}`)
      .sort()
      .join('|');
    return `${state.accountKey}#${state.currentConv ? state.currentConv.key : ''}#${state.activeTab}#${state.history.length}#${peers}#${fSig}#${cSig}`;
  }

  function renderUI() {
    if (!ui || !ui.host.isConnected) return;
    renderDynamicUI();
    if (!state.drawerOpen) return;
    const sig = computeStructureSig();
    if (sig === lastStructureSig) return;
    renderAutoHistory();
    if (state.folderForm || state.aliasEditKey) return;
    lastStructureSig = sig;
    renderSpacesContent();
  }

  // ===== 10. 状态切换、跨标签页同步与初始化 =====

  function applyEnabled(val, src) {
    const next = Boolean(val);
    if (state.enabled === next) return;
    state.enabled = next;
    if (!next) {
      clearPendingClicks();
      handoffRafQueueToNative();
    } else {
      buttonRecords = new WeakMap();
      if (!state.tabPaused) scheduleScan(true);
    }
    syncKeepAliveLock();
    ensureAudioKeepAlive(false);
    broadcastPresence(false);
    registerMenus();
    renderDynamicUI();
    log(`全局自动允许已${src}为：${next ? '开' : '关'}`);
  }

  function applyAllowUnsafe(val) {
    const next = Boolean(val);
    if (state.allowUnsafe === next) return;
    state.allowUnsafe = next;
    skippedBanners = new WeakMap();
    state.skippedCount = 0;
    if (isEffectivelyEnabled()) scheduleScan(true);
    registerMenus();
    renderDynamicUI();
  }

  function applyKeepAliveRender(val) {
    const next = Boolean(val);
    if (state.keepAliveRender === next) return;
    state.keepAliveRender = next;
    if (!next) handoffRafQueueToNative();
    else if (isRealTabHidden() && isEffectivelyEnabled()) {
      migrateNativeRafToBackground();
      flushBackgroundRafQueue();
      scheduleScan(true);
    }
    syncKeepAliveLock();
    registerMenus();
    renderDynamicUI();
  }

  function applyAudioKeepAlive(val, fromGesture = false) {
    const next = Boolean(val);
    if (state.audioKeepAlive === next) return;
    state.audioKeepAlive = next;
    ensureAudioKeepAlive(fromGesture);
    renderDynamicUI();
  }

  function toggleEnabled() {
    const next = !state.enabled;
    saveRaw(STORAGE_KEYS.enabled, next);
    applyEnabled(next, '切换');
  }

  function toggleTabPaused() {
    state.tabPaused = !state.tabPaused;
    saveSession(SESSION_KEYS.tabPaused, String(state.tabPaused));
    if (state.tabPaused) {
      clearPendingClicks();
      handoffRafQueueToNative();
    } else if (state.enabled) {
      buttonRecords = new WeakMap();
      scheduleScan(true);
    }
    syncKeepAliveLock();
    ensureAudioKeepAlive(false);
    broadcastPresence(false);
    registerMenus();
    renderDynamicUI();
  }

  function toggleAllowUnsafe() {
    const next = !state.allowUnsafe;
    saveRaw(STORAGE_KEYS.allowUnsafe, next);
    applyAllowUnsafe(next);
  }

  function toggleKeepAliveRender() {
    const next = !state.keepAliveRender;
    saveRaw(STORAGE_KEYS.keepAliveRender, next);
    applyKeepAliveRender(next);
  }

  function toggleAudioKeepAlive() {
    const next = !state.audioKeepAlive;
    saveRaw(STORAGE_KEYS.audioKeepAlive, next);
    applyAudioKeepAlive(next, true);
  }

  function toggleHoverOpen() {
    state.hoverOpen = !state.hoverOpen;
    saveRaw(STORAGE_KEYS.hoverOpen, state.hoverOpen);
    renderDynamicUI();
  }

  function toggleDebug() {
    state.debug = !state.debug;
    saveRaw(STORAGE_KEYS.debug, state.debug, false);
    renderDynamicUI();
  }

  function handleSyncedStorage(key, value) {
    if (key === STORAGE_KEYS.enabled) applyEnabled(value, '同步');
    else if (key === STORAGE_KEYS.allowUnsafe) applyAllowUnsafe(value);
    else if (key === STORAGE_KEYS.keepAliveRender) applyKeepAliveRender(value);
    else if (key === STORAGE_KEYS.audioKeepAlive) applyAudioKeepAlive(value, false);
    else if (key === STORAGE_KEYS.hoverOpen) {
      state.hoverOpen = Boolean(value);
      renderDynamicUI();
    } else if (key === STORAGE_KEYS.spaces) {
      const store = normalizeStore(value);
      state.accountData = store.accounts[state.accountKey]
        ? mergeAccountData(store.accounts[state.accountKey], null)
        : emptyAccount(state.accountLabel);
      lastStructureSig = '';
      renderUI();
    }
  }

  function setupSync() {
    if (typeof GM_addValueChangeListener === 'function') {
      for (const key of [
        STORAGE_KEYS.enabled,
        STORAGE_KEYS.allowUnsafe,
        STORAGE_KEYS.keepAliveRender,
        STORAGE_KEYS.audioKeepAlive,
        STORAGE_KEYS.hoverOpen,
        STORAGE_KEYS.spaces,
      ]) {
        try {
          GM_addValueChangeListener(key, (_n, _o, newVal, remote) => {
            if (remote !== false) handleSyncedStorage(key, newVal);
          });
        } catch {}
      }
    }
    if (typeof BroadcastChannel === 'function') {
      try {
        syncChannel = new BroadcastChannel(SYNC_CHANNEL_NAME);
        syncChannel.onmessage = (e) => {
          const msg = e && e.data;
          if (!msg || typeof msg.type !== 'string') return;
          if (msg.type === 'storage') {
            handleSyncedStorage(msg.key, msg.value);
          } else if (msg.type === 'presence' && msg.tabId && msg.tabId !== TAB_ID) {
            state.peerTabs.set(msg.tabId, {
              acctKey: msg.acctKey || '',
              convKey: msg.convKey || '',
              autoActive: Boolean(msg.autoActive),
              ts: Number(msg.ts) || Date.now(),
            });
            if (msg.askPeers) broadcastPresence(false);
            if (state.drawerOpen && state.activeTab === 'spaces') renderUI();
          } else if (msg.type === 'presence-bye' && msg.tabId) {
            if (state.peerTabs.delete(msg.tabId) && state.drawerOpen && state.activeTab === 'spaces') {
              renderUI();
            }
          }
        };
      } catch {
        syncChannel = null;
      }
    }
    window.addEventListener('storage', (e) => {
      if (!e || typeof e.key !== 'string' || e.newValue === null) return;
      try {
        handleSyncedStorage(e.key, JSON.parse(e.newValue));
      } catch {
        handleSyncedStorage(e.key, e.newValue);
      }
    });
  }

  function registerMenus() {
    if (typeof GM_registerMenuCommand !== 'function') return;
    if (typeof GM_unregisterMenuCommand === 'function') {
      for (const id of menuCommandIds) {
        try {
          GM_unregisterMenuCommand(id);
        } catch {}
      }
      menuCommandIds = [];
    } else if (menuCommandIds.length > 0) {
      return;
    }
    menuCommandIds.push(
      GM_registerMenuCommand('打开 / 收起工作区抽屉 (Alt+K)', () => setDrawerOpen(!state.drawerOpen)),
      GM_registerMenuCommand(`全局自动允许：${state.enabled ? '开' : '关'}`, toggleEnabled),
      GM_registerMenuCommand(
        `当前标签页：${state.tabPaused ? '已暂停（点击恢复）' : '运行中（点击暂停）'}`,
        toggleTabPaused
      ),
      GM_registerMenuCommand(`后台渲染保活：${state.keepAliveRender ? '开' : '关'}`, toggleKeepAliveRender),
      GM_registerMenuCommand(`潜在风险卡片：${state.allowUnsafe ? '允许' : '跳过'}`, toggleAllowUnsafe)
    );
  }

  function initDom() {
    if (domInitialized) return;
    domInitialized = true;

    setupSync();
    refreshAccountContext();
    hookHistoryApi();
    registerMenus();
    if (CONFIG.showDrawer) ensureUI();

    const observer = new MutationObserver((mutations) => {
      if (!isEffectivelyEnabled()) return;
      for (const m of mutations) {
        if (ui && ui.host && (m.target === ui.host || ui.host.contains(m.target))) continue;
        scheduleScan(false);
        return;
      }
    });
    const root = document.documentElement || document.body;
    if (root) {
      observer.observe(root, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['disabled', 'aria-disabled', 'class', 'hidden', 'inert', 'style'],
      });
    }

    if (document.body) {
      themeObserver = new MutationObserver(() => {
        const nextDark = detectDarkTheme();
        if (nextDark !== state.darkTheme) {
          state.darkTheme = nextDark;
          renderDynamicUI();
        }
      });
      themeObserver.observe(document.body, {
        attributes: true,
        attributeFilter: ['class', 'style', 'data-theme'],
      });
    }

    document.addEventListener('click', () => {
      if (state.drawerOpen && !state.drawerPinned) setDrawerOpen(false);
    });
    document.addEventListener('keydown', (e) => {
      if (e.altKey && !e.ctrlKey && !e.metaKey && e.code === 'KeyK') {
        e.preventDefault();
        setDrawerOpen(!state.drawerOpen);
        if (state.drawerOpen && state.activeTab === 'spaces' && ui) {
          window.setTimeout(() => ui.searchInput.focus(), 60);
        }
        return;
      }
      if (e.key === 'Escape' && state.drawerOpen) {
        if (state.folderForm || state.aliasEditKey || state.movePickerKey || state.pendingImport) {
          state.folderForm = null;
          state.aliasEditKey = null;
          state.movePickerKey = null;
          state.pendingImport = null;
          lastStructureSig = '';
          renderSpacesContent();
        } else if (!state.drawerPinned) {
          setDrawerOpen(false);
        }
      }
    });

    const onWake = () => {
      handoffRafQueueToNative();
      if (window.location.href !== lastHref) handleRouteChange();
      if (isEffectivelyEnabled()) scheduleScan(true);
    };
    window.addEventListener('focus', onWake);
    window.addEventListener('pageshow', (e) => {
      if (e && e.persisted) {
        startHeartbeat();
        syncKeepAliveLock();
        broadcastPresence(true);
      }
      onWake();
    });
    window.addEventListener('pagehide', () => {
      stopHeartbeat();
      releaseKeepAliveLock();
      broadcastBye();
    });
    window.addEventListener('beforeunload', () => {
      stopHeartbeat();
      releaseKeepAliveLock();
      stopAudioKeepAlive();
      broadcastBye();
      if (themeObserver) themeObserver.disconnect();
      if (syncChannel) {
        try {
          syncChannel.close();
        } catch {}
      }
    });

    startHeartbeat();
    syncKeepAliveLock();
    if (state.audioKeepAlive) {
      ensureAudioKeepAlive(false);
      bindAudioUnlockGesture();
    }
    ensureCurrentConversationTracked();
    syncSidebarConversations();
    window.setTimeout(() => {
      refreshAccountContext();
      ensureCurrentConversationTracked();
      syncSidebarConversations();
    }, 1500);
    broadcastPresence(true);
    if (state.drawerPinned) setDrawerOpen(true);
    scheduleScan(true);
    log(`v${VERSION} 已启动（账号=${state.accountLabel}, visibility=${state.visibilityPatched}, rAF=${state.rafPatched}）`);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initDom, { once: true });
  } else {
    initDom();
  }
})();
