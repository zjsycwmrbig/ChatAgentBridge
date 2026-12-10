'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const { createRelayServer } = require('../relay/src/server');
const { startAgent } = require('../agent/src/cli');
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
    if (body) req.write(body);
    req.end();
  });
}

async function run() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-agent-bridge-test-'));
  const relay = createRelayServer({
    port: 0,
    host: '127.0.0.1',
    registerKey: 'test-register-secret',
    heartbeatMs: 5000,
    silent: true,
  });

  const { port } = await relay.start();
  const baseUrl = `http://127.0.0.1:${port}`;
  const wsBase = `ws://127.0.0.1:${port}`;

  try {
    // 1. Health check before agent connects
    let res = await httpRequest(`${baseUrl}/health`);
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(JSON.parse(res.body.toString()), { ok: true, activeTunnels: 0 });
    console.log('[PASS] 1. /health initial state');

    // 2. Reject invalid register key
    const badAgent = startAgent({
      relay: baseUrl,
      key: 'wrong-key',
      cwd: tmpDir,
      silent: true,
    });
    let rejected = false;
    try {
      await badAgent.ready;
    } catch {
      rejected = true;
    }
    assert.strictEqual(rejected, true, 'Agent with wrong register key should be rejected');
    console.log('[PASS] 2. Wrong REGISTER_KEY rejected');

    // 3. Connect real agent and receive temporary token + ready-to-copy prompt
    const agent = startAgent({
      relay: baseUrl,
      key: 'test-register-secret',
      cwd: tmpDir,
      silent: true,
    });
    const { token, prompt } = await agent.ready;
    assert.ok(token && token.startsWith('rt_'), 'Should receive rt_ temporary token');
    assert.ok(prompt.includes(token) && prompt.includes(baseUrl), 'Prompt should include endpoint and token');

    res = await httpRequest(`${baseUrl}/health`);
    assert.strictEqual(JSON.parse(res.body.toString()).activeTunnels, 1);
    console.log('[PASS] 3. Agent registered, temporary token & prompt generated');

    // 4. GET /guide returns self-describing caller instructions
    res = await httpRequest(`${baseUrl}/guide?token=${encodeURIComponent(token)}`);
    assert.strictEqual(res.status, 200);
    const guideText = res.body.toString('utf8');
    assert.ok(guideText.includes('/exec') && guideText.includes(token));
    console.log('[PASS] 4. GET /guide zero-config caller instructions');

    // 5. Reject unauthorized caller request
    res = await httpRequest(`${baseUrl}/exec`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer invalid_token' },
      body: JSON.stringify({ cmd: 'echo nope' }),
    });
    assert.strictEqual(res.status, 401);
    console.log('[PASS] 5. Invalid caller token rejected (401)');

    // 6. GET /info
    res = await httpRequest(`${baseUrl}/info`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.strictEqual(res.status, 200);
    const info = JSON.parse(res.body.toString());
    assert.strictEqual(info.ok, true);
    assert.strictEqual(info.host.cwd, tmpDir);
    console.log('[PASS] 6. GET /info');

    // 7. POST /exec
    res = await httpRequest(`${baseUrl}/exec`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ cmd: 'echo RELAY_EXEC_OK' }),
    });
    assert.strictEqual(res.status, 200);
    const execData = JSON.parse(res.body.toString());
    assert.strictEqual(execData.exitCode, 0);
    assert.ok(execData.stdout.includes('RELAY_EXEC_OK'));
    console.log('[PASS] 7. POST /exec');

    // 8. PUT /file & GET /file round-trip
    const payload = Buffer.from('hello ChatAgentBridge file content\n第二行测试\n', 'utf8');
    res = await httpRequest(`${baseUrl}/file?path=sub/demo.txt`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}` },
      body: payload,
    });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(JSON.parse(res.body.toString()).bytesWritten, payload.length);

    res = await httpRequest(`${baseUrl}/file?path=sub/demo.txt`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(res.body, payload);
    console.log('[PASS] 8. PUT /file & GET /file');

    // 9. Interactive WS /term
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(`${wsBase}/term?token=${encodeURIComponent(token)}&cols=80&rows=24`);
      let output = '';
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error(`WS /term timed out. Output so far: ${JSON.stringify(output)}`));
      }, 8000);

      ws.on('open', () => {
        ws.send('echo PTY_INTERACTIVE_OK\n');
      });
      ws.on('message', (data) => {
        output += data.toString('utf8');
        if (output.includes('PTY_INTERACTIVE_OK')) {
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
    console.log('[PASS] 9. WS /term interactive terminal');

    // 10. Stopping agent destroys tunnel & invalidates token immediately
    await agent.stop();
    await new Promise((r) => setTimeout(r, 150));

    res = await httpRequest(`${baseUrl}/health`);
    assert.strictEqual(JSON.parse(res.body.toString()).activeTunnels, 0);

    res = await httpRequest(`${baseUrl}/exec`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ cmd: 'echo should_fail' }),
    });
    assert.strictEqual(res.status, 401);
    console.log('[PASS] 10. Agent disconnect destroys tunnel & invalidates token');

    console.log('\nAll 10 integration tests passed!');
  } finally {
    await relay.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('\n[FAIL]', err);
  process.exit(1);
});
