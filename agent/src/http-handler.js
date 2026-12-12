'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { URL } = require('url');
const {
  CHUNK_SIZE,
  FRAME_TYPE,
  decodeHeadPayload,
  encodeAbortFrame,
  encodeFrame,
  encodeHeadFrame,
  filterHeaders,
} = require('./frame');
const { createMcpHandler } = require('./mcp');

const GZIP_MIN_BYTES = 2048;
const MAX_MCP_BODY_BYTES = 2 * 1024 * 1024;
const MAX_EXEC_BODY_BYTES = 1024 * 1024;
const SEND_HIGH_WATER_BYTES = 1024 * 1024;

function acceptsGzip(headers) {
  const val = headers && headers['accept-encoding'];
  return typeof val === 'string' && /\bgzip\b/i.test(val);
}

function buildGuideText(baseUrl, token) {
  const tk = token || '<YOUR_TEMP_TOKEN>';
  return `# ChatAgentBridge Guide

## MCP (Streamable HTTP — Recommended)
- Endpoint: ${baseUrl}/mcp
- Method: POST (stateless; supports MCP 2026-07-28 and 2025-11-25 / 2025-06-18 / 2025-03-26)
- Auth Header: Authorization: Bearer ${tk}
- Tools: host_info, read_file, run_command, write_file

Example (2026-07-28 discovery):
curl -sS -X POST "${baseUrl}/mcp" \\
  -H "Authorization: Bearer ${tk}" \\
  -H "Content-Type: application/json" \\
  -H "MCP-Protocol-Version: 2026-07-28" \\
  -H "Mcp-Method: server/discover" \\
  -d '{"jsonrpc":"2.0","id":1,"method":"server/discover","params":{}}'

Example (tool call):
curl -sS -X POST "${baseUrl}/mcp" \\
  -H "Authorization: Bearer ${tk}" \\
  -H "Content-Type: application/json" \\
  -H "MCP-Protocol-Version: 2026-07-28" \\
  -H "Mcp-Method: tools/call" \\
  -H "Mcp-Name: host_info" \\
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"host_info","arguments":{}}}'

## Legacy REST Compatibility Endpoints
- GET  ${baseUrl}/info
- POST ${baseUrl}/exec        Body: {"cmd":"pwd && ls -la"}
- GET  ${baseUrl}/file?path=README.md          (binary stream)
- PUT  ${baseUrl}/file?path=demo.txt           (binary stream)
- WS   ${baseUrl.replace(/^http/, 'ws')}/term?token=${tk}&cols=80&rows=24
`;
}

