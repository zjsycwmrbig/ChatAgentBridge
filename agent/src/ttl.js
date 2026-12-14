'use strict';

const MAX_SET_TIMEOUT_MS = 2147483647; // 2^31 - 1 (~24.85 days)
const MIN_TTL_MS = 1000;
const MAX_TTL_MS = 365 * 24 * 60 * 60 * 1000;

const UNIT_MS = {
  s: 1000,
  m: 60 * 1000,
  h: 60 * 60 * 1000,
  d: 24 * 60 * 60 * 1000,
};

function parseDuration(input) {
  if (typeof input === 'number') {
    if (!Number.isFinite(input) || input < MIN_TTL_MS || input > MAX_TTL_MS) {
      throw new Error(`无效的生存期 "${input}"，有效范围为 1s 至 365d`);
    }
    return Math.round(input);
  }

  const raw = String(input ?? '').trim();
  if (!raw) {
    throw new Error('生存期不能为空，请使用带单位的时长（如 30m、2h、1h30m、1d）');
  }

  const normalized = raw.replace(/\s+/g, '').toLowerCase();
  const tokenRe = /(\d+(?:\.\d+)?)(d|h|m|s)/g;
  let totalMs = 0;
  let consumed = 0;
  let match;

  while ((match = tokenRe.exec(normalized)) !== null) {
    if (match.index !== consumed) {
      throw new Error(`无效的生存期 "${input}"，请使用带单位的时长（如 30m、2h、1h30m、1d）`);
    }
    consumed = tokenRe.lastIndex;
    const value = Number(match[1]);
    const unit = match[2];
    if (!Number.isFinite(value) || value <= 0) {
      throw new Error(`无效的生存期 "${input}"，时长必须大于 0`);
    }
    totalMs += value * UNIT_MS[unit];
  }

  if (consumed !== normalized.length || totalMs <= 0) {
    throw new Error(`无效的生存期 "${input}"，请使用带单位的时长（如 30m、2h、1h30m、1d）`);
  }

  const rounded = Math.round(totalMs);
  if (rounded < MIN_TTL_MS) {
    throw new Error(`生存期不能小于 1s（收到 "${input}"）`);
  }
  if (rounded > MAX_TTL_MS) {
    throw new Error(`生存期不能超过 365d（收到 "${input}"）`);
  }
  return rounded;
}

function formatDuration(ms) {
  if (!Number.isFinite(ms)) return '无限制';
  if (ms <= 0) return '已到期';

  const totalSeconds = Math.ceil(ms / 1000);
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (days > 0) {
    return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  }
  if (hours > 0) {
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  }
  if (minutes > 0) {
    return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  }
  return `${seconds}s`;
}

function formatLocalTime(isoOrDate) {
  if (!isoOrDate) return '无限制';
  const d = isoOrDate instanceof Date ? isoOrDate : new Date(isoOrDate);
  if (Number.isNaN(d.getTime())) return String(isoOrDate);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function scheduleLongTimeout(callback, delayMs, options = {}) {
  const targetTime = Date.now() + Math.max(0, Number(delayMs) || 0);
  let timer = null;
  let cancelled = false;

  const arm = () => {
    if (cancelled) return;
    const remaining = targetTime - Date.now();
    if (remaining <= 0) {
      timer = null;
      callback();
      return;
    }
    const step = Math.min(remaining, MAX_SET_TIMEOUT_MS);
    timer = setTimeout(() => {
      timer = null;
      arm();
    }, step);
    if (options.unref && typeof timer.unref === 'function') {
      timer.unref();
    }
  };

  arm();

  return {
    cancel() {
      cancelled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}

module.exports = {
  MAX_SET_TIMEOUT_MS,
  MAX_TTL_MS,
  MIN_TTL_MS,
  formatDuration,
  formatLocalTime,
  parseDuration,
  scheduleLongTimeout,
};
