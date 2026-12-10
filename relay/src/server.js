'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');
const { WebSocketServer, WebSocket } = require('ws');

// Lightweight .env loader (no extra dependency needed)
function loadEnvFile(envPath) {
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

loadEnvFile(path.resolve(__dirname, '../.env'));

function buildGuideText(baseUrl, token) {
  const tk = token || '<YOUR_TEMP_TOKEN>';
  return `# ChatAgentBridge Caller Guide

You can operate the connected host directly via standard HTTP (zero local setup required) or WebSocket.

- Endpoint: ${baseUrl}
- Auth Header: Authorization: Bearer ${tk}

## 1. Host Info
curl -sS "${baseUrl}/info" -H "Authorization: Bearer ${tk}"

## 2. Run Shell Command
curl -sS -X POST "${baseUrl}/exec" \\
  -H "Authorization: Bearer ${tk}" \\
  -H "Content-Type: application/json" \\
  -d '{"cmd":"pwd && ls -la"}'

Optional JSON fields: "cwd" (relative or absolute path), "timeoutMs" (default 60000).

## 3. Read File
curl -sS "${baseUrl}/file?path=README.md" -H "Authorization: Bearer ${tk}"

## 4. Write / Upload File
curl -sS -X PUT "${baseUrl}/file?path=demo.txt" \\
  -H "Authorization: Bearer ${tk}" \\
  --data-binary "hello world"

## 5. Interactive Terminal (WebSocket)
Connect to: ${baseUrl.replace(/^http/, 'ws')}/term?token=${tk}&cols=80&rows=24
Send raw text for input, or JSON {"type":"resize","cols":120,"rows":40} to resize.
`;
}

function createRelayServer(overrides = {}) {
  const PORT = Number(overrides.port ?? process.env.PORT ?? 8080);
  const HOST = overrides.host ?? process.env.HOST ?? '0.0.0.0';
  const REGISTER_KEY = overrides.registerKey ?? process.env.REGISTER_KEY ?? '';
  const HEARTBEAT_MS = Number(overrides.heartbeatMs ?? process.env.HEARTBEAT_MS ?? 15000);
  const EXEC_TIMEOUT_MS = Number(overrides.execTimeoutMs ?? process.env.EXEC_TIMEOUT_MS ?? 60000);
  const MAX_BODY_BYTES = Number(overrides.maxBodyBytes ?? process.env.MAX_BODY_BYTES ?? 20 * 1024 * 1024);
  const silent = Boolean(overrides.silent);

  const log = (...args) => {
    if (!silent) console.log(new Date().toISOString(), '[relay]', ...args);
  };

  // In-memory store: token -> { agentWs, createdAt, hostInfo, pending, termSessions }
  const tunnels = new Map();

  function generateToken() {
    return 'rt_' + crypto.randomBytes(16).toString('hex');
  }

  function generateId() {
    return crypto.randomBytes(12).toString('hex');
  }

  function extractToken(req, parsedUrl) {
    const auth = req.headers['authorization'];
    if (auth && auth.startsWith('Bearer ')) {
      return auth.slice(7).trim();
    }
    if (req.headers['x-tunnel-token']) {
      return String(req.headers['x-tunnel-token']).trim();
    }
    return parsedUrl.searchParams.get('token') || '';
  }

  function sendJson(res, status, obj) {
    const body = JSON.stringify(obj);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
    });
    res.end(body);
  }

  function readBody(req, maxBytes) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let total = 0;
      req.on('data', (chunk) => {
        total += chunk.length;
        if (total > maxBytes) {
          req.destroy();
          reject(Object.assign(new Error('Payload too large'), { statusCode: 413 }));
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  }

  function sendToAgent(tunnel, payload) {
    if (tunnel.agentWs.readyState !== WebSocket.OPEN) {
      throw Object.assign(new Error('Host tunnel is not open'), { statusCode: 503 });
    }
    tunnel.agentWs.send(JSON.stringify(payload));
  }

  function requestAgent(tunnel, payload, timeoutMs) {
    return new Promise((resolve, reject) => {
      const reqId = generateId();
      const timer = setTimeout(() => {
        tunnel.pending.delete(reqId);
        reject(Object.assign(new Error('Host request timed out'), { statusCode: 504 }));
      }, timeoutMs);

      tunnel.pending.set(reqId, { resolve, reject, timer });

      try {
        sendToAgent(tunnel, { ...payload, reqId });
      } catch (err) {
        clearTimeout(timer);
        tunnel.pending.delete(reqId);
        reject(err);
      }
    });
  }

  function cleanupTunnel(token, reason = 'agent disconnected') {
    const tunnel = tunnels.get(token);
    if (!tunnel) return;
    tunnels.delete(token);

    for (const [reqId, entry] of tunnel.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(Object.assign(new Error(`Tunnel closed: ${reason}`), { statusCode: 503 }));
      tunnel.pending.delete(reqId);
    }

    for (const [termId, clientWs] of tunnel.termSessions.entries()) {
      if (clientWs.readyState === WebSocket.OPEN || clientWs.readyState === WebSocket.CONNECTING) {
        clientWs.close(1001, `Host disconnected: ${reason}`);
      }
      tunnel.termSessions.delete(termId);
    }

    log(`Tunnel destroyed: ${token.slice(0, 10)}... (${reason}), active=${tunnels.size}`);
  }

  const server = http.createServer(async (req, res) => {
    const proto = req.headers['x-forwarded-proto'] || 'http';
    const hostHeader = req.headers['x-forwarded-host'] || req.headers.host || 'localhost';
    const baseUrl = `${proto}://${hostHeader}`;
    const parsedUrl = new URL(req.url, baseUrl);
    const pathname = parsedUrl.pathname;

    // Health check
    if (req.method === 'GET' && pathname === '/health') {
      return sendJson(res, 200, { ok: true, activeTunnels: tunnels.size });
    }

    const token = extractToken(req, parsedUrl);
    const tunnel = token ? tunnels.get(token) : null;

    // Self-describing guide for lightweight Chat Agents (zero local setup)
    if (req.method === 'GET' && (pathname === '/guide' || pathname === '/')) {
      const text = buildGuideText(baseUrl, tunnel ? token : '');
      res.writeHead(200, {
        'Content-Type': 'text/markdown; charset=utf-8',
        'Content-Length': Buffer.byteLength(text),
      });
      return res.end(text);
    }

    // All caller endpoints require a valid temporary token
    if (pathname === '/exec' || pathname === '/file' || pathname === '/info') {
      if (!tunnel) {
        return sendJson(res, 401, { error: 'Invalid or expired tunnel token' });
      }
    }

    try {
      // GET /info - basic host info
      if (req.method === 'GET' && pathname === '/info') {
        return sendJson(res, 200, {
          ok: true,
          createdAt: tunnel.createdAt,
          host: tunnel.hostInfo,
        });
      }

      // POST /exec - execute a command on the host
      if (req.method === 'POST' && pathname === '/exec') {
        const raw = await readBody(req, 1024 * 1024);
        let body;
        try {
          body = JSON.parse(raw.toString('utf8') || '{}');
        } catch {
          return sendJson(res, 400, { error: 'Invalid JSON body' });
        }

        if (!body.cmd || typeof body.cmd !== 'string') {
          return sendJson(res, 400, { error: 'Missing string field "cmd"' });
        }

        const timeoutMs = Math.min(
          Math.max(Number(body.timeoutMs) || EXEC_TIMEOUT_MS, 1000),
          300000
        );

        const result = await requestAgent(
          tunnel,
          {
            type: 'exec',
            cmd: body.cmd,
            cwd: typeof body.cwd === 'string' ? body.cwd : undefined,
            timeoutMs,
          },
          timeoutMs + 5000
        );

        return sendJson(res, 200, {
          ok: !result.error,
          stdout: result.stdout ?? '',
          stderr: result.stderr ?? '',
          exitCode: result.exitCode ?? 0,
          ...(result.error ? { error: result.error } : {}),
        });
      }

      // GET /file?path=... - read file from host
      if (req.method === 'GET' && pathname === '/file') {
        const filePath = parsedUrl.searchParams.get('path');
        if (!filePath) {
          return sendJson(res, 400, { error: 'Missing query parameter "path"' });
        }

        const result = await requestAgent(
          tunnel,
          { type: 'file_read', path: filePath },
          EXEC_TIMEOUT_MS
        );

        if (result.error) {
          return sendJson(res, result.statusCode || 400, { error: result.error });
        }

        const buf = Buffer.from(result.dataBase64 || '', 'base64');
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': buf.length,
          'X-File-Path': encodeURIComponent(result.path || filePath),
        });
        return res.end(buf);
      }

      // PUT /file?path=... - write file to host
      if (req.method === 'PUT' && pathname === '/file') {
        const filePath = parsedUrl.searchParams.get('path');
        if (!filePath) {
          return sendJson(res, 400, { error: 'Missing query parameter "path"' });
        }

        const buf = await readBody(req, MAX_BODY_BYTES);
        const result = await requestAgent(
          tunnel,
          {
            type: 'file_write',
            path: filePath,
            dataBase64: buf.toString('base64'),
          },
          EXEC_TIMEOUT_MS
        );

        if (result.error) {
          return sendJson(res, result.statusCode || 400, { error: result.error });
        }

        return sendJson(res, 200, {
          ok: true,
          path: result.path || filePath,
          bytesWritten: result.bytesWritten ?? buf.length,
        });
      }

      return sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      return sendJson(res, err.statusCode || 500, { error: err.message || 'Internal error' });
    }
  });

  const registerWss = new WebSocketServer({ noServer: true, maxPayload: MAX_BODY_BYTES * 2 });
  const termWss = new WebSocketServer({ noServer: true });

  // Handle host agent registration
  registerWss.on('connection', (ws, req, parsedUrl) => {
    const token = generateToken();
    const hostInfo = {
      hostname: parsedUrl.searchParams.get('hostname') || 'unknown',
      platform: parsedUrl.searchParams.get('platform') || 'unknown',
      cwd: parsedUrl.searchParams.get('cwd') || '',
    };

    const tunnel = {
      agentWs: ws,
      createdAt: new Date().toISOString(),
      hostInfo,
      pending: new Map(),
      termSessions: new Map(),
    };

    ws.isAlive = true;
    ws.on('pong', () => {
      ws.isAlive = true;
    });

    tunnels.set(token, tunnel);
    log(`Tunnel registered: ${token.slice(0, 10)}... host=${hostInfo.hostname} (${hostInfo.platform}), active=${tunnels.size}`);

    ws.send(
      JSON.stringify({
        type: 'registered',
        token,
        heartbeatMs: HEARTBEAT_MS,
      })
    );

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        return;
      }

      // Response to an HTTP request (/exec, /file)
      if (msg.reqId && tunnel.pending.has(msg.reqId)) {
        const entry = tunnel.pending.get(msg.reqId);
        clearTimeout(entry.timer);
        tunnel.pending.delete(msg.reqId);
        entry.resolve(msg);
        return;
      }

      // Terminal stream output from host
      if (msg.type === 'term_out' && msg.termId) {
        const clientWs = tunnel.termSessions.get(msg.termId);
        if (clientWs && clientWs.readyState === WebSocket.OPEN) {
          clientWs.send(msg.data ?? '');
        }
        return;
      }

      if (msg.type === 'term_exit' && msg.termId) {
        const clientWs = tunnel.termSessions.get(msg.termId);
        if (clientWs && clientWs.readyState === WebSocket.OPEN) {
          clientWs.close(1000, `Shell exited (${msg.exitCode ?? 0})`);
        }
        tunnel.termSessions.delete(msg.termId);
      }
    });

    ws.on('close', () => cleanupTunnel(token, 'agent closed'));
    ws.on('error', (err) => {
      log(`Agent WS error (${token.slice(0, 10)}...):`, err.message);
      cleanupTunnel(token, 'agent error');
    });
  });

  // Handle caller interactive terminal WebSocket
  termWss.on('connection', (clientWs, req, parsedUrl, tunnel) => {
    const termId = generateId();
    const cols = Math.max(Number(parsedUrl.searchParams.get('cols')) || 80, 10);
    const rows = Math.max(Number(parsedUrl.searchParams.get('rows')) || 24, 5);

    tunnel.termSessions.set(termId, clientWs);

    try {
      sendToAgent(tunnel, { type: 'term_open', termId, cols, rows });
    } catch {
      tunnel.termSessions.delete(termId);
      clientWs.close(1011, 'Host tunnel unavailable');
      return;
    }

    clientWs.on('message', (raw, isBinary) => {
      if (!isBinary) {
        const text = raw.toString('utf8');
        if (text.startsWith('{')) {
          try {
            const ctrl = JSON.parse(text);
            if (ctrl && ctrl.type === 'resize' && ctrl.cols && ctrl.rows) {
              sendToAgent(tunnel, {
                type: 'term_resize',
                termId,
                cols: Number(ctrl.cols),
                rows: Number(ctrl.rows),
              });
              return;
            }
            if (ctrl && ctrl.type === 'input' && typeof ctrl.data === 'string') {
              sendToAgent(tunnel, { type: 'term_in', termId, data: ctrl.data });
              return;
            }
          } catch {
            // Fall through and treat as raw terminal input
          }
        }
        try {
          sendToAgent(tunnel, { type: 'term_in', termId, data: text });
        } catch {
          clientWs.close(1011, 'Host tunnel unavailable');
        }
      } else {
        try {
          sendToAgent(tunnel, { type: 'term_in', termId, data: raw.toString('utf8') });
        } catch {
          clientWs.close(1011, 'Host tunnel unavailable');
        }
      }
    });

    const closeTerm = () => {
      if (!tunnel.termSessions.has(termId)) return;
      tunnel.termSessions.delete(termId);
      try {
        sendToAgent(tunnel, { type: 'term_close', termId });
      } catch {
        // Ignore if agent is already gone
      }
    };

    clientWs.on('close', closeTerm);
    clientWs.on('error', closeTerm);
  });

  // Route WebSocket upgrades
  server.on('upgrade', (req, socket, head) => {
    const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = parsedUrl.pathname;

    if (pathname === '/register') {
      if (REGISTER_KEY) {
        const auth = req.headers['authorization'];
        const key =
          (auth && auth.startsWith('Bearer ') ? auth.slice(7).trim() : '') ||
          parsedUrl.searchParams.get('key') ||
          '';
        if (key !== REGISTER_KEY) {
          socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
          socket.destroy();
          return;
        }
      }

      registerWss.handleUpgrade(req, socket, head, (ws) => {
        registerWss.emit('connection', ws, req, parsedUrl);
      });
      return;
    }

    if (pathname === '/term') {
      const token = extractToken(req, parsedUrl);
      const tunnel = token ? tunnels.get(token) : null;
      if (!tunnel) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }

      termWss.handleUpgrade(req, socket, head, (ws) => {
        termWss.emit('connection', ws, req, parsedUrl, tunnel);
      });
      return;
    }

    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    socket.destroy();
  });

  // Heartbeat loop to clean up dead host connections
  const heartbeatTimer = setInterval(() => {
    for (const [token, tunnel] of tunnels.entries()) {
      const ws = tunnel.agentWs;
      if (ws.isAlive === false) {
        log(`Heartbeat timeout for ${token.slice(0, 10)}..., terminating`);
        ws.terminate();
        cleanupTunnel(token, 'heartbeat timeout');
        continue;
      }
      ws.isAlive = false;
      try {
        ws.ping();
      } catch {
        ws.terminate();
        cleanupTunnel(token, 'ping failed');
      }
    }
  }, HEARTBEAT_MS);
  heartbeatTimer.unref();

  function start() {
    return new Promise((resolve) => {
      server.listen(PORT, HOST, () => {
        const addr = server.address();
        if (!REGISTER_KEY) {
          log('WARNING: REGISTER_KEY is not set; anyone can register a tunnel.');
        }
        log(`Listening on http://${HOST}:${addr.port}`);
        resolve({ port: addr.port, host: HOST });
      });
    });
  }

  function close() {
    clearInterval(heartbeatTimer);
    for (const token of Array.from(tunnels.keys())) {
      const tunnel = tunnels.get(token);
      if (tunnel) tunnel.agentWs.close(1001, 'Server shutting down');
      cleanupTunnel(token, 'server shutdown');
    }
    return new Promise((resolve) => server.close(resolve));
  }

  return { server, start, close, tunnels };
}

if (require.main === module) {
  const relay = createRelayServer();
  relay.start();

  const shutdown = () => {
    relay.close().then(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = { createRelayServer };
