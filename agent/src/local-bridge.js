'use strict';

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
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
const MAX_BODY_BYTES = 256 * 1024;
const MAX_SKILL_INLINE_BYTES = 128 * 1024;
const MAX_SAVED_PROJECTS = 20;

function getBridgeDir() {
  const dir = path.dirname(getConfigPath());
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {}
  return dir;
}

function getBridgeTokenPath() {
  return path.join(getBridgeDir(), 'bridge.token');
}

function getBridgeStatePath() {
  return path.join(getBridgeDir(), 'bridge.json');
}

function getProjectsPath() {
  return path.join(getBridgeDir(), 'projects.json');
}

function loadOrCreateBridgeToken(options = {}) {
  const tokenPath = options.tokenPath || getBridgeTokenPath();
  if (!options.reset && fs.existsSync(tokenPath)) {
    const existing = fs.readFileSync(tokenPath, 'utf8').trim();
    if (existing) return existing;
  }
  const token = `cb_${crypto.randomBytes(24).toString('hex')}`;
  const dir = path.dirname(tokenPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${tokenPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${token}\n`, { mode: 0o600 });
  fs.renameSync(tmp, tokenPath);
  try {
    fs.chmodSync(tokenPath, 0o600);
  } catch {}
  return token;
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

function listKnownProjects() {
  const active = listActiveTunnels().map((t) => t.cwd).filter(Boolean);
  const saved = loadSavedProjects();
  const seen = new Set();
  const out = [];
  for (const raw of [...active, ...saved]) {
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

function constantTimeTokenEquals(provided, expected) {
  if (!provided || !expected) return false;
  const a = Buffer.from(String(provided), 'utf8');
  const b = Buffer.from(String(expected), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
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

function createLocalBridgeServer(options = {}) {
  const port = Number.isInteger(options.port) ? options.port : DEFAULT_BRIDGE_PORT;
  const token = options.token || loadOrCreateBridgeToken();
  const cliPath = options.cliPath || path.join(__dirname, 'cli.js');
  const skillsHomeDir = options.skillsHomeDir;
  const relayOverride = options.relay;
  const keyOverride = options.key;
  const spawnTunnelFn = options.spawnTunnelFn || spawnDaemonAgent;
  const stopTunnelFn = options.stopTunnelFn || stopDaemonTunnel;
  const listTunnelsFn = options.listTunnelsFn || listActiveTunnels;
  const resolveTunnelFn = options.resolveTunnelFn || resolveTunnelRecord;

  const server = http.createServer(async (req, res) => {
    const method = (req.method || 'GET').toUpperCase();
    let parsedUrl;
    try {
      parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      return sendJson(res, 400, { ok: false, error: 'Malformed URL' });
    }
    const pathname = parsedUrl.pathname;

    if (method === 'GET' && pathname === '/health') {
      const addr = server.address();
      return sendJson(res, 200, {
        ok: true,
        service: 'chat-agent-local-bridge',
        version: '1.0.0',
        hostname: os.hostname(),
        platform: `${process.platform}-${process.arch}`,
        port: addr && typeof addr === 'object' ? addr.port : port,
        pid: process.pid,
        authRequired: true,
      });
    }

    const authHeader = String(req.headers.authorization || '').trim();
    const bearer = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
    if (!constantTimeTokenEquals(bearer, token)) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="chat-agent-local-bridge"');
      return sendJson(res, 401, { ok: false, error: 'Unauthorized: invalid or missing bridge token' });
    }

    try {
      if (method === 'GET' && pathname === '/projects') {
        return sendJson(res, 200, {
          ok: true,
          hostname: os.hostname(),
          projects: listKnownProjects(),
        });
      }

      if (method === 'GET' && pathname === '/tunnels') {
        const tunnels = listTunnelsFn().map((t) => ({
          tunnelId: t.tunnelId,
          cwd: t.cwd,
          mcpUrl: t.mcpUrl,
          relay: t.relay,
          startedAt: t.startedAt,
          expiresAt: t.expiresAt || null,
          ttlMs: t.ttlMs ?? null,
          prompt: t.prompt || '',
        }));
        return sendJson(res, 200, {
          ok: true,
          hostname: os.hostname(),
          count: tunnels.length,
          tunnels,
        });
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

        return sendJson(res, 200, {
          ok: true,
          tunnel: {
            tunnelId: info.tunnelId,
            cwd: info.cwd || resolvedCwd,
            mcpUrl: info.mcpUrl,
            relay: info.relay || relay,
            expiresAt: info.expiresAt || null,
            ttlMs: info.ttlMs ?? ttlMs,
            prompt: info.prompt || '',
          },
        });
      }

      const stopMatch = /^\/tunnels\/([a-zA-Z0-9_-]+)\/stop$/.exec(pathname);
      if (method === 'POST' && stopMatch) {
        const targetId = stopMatch[1];
        const record = resolveTunnelFn(targetId);
        await stopTunnelFn(record);
        return sendJson(res, 200, { ok: true, stopped: record.tunnelId });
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
      return sendJson(res, status, { ok: false, error: err.message || 'Internal error' });
    }
  });

  return {
    server,
    token,
    start() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => {
          server.removeListener('error', reject);
          const addr = server.address();
          resolve({
            host: '127.0.0.1',
            port: addr && typeof addr === 'object' ? addr.port : port,
            token,
          });
        });
      });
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

function spawnLocalBridgeDaemon({ cliPath, port = DEFAULT_BRIDGE_PORT, timeoutMs = 10000 }) {
  const existing = getLocalBridgeStatus();
  if (existing.running) {
    return Promise.resolve({
      reused: true,
      ...existing.state,
      token: loadOrCreateBridgeToken(),
    });
  }

  const dir = getBridgeDir();
  const logFile = path.join(dir, 'bridge.log');
  const logFd = fs.openSync(logFile, 'a', 0o600);
  try {
    fs.chmodSync(logFile, 0o600);
  } catch {}

  const env = {
    ...process.env,
    CHAT_AGENT_BRIDGE_PORT: String(port),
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
  createLocalBridgeServer,
  getBridgeStatePath,
  getBridgeTokenPath,
  getLocalBridgeStatus,
  loadOrCreateBridgeToken,
  recordSavedProject,
  removeBridgeState,
  spawnLocalBridgeDaemon,
  stopLocalBridge,
  writeBridgeState,
};
