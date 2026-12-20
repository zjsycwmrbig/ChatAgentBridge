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
    prompt: isActive ? (rec.prompt || '') : '',
  };
}

function buildTunnelsSnapshot({ listTunnelsFn, historyPath = getTunnelHistoryPath(), now = Date.now() }) {
  const liveRaw = listTunnelsFn() || [];
  const prevHistory = loadTunnelHistory(historyPath);
  const liveMap = new Map();
  const activeList = [];

  for (const t of liveRaw) {
    if (!t || !t.tunnelId) continue;
    const enriched = enrichTunnelStatus(t, { isActive: true, now });
    liveMap.set(enriched.tunnelId, enriched);
    activeList.push(enriched);
  }

  const historyList = [];
  const seen = new Set(liveMap.keys());
  for (const old of prevHistory) {
    if (!old || !old.tunnelId || seen.has(old.tunnelId)) continue;
    seen.add(old.tunnelId);
    historyList.push(enrichTunnelStatus(old, { isActive: false, now }));
  }

  // Persist merged ledger (active first, then recent inactive)
  try {
    saveTunnelHistory([...activeList, ...historyList], historyPath);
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
          version: '1.2.0',
          hostname: os.hostname(),
          platform: `${process.platform}-${process.arch}`,
          port: addr && typeof addr === 'object' ? addr.port : startPort,
          pid: process.pid,
          authRequired: false,
        });
      }

      if (method === 'GET' && pathname === '/ssh-hosts') {
        const hosts = discoverSshHosts(options.sshConfigPath);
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
        return sendJson(res, 200, {
          ok: true,
          hostname: os.hostname(),
          projects: listKnownProjects(),
        });
      }

      if (method === 'GET' && pathname === '/tunnels') {
        const snapshot = buildTunnelsSnapshot({ listTunnelsFn, historyPath });
        return sendJson(res, 200, {
          ok: true,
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
          saveTunnelHistory([enriched, ...prev], historyPath);
        } catch {}

        return sendJson(res, 200, {
          ok: true,
          tunnel: enriched,
        });
      }

      const stopMatch = /^\/tunnels\/([a-zA-Z0-9_-]+)\/stop$/.exec(pathname);
      if (method === 'POST' && stopMatch) {
        const targetId = stopMatch[1];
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

      if (method === 'GET' && pathname === '/skills') {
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