function createAgentHttpBridge({ ws, hostOps, getToken, chunkSize = CHUNK_SIZE }) {
  const mcp = createMcpHandler(hostOps);
  const streams = new Map();
  const effectiveChunk = Math.min(Math.max(Number(chunkSize) || CHUNK_SIZE, 1024), 64 * 1024);

  function sendRaw(frame) {
    if (ws.readyState !== ws.OPEN) return false;
    ws.send(frame, { binary: true, compress: false });
    return true;
  }

  function waitForDrain(signal) {
    return new Promise((resolve, reject) => {
      if (ws.readyState !== ws.OPEN) return reject(new Error('Tunnel socket closed'));
      if (ws.bufferedAmount <= SEND_HIGH_WATER_BYTES) return resolve();
      const timer = setInterval(() => {
        if (signal && signal.aborted) {
          clearInterval(timer);
          reject(new Error('Stream aborted'));
          return;
        }
        if (ws.readyState !== ws.OPEN) {
          clearInterval(timer);
          reject(new Error('Tunnel socket closed'));
          return;
        }
        if (ws.bufferedAmount <= SEND_HIGH_WATER_BYTES / 2) {
          clearInterval(timer);
          resolve();
        }
      }, 15);
    });
  }

  function sendBufferedResponse(streamId, status, headers, body, reqHeaders) {
    const entry = streams.get(streamId);
    if (!entry || entry.controller.signal.aborted) return;
    streams.delete(streamId);

    const outHeaders = filterHeaders(headers);
    let payload = Buffer.isBuffer(body) ? body : Buffer.from(body || '');

    if (
      payload.length >= GZIP_MIN_BYTES &&
      !outHeaders['content-encoding'] &&
      acceptsGzip(reqHeaders)
    ) {
      payload = zlib.gzipSync(payload);
      outHeaders['content-encoding'] = 'gzip';
      outHeaders['vary'] = outHeaders['vary']
        ? `${outHeaders['vary']}, Accept-Encoding`
        : 'Accept-Encoding';
    }

    outHeaders['content-length'] = String(payload.length);

    if (!sendRaw(encodeHeadFrame(streamId, { status, headers: outHeaders }))) return;
    for (let offset = 0; offset < payload.length; offset += effectiveChunk) {
      const slice = payload.subarray(offset, offset + effectiveChunk);
      if (!sendRaw(encodeFrame(FRAME_TYPE.HTTP_BODY, streamId, slice))) return;
    }
    sendRaw(encodeFrame(FRAME_TYPE.HTTP_END, streamId));
  }

  function sendJson(streamId, status, obj, reqHeaders) {
    sendBufferedResponse(
      streamId,
      status,
      { 'content-type': 'application/json; charset=utf-8' },
      Buffer.from(JSON.stringify(obj), 'utf8'),
      reqHeaders
    );
  }

  function sendAbort(streamId, reason) {
    streams.delete(streamId);
    sendRaw(encodeAbortFrame(streamId, reason));
  }

  async function streamFileDownload(streamId, filePath, reqHeaders, signal) {
    const target = hostOps.resolvePath(filePath);
    let stat;
    try {
      stat = await fs.promises.stat(target);
      if (!stat.isFile()) {
        return sendJson(streamId, 400, { error: 'Path is not a regular file' }, reqHeaders);
      }
    } catch (err) {
      return sendJson(streamId, err.code === 'ENOENT' ? 404 : 400, { error: err.message }, reqHeaders);
    }

    if (signal.aborted || !streams.has(streamId)) return;

    const headOk = sendRaw(
      encodeHeadFrame(streamId, {
        status: 200,
        headers: {
          'content-type': 'application/octet-stream',
          'content-length': String(stat.size),
          'x-file-path': encodeURIComponent(target),
        },
      })
    );
    if (!headOk) {
      streams.delete(streamId);
      return;
    }

    const rs = fs.createReadStream(target, { highWaterMark: effectiveChunk });
    const onAbort = () => rs.destroy();
    signal.addEventListener('abort', onAbort, { once: true });

    try {
      for await (const chunk of rs) {
        if (signal.aborted) break;
        for (let offset = 0; offset < chunk.length; offset += effectiveChunk) {
          if (signal.aborted) break;
          await waitForDrain(signal);
          const slice = chunk.subarray(offset, offset + effectiveChunk);
          if (!sendRaw(encodeFrame(FRAME_TYPE.HTTP_BODY, streamId, slice))) {
            rs.destroy();
            return;
          }
        }
      }
      if (!signal.aborted && streams.has(streamId)) {
        streams.delete(streamId);
        sendRaw(encodeFrame(FRAME_TYPE.HTTP_END, streamId));
      }
    } catch (err) {
      if (!signal.aborted) {
        sendAbort(streamId, err.message || 'File read stream failed');
      }
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  function createFileUploadStream(streamId, filePath, reqHeaders, controller) {
    const target = hostOps.resolvePath(filePath);
    const dir = path.dirname(target);
    let tmpPath = null;
    let writeStream = null;
    let bytesWritten = 0;
    let failed = false;

    const cleanupTmp = () => {
      if (tmpPath) {
        const toRemove = tmpPath;
        tmpPath = null;
        fs.unlink(toRemove, () => {});
      }
    };

    try {
      fs.mkdirSync(dir, { recursive: true });
      tmpPath = path.join(
        dir,
        `.${path.basename(target)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
      );
      writeStream = fs.createWriteStream(tmpPath);
      writeStream.on('error', (err) => {
        if (failed) return;
        failed = true;
        cleanupTmp();
        sendJson(streamId, 400, { error: err.message }, reqHeaders);
      });
    } catch (err) {
      failed = true;
      cleanupTmp();
      sendJson(streamId, 400, { error: err.message }, reqHeaders);
      return null;
    }

    return {
      controller,
      onData(chunk) {
        if (failed || controller.signal.aborted) return;
        bytesWritten += chunk.length;
        writeStream.write(chunk);
      },
      onEnd() {
        if (failed || controller.signal.aborted) return;
        writeStream.end(() => {
          if (failed || controller.signal.aborted) {
            cleanupTmp();
            return;
          }
          const readyTmp = tmpPath;
          tmpPath = null;
          fs.rename(readyTmp, target, (err) => {
            if (err) {
              fs.unlink(readyTmp, () => {});
              sendJson(streamId, 400, { error: err.message }, reqHeaders);
              return;
            }
            sendJson(streamId, 200, { ok: true, path: target, bytesWritten }, reqHeaders);
          });
        });
      },
      onAbort() {
        failed = true;
        if (writeStream) writeStream.destroy();
        cleanupTmp();
      },
    };
  }

  function createBufferedStream(streamId, maxBytes, reqHeaders, controller, onComplete) {
    const chunks = [];
    let total = 0;
    let exceeded = false;

    return {
      controller,
      onData(chunk) {
        if (exceeded || controller.signal.aborted) return;
        total += chunk.length;
        if (total > maxBytes) {
          exceeded = true;
          chunks.length = 0;
          sendJson(streamId, 413, { error: `Payload exceeds limit of ${maxBytes} bytes` }, reqHeaders);
          return;
        }
        chunks.push(Buffer.from(chunk));
      },
      onEnd() {
        if (exceeded || controller.signal.aborted) return;
        const body = chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks);
        chunks.length = 0;
        Promise.resolve(onComplete(body)).catch((err) => {
          if (!controller.signal.aborted) {
            sendJson(streamId, 500, { error: err.message || 'Internal error' }, reqHeaders);
          }
        });
      },
      onAbort() {
        chunks.length = 0;
      },
    };
  }

  function openStream(streamId, meta) {
    const method = String(meta.method || 'GET').toUpperCase();
    const baseUrl = typeof meta.baseUrl === 'string' && meta.baseUrl ? meta.baseUrl : 'http://localhost';
    const rawPath = typeof meta.path === 'string' ? meta.path : '/';
    const headers = filterHeaders(meta.headers);
    const parsedUrl = new URL(rawPath, baseUrl);
    const pathname = parsedUrl.pathname;
    const controller = new AbortController();

    // Streaming file upload bypasses body buffering completely
    if (method === 'PUT' && pathname === '/file') {
      const filePath = parsedUrl.searchParams.get('path');
      if (!filePath) {
        streams.set(streamId, { controller, onData() {}, onEnd() {}, onAbort() {} });
        sendJson(streamId, 400, { error: 'Missing query parameter "path"' }, headers);
        return;
      }
      const placeholder = { controller, onData() {}, onEnd() {}, onAbort() {} };
      streams.set(streamId, placeholder);
      const uploadEntry = createFileUploadStream(streamId, filePath, headers, controller);
      if (uploadEntry && streams.has(streamId)) {
        streams.set(streamId, uploadEntry);
      }
      return;
    }

    if (pathname === '/mcp') {
      const entry = createBufferedStream(streamId, MAX_MCP_BODY_BYTES, headers, controller, async (body) => {
        const result = await mcp.handleRequest({
          method,
          headers,
          body,
          signal: controller.signal,
        });
        sendBufferedResponse(streamId, result.status, result.headers, result.body, headers);
      });
      streams.set(streamId, entry);
      return;
    }

    if (method === 'GET' && (pathname === '/guide' || pathname === '/')) {
      const entry = createBufferedStream(streamId, 16 * 1024, headers, controller, () => {
        const guide = buildGuideText(baseUrl, getToken());
        sendBufferedResponse(
          streamId,
          200,
          { 'content-type': 'text/markdown; charset=utf-8' },
          Buffer.from(guide, 'utf8'),
          headers
        );
      });
      streams.set(streamId, entry);
      return;
    }

    if (method === 'GET' && pathname === '/info') {
      const entry = createBufferedStream(streamId, 16 * 1024, headers, controller, () => {
        sendJson(streamId, 200, hostOps.getHostInfo(), headers);
      });
      streams.set(streamId, entry);
      return;
    }

    if (method === 'POST' && pathname === '/exec') {
      const entry = createBufferedStream(streamId, MAX_EXEC_BODY_BYTES, headers, controller, async (body) => {
        let parsed;
        try {
          parsed = JSON.parse(body.toString('utf8') || '{}');
        } catch {
          return sendJson(streamId, 400, { error: 'Invalid JSON body' }, headers);
        }
        if (!parsed.cmd || typeof parsed.cmd !== 'string') {
          return sendJson(streamId, 400, { error: 'Missing string field "cmd"' }, headers);
        }
        const result = await hostOps.execCommand({
          cmd: parsed.cmd,
          cwd: typeof parsed.cwd === 'string' ? parsed.cwd : undefined,
          timeoutMs: parsed.timeoutMs,
          maxOutputBytes: parsed.maxOutputBytes,
          hardMaxOutputBytes: hostOps.MAX_REST_OUTPUT_BYTES,
          signal: controller.signal,
        });
        sendJson(
          streamId,
          200,
          {
            ok: !result.error,
            stdout: result.stdout,
            stderr: result.stderr,
            exitCode: result.exitCode,
            truncated: result.truncated,
            ...(result.error ? { error: result.error } : {}),
          },
          headers
        );
      });
      streams.set(streamId, entry);
      return;
    }

    if (method === 'GET' && pathname === '/file') {
      const filePath = parsedUrl.searchParams.get('path');
      const entry = createBufferedStream(streamId, 16 * 1024, headers, controller, async () => {
        if (!filePath) {
          return sendJson(streamId, 400, { error: 'Missing query parameter "path"' }, headers);
        }
        await streamFileDownload(streamId, filePath, headers, controller.signal);
      });
      streams.set(streamId, entry);
      return;
    }

    const notFoundEntry = createBufferedStream(streamId, 16 * 1024, headers, controller, () => {
      sendJson(streamId, 404, { error: 'Not found' }, headers);
    });
    streams.set(streamId, notFoundEntry);
  }

  function handleFrame(frame) {
    const { frameType, streamId, payload } = frame;

    if (frameType === FRAME_TYPE.HTTP_HEAD) {
      if (streams.has(streamId)) {
        sendAbort(streamId, 'Duplicate request streamId');
        return;
      }
      let meta;
      try {
        meta = decodeHeadPayload(payload);
      } catch (err) {
        sendAbort(streamId, err.message);
        return;
      }
      openStream(streamId, meta);
      return;
    }

    const entry = streams.get(streamId);
    if (!entry) return;

    if (frameType === FRAME_TYPE.HTTP_BODY) {
      entry.onData(payload);
      return;
    }

    if (frameType === FRAME_TYPE.HTTP_END) {
      entry.onEnd();
      return;
    }

    if (frameType === FRAME_TYPE.HTTP_ABORT) {
      streams.delete(streamId);
      entry.controller.abort();
      entry.onAbort();
    }
  }

  function destroyAll() {
    for (const [streamId, entry] of streams.entries()) {
      streams.delete(streamId);
      entry.controller.abort();
      entry.onAbort();
    }
  }

  return {
    destroyAll,
    handleFrame,
    streams,
  };
}

module.exports = {
  buildGuideText,
  createAgentHttpBridge,
};
