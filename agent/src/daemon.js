'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { getConfigPath } = require('./config');

function getTunnelsDir() {
  return path.join(path.dirname(getConfigPath()), 'tunnels');
}

function ensureTunnelsDir() {
  const dir = getTunnelsDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {}
  return dir;
}

function getTunnelRecordPath(tunnelId) {
  return path.join(getTunnelsDir(), `${tunnelId}.json`);
}

function saveTunnelRecord(record) {
  if (!record || !record.tunnelId) {
    throw new Error('tunnelId is required to save tunnel record');
  }
  const dir = ensureTunnelsDir();
  const target = path.join(dir, `${record.tunnelId}.json`);
  const tmpPath = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmpPath, target);
  try {
    fs.chmodSync(target, 0o600);
  } catch {}
  return target;
}

function removeTunnelRecord(tunnelId) {
  if (!tunnelId) return;
  const target = getTunnelRecordPath(tunnelId);
  try {
    if (fs.existsSync(target)) fs.unlinkSync(target);
  } catch {}
}

function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

function listActiveTunnels() {
  const dir = getTunnelsDir();
  if (!fs.existsSync(dir)) return [];

  const entries = fs.readdirSync(dir);
  const active = [];

  for (const name of entries) {
    if (!name.endsWith('.json')) continue;
    const fullPath = path.join(dir, name);
    let record;
    try {
      record = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
    } catch {
      try {
        fs.unlinkSync(fullPath);
      } catch {}
      continue;
    }

    if (!record || !record.tunnelId || !isPidAlive(record.pid)) {
      try {
        fs.unlinkSync(fullPath);
      } catch {}
      continue;
    }
    active.push(record);
  }

  active.sort((a, b) => String(a.startedAt || '').localeCompare(String(b.startedAt || '')));
  return active;
}

function resolveTunnelRecord(target) {
  const active = listActiveTunnels();
  if (active.length === 0) {
    throw new Error('当前没有运行中的后台隧道。');
  }

  const trimmed = String(target || '').trim().toLowerCase();
  if (!trimmed) {
    if (active.length === 1) return active[0];
    const ids = active.map((r) => r.tunnelId).join(', ');
    throw new Error(`当前有 ${active.length} 个运行中的后台隧道，请指定隧道 ID（可用: ${ids}）`);
  }

  const exact = active.find((r) => String(r.tunnelId).toLowerCase() === trimmed);
  if (exact) return exact;

  const matched = active.filter((r) => String(r.tunnelId).toLowerCase().startsWith(trimmed));
  if (matched.length === 1) return matched[0];
  if (matched.length > 1) {
    throw new Error(
      `隧道 ID 前缀 "${target}" 匹配到多个隧道: ${matched.map((r) => r.tunnelId).join(', ')}`
    );
  }
  throw new Error(`未找到运行中的后台隧道 "${target}"。可用: ${active.map((r) => r.tunnelId).join(', ')}`);
}

async function stopDaemonTunnel(record, options = {}) {
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 4000;
  const pid = Number(record.pid);

  if (isPidAlive(pid)) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch (err) {
      if (err && err.code !== 'ESRCH') throw err;
    }

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!isPidAlive(pid)) break;
      await new Promise((r) => setTimeout(r, 50));
    }

    if (isPidAlive(pid)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
      const killDeadline = Date.now() + 500;
      while (Date.now() < killDeadline && isPidAlive(pid)) {
        await new Promise((r) => setTimeout(r, 50));
      }
    }
  }

  removeTunnelRecord(record.tunnelId);
}

function spawnDaemonAgent({ cliPath, relay, key, cwd, shell, ttlMs, skillsEnabled = true, resumeToken = '', timeoutMs = 15000 }) {
  const dir = ensureTunnelsDir();
  const logFile = path.join(
    dir,
    `daemon-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.log`
  );
  const logFd = fs.openSync(logFile, 'a', 0o600);
  try {
    fs.chmodSync(logFile, 0o600);
  } catch {}

  const env = {
    ...process.env,
    CHAT_AGENT_DAEMON_RELAY: relay,
    CHAT_AGENT_REGISTER_KEY: key,
    CHAT_AGENT_DAEMON_CWD: path.resolve(cwd || process.cwd()),
    CHAT_AGENT_DAEMON_LOG_FILE: logFile,
  };
  if (shell) {
    env.CHAT_AGENT_DAEMON_SHELL = shell;
  } else {
    delete env.CHAT_AGENT_DAEMON_SHELL;
  }
  if (ttlMs !== null && ttlMs !== undefined) {
    env.CHAT_AGENT_DAEMON_TTL_MS = String(ttlMs);
  } else {
    delete env.CHAT_AGENT_DAEMON_TTL_MS;
  }
  if (skillsEnabled === false) {
    env.CHAT_AGENT_DAEMON_NO_SKILLS = '1';
  } else {
    delete env.CHAT_AGENT_DAEMON_NO_SKILLS;
  }
  if (resumeToken && /^rt_[0-9a-f]{8}_[0-9a-f]{32}$/.test(String(resumeToken).trim())) {
    env.CHAT_AGENT_DAEMON_RESUME_TOKEN = String(resumeToken).trim();
  } else {
    delete env.CHAT_AGENT_DAEMON_RESUME_TOKEN;
  }

  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, '__daemon'], {
      detached: true,
      stdio: ['ignore', logFd, logFd, 'ipc'],
      env,
    });

    let settled = false;
    const finish = (err, data) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.removeAllListeners('message');
      child.removeAllListeners('error');
      child.removeAllListeners('exit');
      try {
        fs.closeSync(logFd);
      } catch {}
      if (err) {
        try {
          if (child.connected) child.disconnect();
        } catch {}
        try {
          if (isPidAlive(child.pid)) process.kill(child.pid, 'SIGTERM');
        } catch {}
        reject(err);
      } else {
        try {
          if (child.connected) child.disconnect();
        } catch {}
        child.unref();
        resolve(data);
      }
    };

    const timer = setTimeout(() => {
      finish(new Error(`后台隧道启动超时 (${timeoutMs}ms)，可查看日志: ${logFile}`));
    }, timeoutMs);

    child.on('message', (msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'ready') {
        finish(null, msg.data);
      } else if (msg.type === 'error') {
        finish(new Error(msg.message || '后台隧道启动失败'));
      }
    });

    child.on('error', (err) => {
      finish(new Error(`无法启动后台进程: ${err.message}`));
    });

    child.on('exit', (code, signal) => {
      finish(
        new Error(
          `后台进程提前退出 (code=${code ?? 'null'}, signal=${signal ?? 'null'})，可查看日志: ${logFile}`
        )
      );
    });
  });
}

module.exports = {
  ensureTunnelsDir,
  getTunnelRecordPath,
  getTunnelsDir,
  isPidAlive,
  listActiveTunnels,
  removeTunnelRecord,
  resolveTunnelRecord,
  saveTunnelRecord,
  spawnDaemonAgent,
  stopDaemonTunnel,
};
