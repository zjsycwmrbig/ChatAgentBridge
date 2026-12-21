'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const { createRelayServer } = require('../relay/src/server');
const { spawn } = require('child_process');
const {
  buildInvitePrompt,
  formatDuration,
  parseArgs,
  parseDuration,
  startAgent,
} = require('../agent/src/cli');
const { FRAME_TYPE, decodeFrame, encodeFrame } = require('../relay/src/frame');
const { createLocalBridgeServer } = require('../agent/src/local-bridge');
const WebSocket = require('../relay/node_modules/ws');

function httpRequest(url, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks),
        });
      });
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

function mcpCall(url, token, rpcBody, extraHeaders = {}) {
  const payload = typeof rpcBody === 'string' ? rpcBody : JSON.stringify(rpcBody);
  return httpRequest(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...extraHeaders,
    },
    body: payload,
  });
}

async function run() {
  const tmpDirA = fs.mkdtempSync(path.join(os.tmpdir(), 'cab-host-a-'));
  const tmpDirB = fs.mkdtempSync(path.join(os.tmpdir(), 'cab-host-b-'));
  const tmpDirC = fs.mkdtempSync(path.join(os.tmpdir(), 'cab-host-c-'));

  const relay = createRelayServer({
    port: 0,
    host: '127.0.0.1',
    registerKey: 'test-register-secret',
    heartbeatMs: 5000,
    maxTunnels: 2,
    maxInFlightPerTunnel: 2,
    maxMcpBodyBytes: 64 * 1024,
    maxBodyBytes: 1024 * 1024,
    allowedOrigins: 'https://allowed.example',
    silent: true,
  });

  const { port } = await relay.start();
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsBase = `ws://127.0.0.1:${port}`;

  let agentA;
  let agentB;

  try {
    // 1. Frame codec parity between relay/ and agent/
    const relayFrameSrc = fs.readFileSync(path.resolve(__dirname, '../relay/src/frame.js'), 'utf8');
    const agentFrameSrc = fs.readFileSync(path.resolve(__dirname, '../agent/src/frame.js'), 'utf8');
    assert.strictEqual(relayFrameSrc, agentFrameSrc, 'relay/src/frame.js and agent/src/frame.js must stay identical');
    const sample = crypto.randomBytes(123);
    const decoded = decodeFrame(encodeFrame(FRAME_TYPE.HTTP_BODY, 42, sample));
    assert.strictEqual(decoded.frameType, FRAME_TYPE.HTTP_BODY);
    assert.strictEqual(decoded.streamId, 42);
    assert.deepStrictEqual(decoded.payload, sample);
    console.log('[PASS] 1. Binary frame codec parity and round-trip');

    // 2. Health check initial state
    let res = await httpRequest(`${baseUrl}/health`);
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(JSON.parse(res.body.toString()), {
      ok: true,
      protocolVersion: 2,
      activeTunnels: 0,
      maxTunnels: 2,
    });
    console.log('[PASS] 2. /health initial state (protocol v2)');

    // 3. Reject invalid REGISTER_KEY
    const badAgent = startAgent({
      relay: baseUrl,
      key: 'wrong-key',
      cwd: tmpDirA,
      silent: true,
    });
    await assert.rejects(() => badAgent.ready, 'Wrong REGISTER_KEY should fail');
    console.log('[PASS] 3. Wrong REGISTER_KEY rejected');

    // 4. Register two hosts and enforce MAX_TUNNELS = 2
    agentA = startAgent({ relay: baseUrl, key: 'test-register-secret', cwd: tmpDirA, silent: true });
    agentB = startAgent({ relay: baseUrl, key: 'test-register-secret', cwd: tmpDirB, silent: true });
    const infoA = await agentA.ready;
    const infoB = await agentB.ready;

    assert.match(infoA.token, /^rt_[a-f0-9]{8}_[a-f0-9]{32}$/);
    assert.match(infoB.token, /^rt_[a-f0-9]{8}_[a-f0-9]{32}$/);
    assert.notStrictEqual(infoA.tunnelId, infoB.tunnelId);
    assert.ok(infoA.prompt.includes(infoA.mcpUrl));
    assert.ok(infoA.prompt.includes(infoA.token));
    assert.ok(infoA.prompt.includes('这是我们的项目'));
    assert.ok(infoA.prompt.includes('项目目录：'));
    assert.ok(infoA.prompt.includes(tmpDirA));
    assert.ok(infoA.prompt.includes('host_info'));
    assert.ok(!infoA.prompt.includes('建议这样开始'));
    const invitePrompt = buildInvitePrompt({
      relay: 'https://relay.example.com',
      registerKey: 'test-register-secret',
    });
    assert.ok(invitePrompt.includes('https://github.com/zjsycwmrbig/ChatAgentBridge.git'));
    assert.ok(invitePrompt.includes('chat-agent relay'));
    assert.ok(invitePrompt.includes('chat-agent key set'));
    assert.ok(invitePrompt.includes('完整的“ChatAgentBridge 接入信息”'));

    const agentC = startAgent({ relay: baseUrl, key: 'test-register-secret', cwd: tmpDirC, silent: true });
    await assert.rejects(() => agentC.ready, 'Third tunnel should be rejected when MAX_TUNNELS=2');
    console.log('[PASS] 4. Multi-host registration, token format & MAX_TUNNELS quota');

    // 5. Unauthorized request returns 401 with WWW-Authenticate
    res = await httpRequest(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.strictEqual(res.status, 401);
    assert.ok(String(res.headers['www-authenticate'] || '').includes('Bearer'));
    console.log('[PASS] 5. Missing/invalid token rejected with 401 + WWW-Authenticate');

    // 6. Origin allowlist enforcement
    res = await httpRequest(`${baseUrl}/health`, {
      headers: { Origin: 'https://evil.example' },
    });
    assert.strictEqual(res.status, 403);
    res = await httpRequest(`${baseUrl}/health`, {
      headers: { Origin: 'https://allowed.example' },
    });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.headers['access-control-allow-origin'], 'https://allowed.example');
    console.log('[PASS] 6. Origin allowlist returns 403/200 as configured');

    // 7. Multi-host isolation (plain /mcp, prefixed /t/<id>/mcp, mismatched prefix)
    res = await mcpCall(infoA.mcpUrl, infoA.token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'host_info', arguments: {} },
    }, { 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'tools/call', 'Mcp-Name': 'host_info' });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(JSON.parse(res.body.toString()).result.structuredContent.host.cwd, tmpDirA);

    res = await mcpCall(`${baseUrl}/mcp`, infoB.token, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'host_info', arguments: {} },
    }, { 'MCP-Protocol-Version': '2026-07-28' });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(JSON.parse(res.body.toString()).result.structuredContent.host.cwd, tmpDirB);

    res = await mcpCall(infoB.mcpUrl, infoA.token, {
      jsonrpc: '2.0',
      id: 3,
      method: 'ping',
    });
    assert.strictEqual(res.status, 401);
    console.log('[PASS] 7. Multi-host MCP routing isolation and tunnelId prefix verification');

    // 8. MCP 2026-07-28 stateless contract
    res = await httpRequest(infoA.mcpUrl, {
      method: 'GET',
      headers: { Authorization: `Bearer ${infoA.token}` },
    });
    assert.strictEqual(res.status, 405);
    assert.strictEqual(res.headers.allow, 'POST');

    res = await mcpCall(
      infoA.mcpUrl,
      infoA.token,
      { jsonrpc: '2.0', id: 10, method: 'server/discover', params: {} },
      { 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'server/discover' }
    );
    assert.strictEqual(res.status, 200);
    const discover = JSON.parse(res.body.toString()).result;
    assert.strictEqual(discover.resultType, 'complete');
    assert.ok(discover.supportedVersions.includes('2026-07-28'));
    assert.ok(discover.supportedVersions.includes('2025-11-25'));
    assert.strictEqual(typeof discover.ttlMs, 'number');
    assert.strictEqual(discover.cacheScope, 'private');

    res = await mcpCall(
      infoA.mcpUrl,
      infoA.token,
      { jsonrpc: '2.0', id: 11, method: 'tools/list', params: {} },
      { 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'tools/list' }
    );
    const list2026 = JSON.parse(res.body.toString()).result;
    assert.strictEqual(list2026.resultType, 'complete');
    assert.strictEqual(list2026.cacheScope, 'private');
    assert.deepStrictEqual(
      list2026.tools.map((t) => t.name),
      ['host_info', 'read_file', 'run_command', 'write_file', 'list_skills', 'read_skill']
    );

    // Header mismatch (-32020)
    res = await mcpCall(
      infoA.mcpUrl,
      infoA.token,
      { jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'host_info', arguments: {} } },
      { 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Name': 'other_tool' }
    );
    assert.strictEqual(res.status, 400);
    assert.strictEqual(JSON.parse(res.body.toString()).error.code, -32020);

    // Unsupported protocol version (-32022)
    res = await mcpCall(
      infoA.mcpUrl,
      infoA.token,
      { jsonrpc: '2.0', id: 13, method: 'ping' },
      { 'MCP-Protocol-Version': '2099-01-01' }
    );
    assert.strictEqual(res.status, 400);
    assert.strictEqual(JSON.parse(res.body.toString()).error.code, -32022);

    // Unknown method on 2026-07-28 returns 404 / -32601
    res = await mcpCall(
      infoA.mcpUrl,
      infoA.token,
      { jsonrpc: '2.0', id: 14, method: 'no/suchMethod', params: {} },
      { 'MCP-Protocol-Version': '2026-07-28' }
    );
    assert.strictEqual(res.status, 404);
    assert.strictEqual(JSON.parse(res.body.toString()).error.code, -32601);
    console.log('[PASS] 8. MCP 2026-07-28 discover, tools/list, header checks & error codes');

    // 9. MCP tools: write_file, read_file (pagination), run_command
    const multiLine = Array.from({ length: 20 }, (_, i) => `line-${i + 1}`).join('\n') + '\n';
    res = await mcpCall(
      infoA.mcpUrl,
      infoA.token,
      {
        jsonrpc: '2.0',
        id: 20,
        method: 'tools/call',
        params: { name: 'write_file', arguments: { path: 'notes/lines.txt', content: multiLine } },
      },
      { 'MCP-Protocol-Version': '2026-07-28' }
    );
    assert.strictEqual(JSON.parse(res.body.toString()).result.isError, false);

    res = await mcpCall(
      infoA.mcpUrl,
      infoA.token,
      {
        jsonrpc: '2.0',
        id: 21,
        method: 'tools/call',
        params: {
          name: 'read_file',
          arguments: { path: 'notes/lines.txt', offsetLines: 5, maxLines: 3 },
        },
      },
      { 'MCP-Protocol-Version': '2026-07-28' }
    );
    const readRes = JSON.parse(res.body.toString()).result.structuredContent;
    assert.strictEqual(readRes.content, 'line-5\nline-6\nline-7\n');
    assert.strictEqual(readRes.linesReturned, 3);
    assert.strictEqual(readRes.truncated, true);

    res = await mcpCall(
      infoA.mcpUrl,
      infoA.token,
      {
        jsonrpc: '2.0',
        id: 22,
        method: 'tools/call',
        params: { name: 'run_command', arguments: { cmd: 'echo MCP_RUN_OK' } },
      },
      { 'MCP-Protocol-Version': '2026-07-28' }
    );
    const runRes = JSON.parse(res.body.toString()).result;
    assert.strictEqual(runRes.isError, false);
    assert.ok(runRes.structuredContent.stdout.includes('MCP_RUN_OK'));
    console.log('[PASS] 9. MCP write_file, paginated read_file & run_command');

    // 10. MCP 2025-11-25 legacy Streamable HTTP flow + non-zero exit code isError
    res = await mcpCall(infoA.mcpUrl, infoA.token, {
      jsonrpc: '2.0',
      id: 30,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
    });
    assert.strictEqual(res.status, 200);
    const initRes = JSON.parse(res.body.toString()).result;
    assert.strictEqual(initRes.protocolVersion, '2025-11-25');
    assert.strictEqual(initRes.resultType, undefined);

    res = await mcpCall(
      infoA.mcpUrl,
      infoA.token,
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { 'MCP-Protocol-Version': '2025-11-25' }
    );
    assert.strictEqual(res.status, 202);

    res = await mcpCall(
      infoA.mcpUrl,
      infoA.token,
      { jsonrpc: '2.0', id: 31, method: 'tools/list', params: {} },
      { 'MCP-Protocol-Version': '2025-11-25' }
    );
    assert.strictEqual(JSON.parse(res.body.toString()).result.resultType, undefined);

    res = await mcpCall(
      infoA.mcpUrl,
      infoA.token,
      { jsonrpc: '2.0', id: 32, method: 'tools/call', params: { name: 'run_command', arguments: { cmd: 'echo boom >&2; exit 7' } } },
      { 'MCP-Protocol-Version': '2025-11-25' }
    );
    assert.strictEqual(res.status, 200);
    const failTool = JSON.parse(res.body.toString()).result;
    assert.strictEqual(failTool.isError, true);
    assert.strictEqual(failTool.structuredContent.exitCode, 7);
    assert.ok(failTool.structuredContent.stderr.includes('boom'));
    console.log('[PASS] 10. MCP 2025-11-25 legacy flow and tool-level isError semantics');

    // 11. Agent-side command output truncation (head + tail preserved)
    res = await mcpCall(
      infoA.mcpUrl,
      infoA.token,
      {
        jsonrpc: '2.0',
        id: 40,
        method: 'tools/call',
        params: {
          name: 'run_command',
          arguments: {
            cmd: `node -e "process.stdout.write('START_MARK\\n' + 'x'.repeat(200000) + '\\nEND_MARK\\n')"`,
            maxOutputBytes: 4096,
          },
        },
      },
      { 'MCP-Protocol-Version': '2026-07-28' }
    );
    const trunc = JSON.parse(res.body.toString()).result.structuredContent;
    assert.strictEqual(trunc.truncated, true);
    assert.ok(trunc.stdoutBytes > 200000);
    assert.ok(trunc.stdout.length < 5000);
    assert.ok(trunc.stdout.includes('START_MARK') && trunc.stdout.includes('END_MARK'));
    console.log('[PASS] 11. Host-side output truncation preserves head and tail');

    // 12. End-to-end gzip compression passthrough
    res = await mcpCall(
      infoA.mcpUrl,
      infoA.token,
      { jsonrpc: '2.0', id: 41, method: 'tools/list', params: {} },
      { 'MCP-Protocol-Version': '2026-07-28', 'Accept-Encoding': 'gzip' }
    );
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.headers['content-encoding'], 'gzip');
    const unzipped = JSON.parse(zlib.gunzipSync(res.body).toString('utf8'));
    assert.strictEqual(unzipped.result.tools.length, 6);
    console.log('[PASS] 12. End-to-end gzip compression passthrough');

    // 13. Multi-chunk binary streaming PUT /file & GET /file + binary detection in MCP read_file
    const binaryPayload = Buffer.concat([Buffer.from([0x00, 0x01, 0x02, 0x03]), crypto.randomBytes(256 * 1024)]);
    res = await httpRequest(`${baseUrl}/file?path=bin/blob.dat`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${infoA.token}` },
      body: binaryPayload,
    });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(JSON.parse(res.body.toString()).bytesWritten, binaryPayload.length);

    res = await httpRequest(`${baseUrl}/file?path=bin/blob.dat`, {
      headers: { Authorization: `Bearer ${infoA.token}` },
    });
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(res.body, binaryPayload);

    res = await mcpCall(
      infoA.mcpUrl,
      infoA.token,
      { jsonrpc: '2.0', id: 42, method: 'tools/call', params: { name: 'read_file', arguments: { path: 'bin/blob.dat' } } },
      { 'MCP-Protocol-Version': '2026-07-28' }
    );
    const binCheck = JSON.parse(res.body.toString()).result;
    assert.strictEqual(binCheck.isError, true);
    assert.strictEqual(binCheck.structuredContent.code, 'EBINARY');
    console.log('[PASS] 13. Multi-chunk binary streaming /file round-trip & read_file binary guard');

    // 14. Legacy REST /guide, /info, /exec compatibility
    res = await httpRequest(`${baseUrl}/guide?token=${encodeURIComponent(infoA.token)}`);
    assert.strictEqual(res.status, 200);
    assert.ok(res.body.toString('utf8').includes('/mcp'));

    res = await httpRequest(`${baseUrl}/info`, { headers: { Authorization: `Bearer ${infoA.token}` } });
    assert.strictEqual(JSON.parse(res.body.toString()).host.cwd, tmpDirA);

    res = await httpRequest(`${baseUrl}/exec`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${infoA.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ cmd: 'echo REST_COMPAT_OK' }),
    });
    assert.ok(JSON.parse(res.body.toString()).stdout.includes('REST_COMPAT_OK'));
    console.log('[PASS] 14. Legacy REST /guide, /info & /exec compatibility');

    // 15. Tighter MAX_MCP_BODY_BYTES (64 KiB in test relay) returns 413
    const oversized = JSON.stringify({
      jsonrpc: '2.0',
      id: 50,
      method: 'tools/call',
      params: { name: 'write_file', arguments: { path: 'big.txt', content: 'a'.repeat(80 * 1024) } },
    });
    res = await mcpCall(infoA.mcpUrl, infoA.token, oversized);
    assert.strictEqual(res.status, 413);
    console.log('[PASS] 15. MAX_MCP_BODY_BYTES enforced (413)');

    // 16. MAX_IN_FLIGHT_PER_TUNNEL = 2 returns 429 and client abort frees slots
    const slowBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 60,
      method: 'tools/call',
      params: { name: 'run_command', arguments: { cmd: 'sleep 5' } },
    });
    const openAbortable = () =>
      new Promise((resolve) => {
        const req = http.request(
          infoA.mcpUrl,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${infoA.token}`,
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(slowBody),
            },
          },
          () => {}
        );
        req.on('error', () => {});
        req.write(slowBody);
        req.end(() => resolve(req));
      });

    const slowReq1 = await openAbortable();
    const slowReq2 = await openAbortable();
    await new Promise((r) => setTimeout(r, 120));

    res = await mcpCall(infoA.mcpUrl, infoA.token, { jsonrpc: '2.0', id: 61, method: 'ping' });
    assert.strictEqual(res.status, 429);
    assert.strictEqual(res.headers['retry-after'], '1');

    slowReq1.destroy();
    slowReq2.destroy();
    await new Promise((r) => setTimeout(r, 250));
    assert.strictEqual(agentA.getActiveStreamCount(), 0, 'Aborted streams should be cleaned up on agent');
    console.log('[PASS] 16. MAX_IN_FLIGHT_PER_TUNNEL (429) & client abort propagation');

    // 17. Interactive WS /term still works with prefixed path
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(
        `${wsBase}/t/${infoA.tunnelId}/term?token=${encodeURIComponent(infoA.token)}&cols=80&rows=24`
      );
      let output = '';
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error(`WS /term timed out: ${JSON.stringify(output)}`));
      }, 8000);
      ws.on('open', () => ws.send('echo PTY_V2_OK\n'));
      ws.on('message', (data) => {
        output += data.toString('utf8');
        if (output.includes('PTY_V2_OK')) {
          clearTimeout(timer);
          ws.send('exit\n');
          ws.close();
          resolve();
        }
      });
      ws.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    console.log('[PASS] 17. Interactive WS /term compatibility');

    // 18. Disconnecting Host A invalidates only Host A; Host B stays alive
    await agentA.stop();
    await new Promise((r) => setTimeout(r, 150));

    res = await httpRequest(`${baseUrl}/health`);
    assert.strictEqual(JSON.parse(res.body.toString()).activeTunnels, 1);

    res = await mcpCall(infoA.mcpUrl, infoA.token, { jsonrpc: '2.0', id: 70, method: 'ping' });
    assert.strictEqual(res.status, 401);

    res = await mcpCall(infoB.mcpUrl, infoB.token, { jsonrpc: '2.0', id: 71, method: 'ping' });
    assert.strictEqual(res.status, 200);
    console.log('[PASS] 18. Isolated disconnect cleanup across multiple hosts');

    await agentB.stop();
    agentB = null;
    await new Promise((r) => setTimeout(r, 100));

    // 19. TTL duration parsing, formatting & CLI arg parsing
    assert.strictEqual(parseDuration('30s'), 30000);
    assert.strictEqual(parseDuration('15m'), 15 * 60 * 1000);
    assert.strictEqual(parseDuration('2h'), 2 * 60 * 60 * 1000);
    assert.strictEqual(parseDuration('1h30m'), 90 * 60 * 1000);
    assert.strictEqual(parseDuration('1d 2h 30s'), (86400 + 7200 + 30) * 1000);
    assert.strictEqual(formatDuration(90 * 60 * 1000), '1h 30m');
    assert.throws(() => parseDuration('30'), /带单位/);
    assert.throws(() => parseDuration('0s'), /大于 0/);
    assert.throws(() => parseDuration('abc'), /带单位/);
    const parsedCli = parseArgs(['-d', '-t', '2h', '--no-copy', 'start']);
    assert.strictEqual(parsedCli.daemon, 'true');
    assert.strictEqual(parsedCli.ttl, '2h');
    assert.strictEqual(parsedCli['no-copy'], 'true');
    assert.deepStrictEqual(parsedCli._, ['start']);
    console.log('[PASS] 19. TTL duration parsing, formatting & CLI flag parsing');

    // 20. Tunnel TTL auto-expiration invalidates token and cleans up relay
    let expiredEvent = null;
    const ttlAgent = startAgent({
      relay: baseUrl,
      key: 'test-register-secret',
      cwd: tmpDirA,
      ttlMs: 1200,
      silent: true,
      onExpire: (ev) => {
        expiredEvent = ev;
      },
    });
    const ttlInfo = await ttlAgent.ready;
    assert.strictEqual(ttlInfo.ttlMs, 1200);
    assert.ok(ttlInfo.expiresAt);

    res = await mcpCall(ttlInfo.mcpUrl, ttlInfo.token, {
      jsonrpc: '2.0',
      id: 80,
      method: 'tools/call',
      params: { name: 'host_info', arguments: {} },
    }, { 'MCP-Protocol-Version': '2026-07-28' });
    assert.strictEqual(res.status, 200);
    const ttlHostInfo = JSON.parse(res.body.toString()).result.structuredContent;
    assert.strictEqual(ttlHostInfo.ttlMs, 1200);
    assert.ok(ttlHostInfo.expiresAt);

    const expireDeadline = Date.now() + 4000;
    while (!expiredEvent && Date.now() < expireDeadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(expiredEvent, 'onExpire should be called after TTL elapses');
    res = await mcpCall(ttlInfo.mcpUrl, ttlInfo.token, { jsonrpc: '2.0', id: 81, method: 'ping' });
    assert.strictEqual(res.status, 401);
    res = await httpRequest(`${baseUrl}/health`);
    assert.strictEqual(JSON.parse(res.body.toString()).activeTunnels, 0);
    console.log('[PASS] 20. Tunnel TTL expiration closes tunnel and invalidates token');

    // 21. Background daemon mode lifecycle (start -d, list, info, MCP call, stop)
    const cliPath = path.resolve(__dirname, '../agent/src/cli.js');
    const daemonConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cab-daemon-cfg-'));
    const daemonEnv = {
      ...process.env,
      CHAT_AGENT_CONFIG: path.join(daemonConfigDir, 'config.json'),
      NO_COLOR: '1',
    };
    const runCli = (cliArgs) =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [cliPath, ...cliArgs], {
          env: daemonEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (d) => {
          stdout += d.toString('utf8');
        });
        child.stderr.on('data', (d) => {
          stderr += d.toString('utf8');
        });
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          reject(new Error(`CLI timed out: ${cliArgs.join(' ')}\nstdout: ${stdout}\nstderr: ${stderr}`));
        }, 15000);
        child.on('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
        child.on('close', (status) => {
          clearTimeout(timer);
          resolve({ status, stdout, stderr });
        });
      });

    try {
      const startOut = await runCli([
        '-d',
        '--ttl',
        '30s',
        '--no-copy',
        '--relay',
        baseUrl,
        '--key',
        'test-register-secret',
        '--cwd',
        tmpDirA,
      ]);
      assert.strictEqual(startOut.status, 0, `daemon start failed: ${startOut.stderr}`);
      assert.ok(startOut.stdout.includes('DAEMON'));

      const idMatch = /隧道 ID\s+([a-f0-9]{8})/.exec(startOut.stdout);
      const tokenMatch = /临时密钥\s+(rt_[a-f0-9]{8}_[a-f0-9]{32})/.exec(startOut.stdout);
      assert.ok(idMatch && tokenMatch, 'daemon output should include tunnelId and token');
      const daemonId = idMatch[1];
      const daemonToken = tokenMatch[1];

      const listOut = await runCli(['list']);
      assert.strictEqual(listOut.status, 0);
      assert.ok(listOut.stdout.includes(daemonId));

      const infoOut = await runCli(['info', daemonId, '--no-copy']);
      assert.strictEqual(infoOut.status, 0);
      assert.ok(infoOut.stdout.includes(daemonToken));

      res = await mcpCall(`${baseUrl}/t/${daemonId}/mcp`, daemonToken, {
        jsonrpc: '2.0',
        id: 90,
        method: 'tools/call',
        params: { name: 'host_info', arguments: {} },
      }, { 'MCP-Protocol-Version': '2026-07-28' });
      assert.strictEqual(res.status, 200);
      assert.strictEqual(JSON.parse(res.body.toString()).result.structuredContent.ttlMs, 30000);

      const stopOut = await runCli(['stop', daemonId]);
      assert.strictEqual(stopOut.status, 0, `daemon stop failed: ${stopOut.stderr}`);
      await new Promise((r) => setTimeout(r, 150));

      res = await mcpCall(`${baseUrl}/t/${daemonId}/mcp`, daemonToken, {
        jsonrpc: '2.0',
        id: 91,
        method: 'ping',
      });
      assert.strictEqual(res.status, 401);

      const listAfterStop = await runCli(['list']);
      assert.strictEqual(listAfterStop.status, 0);
      assert.ok(listAfterStop.stdout.includes('当前没有运行中的后台隧道'));
      console.log('[PASS] 21. Background daemon CLI lifecycle (start -d, list, info, stop)');

      // 22. Background daemon auto-exits when TTL expires
      const shortOut = await runCli([
        '-d',
        '--ttl',
        '2s',
        '--no-copy',
        '--relay',
        baseUrl,
        '--key',
        'test-register-secret',
        '--cwd',
        tmpDirB,
      ]);
      assert.strictEqual(shortOut.status, 0, `short daemon start failed: ${shortOut.stderr}`);
      const shortId = /隧道 ID\s+([a-f0-9]{8})/.exec(shortOut.stdout)[1];
      const shortToken = /临时密钥\s+(rt_[a-f0-9]{8}_[a-f0-9]{32})/.exec(shortOut.stdout)[1];

      await new Promise((r) => setTimeout(r, 2500));
      res = await mcpCall(`${baseUrl}/t/${shortId}/mcp`, shortToken, {
        jsonrpc: '2.0',
        id: 92,
        method: 'ping',
      });
      assert.strictEqual(res.status, 401);

      const listAfterExpire = await runCli(['list']);
      assert.strictEqual(listAfterExpire.status, 0);
      assert.ok(listAfterExpire.stdout.includes('当前没有运行中的后台隧道'));
      console.log('[PASS] 22. Background daemon auto-exits and cleans up after TTL expires');
    } finally {
      await runCli(['stop', 'all']);
      fs.rmSync(daemonConfigDir, { recursive: true, force: true });
    }


    // 23. Antigravity-only skills discovery, prompt injection, list_skills/read_skill & --no-skills
    const skillHomeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cab-skill-home-'));
    const skillWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cab-skill-work-'));
    let skillAgent = null;
    let noSkillAgent = null;
    try {
      // Stop existing agents to free up MAX_TUNNELS=2 slots
      if (agentA) {
        await agentA.stop();
        agentA = null;
      }
      if (agentB) {
        await agentB.stop();
        agentB = null;
      }

      // Global Antigravity skill with YAML folded multiline description + resource file
      const globalSkillDir = path.join(skillHomeDir, '.gemini', 'config', 'skills', 'feishu-notify');
      fs.mkdirSync(path.join(globalSkillDir, 'scripts'), { recursive: true });
      fs.writeFileSync(
        path.join(globalSkillDir, 'SKILL.md'),
        [
          '---',
          'name: feishu-notify',
          'description: >-',
          '  Send Feishu webhook notifications',
          '  for task status updates.',
          '---',
          '# Feishu Notify',
          'Body line 1',
        ].join('\n')
      );
      fs.writeFileSync(path.join(globalSkillDir, 'scripts', 'send.sh'), '#!/bin/sh\necho ok\n');
      fs.writeFileSync(path.join(globalSkillDir, '..notes.txt'), 'double-dot-prefix-ok\n');

      // Global skill that will be overridden by workspace skill of the same name
      const overriddenGlobalDir = path.join(skillHomeDir, '.gemini', 'config', 'skills', 'shared-skill');
      fs.mkdirSync(overriddenGlobalDir, { recursive: true });
      fs.writeFileSync(
        path.join(overriddenGlobalDir, 'SKILL.md'),
        '---\nname: shared-skill\ndescription: Global version\n---\nGLOBAL BODY\n'
      );

      // Workspace skill overrides global skill
      const wsSkillDir = path.join(skillWorkDir, '.agents', 'skills', 'shared-skill');
      fs.mkdirSync(wsSkillDir, { recursive: true });
      fs.writeFileSync(
        path.join(wsSkillDir, 'SKILL.md'),
        '---\nname: shared-skill\ndescription: Workspace override version\n---\nWORKSPACE BODY\n'
      );

      // Skill with disable-model-invocation: true (omitted from auto prompt summary)
      const manualSkillDir = path.join(skillHomeDir, '.gemini', 'config', 'skills', 'manual-only');
      fs.mkdirSync(manualSkillDir, { recursive: true });
      fs.writeFileSync(
        path.join(manualSkillDir, 'SKILL.md'),
        '---\nname: manual-only\ndescription: Manual only skill\ndisable-model-invocation: true\n---\nMANUAL\n'
      );

      // Non-Antigravity and builtin directories that MUST be ignored
      for (const ignoredDir of [
        path.join(skillHomeDir, '.claude', 'skills', 'claude-only'),
        path.join(skillHomeDir, '.codex', 'skills', 'codex-only'),
        path.join(skillHomeDir, '.gemini', 'antigravity', 'builtin', 'skills', 'native_swarm'),
      ]) {
        fs.mkdirSync(ignoredDir, { recursive: true });
        fs.writeFileSync(
          path.join(ignoredDir, 'SKILL.md'),
          `---\nname: ${path.basename(ignoredDir)}\ndescription: Should be ignored\n---\nIGNORED\n`
        );
      }

      skillAgent = startAgent({
        relay: baseUrl,
        key: 'test-register-secret',
        cwd: skillWorkDir,
        skillsHomeDir: skillHomeDir,
        silent: true,
      });
      const skillInfo = await skillAgent.ready;

      assert.ok(skillInfo.prompt.includes('主机反重力 Skills'));
      assert.ok(skillInfo.prompt.includes('[workspace] shared-skill: Workspace override version'));
      assert.ok(skillInfo.prompt.includes('[global] feishu-notify: Send Feishu webhook notifications for task status updates.'));
      assert.ok(!skillInfo.prompt.includes('manual-only'));
      assert.ok(!skillInfo.prompt.includes('claude-only'));
      assert.ok(!skillInfo.prompt.includes('codex-only'));
      assert.ok(!skillInfo.prompt.includes('native_swarm'));

      // list_skills
      res = await mcpCall(
        skillInfo.mcpUrl,
        skillInfo.token,
        { jsonrpc: '2.0', id: 230, method: 'tools/call', params: { name: 'list_skills', arguments: {} } },
        { 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'tools/call', 'Mcp-Name': 'list_skills' }
      );
      assert.strictEqual(res.status, 200);
      const listSkillsOut = JSON.parse(res.body.toString()).result.structuredContent;
      assert.strictEqual(listSkillsOut.enabled, true);
      assert.deepStrictEqual(
        listSkillsOut.skills.map((s) => `${s.scope}:${s.name}`),
        ['workspace:shared-skill', 'global:feishu-notify', 'global:manual-only']
      );

      // read_skill (SKILL.md)
      res = await mcpCall(
        skillInfo.mcpUrl,
        skillInfo.token,
        { jsonrpc: '2.0', id: 231, method: 'tools/call', params: { name: 'read_skill', arguments: { name: 'shared-skill' } } },
        { 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'tools/call', 'Mcp-Name': 'read_skill' }
      );
      const readShared = JSON.parse(res.body.toString()).result;
      assert.strictEqual(readShared.isError, false);
      assert.ok(readShared.structuredContent.content.includes('WORKSPACE BODY'));

      // read_skill (resource file)
      res = await mcpCall(
        skillInfo.mcpUrl,
        skillInfo.token,
        {
          jsonrpc: '2.0',
          id: 232,
          method: 'tools/call',
          params: { name: 'read_skill', arguments: { name: 'feishu-notify', file: 'scripts/send.sh' } },
        },
        { 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'tools/call', 'Mcp-Name': 'read_skill' }
      );
      const readResFile = JSON.parse(res.body.toString()).result;
      assert.strictEqual(readResFile.isError, false);
      assert.ok(readResFile.structuredContent.content.includes('echo ok'));

      // read_skill allows legitimate filename starting with '..'
      res = await mcpCall(
        skillInfo.mcpUrl,
        skillInfo.token,
        {
          jsonrpc: '2.0',
          id: 2325,
          method: 'tools/call',
          params: { name: 'read_skill', arguments: { name: 'feishu-notify', file: '..notes.txt' } },
        },
        { 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'tools/call', 'Mcp-Name': 'read_skill' }
      );
      const doubleDotRes = JSON.parse(res.body.toString()).result;
      assert.strictEqual(doubleDotRes.isError, false);
      assert.ok(doubleDotRes.structuredContent.content.includes('double-dot-prefix-ok'));

      // read_skill path traversal blocked
      res = await mcpCall(
        skillInfo.mcpUrl,
        skillInfo.token,
        {
          jsonrpc: '2.0',
          id: 233,
          method: 'tools/call',
          params: { name: 'read_skill', arguments: { name: 'feishu-notify', file: '../../config.json' } },
        },
        { 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'tools/call', 'Mcp-Name': 'read_skill' }
      );
      const traversalRes = JSON.parse(res.body.toString()).result;
      assert.strictEqual(traversalRes.isError, true);
      assert.strictEqual(traversalRes.structuredContent.code, 'EACCES');

      // --no-skills disables prompt injection and hides skill MCP tools
      noSkillAgent = startAgent({
        relay: baseUrl,
        key: 'test-register-secret',
        cwd: skillWorkDir,
        skillsHomeDir: skillHomeDir,
        skillsEnabled: false,
        silent: true,
      });
      const noSkillInfo = await noSkillAgent.ready;
      assert.ok(!noSkillInfo.prompt.includes('主机反重力 Skills'));

      res = await mcpCall(
        noSkillInfo.mcpUrl,
        noSkillInfo.token,
        { jsonrpc: '2.0', id: 234, method: 'tools/list', params: {} },
        { 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'tools/list' }
      );
      assert.deepStrictEqual(
        JSON.parse(res.body.toString()).result.tools.map((t) => t.name),
        ['host_info', 'read_file', 'run_command', 'write_file']
      );

      res = await mcpCall(
        noSkillInfo.mcpUrl,
        noSkillInfo.token,
        { jsonrpc: '2.0', id: 235, method: 'tools/call', params: { name: 'list_skills', arguments: {} } },
        { 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'tools/call', 'Mcp-Name': 'list_skills' }
      );
      assert.strictEqual(JSON.parse(res.body.toString()).error.code, -32602);
      assert.strictEqual(parseArgs(['--no-skills'])['no-skills'], 'true');
      console.log('[PASS] 23. Antigravity skills discovery, list_skills/read_skill, traversal block & --no-skills');
    } finally {
      if (skillAgent) await skillAgent.stop();
      if (noSkillAgent) await noSkillAgent.stop();
      fs.rmSync(skillHomeDir, { recursive: true, force: true });
      fs.rmSync(skillWorkDir, { recursive: true, force: true });
    }


    // 24. Optional loopback-only local bridge server (auth, skills, projects, quick tunnel start/stop)
    const bridgeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cab-bridge-home-'));
    const bridgeWork = fs.mkdtempSync(path.join(os.tmpdir(), 'cab-bridge-work-'));
    const bridgeSkillDir = path.join(bridgeHome, '.gemini', 'config', 'skills', 'demo-bridge-skill');
    fs.mkdirSync(bridgeSkillDir, { recursive: true });
    fs.writeFileSync(
      path.join(bridgeSkillDir, 'SKILL.md'),
      '---\nname: demo-bridge-skill\ndescription: Quick bridge skill\n---\n# Demo Bridge Skill\nHello!\n'
    );
    const fakeTunnels = [];
    // Occupy a random loopback port first to test automatic port-collision fallback
    const blocker = http.createServer((_req, res) => res.end('busy'));
    await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
    const blockedPort = blocker.address().port;

    const bridge = createLocalBridgeServer({
      port: blockedPort,
      silent: true,
      portSpan: 10,
      relay: baseUrl,
      key: 'test-register-secret',
      skillsHomeDir: bridgeHome,
      spawnTunnelFn: async ({ cwd, ttlMs, skillsEnabled }) => {
        const rec = {
          tunnelId: 'deadbeef',
          cwd,
          mcpUrl: `${baseUrl}/t/deadbeef/mcp`,
          relay: baseUrl,
          ttlMs,
          expiresAt: ttlMs ? new Date(Date.now() + ttlMs).toISOString() : null,
          prompt: `PROMPT:${cwd}:skills=${skillsEnabled}`,
        };
        fakeTunnels.push(rec);
        return rec;
      },
      listTunnelsFn: () => fakeTunnels,
      resolveTunnelFn: (id) => {
        const found = fakeTunnels.find((r) => r.tunnelId === id);
        if (!found) throw new Error('Not found');
        return found;
      },
      stopTunnelFn: async (rec) => {
        const idx = fakeTunnels.indexOf(rec);
        if (idx >= 0) fakeTunnels.splice(idx, 1);
      },
    });
    try {
      const bInfo = await bridge.start();
      assert.ok(bInfo.port > blockedPort && bInfo.port < blockedPort + 10, 'bridge should roll over to next free port');
      const bUrl = `http://127.0.0.1:${bInfo.port}`;

      // Tokenless loopback access
      let bRes = await httpRequest(`${bUrl}/health`);
      assert.strictEqual(bRes.status, 200);
      assert.strictEqual(JSON.parse(bRes.body.toString()).authRequired, false);

      // A missing project must never cause a command to run in the home directory.
      bRes = await httpRequest(`${bUrl}/exec`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cwd: path.join(bridgeWork, 'missing-project'), cmd: 'pwd' }),
      });
      assert.notStrictEqual(JSON.parse(bRes.body.toString()).exitCode, 0);

      // List & read Antigravity skill via bridge without token
      bRes = await httpRequest(`${bUrl}/skills?cwd=${encodeURIComponent(bridgeWork)}`);
      assert.strictEqual(bRes.status, 200);
      const skillsData = JSON.parse(bRes.body.toString());
      assert.strictEqual(skillsData.count, 1);
      assert.strictEqual(skillsData.skills[0].name, 'demo-bridge-skill');

      bRes = await httpRequest(`${bUrl}/skills/demo-bridge-skill?cwd=${encodeURIComponent(bridgeWork)}`);
      assert.strictEqual(bRes.status, 200);
      assert.ok(JSON.parse(bRes.body.toString()).skill.content.includes('Hello!'));

      // Start & stop quick tunnel via bridge
      bRes = await httpRequest(`${bUrl}/tunnels/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cwd: bridgeWork, ttl: '30m' }),
      });
      assert.strictEqual(bRes.status, 200);
      const started = JSON.parse(bRes.body.toString());
      assert.strictEqual(started.tunnel.tunnelId, 'deadbeef');
      assert.ok(started.tunnel.prompt.includes('skills=true'));

      bRes = await httpRequest(`${bUrl}/tunnels`);
      assert.strictEqual(JSON.parse(bRes.body.toString()).count, 1);

      bRes = await httpRequest(`${bUrl}/tunnels/deadbeef/stop`, { method: 'POST' });
      assert.strictEqual(bRes.status, 200);
      assert.strictEqual(fakeTunnels.length, 0);
      console.log('[PASS] 24. Optional loopback local bridge (tokenless, port-collision fallback, /skills, /tunnels)');
    } finally {
      await bridge.close();
      await new Promise((resolve) => blocker.close(resolve));
      fs.rmSync(bridgeHome, { recursive: true, force: true });
      fs.rmSync(bridgeWork, { recursive: true, force: true });
    }

    console.log('\nAll 24 integration tests passed!');
  } finally {
    if (agentA) await agentA.stop();
    if (agentB) await agentB.stop();
    await relay.close();
    fs.rmSync(tmpDirA, { recursive: true, force: true });
    fs.rmSync(tmpDirB, { recursive: true, force: true });
    fs.rmSync(tmpDirC, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('\n[FAIL]', err);
  process.exit(1);
});
