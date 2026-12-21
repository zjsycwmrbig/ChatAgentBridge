'use strict';

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');
const {
  getConfigPath,
  getConfiguredKey,
  getConfiguredRelay,
} = require('./config');
const {
  isPidAlive,
  listActiveTunnels,
  resolveTunnelRecord,
  spawnDaemonAgent,
  stopDaemonTunnel,
} = require('./daemon');
const {
  discoverAntigravitySkills,
  resolveSkillFilePath,
} = require('./skills');
const { parseDuration } = require('./ttl');

const DEFAULT_BRIDGE_PORT = 17321;
const DEFAULT_BRIDGE_PORT_SPAN = 15;
const MAX_BODY_BYTES = 256 * 1024;
const MAX_SKILL_INLINE_BYTES = 128 * 1024;
const MAX_SAVED_PROJECTS = 20;
const MAX_TUNNEL_HISTORY = 40;
const EXPIRING_SOON_MS = 5 * 60 * 1000;

function getBridgeDir() {
  const dir = path.dirname(getConfigPath());
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {}
  return dir;
}

function getBridgeStatePath() {
  return path.join(getBridgeDir(), 'bridge.json');
}

function getBridgeLogPath() {
  return path.join(getBridgeDir(), 'bridge.log');
}

function getProjectsPath() {
  return path.join(getBridgeDir(), 'projects.json');
}

function getTunnelHistoryPath() {
  return path.join(getBridgeDir(), 'tunnel-history.json');
}

function loadTunnelHistory(historyPath = getTunnelHistoryPath()) {
  if (!historyPath || !fs.existsSync(historyPath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(historyPath, 'utf8'));
    return Array.isArray(parsed) ? parsed.filter((r) => r && r.tunnelId) : [];
  } catch {
    return [];
  }
}

