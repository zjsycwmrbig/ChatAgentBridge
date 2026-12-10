#!/usr/bin/env node
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { exec, spawn, spawnSync } = require('child_process');
const WebSocket = require('ws');

let nodePty = null;
try {
  nodePty = require('node-pty');
} catch {
  nodePty = null;
}

const hasPython3 =
  process.platform !== 'win32' &&
  spawnSync('python3', ['--version'], { stdio: 'ignore' }).status === 0;

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const cur = argv[i];
    if (cur === '--help' || cur === '-h') {
      args.help = true;
    } else if (cur.startsWith('--')) {
      const key = cur.slice(2);
      const val = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
      args[key] = val;
    }
  }
  return args;
}

function toWsUrl(relayUrl) {
  const trimmed = relayUrl.replace(/\/+$/, '');
  if (trimmed.startsWith('https://')) return 'wss://' + trimmed.slice(8);
  if (trimmed.startsWith('http://')) return 'ws://' + trimmed.slice(7);
  if (trimmed.startsWith('ws://') || trimmed.startsWith('wss://')) return trimmed;
  return 'ws://' + trimmed;
}

function toHttpUrl(relayUrl) {
  const trimmed = relayUrl.replace(/\/+$/, '');
  if (trimmed.startsWith('wss://')) return 'https://' + trimmed.slice(6);
  if (trimmed.startsWith('ws://')) return 'http://' + trimmed.slice(5);
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) return trimmed;
  return 'http://' + trimmed;
}

function getDefaultShell() {
  if (process.platform === 'win32') return process.env.COMSPEC || 'powershell.exe';
  return process.env.SHELL || '/bin/bash';
}

function buildAgentPrompt(httpBase, token) {
  return [
    '你现在可以通过 ChatAgentBridge 直接操作我的电脑主机（无需安装客户端，直接发 HTTP 请求即可）：',
    `- 接入点: ${httpBase}`,
    `- 临时密钥: ${token}`,
    `- 鉴权方式: HTTP 请求头带 Authorization: Bearer ${token}`,
    `- 执行命令: POST ${httpBase}/exec  Body: {"cmd": "你的命令"}`,
    `- 读取文件: GET ${httpBase}/file?path=文件路径`,
    `- 写入文件: PUT ${httpBase}/file?path=文件路径  (Body 为文件内容)`,
    `- 完整说明: GET ${httpBase}/guide?token=${token}`,
  ].join('\n');
}

function spawnTerminal({ shell, cwd, cols, rows, onData, onExit }) {
  const env = { ...process.env, TERM: 'xterm-256color' };
  const failures = [];

  // 1. Prefer native node-pty when available
  if (nodePty) {
    try {
      const ptyProc = nodePty.spawn(shell, [], {
        name: 'xterm-256color',
        cols,
        rows,
        cwd,
        env,
      });
      ptyProc.onData(onData);
      ptyProc.onExit(({ exitCode }) => onExit(exitCode));
      return {
        mode: 'node-pty',
        write: (data) => ptyProc.write(data),
        resize: (c, r) => {
          try {
            ptyProc.resize(c, r);
          } catch {}
        },
        kill: () => {
          try {
            ptyProc.kill();
          } catch {}
        },
      };
    } catch (err) {
      // Prebuilt native modules can load but still fail to spawn on newer Node
      // versions. Fall through to the dependency-free Python PTY instead.
      failures.push(`node-pty: ${err.message}`);
    }
  }

  // 2. Fallback to python3 pty on Linux/macOS (real PTY, zero native build)
  if (hasPython3) {
    try {
      const proc = spawn('python3', ['-c', 'import pty, sys; pty.spawn(sys.argv[1])', shell], {
        cwd,
        env,
        stdio: 'pipe',
      });
      proc.stdout.on('data', (buf) => onData(buf.toString('utf8')));
      proc.stderr.on('data', (buf) => onData(buf.toString('utf8')));
      proc.on('exit', (code) => onExit(code ?? 0));
      return {
        mode: 'python3-pty',
        write: (data) => {
          if (!proc.killed && proc.stdin.writable) proc.stdin.write(data);
        },
        resize: () => {},
        kill: () => {
          try {
            proc.kill('SIGTERM');
          } catch {}
        },
      };
    } catch (err) {
      failures.push(`python3-pty: ${err.message}`);
    }
  }

  // 3. Final fallback: plain child_process shell
  try {
    const proc = spawn(shell, [], { cwd, env, stdio: 'pipe' });
    proc.stdout.on('data', (buf) => onData(buf.toString('utf8')));
    proc.stderr.on('data', (buf) => onData(buf.toString('utf8')));
    proc.on('exit', (code) => onExit(code ?? 0));
    return {
      mode: 'pipe-shell',
      write: (data) => {
        if (!proc.killed && proc.stdin.writable) proc.stdin.write(data);
      },
      resize: () => {},
      kill: () => {
        try {
          proc.kill('SIGTERM');
        } catch {}
      },
    };
  } catch (err) {
    failures.push(`pipe-shell: ${err.message}`);
  }

  throw new Error(`Unable to start terminal (${failures.join('; ')})`);
}

