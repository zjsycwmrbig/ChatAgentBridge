'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');
const { WebSocketServer, WebSocket } = require('ws');
const {
  CHUNK_SIZE,
  FRAME_TYPE,
  HEADER_SIZE,
  MAX_HEAD_BYTES,
  decodeFrame,
  decodeHeadPayload,
  encodeAbortFrame,
  encodeFrame,
  encodeHeadFrame,
  filterHeaders,
} = require('./frame');

const PROTOCOL_VERSION = 2;
const BACKPRESSURE_POLL_MS = 15;
const BACKPRESSURE_TIMEOUT_MS = 10000;
const MAX_SET_TIMEOUT_MS = 2147483647;
const MIN_TUNNEL_TTL_MS = 1000;
const MAX_TUNNEL_TTL_MS = 365 * 24 * 60 * 60 * 1000;
const TUNNEL_PREFIX_RE = /^\/t\/([a-f0-9]{8})(\/.*|$)/i;

function scheduleLongTimeout(callback, delayMs) {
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
    timer = setTimeout(() => {
      timer = null;
      arm();
    }, Math.min(remaining, MAX_SET_TIMEOUT_MS));
    if (typeof timer.unref === 'function') timer.unref();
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

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function parseAllowedOrigins(value) {
  if (Array.isArray(value)) {
    return new Set(value.map((v) => String(v).trim()).filter(Boolean));
  }
  return new Set(
    String(value || '')
      .split(',')
      .map((v) => v.trim())
      .filter(Boolean)
  );
}

function createRelayServer(overrides = {}) {
  const PORT = Number(overrides.port ?? process.env.PORT ?? 8080);
  const HOST = overrides.host ?? process.env.HOST ?? '0.0.0.0';
  const REGISTER_KEY = overrides.registerKey ?? process.env.REGISTER_KEY ?? '';
  const HEARTBEAT_MS = Number(overrides.heartbeatMs ?? process.env.HEARTBEAT_MS ?? 15000);
  const MAX_TUNNELS = Math.max(Number(overrides.maxTunnels ?? process.env.MAX_TUNNELS ?? 50), 1);
  const MAX_IN_FLIGHT = Math.max(
    Number(overrides.maxInFlightPerTunnel ?? process.env.MAX_IN_FLIGHT_PER_TUNNEL ?? 8),
    1
  );
  const MAX_BUFFERED_BYTES = Math.max(
    Number(overrides.maxBufferedBytes ?? process.env.MAX_BUFFERED_BYTES ?? 1024 * 1024),
    CHUNK_SIZE
  );
  const MAX_MCP_BODY_BYTES = Math.max(
    Number(overrides.maxMcpBodyBytes ?? process.env.MAX_MCP_BODY_BYTES ?? 2 * 1024 * 1024),
    1024
  );
  const MAX_BODY_BYTES = Math.max(
    Number(overrides.maxBodyBytes ?? process.env.MAX_BODY_BYTES ?? 20 * 1024 * 1024),
    1024
  );
  const STREAM_TIMEOUT_MS = Math.max(
    Number(overrides.streamTimeoutMs ?? process.env.STREAM_TIMEOUT_MS ?? 120000),
    500
  );
  const MAX_STREAM_DURATION_MS = Math.max(
    Number(overrides.maxStreamDurationMs ?? process.env.MAX_STREAM_DURATION_MS ?? 360000),
    STREAM_TIMEOUT_MS
  );
  const CHUNK_BYTES = Math.min(
    Math.max(Number(overrides.chunkSize ?? CHUNK_SIZE), 1024),
    64 * 1024
  );
  const allowedOrigins = parseAllowedOrigins(
    overrides.allowedOrigins ?? process.env.ALLOWED_ORIGINS ?? ''
  );
  const silent = Boolean(overrides.silent);

  const log = (...args) => {
    if (!silent) console.log(new Date().toISOString(), '[relay]', ...args);
  };

  // Pure in-memory routing table: token -> tunnel
  // Logs record tunnel.id (8 hex chars) only, never the full secret token.
  const tunnels = new Map();

  function generateTunnelCredentials() {
    let id;
    do {
      id = crypto.randomBytes(4).toString('hex');
    } while (Array.from(tunnels.values()).some((t) => t.id === id));
    const secret = crypto.randomBytes(16).toString('hex');
    return { id, token: `rt_${id}_${secret}` };
  }

  function generateTermId() {
    return crypto.randomBytes(12).toString('hex');
  }

  function nextStreamId(tunnel) {
    for (let i = 0; i < 16; i++) {
      tunnel.seq = (tunnel.seq + 1) >>> 0;
      if (tunnel.seq === 0) tunnel.seq = 1;
      if (!tunnel.streams.has(tunnel.seq)) return tunnel.seq;
    }
    return 0;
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

  function parsePrefixedPath(pathname, search) {
    const match = TUNNEL_PREFIX_RE.exec(pathname);
    if (!match) {
      return { prefixTunnelId: null, forwardPathname: pathname, forwardPath: `${pathname}${search}` };
    }
    const forwardPathname = match[2] || '/';
    return {
      prefixTunnelId: match[1].toLowerCase(),
      forwardPathname,
      forwardPath: `${forwardPathname}${search}`,
    };
  }

  function resolveTunnel(req, parsedUrl, prefixTunnelId) {
    const token = extractToken(req, parsedUrl);
    if (!token) return null;
    const tunnel = tunnels.get(token);
    if (!tunnel) return null;
    if (prefixTunnelId && tunnel.id !== prefixTunnelId) return null;
    return tunnel;
  }

  function checkOrigin(origin) {
    if (!origin || allowedOrigins.size === 0) return true;
    return allowedOrigins.has(origin);
  }

  function applyCorsHeaders(res, origin) {
    if (!origin || allowedOrigins.size === 0 || !allowedOrigins.has(origin)) return;
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }

  function sendJson(res, status, obj, extraHeaders = {}) {
    if (res.headersSent || res.writableEnded) return;
    const body = Buffer.from(JSON.stringify(obj), 'utf8');
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': body.length,
      ...extraHeaders,
    });
    res.end(body);
  }

  function sendBinary(tunnel, frame) {
    if (tunnel.agentWs.readyState !== WebSocket.OPEN) return false;
    tunnel.agentWs.send(frame, { binary: true, compress: false });
    return true;
  }

  function sendControl(tunnel, obj) {
    if (tunnel.agentWs.readyState !== WebSocket.OPEN) return false;
    tunnel.agentWs.send(JSON.stringify(obj), { binary: false, compress: false });
    return true;
  }

  function clearStreamTimers(stream) {
    if (stream.idleTimer) {
      clearTimeout(stream.idleTimer);
      stream.idleTimer = null;
    }
    if (stream.maxTimer) {
      clearTimeout(stream.maxTimer);
      stream.maxTimer = null;
    }
    if (stream.drainTimer) {
      clearInterval(stream.drainTimer);
      stream.drainTimer = null;
    }
  }

  function abortStream(tunnel, streamId, reason, httpStatus = 502, sendAbortToAgent = true) {
    const stream = tunnel.streams.get(streamId);
    if (!stream) return;
    tunnel.streams.delete(streamId);
    clearStreamTimers(stream);
    stream.closed = true;

    if (sendAbortToAgent) {
      sendBinary(tunnel, encodeAbortFrame(streamId, reason));
    }

    const { res } = stream;
    if (!res.writableEnded) {
      if (!res.headersSent) {
        sendJson(res, httpStatus, { error: reason });
      } else {
        res.destroy();
      }
    }
  }

  function finishStream(tunnel, streamId) {
    const stream = tunnel.streams.get(streamId);
    if (!stream) return;
    tunnel.streams.delete(streamId);
    clearStreamTimers(stream);
    stream.closed = true;
    if (!stream.res.writableEnded) {
      stream.res.end();
    }
  }

  function cleanupTunnel(token, reason = 'agent disconnected') {
    const tunnel = tunnels.get(token);
    if (!tunnel) return;
    tunnels.delete(token);
    if (tunnel.ttlTimer) {
      tunnel.ttlTimer.cancel();
      tunnel.ttlTimer = null;
    }

    for (const streamId of Array.from(tunnel.streams.keys())) {
      abortStream(tunnel, streamId, `Tunnel closed: ${reason}`, 503, false);
    }

    for (const [termId, clientWs] of tunnel.termSessions.entries()) {
      if (clientWs.readyState === WebSocket.OPEN || clientWs.readyState === WebSocket.CONNECTING) {
        clientWs.close(1001, `Host disconnected: ${reason}`);
      }
      tunnel.termSessions.delete(termId);
    }

    log(`Tunnel closed id=${tunnel.id} (${reason}) active=${tunnels.size}`);
  }

  function forwardHttpStream(req, res, tunnel, baseUrl, forwardPathname, forwardPath, origin) {
    if (tunnel.streams.size >= MAX_IN_FLIGHT) {
      return sendJson(
        res,
        429,
        { error: 'Too many concurrent requests for this tunnel' },
        { 'Retry-After': '1' }
      );
    }

    if (tunnel.agentWs.readyState !== WebSocket.OPEN) {
      return sendJson(res, 503, { error: 'Host tunnel is not open' });
    }

    if (tunnel.agentWs.bufferedAmount > MAX_BUFFERED_BYTES) {
      return sendJson(
        res,
        503,
        { error: 'Host tunnel send buffer saturated; retry shortly' },
        { 'Retry-After': '1' }
      );
    }

    const isMcp = forwardPathname === '/mcp' || forwardPathname.startsWith('/mcp/');
    const bodyLimit = isMcp ? MAX_MCP_BODY_BYTES : MAX_BODY_BYTES;
    const declaredLength = Number(req.headers['content-length']);
    if (Number.isFinite(declaredLength) && declaredLength > bodyLimit) {
      return sendJson(res, 413, { error: `Payload exceeds limit of ${bodyLimit} bytes` });
    }

    const streamId = nextStreamId(tunnel);
    if (!streamId) {
      return sendJson(res, 503, { error: 'Unable to allocate stream id' });
    }

    const stream = {
      id: streamId,
      req,
      res,
      origin,
      headersSent: false,
      closed: false,
      receivedBytes: 0,
      idleTimer: null,
      maxTimer: null,
      drainTimer: null,
    };

    const resetIdleTimer = () => {
      if (stream.idleTimer) clearTimeout(stream.idleTimer);
      stream.idleTimer = setTimeout(() => {
        abortStream(tunnel, streamId, 'Host stream timed out', 504, true);
      }, STREAM_TIMEOUT_MS);
    };

    stream.resetIdleTimer = resetIdleTimer;
    stream.maxTimer = setTimeout(() => {
      abortStream(tunnel, streamId, 'Maximum stream duration exceeded', 504, true);
    }, MAX_STREAM_DURATION_MS);
    resetIdleTimer();

    tunnel.streams.set(streamId, stream);

    const headers = filterHeaders(req.headers, ['authorization', 'x-tunnel-token']);
    let headFrame;
    try {
      headFrame = encodeHeadFrame(streamId, {
        method: req.method,
        path: forwardPath,
        baseUrl,
        headers,
      });
    } catch (err) {
      abortStream(tunnel, streamId, err.message, 431, false);
      return;
    }

    if (!sendBinary(tunnel, headFrame)) {
      abortStream(tunnel, streamId, 'Host tunnel is not open', 503, false);
      return;
    }

    const pauseForBackpressure = () => {
      if (stream.drainTimer || stream.closed) return;
      req.pause();
      const started = Date.now();
      stream.drainTimer = setInterval(() => {
        if (stream.closed || tunnel.agentWs.readyState !== WebSocket.OPEN) {
          clearInterval(stream.drainTimer);
          stream.drainTimer = null;
          return;
        }
        if (tunnel.agentWs.bufferedAmount <= MAX_BUFFERED_BYTES / 2) {
          clearInterval(stream.drainTimer);
          stream.drainTimer = null;
          req.resume();
          return;
        }
        if (Date.now() - started >= BACKPRESSURE_TIMEOUT_MS) {
          clearInterval(stream.drainTimer);
          stream.drainTimer = null;
          abortStream(tunnel, streamId, 'Host tunnel backpressure timeout', 504, true);
          req.destroy();
        }
      }, BACKPRESSURE_POLL_MS);
    };

    req.on('data', (chunk) => {
      if (stream.closed) return;
      stream.receivedBytes += chunk.length;
      if (stream.receivedBytes > bodyLimit) {
        abortStream(tunnel, streamId, `Payload exceeds limit of ${bodyLimit} bytes`, 413, true);
        req.pause();
        return;
      }
      resetIdleTimer();
      for (let offset = 0; offset < chunk.length; offset += CHUNK_BYTES) {
        const slice =
          chunk.length - offset <= CHUNK_BYTES
            ? offset === 0
              ? chunk
              : chunk.subarray(offset)
            : chunk.subarray(offset, offset + CHUNK_BYTES);
        if (!sendBinary(tunnel, encodeFrame(FRAME_TYPE.HTTP_BODY, streamId, slice))) {
          abortStream(tunnel, streamId, 'Host tunnel closed during upload', 503, false);
          return;
        }
      }
      if (tunnel.agentWs.bufferedAmount > MAX_BUFFERED_BYTES) {
        pauseForBackpressure();
      }
    });

    req.on('end', () => {
      if (stream.closed) return;
      resetIdleTimer();
      if (!sendBinary(tunnel, encodeFrame(FRAME_TYPE.HTTP_END, streamId))) {
        abortStream(tunnel, streamId, 'Host tunnel closed before request finished', 503, false);
      }
    });

    req.on('aborted', () => {
      if (!stream.closed) {
        abortStream(tunnel, streamId, 'Client aborted request', 499, true);
      }
    });

    req.on('error', () => {
      if (!stream.closed) {
        abortStream(tunnel, streamId, 'Client request stream error', 400, true);
      }
    });

    res.on('close', () => {
      if (!stream.closed && !res.writableEnded) {
        abortStream(tunnel, streamId, 'Client disconnected', 499, true);
      }
    });
  }

  const server = http.createServer((req, res) => {
    const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
    const hostHeader = String(req.headers['x-forwarded-host'] || req.headers.host || 'localhost')
      .split(',')[0]
      .trim();
    const baseUrl = `${proto}://${hostHeader}`;
    const parsedUrl = new URL(req.url, baseUrl);
    const origin = req.headers['origin'];

    if (!checkOrigin(origin)) {
      return sendJson(res, 403, { error: 'Origin not allowed' });
    }
    applyCorsHeaders(res, origin);

    if (req.method === 'OPTIONS' && origin && allowedOrigins.size > 0) {
      res.writeHead(204, {
        'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, PATCH, OPTIONS',
        'Access-Control-Allow-Headers':
          'Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Method, Mcp-Name, X-Tunnel-Token',
        'Access-Control-Max-Age': '600',
      });
      return res.end();
    }

    if (req.method === 'GET' && parsedUrl.pathname === '/health') {
      return sendJson(res, 200, {
        ok: true,
        protocolVersion: PROTOCOL_VERSION,
        activeTunnels: tunnels.size,
        maxTunnels: MAX_TUNNELS,
      });
    }

    const { prefixTunnelId, forwardPathname, forwardPath } = parsePrefixedPath(
      parsedUrl.pathname,
      parsedUrl.search
    );
    const tunnel = resolveTunnel(req, parsedUrl, prefixTunnelId);

    if (!tunnel) {
      if (req.method === 'GET' && parsedUrl.pathname === '/') {
        const banner =
          '# ChatAgentBridge Relay\n\nSend authenticated requests with `Authorization: Bearer <token>` to `/mcp` (Streamable HTTP MCP) or `/guide`.\n';
        const buf = Buffer.from(banner, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/markdown; charset=utf-8',
          'Content-Length': buf.length,
        });
        return res.end(buf);
      }
      return sendJson(
        res,
        401,
        { error: 'Invalid or expired tunnel token' },
        { 'WWW-Authenticate': 'Bearer realm="ChatAgentBridge"' }
      );
    }

    // Blindly stream the raw HTTP request through the binary tunnel frame protocol
    forwardHttpStream(req, res, tunnel, baseUrl, forwardPathname, forwardPath, origin);
  });

  const maxFramePayload = Math.max(CHUNK_BYTES, MAX_HEAD_BYTES) + HEADER_SIZE + 4096;
  const registerWss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: maxFramePayload,
  });
  const termWss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
  });

  registerWss.on('connection', (ws, req, parsedUrl) => {
    const rawResume = String(parsedUrl.searchParams.get('resumeToken') || '').trim();
    const resumeMatch = /^rt_([0-9a-f]{8})_([0-9a-f]{32})$/.exec(rawResume);
    let id;
    let token;
    if (resumeMatch) {
      if (tunnels.has(rawResume)) {
        cleanupTunnel(rawResume, 'resumed by agent');
      }
      id = resumeMatch[1];
      token = rawResume;
    } else {
      ({ id, token } = generateTunnelCredentials());
    }
    const hostInfo = {
      hostname: parsedUrl.searchParams.get('hostname') || 'unknown',
      platform: parsedUrl.searchParams.get('platform') || 'unknown',
      cwd: parsedUrl.searchParams.get('cwd') || '',
    };

    const rawTtlMs = Number(parsedUrl.searchParams.get('ttlMs'));
    const ttlMs =
      Number.isFinite(rawTtlMs) && rawTtlMs >= MIN_TUNNEL_TTL_MS && rawTtlMs <= MAX_TUNNEL_TTL_MS
        ? Math.round(rawTtlMs)
        : null;
    const expiresAt = ttlMs ? new Date(Date.now() + ttlMs).toISOString() : null;

    const tunnel = {
      id,
      agentWs: ws,
      createdAt: new Date().toISOString(),
      ttlMs,
      expiresAt,
      ttlTimer: null,
      hostInfo,
      seq: 0,
      streams: new Map(),
      termSessions: new Map(),
    };

    if (ttlMs) {
      tunnel.ttlTimer = scheduleLongTimeout(() => {
        if (!tunnels.has(token)) return;
        log(`Tunnel TTL expired id=${id}`);
        try {
          if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
            ws.close(1000, 'Tunnel TTL expired');
          }
        } catch {}
        cleanupTunnel(token, 'ttl expired');
      }, ttlMs);
    }

    ws.isAlive = true;
    ws.on('pong', () => {
      ws.isAlive = true;
    });

    tunnels.set(token, tunnel);
    log(
      `Tunnel registered id=${id} host=${hostInfo.hostname} (${hostInfo.platform})${
        ttlMs ? ` ttlMs=${ttlMs}` : ''
      } active=${tunnels.size}/${MAX_TUNNELS}`
    );

    const registeredMsg = {
      type: 'registered',
      protocolVersion: PROTOCOL_VERSION,
      tunnelId: id,
      token,
      heartbeatMs: HEARTBEAT_MS,
      chunkSize: CHUNK_BYTES,
    };
    if (ttlMs) {
      registeredMsg.ttlMs = ttlMs;
      registeredMsg.expiresAt = expiresAt;
    }
    sendControl(tunnel, registeredMsg);

    ws.on('message', (raw, isBinary) => {
      // Binary frames: opaque HTTP response streams forwarded untouched
      if (isBinary) {
        let frame;
        try {
          frame = decodeFrame(raw);
        } catch (err) {
          log(`Malformed binary frame from id=${id}: ${err.message}`);
          ws.close(1002, 'Malformed binary frame');
          return;
        }

        const stream = tunnel.streams.get(frame.streamId);
        if (!stream) {
          return;
        }

        if (frame.frameType === FRAME_TYPE.HTTP_HEAD) {
          if (stream.headersSent) {
            abortStream(tunnel, frame.streamId, 'Duplicate response HTTP_HEAD', 502, true);
            return;
          }
          let meta;
          try {
            meta = decodeHeadPayload(frame.payload);
          } catch {
            abortStream(tunnel, frame.streamId, 'Invalid response HTTP_HEAD', 502, true);
            return;
          }
          const status = Number(meta.status);
          const safeStatus = Number.isInteger(status) && status >= 100 && status <= 599 ? status : 502;
          const headers = filterHeaders(meta.headers, ['access-control-allow-origin']);
          if (stream.origin && allowedOrigins.size > 0 && allowedOrigins.has(stream.origin)) {
            headers['access-control-allow-origin'] = stream.origin;
          }
          stream.headersSent = true;
          stream.resetIdleTimer();
          stream.res.writeHead(safeStatus, headers);
          return;
        }

        if (frame.frameType === FRAME_TYPE.HTTP_BODY) {
          if (!stream.headersSent) {
            abortStream(tunnel, frame.streamId, 'Received HTTP_BODY before HTTP_HEAD', 502, true);
            return;
          }
          stream.resetIdleTimer();
          if (frame.payload.length > 0 && !stream.res.writableEnded) {
            stream.res.write(frame.payload);
          }
          return;
        }

        if (frame.frameType === FRAME_TYPE.HTTP_END) {
          if (!stream.headersSent) {
            stream.headersSent = true;
            stream.res.writeHead(204);
          }
          finishStream(tunnel, frame.streamId);
          return;
        }

        if (frame.frameType === FRAME_TYPE.HTTP_ABORT) {
          const reason = frame.payload.length
            ? frame.payload.toString('utf8')
            : 'Host aborted response stream';
          abortStream(tunnel, frame.streamId, reason, 502, false);
          return;
        }
        return;
      }

      // Text frames: lightweight terminal stream control channel
      let msg;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        return;
      }

      if (msg.type === 'term_out' && msg.termId) {
        const clientWs = tunnel.termSessions.get(msg.termId);
        if (clientWs && clientWs.readyState === WebSocket.OPEN) {
          clientWs.send(msg.data ?? '', { compress: false });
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
      log(`Agent WS error id=${id}: ${err.message}`);
      cleanupTunnel(token, 'agent error');
    });
  });

  // Preserve interactive WebSocket terminal channel (/term or /t/<id>/term)
  termWss.on('connection', (clientWs, req, parsedUrl, tunnel) => {
    const termId = generateTermId();
    const cols = Math.max(Number(parsedUrl.searchParams.get('cols')) || 80, 10);
    const rows = Math.max(Number(parsedUrl.searchParams.get('rows')) || 24, 5);

    tunnel.termSessions.set(termId, clientWs);

    if (!sendControl(tunnel, { type: 'term_open', termId, cols, rows })) {
      tunnel.termSessions.delete(termId);
      clientWs.close(1011, 'Host tunnel unavailable');
      return;
    }

    clientWs.on('message', (raw, isBinary) => {
      const text = raw.toString('utf8');
      if (!isBinary && text.startsWith('{')) {
        try {
          const ctrl = JSON.parse(text);
          if (ctrl && ctrl.type === 'resize' && ctrl.cols && ctrl.rows) {
            sendControl(tunnel, {
              type: 'term_resize',
              termId,
              cols: Number(ctrl.cols),
              rows: Number(ctrl.rows),
            });
            return;
          }
          if (ctrl && ctrl.type === 'input' && typeof ctrl.data === 'string') {
            sendControl(tunnel, { type: 'term_in', termId, data: ctrl.data });
            return;
          }
        } catch {
          // Treat as raw terminal input
        }
      }
      if (!sendControl(tunnel, { type: 'term_in', termId, data: text })) {
        clientWs.close(1011, 'Host tunnel unavailable');
      }
    });

    const closeTerm = () => {
      if (!tunnel.termSessions.has(termId)) return;
      tunnel.termSessions.delete(termId);
      sendControl(tunnel, { type: 'term_close', termId });
    };

    clientWs.on('close', closeTerm);
    clientWs.on('error', closeTerm);
  });

  server.on('upgrade', (req, socket, head) => {
    const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const origin = req.headers['origin'];

    if (!checkOrigin(origin)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    if (parsedUrl.pathname === '/register') {
      if (REGISTER_KEY) {
        const auth = req.headers['authorization'];
        const key =
          (auth && auth.startsWith('Bearer ') ? auth.slice(7).trim() : '') ||
          parsedUrl.searchParams.get('key') ||
          '';
        if (!safeEqual(key, REGISTER_KEY)) {
          socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
          socket.destroy();
          return;
        }
      }

      if (tunnels.size >= MAX_TUNNELS) {
        socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }

      registerWss.handleUpgrade(req, socket, head, (ws) => {
        registerWss.emit('connection', ws, req, parsedUrl);
      });
      return;
    }

    const { prefixTunnelId, forwardPathname } = parsePrefixedPath(
      parsedUrl.pathname,
      parsedUrl.search
    );
    if (forwardPathname === '/term') {
      const tunnel = resolveTunnel(req, parsedUrl, prefixTunnelId);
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

  const heartbeatTimer = setInterval(() => {
    for (const [token, tunnel] of tunnels.entries()) {
      const ws = tunnel.agentWs;
      if (ws.isAlive === false) {
        log(`Heartbeat timeout id=${tunnel.id}, terminating`);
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
        log(
          `Listening on http://${HOST}:${addr.port} (protocol v${PROTOCOL_VERSION}, maxTunnels=${MAX_TUNNELS}, maxInFlight=${MAX_IN_FLIGHT})`
        );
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