function saveTunnelHistory(records, historyPath = getTunnelHistoryPath()) {
  if (!historyPath) return;
  const sanitized = records.slice(0, MAX_TUNNEL_HISTORY).map((r) => ({
    tunnelId: r.tunnelId,
    token: r.token || '',
    host: r.host || 'local',
    cwd: r.cwd || '',
    mcpUrl: r.mcpUrl || '',
    relay: r.relay || '',
    startedAt: r.startedAt || null,
    expiresAt: r.expiresAt || null,
    ttlMs: r.ttlMs ?? null,
    status: r.status || 'stopped',
    stoppedAt: r.stoppedAt || null,
    updatedAt: r.updatedAt || new Date().toISOString(),
  }));
  const dir = path.dirname(historyPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${historyPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(sanitized, null, 2)}
`, { mode: 0o600 });
  fs.renameSync(tmp, historyPath);
  try {
    fs.chmodSync(historyPath, 0o600);
  } catch {}
}

function enrichTunnelStatus(rec, { isActive, now = Date.now() }) {
  const startedAtMs = rec.startedAt ? Date.parse(rec.startedAt) : NaN;
  const expiresAtMs = rec.expiresAt ? Date.parse(rec.expiresAt) : NaN;
  const hasExpiry = Number.isFinite(expiresAtMs);
  const remainingMs = hasExpiry ? Math.max(0, expiresAtMs - now) : null;
  const uptimeMs = isActive && Number.isFinite(startedAtMs) ? Math.max(0, now - startedAtMs) : null;

  let status;
  let stoppedAt = rec.stoppedAt || null;
  if (isActive) {
    if (hasExpiry && expiresAtMs <= now) status = 'expired';
    else if (hasExpiry && remainingMs <= EXPIRING_SOON_MS) status = 'expiring';
    else status = 'running';
    stoppedAt = null;
  } else {
    if (rec.status === 'stopped') {
      status = 'stopped';
    } else if (hasExpiry && expiresAtMs <= now) {
      status = 'expired';
      stoppedAt = stoppedAt || rec.expiresAt;
    } else {
      status = rec.status === 'error' ? 'error' : 'stopped';
      stoppedAt = stoppedAt || new Date(now).toISOString();
    }
  }

  return {
    tunnelId: rec.tunnelId,
    host: rec.host || 'local',
    cwd: rec.cwd || '',
    mcpUrl: rec.mcpUrl || '',
    relay: rec.relay || '',
    startedAt: rec.startedAt || null,
    expiresAt: rec.expiresAt || null,
    ttlMs: rec.ttlMs ?? null,
    uptimeMs,
    remainingMs: isActive ? remainingMs : (status === 'expired' ? 0 : null),
    status,
    stoppedAt,
    updatedAt: new Date(now).toISOString(),
    hasResumeToken: Boolean(rec.token),
    prompt: isActive ? (rec.prompt || '') : '',
  };
}

function buildTunnelsSnapshot({ listTunnelsFn, historyPath = getTunnelHistoryPath(), now = Date.now() }) {
  const liveRaw = listTunnelsFn() || [];
  const prevHistory = loadTunnelHistory(historyPath);
  const liveMap = new Map();
  const activeList = [];

  const prevById = new Map(prevHistory.map((r) => [r.tunnelId, r]));
  const persistList = [];

  for (const t of liveRaw) {
    if (!t || !t.tunnelId) continue;
    const token = t.token || (prevById.get(t.tunnelId) && prevById.get(t.tunnelId).token) || '';
    const enriched = enrichTunnelStatus({ ...t, token }, { isActive: true, now });
    liveMap.set(enriched.tunnelId, enriched);
    activeList.push(enriched);
    persistList.push({ ...enriched, token });
  }

  const historyList = [];
  const seen = new Set(liveMap.keys());
  for (const old of prevHistory) {
    if (!old || !old.tunnelId || seen.has(old.tunnelId)) continue;
    seen.add(old.tunnelId);
    const enriched = enrichTunnelStatus(old, { isActive: false, now });
    historyList.push(enriched);
    persistList.push({ ...enriched, token: old.token || '' });
  }

  // Persist merged ledger (with server-side token for 0o600 same-credential revival)
  try {
    saveTunnelHistory(persistList, historyPath);
  } catch {}

  const stats = {
    running: 0,
    expiring: 0,
    expired: 0,
    stopped: 0,
    active: activeList.length,
    total: activeList.length + historyList.length,
  };
  for (const item of [...activeList, ...historyList]) {
    if (item.status === 'running') stats.running += 1;
    else if (item.status === 'expiring') stats.expiring += 1;
    else if (item.status === 'expired') stats.expired += 1;
    else stats.stopped += 1;
  }

  return {
    now: new Date(now).toISOString(),
    stats,
    tunnels: activeList,
    history: historyList,
  };
}

function readBridgeState() {
  const statePath = getBridgeStatePath();
  if (!fs.existsSync(statePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(statePath, 'utf8'));
  } catch {
    return null;
  }
}

function writeBridgeState(state) {
  const statePath = getBridgeStatePath();
  const tmp = `${statePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, statePath);
  try {
    fs.chmodSync(statePath, 0o600);
  } catch {}
  return statePath;
}

function removeBridgeState(expectedPid = null) {
  const statePath = getBridgeStatePath();
  if (!fs.existsSync(statePath)) return;
  if (expectedPid !== null) {
    const cur = readBridgeState();
    if (cur && cur.pid && Number(cur.pid) !== Number(expectedPid)) return;
  }
  try {
    fs.unlinkSync(statePath);
  } catch {}
}

function loadSavedProjects() {
  const projPath = getProjectsPath();
  if (!fs.existsSync(projPath)) return [];
  try {
    const list = JSON.parse(fs.readFileSync(projPath, 'utf8'));
    if (!Array.isArray(list)) return [];
    return list.filter((p) => typeof p === 'string' && p.trim());
  } catch {
    return [];
  }
}

function recordSavedProject(dirPath) {
  if (!dirPath) return;
  const resolved = path.resolve(dirPath);
  const existing = loadSavedProjects().filter((p) => p !== resolved);
  const next = [resolved, ...existing].slice(0, MAX_SAVED_PROJECTS);
  const projPath = getProjectsPath();
  const tmp = `${projPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, projPath);
}

function discoverLocalProjectDirs(homeDir = os.homedir()) {
  const roots = ['code', 'projects', 'workspace', 'Desktop'].map((d) => path.join(homeDir, d));
  const out = [];
  for (const r of roots) {
    let entries;
    try {
      entries = fs.readdirSync(r, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(r, entry.name);
      try {
        if (fs.statSync(full).isDirectory()) out.push(full);
      } catch {}
      if (out.length >= 30) return out;
    }
  }
  return out;
}

function discoverSshHosts(sshConfigPath = path.join(os.homedir(), '.ssh', 'config')) {
  if (!fs.existsSync(sshConfigPath)) return [];
  let raw = '';
  try {
    raw = fs.readFileSync(sshConfigPath, 'utf8');
  } catch {
    return [];
  }
  const hosts = [];
  let current = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const m = /^(\S+)\s+(.+)$/.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const val = m[2].trim();
    if (key === 'host') {
      current = val
        .split(/\s+/)
        .filter((h) => h && !/[*?!]/.test(h))
        .map((alias) => {
          const item = { alias, hostName: '', user: '', port: '' };
          hosts.push(item);
          return item;
        });
    } else if (current.length > 0) {
      for (const item of current) {
        if (key === 'hostname' && !item.hostName) item.hostName = val;
        else if (key === 'user' && !item.user) item.user = val;
        else if (key === 'port' && !item.port) item.port = val;
      }
    }
  }
  const seen = new Set();
  return hosts.filter((h) => {
    const k = h.alias.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function listRemoteSshDirs(alias) {
  return new Promise((resolve, reject) => {
    if (!/^[a-zA-Z0-9._-]+$/.test(String(alias || ''))) {
      return reject(Object.assign(new Error('Invalid SSH host alias'), { status: 400 }));
    }
    const remoteCmd = 'for r in "$HOME/code" "$HOME/projects" "$HOME/workspace" "$HOME"; do [ -d "$r" ] && ls -1d "$r"/*/ 2>/dev/null; done | head -n 25';
    execFile(
      'ssh',
      ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=4', alias, remoteCmd],
      { timeout: 6000, maxBuffer: 64 * 1024 },
      (err, stdout) => {
        if (err) {
          return reject(Object.assign(new Error(`SSH ${alias} 不可达或需认证`), { status: 502 }));
        }
        const dirs = String(stdout || '')
          .split(/\r?\n/)
          .map((s) => s.trim().replace(/\/+$/, ''))
          .filter(Boolean);
        resolve([...new Set(dirs)]);
      }
    );
  });
}

const IGNORED_SSH_ALIASES = new Set(['github.com', 'gitlab.com', 'bitbucket.org', 'ssh.github.com']);
const SSH_PROBE_TTL_MS = 5 * 60 * 1000;
let sshProbeCache = { fetchedAt: 0, hosts: [] };

function runSshCommand(alias, remoteCmd, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    if (!/^[a-zA-Z0-9._-]+$/.test(String(alias || ''))) {
      return reject(Object.assign(new Error('Invalid SSH host alias'), { status: 400 }));
    }
    execFile(
      'ssh',
      ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=4', alias, remoteCmd],
      { timeout: timeoutMs, maxBuffer: 512 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          return reject(
            Object.assign(new Error(String(stderr || err.message || `SSH ${alias} 执行失败`).trim()), { status: 502 })
          );
        }
        resolve(String(stdout || ''));
      }
    );
  });
}

async function probeSshChatAgentHosts(sshConfigPath, { forceRefresh = false } = {}) {
  if (!forceRefresh && sshProbeCache.fetchedAt && Date.now() - sshProbeCache.fetchedAt < SSH_PROBE_TTL_MS) {
    return sshProbeCache.hosts;
  }
  const rawHosts = discoverSshHosts(sshConfigPath).filter(
    (h) => !IGNORED_SSH_ALIASES.has(String(h.alias || '').toLowerCase())
  );
  const results = [];
  const concurrency = 5;
  let idx = 0;
  async function worker() {
    while (idx < rawHosts.length) {
      const h = rawHosts[idx++];
      try {
        const out = await runSshCommand(
          h.alias,
          'BIN=$(command -v chat-agent || [ -x "$HOME/.local/bin/chat-agent" ] && echo "$HOME/.local/bin/chat-agent" || [ -x /usr/local/bin/chat-agent ] && echo /usr/local/bin/chat-agent); [ -n "$BIN" ] && printf "OK|%s|%s\n" "$BIN" "$(hostname)"',
          5000
        );
        const line = out.trim().split(/\r?\n/).find((l) => l.startsWith('OK|'));
        if (line) {
          const parts = line.split('|');
          results.push({
            id: h.alias,
            alias: h.alias,
            label: h.alias,
            type: 'ssh',
            hostName: h.hostName || '',
            hostname: parts[2] || h.alias,
            chatAgentBin: parts[1] || 'chat-agent',
            online: true,
          });
        }
      } catch {
        // Host unreachable or chat-agent not installed — skip
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, rawHosts.length) }, () => worker()));
  sshProbeCache = { fetchedAt: Date.now(), hosts: results };
  return results;
}

async function listRemoteSshSkills(alias) {
  const jsCode = [
    'const fs=require("fs"),path=require("path"),os=require("os");',
    'const roots=[path.join(os.homedir(),".gemini","antigravity","skills"),path.join(os.homedir(),".gemini","config","skills")];',
    'const out=[],seen=new Set();',
    'for(const r of roots){if(!fs.existsSync(r))continue;for(const e of fs.readdirSync(r,{withFileTypes:true})){if(!e.isDirectory()&&!e.isSymbolicLink())continue;const md=path.join(r,e.name,"SKILL.md");if(!fs.existsSync(md)||seen.has(e.name))continue;seen.add(e.name);const raw=fs.readFileSync(md,"utf8").slice(0,1200);const dm=/description:\s*(.+)/i.exec(raw);out.push({name:e.name,scope:"global",description:dm?dm[1].trim().replace(/^[\x27\x22]|[\x27\x22]$/g,""):""});}}',
    'console.log(JSON.stringify(out));',
  ].join('');
  const b64 = Buffer.from(jsCode, 'utf8').toString('base64');
  try {
    const out = await runSshCommand(alias, `NODE_BIN=$(command -v node || ls -1 "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | tail -n 1); "$NODE_BIN" -e "eval(Buffer.from('${b64}','base64').toString())"`, 7000);
    const parsed = JSON.parse(out.trim() || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function readRemoteSshSkill(alias, skillName) {
  const safeName = String(skillName || '').replace(/[^a-zA-Z0-9._-]/g, '');
  if (!safeName) throw Object.assign(new Error('Invalid skill name'), { status: 400 });
  const cmd = `for r in "$HOME/.gemini/antigravity/skills" "$HOME/.gemini/config/skills"; do [ -f "$r/${safeName}/SKILL.md" ] && cat "$r/${safeName}/SKILL.md" && exit 0; done; exit 1`;
  const content = await runSshCommand(alias, cmd, 7000);
  return { name: safeName, scope: 'global', description: '', content };
}

async function getRemoteSshTunnels(alias) {
  const jsCode = [
    'const fs=require("fs"),path=require("path"),os=require("os");',
    'const dir=path.join(os.homedir(),".config","chat-agent-bridge","tunnels");',
    'const out=[];',
    'if(fs.existsSync(dir)){for(const f of fs.readdirSync(dir)){if(!f.endsWith(".json"))continue;try{const r=JSON.parse(fs.readFileSync(path.join(dir,f),"utf8"));if(r&&r.pid){try{process.kill(Number(r.pid),0);out.push(r);}catch{}}}catch{}}}',
    'console.log(JSON.stringify(out));',
  ].join('');
  const b64 = Buffer.from(jsCode, 'utf8').toString('base64');
  const remoteCmd = `NODE_BIN=$(command -v node || ls -1 "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | tail -n 1); "$NODE_BIN" -e "eval(Buffer.from('${b64}','base64').toString())"`;
  const out = await runSshCommand(alias, remoteCmd, 7000);
  const raw = JSON.parse(out.trim() || '[]');
  const now = Date.now();
  const tunnels = (Array.isArray(raw) ? raw : []).map((t) =>
    enrichTunnelStatus({ ...t, host: alias }, { isActive: true, now })
  );
  const stats = {
    running: tunnels.filter((t) => t.status === 'running').length,
    expiring: tunnels.filter((t) => t.status === 'expiring').length,
    expired: 0,
    stopped: 0,
    active: tunnels.length,
    total: tunnels.length,
  };
  return { now: new Date(now).toISOString(), stats, tunnels, history: [] };
}

function shellEscapeSingle(s) {
  return `'${String(s || '').replace(/'/g, `'"'"'`)}'`;
}

async function startRemoteSshTunnel(alias, { cwd, ttl }) {
  const ttlArg = ttl ? `--ttl ${shellEscapeSingle(ttl)}` : '';
  const dir = cwd === '~' ? '"$HOME"' : cwd.startsWith('~/') ? `"$HOME"/${shellEscapeSingle(cwd.slice(2))}` : shellEscapeSingle(cwd);
  const cmd = `cd -- ${dir} && pwd -P && PATH="$HOME/.local/bin:/usr/local/bin:$PATH" chat-agent start -d --cwd "$(pwd -P)" ${ttlArg}`;
  const output = await runSshCommand(alias, cmd, 18000);
  const resolvedCwd = output.split(/\r?\n/)[0];
  const snap = await getRemoteSshTunnels(alias);
  const hit = snap.tunnels.find((t) => t.cwd === resolvedCwd);
  if (!hit) throw Object.assign(new Error(`SSH ${alias} 启动隧道后未读取到隧道记录`), { status: 502 });
  return hit;
}

async function stopRemoteSshTunnel(alias, tunnelId) {
  if (!/^[a-zA-Z0-9_-]+$/.test(String(tunnelId || ''))) {
    throw Object.assign(new Error('Invalid tunnelId'), { status: 400 });
  }
  await runSshCommand(alias, `PATH="$HOME/.local/bin:/usr/local/bin:$PATH" chat-agent stop ${tunnelId}`, 10000);
}

function listDirsInParentLocal(rawPrefix) {
  const raw = String(rawPrefix || '~').trim();
  const trailingSep = raw === '~' || raw.endsWith('/') || raw.endsWith(path.sep);
  const expanded = expandHome(raw);
  if (!expanded) return { parentDir: '', dirs: [] };
  const parentDir = trailingSep ? path.resolve(expanded) : path.dirname(path.resolve(expanded));
  let entries;
  try {
    entries = fs.readdirSync(parentDir, { withFileTypes: true });
  } catch {
    return { parentDir, dirs: [] };
  }
  const dirs = [];
  for (const entry of entries) {
    const full = path.join(parentDir, entry.name);
    let isDir = entry.isDirectory();
    if (!isDir && entry.isSymbolicLink()) {
      try {
        isDir = fs.statSync(full).isDirectory();
      } catch {
        isDir = false;
      }
    }
    if (isDir) {
      dirs.push({ name: entry.name, path: full });
    }
  }
  dirs.sort((a, b) => a.name.localeCompare(b.name));
  return { parentDir, dirs: dirs.slice(0, 80) };
}

async function listDirsInParentSsh(alias, rawPrefix) {
  const safePrefix = String(rawPrefix || '~').trim();
  const jsCode = [
    'const fs=require("fs"),path=require("path"),os=require("os");',
    `let raw=${JSON.stringify(safePrefix)};`,
    'const trailing=raw==="~"||raw.endsWith("/");',
    'if(raw==="~")raw=os.homedir();else if(raw.startsWith("~/"))raw=path.join(os.homedir(),raw.slice(2));',
    'const parentDir=trailing?path.resolve(raw):path.dirname(path.resolve(raw));',
    'const dirs=[];',
    'try{for(const e of fs.readdirSync(parentDir,{withFileTypes:true})){const full=path.join(parentDir,e.name);let ok=e.isDirectory();if(!ok&&e.isSymbolicLink()){try{ok=fs.statSync(full).isDirectory();}catch{}}if(ok)dirs.push({name:e.name,path:full});}}catch{}',
    'dirs.sort((a,b)=>a.name.localeCompare(b.name));',
    'console.log(JSON.stringify({parentDir,dirs:dirs.slice(0,80)}));',
  ].join('');
  const b64 = Buffer.from(jsCode, 'utf8').toString('base64');
  try {
    const out = await runSshCommand(alias, `NODE_BIN=$(command -v node || ls -1 "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | tail -n 1); "$NODE_BIN" -e "eval(Buffer.from('${b64}','base64').toString())"`, 6500);
    const parsed = JSON.parse(out.trim() || '{}');
    return {
      parentDir: parsed.parentDir || '',
      dirs: Array.isArray(parsed.dirs) ? parsed.dirs : [],
    };
  } catch {
    return { parentDir: '', dirs: [] };
  }
}

const MAX_EXEC_OUTPUT_BYTES = 256 * 1024;
const DEFAULT_EXEC_TIMEOUT_MS = 60000;
const MAX_EXEC_TIMEOUT_MS = 300000;

function execLocalCommand({ cmd, cwd, timeoutMs }) {
  return new Promise((resolve) => {
    const start = Date.now();
    const runCwd = cwd ? path.resolve(expandHome(cwd)) : os.homedir();
    const shellBin = process.env.SHELL && fs.existsSync(process.env.SHELL)
      ? process.env.SHELL
      : (fs.existsSync('/bin/zsh') ? '/bin/zsh' : '/bin/bash');
    const timeout = Math.max(1000, Math.min(MAX_EXEC_TIMEOUT_MS, Number(timeoutMs) || DEFAULT_EXEC_TIMEOUT_MS));
    execFile(
      shellBin,
      ['-lc', String(cmd || '')],
      { cwd: runCwd, timeout, maxBuffer: MAX_EXEC_OUTPUT_BYTES * 2, env: process.env },
      (err, stdout, stderr) => {
        const durationMs = Date.now() - start;
        const outStr = String(stdout || '');
        const errStr = String(stderr || '');
        const truncated = outStr.length > MAX_EXEC_OUTPUT_BYTES || errStr.length > MAX_EXEC_OUTPUT_BYTES;
        let exitCode = 0;
        if (err) {
          exitCode = typeof err.code === 'number' ? err.code : 1;
        }
        resolve({
          ok: true,
          host: 'local',
          cwd: runCwd,
          exitCode,
          timedOut: Boolean(err && err.killed),
          stdout: outStr.slice(0, MAX_EXEC_OUTPUT_BYTES),
          stderr: errStr.slice(0, MAX_EXEC_OUTPUT_BYTES) || (err && !errStr ? String(err.message || '') : ''),
          durationMs,
          truncated,
        });
      }
    );
  });
}

function execRemoteSshCommand(alias, { cmd, cwd, timeoutMs }) {
  return new Promise((resolve, reject) => {
    if (!/^[a-zA-Z0-9._-]+$/.test(String(alias || ''))) {
      return reject(Object.assign(new Error('Invalid SSH host alias'), { status: 400 }));
    }
    const start = Date.now();
    const timeout = Math.max(1000, Math.min(MAX_EXEC_TIMEOUT_MS, Number(timeoutMs) || DEFAULT_EXEC_TIMEOUT_MS));
    const cdPrefix = cwd ? `cd ${shellEscapeSingle(cwd)} || exit 1\n` : '';
    const wrapped = `${cdPrefix}${String(cmd || '')}`;
    execFile(
      'ssh',
      ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', alias, wrapped],
      { timeout, maxBuffer: MAX_EXEC_OUTPUT_BYTES * 2 },
      (err, stdout, stderr) => {
        const durationMs = Date.now() - start;
        const outStr = String(stdout || '');
        const errStr = String(stderr || '');
        const truncated = outStr.length > MAX_EXEC_OUTPUT_BYTES || errStr.length > MAX_EXEC_OUTPUT_BYTES;
        let exitCode = 0;
        if (err) {
          exitCode = typeof err.code === 'number' ? err.code : 1;
        }
        resolve({
          ok: true,
          host: alias,
          cwd: cwd || '~',
          exitCode,
          timedOut: Boolean(err && err.killed),
          stdout: outStr.slice(0, MAX_EXEC_OUTPUT_BYTES),
          stderr: errStr.slice(0, MAX_EXEC_OUTPUT_BYTES) || (err && !errStr ? String(err.message || '') : ''),
          durationMs,
          truncated,
        });
      }
    );
  });
}

function listKnownProjects() {
  const active = listActiveTunnels().map((t) => t.cwd).filter(Boolean);
  const saved = loadSavedProjects();
  const seen = new Set();
  const out = [];
  const localScanned = discoverLocalProjectDirs();
  for (const raw of [...active, ...saved, ...localScanned]) {
    const resolved = path.resolve(raw);
    if (seen.has(resolved)) continue;
    try {
      if (fs.statSync(resolved).isDirectory()) {
        seen.add(resolved);
        out.push(resolved);
      }
    } catch {}
  }
  return out;
}

function expandHome(rawPath) {
  const text = String(rawPath || '').trim();
  if (!text) return '';
  if (text === '~') return os.homedir();
  if (text.startsWith('~/') || text.startsWith('~\\')) {
    return path.join(os.homedir(), text.slice(2));
  }
  return text;
}

function sendJson(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.length),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Request body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (total === 0) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reject(Object.assign(new Error('JSON body must be an object'), { status: 400 }));
        }
        resolve(parsed);
      } catch (err) {
        reject(Object.assign(new Error(`Invalid JSON: ${err.message}`), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function listenWithFallback(server, startPort, portSpan) {
  const span = startPort === 0 ? 1 : Math.max(1, Number(portSpan) || DEFAULT_BRIDGE_PORT_SPAN);
  let attempt = 0;

  return new Promise((resolve, reject) => {
    const tryNext = () => {
      const candidate = startPort === 0 ? 0 : startPort + attempt;
      if (startPort !== 0 && candidate > 65535) {
        return reject(new Error(`No available loopback port in range ${startPort}..65535`));
      }
      const onError = (err) => {
        if (err && err.code === 'EADDRINUSE' && attempt + 1 < span) {
          bridgeLog('WARN', `Port 127.0.0.1:${candidate} busy, trying ${candidate + 1}`);
          attempt += 1;
          tryNext();
          return;
        }
        reject(err);
      };
      server.once('error', onError);
      server.listen(candidate, '127.0.0.1', () => {
        server.removeListener('error', onError);
        const addr = server.address();
        resolve({
          host: '127.0.0.1',
          port: addr && typeof addr === 'object' ? addr.port : candidate,
        });
      });
    };
    tryNext();
  });
}

function bridgeLog(level, msg) {
  const line = `[${new Date().toISOString()}] [bridge:${level}] ${msg}`;
  if (level === 'ERROR') console.error(line);
  else console.log(line);
}

function createLocalBridgeServer(options = {}) {
  const startPort = Number.isInteger(options.port) ? options.port : DEFAULT_BRIDGE_PORT;
  const portSpan = Number.isInteger(options.portSpan) ? options.portSpan : DEFAULT_BRIDGE_PORT_SPAN;
  const cliPath = options.cliPath || path.join(__dirname, 'cli.js');
  const skillsHomeDir = options.skillsHomeDir;
  const relayOverride = options.relay;
  const keyOverride = options.key;
  const spawnTunnelFn = options.spawnTunnelFn || spawnDaemonAgent;
  const stopTunnelFn = options.stopTunnelFn || stopDaemonTunnel;
  const listTunnelsFn = options.listTunnelsFn || listActiveTunnels;
  const resolveTunnelFn = options.resolveTunnelFn || resolveTunnelRecord;
  const historyPath = options.tunnelHistoryPath !== undefined ? options.tunnelHistoryPath : getTunnelHistoryPath();

  const server = http.createServer(async (req, res) => {
    const reqStart = Date.now();
    const method = (req.method || 'GET').toUpperCase();
    res.on('finish', () => {
      if (!options.silent) {
        bridgeLog('INFO', `${method} ${req.url} -> ${res.statusCode} (${Date.now() - reqStart}ms)`);
      }
    });
    let parsedUrl;
    try {
      parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      return sendJson(res, 400, { ok: false, error: 'Malformed URL' });
    }
    const pathname = parsedUrl.pathname;

    try {
      if (method === 'GET' && pathname === '/health') {
        const addr = server.address();
        return sendJson(res, 200, {
          ok: true,
          service: 'chat-agent-local-bridge',
          version: '1.6.1',
          hostname: os.hostname(),
          platform: `${process.platform}-${process.arch}`,
          port: addr && typeof addr === 'object' ? addr.port : startPort,
          pid: process.pid,
          authRequired: false,
        });
      }

      if (method === 'GET' && pathname === '/hosts') {
        const forceRefresh = parsedUrl.searchParams.get('refresh') === '1';
        const sshHosts = options.probeSshHostsFn
          ? await options.probeSshHostsFn(options.sshConfigPath, { forceRefresh })
          : await probeSshChatAgentHosts(options.sshConfigPath, { forceRefresh });
        const hosts = [
          {
            id: 'local',
            label: `本机 (${os.hostname()})`,
            hostname: os.hostname(),
            type: 'local',
            online: true,
          },
          ...sshHosts,
        ];
        return sendJson(res, 200, { ok: true, hostname: os.hostname(), count: hosts.length, hosts });
      }

      if (method === 'GET' && pathname === '/ssh-hosts') {
        const forceRefresh = parsedUrl.searchParams.get('refresh') === '1';
        const hosts = options.probeSshHostsFn
          ? await options.probeSshHostsFn(options.sshConfigPath, { forceRefresh })
          : await probeSshChatAgentHosts(options.sshConfigPath, { forceRefresh });
        return sendJson(res, 200, {
          ok: true,
          hostname: os.hostname(),
          count: hosts.length,
          hosts,
        });
      }

      const sshDirsMatch = /^\/ssh-hosts\/([^/]+)\/dirs$/.exec(pathname);
      if (method === 'GET' && sshDirsMatch) {
        const alias = decodeURIComponent(sshDirsMatch[1]);
        const dirs = await listRemoteSshDirs(alias);
        return sendJson(res, 200, { ok: true, alias, dirs });
      }

      if (method === 'GET' && pathname === '/projects') {
        const hostId = String(parsedUrl.searchParams.get('host') || 'local').trim() || 'local';
        if (hostId !== 'local') {
          const dirs = await listRemoteSshDirs(hostId);
          return sendJson(res, 200, { ok: true, host: hostId, hostname: hostId, projects: dirs });
        }
        return sendJson(res, 200, {
          ok: true,
          host: 'local',
          hostname: os.hostname(),
          projects: listKnownProjects(),
        });
      }

      if (method === 'GET' && pathname === '/fs/complete') {
        const hostId = String(parsedUrl.searchParams.get('host') || 'local').trim() || 'local';
        const prefix = String(parsedUrl.searchParams.get('prefix') || '~').trim() || '~';
        const resData = hostId === 'local'
          ? listDirsInParentLocal(prefix)
          : await listDirsInParentSsh(hostId, prefix);
        return sendJson(res, 200, {
          ok: true,
          host: hostId,
          parentDir: resData.parentDir,
          dirs: resData.dirs,
        });
      }

      if (method === 'GET' && pathname === '/tunnels') {
        const hostId = String(parsedUrl.searchParams.get('host') || 'local').trim() || 'local';
        if (hostId !== 'local') {
          const snapshot = await getRemoteSshTunnels(hostId);
          return sendJson(res, 200, {
            ok: true,
            host: hostId,
            hostname: hostId,
            now: snapshot.now,
            count: snapshot.tunnels.length,
            stats: snapshot.stats,
            tunnels: snapshot.tunnels,
            history: snapshot.history,
          });
        }
        const snapshot = buildTunnelsSnapshot({ listTunnelsFn, historyPath });
        return sendJson(res, 200, {
          ok: true,
          host: 'local',
          hostname: os.hostname(),
          now: snapshot.now,
          count: snapshot.tunnels.length,
          stats: snapshot.stats,
          tunnels: snapshot.tunnels,
          history: snapshot.history,
        });
      }

      if (method === 'POST' && pathname === '/tunnels/clear-history') {
        const snapshot = buildTunnelsSnapshot({ listTunnelsFn, historyPath });
        saveTunnelHistory(snapshot.tunnels, historyPath);
        return sendJson(res, 200, { ok: true, cleared: snapshot.history.length });
      }

      if (method === 'POST' && pathname === '/tunnels/start') {
        const body = await readJsonBody(req);
        const hostId = String(body.host || 'local').trim() || 'local';
        if (hostId !== 'local') {
          const remoteCwd = String(body.cwd || '').trim();
          if (!remoteCwd) return sendJson(res, 400, { ok: false, error: 'cwd is required' });
          const tunnel = await startRemoteSshTunnel(hostId, { cwd: remoteCwd, ttl: body.ttl || '2h' });
          return sendJson(res, 200, { ok: true, host: hostId, tunnel });
        }
        const rawCwd = expandHome(body.cwd);
        if (!rawCwd) {
          return sendJson(res, 400, { ok: false, error: 'cwd is required' });
        }
        const resolvedCwd = path.resolve(rawCwd);
        let stat;
        try {
          stat = fs.statSync(resolvedCwd);
        } catch {
          return sendJson(res, 400, { ok: false, error: `Directory does not exist: ${resolvedCwd}` });
        }
        if (!stat.isDirectory()) {
          return sendJson(res, 400, { ok: false, error: `Path is not a directory: ${resolvedCwd}` });
        }

        const relay = relayOverride || getConfiguredRelay({ allowEmpty: true });
        const key = keyOverride ?? getConfiguredKey();
        if (!relay) {
          return sendJson(res, 400, { ok: false, error: 'Relay URL is not configured (run: chat-agent relay <URL>)' });
        }
        if (!key) {
          return sendJson(res, 400, { ok: false, error: 'Register key is not configured (run: chat-agent key set)' });
        }

        let ttlMs = parseDuration('2h');
        if (body.ttl === 'none' || body.ttl === '' || body.ttl === 0 || body.ttl === null) {
          ttlMs = null;
        } else if (body.ttl !== undefined) {
          ttlMs = parseDuration(String(body.ttl));
        }
        const skillsEnabled = body.noSkills !== true && body.skills !== false;

        const info = await spawnTunnelFn({
          cliPath,
          relay,
          key,
          cwd: resolvedCwd,
          ttlMs,
          skillsEnabled,
        });
        recordSavedProject(resolvedCwd);
        const now = Date.now();
        const startedAt = info.startedAt || new Date(now).toISOString();
        const enriched = enrichTunnelStatus(
          {
            tunnelId: info.tunnelId,
            token: info.token || '',
            host: 'local',
            cwd: info.cwd || resolvedCwd,
            mcpUrl: info.mcpUrl,
            relay: info.relay || relay,
            startedAt,
            expiresAt: info.expiresAt || null,
            ttlMs: info.ttlMs ?? ttlMs,
            prompt: info.prompt || '',
          },
          { isActive: true, now }
        );
        try {
          const prev = loadTunnelHistory(historyPath).filter((r) => r.tunnelId !== enriched.tunnelId);
          saveTunnelHistory([{ ...enriched, token: info.token || '' }, ...prev], historyPath);
        } catch {}

        return sendJson(res, 200, {
          ok: true,
          tunnel: enriched,
        });
      }

      const reviveMatch = /^\/tunnels\/([a-zA-Z0-9_-]+)\/revive$/.exec(pathname);
      if (method === 'POST' && reviveMatch) {
        const targetId = reviveMatch[1];
        const body = await readJsonBody(req);
        const hostId = String(body.host || 'local').trim() || 'local';
        if (hostId !== 'local') {
          const remoteCwd = String(body.cwd || '').trim();
          if (!remoteCwd) return sendJson(res, 400, { ok: false, error: 'cwd is required for SSH tunnel reconnect' });
          const tunnel = await startRemoteSshTunnel(hostId, { cwd: remoteCwd, ttl: body.ttl || '2h' });
          return sendJson(res, 200, { ok: true, host: hostId, revived: tunnel.tunnelId === targetId, tunnel });
        }

        // Check if already running
        const liveExisting = (listTunnelsFn() || []).find((t) => t.tunnelId === targetId);
        if (liveExisting) {
          const enriched = enrichTunnelStatus(liveExisting, { isActive: true, now: Date.now() });
          return sendJson(res, 200, { ok: true, reused: true, revived: true, tunnel: enriched });
        }

        const hist = loadTunnelHistory(historyPath);
        const saved = hist.find((r) => r.tunnelId === targetId);
        const targetCwd = expandHome(body.cwd || (saved && saved.cwd) || '');
        if (!targetCwd) {
          return sendJson(res, 404, { ok: false, error: `Tunnel ${targetId} not found in history` });
        }
        const resolvedCwd = path.resolve(targetCwd);
        const relay = relayOverride || (saved && saved.relay) || getConfiguredRelay({ allowEmpty: true });
        const key = keyOverride ?? getConfiguredKey();
        if (!relay) return sendJson(res, 400, { ok: false, error: 'Relay URL is not configured' });
        if (!key) return sendJson(res, 400, { ok: false, error: 'Register key is not configured' });

        let ttlMs = saved && saved.ttlMs !== undefined ? saved.ttlMs : parseDuration('2h');
        if (body.ttl === 'none' || body.ttl === '' || body.ttl === 0 || body.ttl === null) {
          ttlMs = null;
        } else if (body.ttl !== undefined) {
          ttlMs = parseDuration(String(body.ttl));
        }

        const resumeToken = (saved && saved.token) || '';
        const info = await spawnTunnelFn({
          cliPath,
          relay,
          key,
          cwd: resolvedCwd,
          ttlMs,
          skillsEnabled: true,
          resumeToken,
        });
        const now = Date.now();
        const enriched = enrichTunnelStatus(
          {
            tunnelId: info.tunnelId,
            token: info.token || resumeToken,
            host: 'local',
            cwd: info.cwd || resolvedCwd,
            mcpUrl: info.mcpUrl,
            relay: info.relay || relay,
            startedAt: info.startedAt || new Date(now).toISOString(),
            expiresAt: info.expiresAt || null,
            ttlMs: info.ttlMs ?? ttlMs,
            prompt: info.prompt || '',
          },
          { isActive: true, now }
        );
        try {
          const prev = loadTunnelHistory(historyPath).filter((r) => r.tunnelId !== enriched.tunnelId);
          saveTunnelHistory([{ ...enriched, token: info.token || resumeToken }, ...prev], historyPath);
        } catch {}

        return sendJson(res, 200, {
          ok: true,
          revived: Boolean(resumeToken && enriched.tunnelId === targetId),
          tunnel: enriched,
        });
      }

      const stopMatch = /^\/tunnels\/([a-zA-Z0-9_-]+)\/stop$/.exec(pathname);
      if (method === 'POST' && stopMatch) {
        const targetId = stopMatch[1];
        const body = await readJsonBody(req);
        const hostId = String(body.host || 'local').trim() || 'local';
        if (hostId !== 'local') {
          await stopRemoteSshTunnel(hostId, targetId);
          return sendJson(res, 200, { ok: true, host: hostId, stopped: targetId, status: 'stopped' });
        }
        const record = resolveTunnelFn(targetId);
        await stopTunnelFn(record);
        try {
          const nowIso = new Date().toISOString();
          const prev = loadTunnelHistory(historyPath);
          const updated = prev.map((r) =>
            r.tunnelId === record.tunnelId ? { ...r, status: 'stopped', stoppedAt: nowIso, updatedAt: nowIso } : r
          );
          if (!updated.some((r) => r.tunnelId === record.tunnelId)) {
            updated.unshift({
              tunnelId: record.tunnelId,
              cwd: record.cwd || '',
              mcpUrl: record.mcpUrl || '',
              relay: record.relay || '',
              startedAt: record.startedAt || null,
              expiresAt: record.expiresAt || null,
              ttlMs: record.ttlMs ?? null,
              status: 'stopped',
              stoppedAt: nowIso,
              updatedAt: nowIso,
            });
          }
          saveTunnelHistory(updated, historyPath);
        } catch {}
        return sendJson(res, 200, { ok: true, stopped: record.tunnelId, status: 'stopped' });
      }

      const destroyMatch = /^\/tunnels\/([a-zA-Z0-9_-]+)\/destroy$/.exec(pathname);
      if (method === 'POST' && destroyMatch) {
        const targetId = destroyMatch[1];
        const body = await readJsonBody(req);
        const hostId = String(body.host || 'local').trim() || 'local';
        if (hostId !== 'local') {
          try {
            await stopRemoteSshTunnel(hostId, targetId);
          } catch {}
          return sendJson(res, 200, { ok: true, host: hostId, destroyed: targetId });
        }
        try {
          const liveRec = (listTunnelsFn() || []).find((t) => t.tunnelId === targetId);
          if (liveRec) {
            await stopTunnelFn(liveRec);
          }
        } catch {}
        try {
          const prev = loadTunnelHistory(historyPath);
          const next = prev.filter((r) => r.tunnelId !== targetId);
          saveTunnelHistory(next, historyPath);
        } catch {}
        return sendJson(res, 200, { ok: true, destroyed: targetId });
      }

      if (method === 'GET' && pathname === '/skills') {
        const hostId = String(parsedUrl.searchParams.get('host') || 'local').trim() || 'local';
        if (hostId !== 'local') {
          const skills = await listRemoteSshSkills(hostId);
          return sendJson(res, 200, { ok: true, host: hostId, hostname: hostId, count: skills.length, skills });
        }
        const rawCwd = expandHome(parsedUrl.searchParams.get('cwd') || '');
        const scanCwd = rawCwd ? path.resolve(rawCwd) : os.homedir();
        const skills = discoverAntigravitySkills(scanCwd, { homeDir: skillsHomeDir }).map((s) => ({
          name: s.name,
          scope: s.scope,
          description: s.description,
          disableModelInvocation: s.disableModelInvocation,
          files: s.files,
        }));
        return sendJson(res, 200, {
          ok: true,
          hostname: os.hostname(),
          cwd: scanCwd,
          count: skills.length,
          skills,
        });
      }

      const skillMatch = /^\/skills\/([^/]+)$/.exec(pathname);
      if (method === 'GET' && skillMatch) {
        const targetName = decodeURIComponent(skillMatch[1]).trim().toLowerCase();
        const hostId = String(parsedUrl.searchParams.get('host') || 'local').trim() || 'local';
        if (hostId !== 'local') {
          const skill = await readRemoteSshSkill(hostId, targetName);
          return sendJson(res, 200, { ok: true, host: hostId, skill });
        }
        const rawCwd = expandHome(parsedUrl.searchParams.get('cwd') || '');
        const scanCwd = rawCwd ? path.resolve(rawCwd) : os.homedir();
        const discovered = discoverAntigravitySkills(scanCwd, { homeDir: skillsHomeDir });
        const skill = discovered.find((s) => s.name.toLowerCase() === targetName);
        if (!skill) {
          return sendJson(res, 404, { ok: false, error: `Skill not found: ${targetName}` });
        }
        const resolved = resolveSkillFilePath(skill, 'SKILL.md');
        const rawBuf = fs.readFileSync(resolved.absolutePath);
        const truncated = rawBuf.length > MAX_SKILL_INLINE_BYTES;
        const content = rawBuf.subarray(0, MAX_SKILL_INLINE_BYTES).toString('utf8');
        return sendJson(res, 200, {
          ok: true,
          skill: {
            name: skill.name,
            scope: skill.scope,
            description: skill.description,
            files: skill.files,
            content,
            truncated,
          },
        });
      }

      if (method === 'POST' && pathname === '/exec') {
        const body = await readJsonBody(req);
        const cmd = String(body.cmd || '').trim();
        if (!cmd) {
          return sendJson(res, 400, { ok: false, error: 'cmd is required' });
        }
        const hostId = String(body.host || 'local').trim() || 'local';
        const cwd = String(body.cwd || '').trim();
        const timeoutMs = body.timeoutMs;
        if (!options.silent) {
          bridgeLog('INFO', `EXEC host=${hostId} cwd=${cwd || '~'} cmd=${JSON.stringify(cmd.slice(0, 120))}`);
        }
        const result = hostId === 'local'
          ? await execLocalCommand({ cmd, cwd, timeoutMs })
          : await execRemoteSshCommand(hostId, { cmd, cwd, timeoutMs });
        return sendJson(res, 200, result);
      }

      if (method === 'POST' && pathname === '/shutdown') {
        sendJson(res, 200, { ok: true, shuttingDown: true });
        setTimeout(() => {
          server.close(() => {
            if (options.onShutdown) options.onShutdown();
          });
        }, 50);
        return;
      }

      return sendJson(res, 404, { ok: false, error: `Not found: ${method} ${pathname}` });
    } catch (err) {
      const status = Number.isInteger(err.status) ? err.status : 400;
      if (!options.silent) bridgeLog('ERROR', `${method} ${pathname} failed: ${err.message || err}`);
      return sendJson(res, status, { ok: false, error: err.message || 'Internal error' });
    }
  });

  return {
    server,
    start() {
      return listenWithFallback(server, startPort, portSpan);
    },
    close() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

function getLocalBridgeStatus() {
  const state = readBridgeState();
  if (!state || !state.pid || !isPidAlive(state.pid)) {
    if (state) removeBridgeState();
    return { running: false, state: null };
  }
  return { running: true, state };
}

function spawnLocalBridgeDaemon({
  cliPath,
  port = DEFAULT_BRIDGE_PORT,
  portSpan = DEFAULT_BRIDGE_PORT_SPAN,
  timeoutMs = 10000,
}) {
  const existing = getLocalBridgeStatus();
  if (existing.running) {
    return Promise.resolve({
      reused: true,
      ...existing.state,
    });
  }

  const dir = getBridgeDir();
  const logFile = getBridgeLogPath();
  const logFd = fs.openSync(logFile, 'a', 0o600);
  try {
    fs.chmodSync(logFile, 0o600);
  } catch {}

  const env = {
    ...process.env,
    CHAT_AGENT_BRIDGE_PORT: String(port),
    CHAT_AGENT_BRIDGE_PORT_SPAN: String(portSpan),
    CHAT_AGENT_BRIDGE_LOG_FILE: logFile,
  };

  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, '__bridge'], {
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
      finish(new Error(`本机桥接服务启动超时 (${timeoutMs}ms)，可查看日志: ${logFile}`));
    }, timeoutMs);

    child.on('message', (msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'ready') finish(null, msg.data);
      else if (msg.type === 'error') finish(new Error(msg.message || '本机桥接服务启动失败'));
    });
    child.on('error', (err) => finish(new Error(`无法启动桥接进程: ${err.message}`)));
    child.on('exit', (code, sig) =>
      finish(new Error(`桥接进程提前退出 (code=${code ?? 'null'}, signal=${sig ?? 'null'})`))
    );
  });
}

async function stopLocalBridge() {
  const status = getLocalBridgeStatus();
  if (!status.running) return { stopped: false, reason: 'not_running' };
  const pid = Number(status.state.pid);
  try {
    process.kill(pid, 'SIGTERM');
  } catch (err) {
    if (err && err.code !== 'ESRCH') throw err;
  }
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && isPidAlive(pid)) {
    await new Promise((r) => setTimeout(r, 50));
  }
  if (isPidAlive(pid)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {}
  }
  removeBridgeState(pid);
  return { stopped: true, pid };
}

module.exports = {
  DEFAULT_BRIDGE_PORT,
  DEFAULT_BRIDGE_PORT_SPAN,
  createLocalBridgeServer,
  getBridgeLogPath,
  getBridgeStatePath,
  getLocalBridgeStatus,
  recordSavedProject,
  removeBridgeState,
  spawnLocalBridgeDaemon,
  stopLocalBridge,
  writeBridgeState,
};