function startAgent(options = {}) {
  const relayUrl = options.relay || process.env.RELAY_URL || 'http://127.0.0.1:8080';
  const registerKey = options.key ?? process.env.REGISTER_KEY ?? '';
  const baseCwd = path.resolve(options.cwd || process.cwd());
  const shell = options.shell || getDefaultShell();
  const silent = Boolean(options.silent);

  const wsBase = toWsUrl(relayUrl);
  const httpBase = toHttpUrl(relayUrl);

  const query = new URLSearchParams({
    hostname: os.hostname(),
    platform: `${process.platform}-${process.arch}`,
    cwd: baseCwd,
  });
  if (registerKey) {
    query.set('key', registerKey);
  }

  const registerUrl = `${wsBase}/register?${query.toString()}`;
  const terms = new Map();

  let ws;
  let stopped = false;

  const readyPromise = new Promise((resolve, reject) => {
    ws = new WebSocket(registerUrl);

    const send = (obj) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(obj));
      }
    };

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        return;
      }

      if (msg.type === 'registered') {
        const promptText = buildAgentPrompt(httpBase, msg.token);
        if (!silent) {
          console.log('');
          console.log('======================================================');
          console.log('  ChatAgentBridge 隧道已建立');
          console.log('======================================================');
          console.log(`  接入地址 : ${httpBase}`);
          console.log(`  临时密钥 : ${msg.token}`);
          console.log(`  工作目录 : ${baseCwd}`);
          console.log(`  终端引擎 : ${nodePty ? 'node-pty' : hasPython3 ? 'python3-pty' : 'pipe-shell'}`);
          console.log('');
          console.log('--- 直接复制下面这段提示词发给 AI / 调用方（零配置直连） ---');
          console.log(promptText);
          console.log('------------------------------------------------------------');
          console.log('  按 Ctrl+C 关闭隧道，临时密钥将立即失效');
          console.log('======================================================');
          console.log('');
        }
        resolve({ token: msg.token, httpBase, wsBase, prompt: promptText });
        return;
      }

      // 1. Single command execution
      if (msg.type === 'exec') {
        const execCwd = msg.cwd ? path.resolve(baseCwd, msg.cwd) : baseCwd;
        const timeout = Number(msg.timeoutMs) || 60000;
        exec(
          msg.cmd,
          { cwd: execCwd, timeout, maxBuffer: 10 * 1024 * 1024 },
          (err, stdout, stderr) => {
            send({
              type: 'exec_res',
              reqId: msg.reqId,
              stdout: stdout || '',
              stderr: stderr || '',
              exitCode: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
              error: err && err.killed ? 'Command timed out' : undefined,
            });
          }
        );
        return;
      }

      // 2. Read file
      if (msg.type === 'file_read') {
        const target = path.resolve(baseCwd, msg.path);
        fs.readFile(target, (err, data) => {
          if (err) {
            send({
              type: 'file_read_res',
              reqId: msg.reqId,
              error: err.message,
              statusCode: err.code === 'ENOENT' ? 404 : 400,
            });
            return;
          }
          send({
            type: 'file_read_res',
            reqId: msg.reqId,
            path: target,
            size: data.length,
            dataBase64: data.toString('base64'),
          });
        });
        return;
      }

      // 3. Write file
      if (msg.type === 'file_write') {
        const target = path.resolve(baseCwd, msg.path);
        try {
          fs.mkdirSync(path.dirname(target), { recursive: true });
          const buf = Buffer.from(msg.dataBase64 || '', 'base64');
          fs.writeFileSync(target, buf);
          send({
            type: 'file_write_res',
            reqId: msg.reqId,
            path: target,
            bytesWritten: buf.length,
          });
        } catch (err) {
          send({
            type: 'file_write_res',
            reqId: msg.reqId,
            error: err.message,
            statusCode: 400,
          });
        }
        return;
      }

      // 4. Interactive terminal
      if (msg.type === 'term_open' && msg.termId) {
        try {
          const term = spawnTerminal({
            shell,
            cwd: baseCwd,
            cols: Number(msg.cols) || 80,
            rows: Number(msg.rows) || 24,
            onData: (data) => send({ type: 'term_out', termId: msg.termId, data }),
            onExit: (exitCode) => {
              terms.delete(msg.termId);
              send({ type: 'term_exit', termId: msg.termId, exitCode });
            },
          });
          terms.set(msg.termId, term);
        } catch (err) {
          if (!silent) console.error('[agent] 无法启动终端:', err.message);
          send({
            type: 'term_out',
            termId: msg.termId,
            data: `\r\n[agent] 无法启动终端: ${err.message}\r\n`,
          });
          send({ type: 'term_exit', termId: msg.termId, exitCode: 1 });
        }
        return;
      }

      if (msg.type === 'term_in' && msg.termId) {
        const term = terms.get(msg.termId);
        if (term) term.write(msg.data ?? '');
        return;
      }

      if (msg.type === 'term_resize' && msg.termId) {
        const term = terms.get(msg.termId);
        if (term) term.resize(Number(msg.cols) || 80, Number(msg.rows) || 24);
        return;
      }

      if (msg.type === 'term_close' && msg.termId) {
        const term = terms.get(msg.termId);
        if (term) {
          term.kill();
          terms.delete(msg.termId);
        }
      }
    });

    ws.on('error', (err) => {
      if (!silent) console.error('[agent] 连接失败:', err.message);
      reject(err);
    });

    ws.on('close', (code, reason) => {
      for (const term of terms.values()) term.kill();
      terms.clear();
      if (!stopped && !silent) {
        console.log(`[agent] 隧道已断开 (code=${code}${reason ? `, reason=${reason}` : ''})`);
      }
    });
  });

  function stop() {
    stopped = true;
    for (const term of terms.values()) term.kill();
    terms.clear();
    return new Promise((resolve) => {
      if (!ws || ws.readyState === WebSocket.CLOSED) return resolve();
      ws.once('close', () => resolve());
      ws.close(1000, 'Host closed');
    });
  }

  return { ready: readyPromise, stop };
}

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(`用法:
  node src/cli.js --relay <中转站地址> [--key <注册密钥>] [--cwd <初始目录>] [--shell <Shell路径>]

示例:
  node src/cli.js --relay https://relay.example.com --key my-secret
`);
    process.exit(0);
  }

  const agent = startAgent({
    relay: args.relay,
    key: args.key,
    cwd: args.cwd,
    shell: args.shell,
  });

  agent.ready.catch(() => process.exit(1));

  const shutdown = () => {
    console.log('\n[agent] 正在关闭隧道...');
    agent.stop().then(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = { startAgent, buildAgentPrompt };
