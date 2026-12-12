#!/usr/bin/env node
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { spawn, spawnSync } = require('child_process');
const WebSocket = require('ws');
const {
  DEFAULT_PROMPT_TEMPLATE,
  getConfigPath,
  getConfiguredKey,
  getConfiguredRelay,
  getPromptPath,
  loadConfig,
  normalizeRelayUrl,
  readPromptTemplate,
  resetPromptTemplate,
  updateConfig,
  writePromptTemplate,
} = require('./config');
const { CHUNK_SIZE, decodeFrame } = require('./frame');
const { createHostOps } = require('./host-ops');
const { createAgentHttpBridge } = require('./http-handler');

let nodePty = null;
try {
  nodePty = require('node-pty');
} catch {
  nodePty = null;
}

const hasPython3 =
  process.platform !== 'win32' &&
  spawnSync('python3', ['--version'], { stdio: 'ignore' }).status === 0;
const REPOSITORY_URL = 'https://github.com/zjsycwmrbig/ChatAgentBridge.git';

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const cur = argv[i];
    if (cur === '--help' || cur === '-h') {
      args.help = true;
    } else if (cur.startsWith('--')) {
      const key = cur.slice(2);
      const val = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
      args[key] = val;
    } else {
      args._.push(cur);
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

function buildMcpClientConfig(mcpUrl, token) {
  return JSON.stringify(
    {
      mcpServers: {
        'chat-agent-bridge': {
          type: 'http',
          url: mcpUrl,
          headers: {
            Authorization: `Bearer ${token}`,
          },
        },
      },
    },
    null,
    2
  );
}

function quoteShellArg(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function buildInvitePrompt({ relay, registerKey, repositoryUrl = REPOSITORY_URL }) {
  const normalizedRelay = normalizeRelayUrl(relay);
  const key = String(registerKey || '').trim();
  if (!key) throw new Error('注册密钥不能为空');

  return `请帮我安装并启动 ChatAgentBridge，然后把生成的临时接入信息发给我。

项目地址：
${repositoryUrl}

我们的公网中转站：
${normalizedRelay}

中转站注册密钥：
${key}

请完成以下操作：

1. 确认本机已安装 Node.js 18+、npm 和 git；缺少 Node.js 时使用当前系统合适的官方安装方式。
2. 克隆并安装：

   git clone ${repositoryUrl}
   cd ChatAgentBridge
   ./install.sh

3. 配置中转站和注册密钥：

   chat-agent relay ${quoteShellArg(normalizedRelay)}
   printf '%s' ${quoteShellArg(key)} | chat-agent key set

4. 进入我准备共享的项目根目录，运行并保持以下命令在线：

   chat-agent

5. 安装成功后，请把终端中完整的“ChatAgentBridge 接入信息”原样发给我，至少包含 MCP 端点和临时鉴权方式。不要把注册密钥提交到 Git，也不要在回复中重复注册密钥。

如果你无法写入系统剪贴板，请直接从终端复制接入信息发给我。`;
}

function collectRepoSummary(cwd, options = {}) {
  const maxFiles = Number.isInteger(options.maxFiles) && options.maxFiles > 0 ? options.maxFiles : 80;
  const timeout = Number.isInteger(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 1500;
  const runGit = (args) => {
    const res = spawnSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout,
      maxBuffer: 2 * 1024 * 1024,
    });
    if (res.error || res.status !== 0) return null;
    return res.stdout;
  };

  try {
    const inside = runGit(['rev-parse', '--is-inside-work-tree']);
    if (inside && inside.trim() === 'true') {
      const branch = (runGit(['rev-parse', '--abbrev-ref', 'HEAD']) || 'HEAD').trim();
      const statusRaw = runGit(['status', '--porcelain']) || '';
      let modified = 0;
      let untracked = 0;
      for (const line of statusRaw.split(/\r?\n/)) {
        if (!line) continue;
        if (line.startsWith('??')) untracked += 1;
        else modified += 1;
      }
      const filesRaw = runGit(['ls-files', '-co', '--exclude-standard']) || '';
      const files = filesRaw.split(/\r?\n/).filter(Boolean);
      const shown = files.slice(0, maxFiles);
      const lines = [
        `仓库快照（分支: ${branch}，已变更: ${modified}，未追踪: ${untracked}，共 ${files.length} 个文件）：`,
        ...shown,
      ];
      if (files.length > maxFiles) {
        lines.push(`... 及另外 ${files.length - maxFiles} 个文件`);
      }
      return lines.join('\n');
    }

    const entries = fs
      .readdirSync(cwd, { withFileTypes: true })
      .filter((entry) => entry.name !== '.git' && entry.name !== 'node_modules')
      .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
      .sort();
    if (entries.length === 0) return '';
    const shown = entries.slice(0, maxFiles);
    const lines = [`目录顶层快照（共 ${entries.length} 项）：`, ...shown];
    if (entries.length > maxFiles) {
      lines.push(`... 及另外 ${entries.length - maxFiles} 项`);
    }
    return lines.join('\n');
  } catch {
    return '';
  }
}

function buildAgentPrompt(httpBase, token, context = {}, template = DEFAULT_PROMPT_TEMPLATE) {
  const tunnelId = context.tunnelId || '';
  const mcpUrl = tunnelId ? `${httpBase}/t/${tunnelId}/mcp` : `${httpBase}/mcp`;
  const fileBaseUrl = tunnelId ? `${httpBase}/t/${tunnelId}/file` : `${httpBase}/file`;
  const rawSummary = typeof context.repoSummary === 'string' ? context.repoSummary.trim() : '';
  const values = {
    relay: httpBase,
    mcpUrl,
    fileBaseUrl,
    tunnelId,
    token,
    authHeader: `Authorization: Bearer ${token}`,
    mcpConfigJson: buildMcpClientConfig(mcpUrl, token),
    cwd: context.cwd || process.cwd(),
    hostname: context.hostname || os.hostname(),
    platform: context.platform || `${process.platform}-${process.arch}`,
    guideUrl: `${httpBase}/guide?token=${token}`,
    repoSummary: rawSummary ? `\n${rawSummary}\n` : '',
  };
  return String(template)
    .replace(/{{\s*([a-zA-Z0-9_]+)\s*}}/g, (match, key) => {
      return Object.prototype.hasOwnProperty.call(values, key) ? values[key] : match;
    })
    .replace(/\n{3,}$/g, '\n');
}

const MAX_OSC52_BYTES = 74994;
const SCREEN_DCS_CHUNK_SIZE = 768;
const VALID_CLIPBOARD_MODES = new Set(['auto', 'osc52', 'local']);

function normalizeClipboardMode(value) {
  const normalized = String(value || 'auto').trim().toLowerCase();
  if (!VALID_CLIPBOARD_MODES.has(normalized)) {
    throw new Error(`无效的剪贴板模式 "${value}"，可选值: auto, osc52, local`);
  }
  return normalized;
}

function isSshSession(env = process.env) {
  return Boolean(env.SSH_TTY || env.SSH_CONNECTION || env.SSH_CLIENT);
}

function isWslSession(env = process.env, platform = process.platform, release = os.release()) {
  return (
    platform === 'linux' &&
    Boolean(env.WSL_DISTRO_NAME || env.WSL_INTEROP || /microsoft/i.test(String(release)))
  );
}

function buildOsc52Sequence(text, env = process.env) {
  const buf = Buffer.from(String(text), 'utf8');
  if (buf.length > MAX_OSC52_BYTES) return null;
  const osc = `\x1b]52;c;${buf.toString('base64')}\x07`;
  if (env.TMUX) {
    return `\x1bPtmux;${osc.replace(/\x1b/g, '\x1b\x1b')}\x1b\\`;
  }
  if (env.STY) {
    const chunks = [];
    for (let i = 0; i < osc.length; i += SCREEN_DCS_CHUNK_SIZE) {
      chunks.push(`\x1bP${osc.slice(i, i + SCREEN_DCS_CHUNK_SIZE)}\x1b\\`);
    }
    return chunks.join('');
  }
  return osc;
}

function runClipboardCommand(command, args, text, options = {}) {
  const spawnSyncFn = options.spawnSyncFn || spawnSync;
  const result = spawnSyncFn(command, args, {
    input: text,
    encoding: 'utf8',
    stdio: ['pipe', 'ignore', 'ignore'],
    timeout: 5000,
    shell: Boolean(options.shell),
  });
  return Boolean(!result.error && result.status === 0);
}

function copyViaCustomCommand(text, options = {}) {
  const env = options.env || process.env;
  const customCmd = String(env.CHAT_AGENT_CLIPBOARD_CMD || '').trim();
  if (!customCmd) return null;
  if (runClipboardCommand(customCmd, [], text, { shell: true, spawnSyncFn: options.spawnSyncFn })) {
    return { tool: 'custom', verified: true };
  }
  return null;
}

function copyViaLocalClipboard(text, options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const release = options.release ?? os.release();
  let candidates;
  if (platform === 'darwin') {
    candidates = [{ command: 'pbcopy', args: [] }];
  } else if (platform === 'win32') {
    candidates = [{ command: 'clip', args: [] }];
  } else {
    candidates = [];
    if (env.WAYLAND_DISPLAY) {
      candidates.push({ command: 'wl-copy', args: [] });
    }
    if (env.DISPLAY) {
      candidates.push(
        { command: 'xclip', args: ['-selection', 'clipboard'] },
        { command: 'xsel', args: ['--clipboard', '--input'] }
      );
    }
    if (isWslSession(env, platform, release)) {
      candidates.push({ command: 'clip.exe', args: [] });
    }
  }

  for (const candidate of candidates) {
    if (runClipboardCommand(candidate.command, candidate.args, text, { spawnSyncFn: options.spawnSyncFn })) {
      return { tool: candidate.command, verified: true };
    }
  }
  return null;
}

function copyViaOsc52(text, options = {}) {
  const env = options.env || process.env;
  const stream = options.stream === undefined ? process.stdout : options.stream;
  const writeSyncFn = options.writeSyncFn || fs.writeSync;
  if (!stream || !stream.isTTY) return null;

  if (env.TMUX) {
    if (runClipboardCommand('tmux', ['load-buffer', '-w', '-'], text, { spawnSyncFn: options.spawnSyncFn })) {
      return { tool: 'tmux-osc52', verified: false };
    }
  }

  const seq = buildOsc52Sequence(text, env);
  if (!seq) return null;
  try {
    if (typeof stream.fd === 'number') {
      writeSyncFn(stream.fd, seq, 'utf8');
    } else if (typeof stream.write === 'function') {
      stream.write(seq);
    } else {
      return null;
    }
  } catch {
    return null;
  }

  const tool = env.TMUX ? 'osc52-tmux' : env.STY ? 'osc52-screen' : 'osc52';
  return { tool, verified: false };
}

function copyTextToClipboard(text, options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const mode = normalizeClipboardMode(options.mode ?? env.CHAT_AGENT_CLIPBOARD);

  if (mode !== 'osc52') {
    const custom = copyViaCustomCommand(text, options);
    if (custom) return custom;
  }
  if (mode === 'osc52') {
    return copyViaOsc52(text, options);
  }
  if (mode === 'local') {
    return copyViaLocalClipboard(text, options);
  }

  if (isSshSession(env)) {
    const osc = copyViaOsc52(text, options);
    if (osc) return osc;
    if (platform !== 'darwin' && (env.WAYLAND_DISPLAY || env.DISPLAY)) {
      return copyViaLocalClipboard(text, options);
    }
    return null;
  }

  return copyViaLocalClipboard(text, options) || copyViaOsc52(text, options);
}

function copyToClipboard(text, options = {}) {
  const result = copyTextToClipboard(text, options);
  return result ? result.tool : null;
}

function formatClipboardStatus(clipboardResult, autoCopy) {
  if (!autoCopy) return '自动复制已关闭';
  if (!clipboardResult) return '自动复制失败';
  if (typeof clipboardResult === 'string') return `已复制 (${clipboardResult})`;
  if (clipboardResult.verified === false) {
    return `已发送 (${clipboardResult.tool}，需终端支持剪贴板写入)`;
  }
  return `已复制 (${clipboardResult.tool})`;
}

function supportsColor() {
  return Boolean(process.stdout.isTTY && !process.env.NO_COLOR);
}

function ansi(text, code) {
  if (!supportsColor()) return text;
  return `\x1b[${code}m${text}\x1b[0m`;
}

function printStatusPanel({
  relay,
  mcpUrl,
  tunnelId,
  token,
  cwd,
  health,
  promptSource,
  clipboardTool,
  autoCopy,
}) {
  const width = 66;
  const line = '─'.repeat(width);
  const clipboardStatus = formatClipboardStatus(clipboardTool, autoCopy);

  console.log('');
  console.log(ansi(`╭${line}╮`, '36'));
  console.log(
    `${ansi('│', '36')}  ${ansi('ChatAgentBridge', '1;36')}  ${ansi('● ONLINE', '1;32')}${' '.repeat(
      Math.max(width - 31, 0)
    )}${ansi('│', '36')}`
  );
  console.log(ansi(`╰${line}╯`, '36'));
  console.log(`${ansi('  中转站   ', '2')}${relay}`);
  console.log(`${ansi('  MCP 端点 ', '2')}${mcpUrl}`);
  if (tunnelId) {
    console.log(`${ansi('  隧道 ID  ', '2')}${tunnelId}`);
  }
  console.log(
    `${ansi('  节点状态 ', '2')}${ansi('在线', '32')} · ${
      health.activeTunnels ?? '?'
    } 个活跃隧道`
  );
  console.log(`${ansi('  工作目录 ', '2')}${cwd}`);
  console.log(`${ansi('  临时密钥 ', '2')}${token}`);
  console.log(`${ansi('  提示词   ', '2')}${promptSource}`);
  console.log(`${ansi('  剪贴板   ', '2')}${clipboardStatus}`);
  console.log('');
  console.log(
    ansi('  [c] ', '1;36') +
      '复制提示词   ' +
      ansi('[m] ', '1;36') +
      '复制 MCP JSON   ' +
      ansi('[r] ', '1;36') +
      '刷新状态   ' +
      ansi('[q] ', '1;36') +
      '退出'
  );
  console.log('');
  console.log(ansi(`── 可直接发送给服务调用方的接入信息 ${'─'.repeat(25)}`, '2'));
}

function setupInteractiveControls({ onCopy, onCopyMcp, onRefresh, onQuit }) {
  if (!process.stdin.isTTY) return () => {};

  const previousRawMode = Boolean(process.stdin.isRaw);
  readline.emitKeypressEvents(process.stdin);
  process.stdin.setRawMode(true);
  process.stdin.resume();

  const onKeypress = (str, key) => {
    if (key && key.ctrl && key.name === 'c') {
      onQuit();
      return;
    }
    const pressed = String(str || '').toLowerCase();
    if (pressed === 'c') onCopy();
    else if (pressed === 'm') onCopyMcp();
    else if (pressed === 'r') onRefresh();
    else if (pressed === 'q') onQuit();
  };

  process.stdin.on('keypress', onKeypress);
  return () => {
    process.stdin.removeListener('keypress', onKeypress);
    try {
      process.stdin.setRawMode(previousRawMode);
    } catch {}
    process.stdin.pause();
  };
}

function spawnTerminal({ shell, cwd, cols, rows, onData, onExit }) {
  const env = { ...process.env, TERM: 'xterm-256color' };
  const failures = [];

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
      failures.push(`node-pty: ${err.message}`);
    }
  }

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
  const relayUrl =
    options.relay ||
    process.env.CHAT_AGENT_RELAY ||
    process.env.RELAY_URL ||
    '';
  if (!String(relayUrl).trim()) {
    throw new Error('Relay URL is required. Pass options.relay or set CHAT_AGENT_RELAY.');
  }
  const registerKey =
    options.key ??
    process.env.CHAT_AGENT_REGISTER_KEY ??
    process.env.REGISTER_KEY ??
    '';
  const baseCwd = path.resolve(options.cwd || process.cwd());
  const shell = options.shell || getDefaultShell();
  const silent = Boolean(options.silent);
  const promptTemplate = options.promptTemplate || DEFAULT_PROMPT_TEMPLATE;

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
  let httpBridge = null;
  let activeToken = '';
  let stopped = false;

  const readyPromise = new Promise((resolve, reject) => {
    ws = new WebSocket(registerUrl, { perMessageDeflate: false });

    const sendControl = (obj) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(obj), { binary: false, compress: false });
      }
    };

    ws.on('message', (raw, isBinary) => {
      if (isBinary) {
        if (!httpBridge) return;
        let frame;
        try {
          frame = decodeFrame(raw);
        } catch (err) {
          if (!silent) console.error('[agent] 收到无效二进制帧:', err.message);
          return;
        }
        httpBridge.handleFrame(frame);
        return;
      }

      let msg;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        return;
      }

      if (msg.type === 'registered') {
        activeToken = msg.token;
        const tunnelId = msg.tunnelId || '';
        const protocolVersion = Number(msg.protocolVersion) || 2;
        const chunkSize = Number(msg.chunkSize) || CHUNK_SIZE;
        const hostOps = createHostOps({
          baseCwd,
          createdAt: new Date().toISOString(),
          tunnelId,
          protocolVersion,
        });
        httpBridge = createAgentHttpBridge({
          ws,
          hostOps,
          getToken: () => activeToken,
          chunkSize,
        });

        const mcpUrl = tunnelId ? `${httpBase}/t/${tunnelId}/mcp` : `${httpBase}/mcp`;
        const mcpConfigJson = buildMcpClientConfig(mcpUrl, msg.token);
        const promptText = buildAgentPrompt(
          httpBase,
          msg.token,
          {
            tunnelId,
            cwd: baseCwd,
            hostname: os.hostname(),
            platform: `${process.platform}-${process.arch}`,
            repoSummary: collectRepoSummary(baseCwd),
          },
          promptTemplate
        );
        if (!silent) {
          console.log('');
          console.log('======================================================');
          console.log('  ChatAgentBridge 隧道已建立 (Host MCP / Protocol v2)');
          console.log('======================================================');
          console.log(`  中转地址 : ${httpBase}`);
          console.log(`  MCP 端点 : ${mcpUrl}`);
          if (tunnelId) console.log(`  隧道 ID  : ${tunnelId}`);
          console.log(`  临时密钥 : ${msg.token}`);
          console.log(`  工作目录 : ${baseCwd}`);
          console.log(`  终端引擎 : ${nodePty ? 'node-pty' : hasPython3 ? 'python3-pty' : 'pipe-shell'}`);
          console.log('');
          console.log(promptText);
          console.log('  按 Ctrl+C 关闭隧道，临时密钥将立即失效');
          console.log('======================================================');
          console.log('');
        }
        resolve({
          token: msg.token,
          tunnelId,
          protocolVersion,
          httpBase,
          wsBase,
          mcpUrl,
          mcpConfigJson,
          prompt: promptText,
        });
        return;
      }

      // Interactive WebSocket terminal control frames
      if (msg.type === 'term_open' && msg.termId) {
        try {
          const term = spawnTerminal({
            shell,
            cwd: baseCwd,
            cols: Number(msg.cols) || 80,
            rows: Number(msg.rows) || 24,
            onData: (data) => sendControl({ type: 'term_out', termId: msg.termId, data }),
            onExit: (exitCode) => {
              terms.delete(msg.termId);
              sendControl({ type: 'term_exit', termId: msg.termId, exitCode });
            },
          });
          terms.set(msg.termId, term);
        } catch (err) {
          if (!silent) console.error('[agent] 无法启动终端:', err.message);
          sendControl({
            type: 'term_out',
            termId: msg.termId,
            data: `\r\n[agent] 无法启动终端: ${err.message}\r\n`,
          });
          sendControl({ type: 'term_exit', termId: msg.termId, exitCode: 1 });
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
      if (httpBridge) httpBridge.destroyAll();
      for (const term of terms.values()) term.kill();
      terms.clear();
      if (!stopped && !silent) {
        console.log(`[agent] 隧道已断开 (code=${code}${reason ? `, reason=${reason}` : ''})`);
      }
    });
  });

  function stop() {
    stopped = true;
    if (httpBridge) httpBridge.destroyAll();
    for (const term of terms.values()) term.kill();
    terms.clear();
    return new Promise((resolve) => {
      if (!ws || ws.readyState === WebSocket.CLOSED) return resolve();
      ws.once('close', () => resolve());
      ws.close(1000, 'Host closed');
    });
  }

  return {
    ready: readyPromise,
    stop,
    getActiveStreamCount: () => (httpBridge ? httpBridge.streams.size : 0),
  };
}

function printUsage() {
  console.log(`ChatAgentBridge 全局命令

直接启动（使用已保存的中转节点和注册密钥）:
  chat-agent

中转节点:
  chat-agent relay                  查看当前节点
  chat-agent relay <URL>            切换并保存中转节点
  chat-agent relay reset            清除已保存的中转节点

注册密钥（仅首次或更换中转节点时需要）:
  chat-agent key                    查看是否已保存
  printf '%s' '<REGISTER_KEY>' | chat-agent key set

提示词:
  chat-agent prompt                 查看提示词配置
  chat-agent prompt edit            使用 $EDITOR 编辑自定义提示词
  chat-agent prompt show            显示当前提示词模板
  chat-agent prompt set <文件>      从文件导入提示词模板
  chat-agent prompt reset           恢复默认提示词

推荐给他人:
  chat-agent invite                 生成并复制给对方 AI 的安装提示词
  chat-agent invite --no-copy       只显示，不写入剪贴板

可用变量:
  {{relay}} {{mcpUrl}} {{fileBaseUrl}} {{tunnelId}} {{token}} {{authHeader}} {{mcpConfigJson}} {{cwd}} {{hostname}} {{platform}} {{guideUrl}} {{repoSummary}}

其他:
  chat-agent config                 查看非敏感配置
  chat-agent --cwd <目录>           指定共享工作目录
  chat-agent --clipboard <模式>     剪贴板模式: auto（默认）/ osc52 / local
  chat-agent --no-copy              不自动复制接入提示词

环境变量:
  CHAT_AGENT_RELAY                  覆盖中转节点地址
  CHAT_AGENT_CLIPBOARD              剪贴板模式（auto / osc52 / local）
  CHAT_AGENT_CLIPBOARD_CMD          自定义剪贴板写入命令（从 stdin 读取）
  chat-agent --help                 显示帮助

每次启动后，中转站都会自动生成新的 rt_<tunnelId>_<secret> 临时密钥，
MCP 服务端运行在本机 agent 进程内，Ctrl+C 后临时密钥立即失效。
配置文件: ${getConfigPath()}`);
}

async function checkRelayHealth(relayUrl) {
  const healthUrl = `${toHttpUrl(relayUrl)}/health`;
  const timeout = AbortSignal.timeout(5000);
  const res = await fetch(healthUrl, { signal: timeout });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = await res.json();
  if (!body || body.ok !== true) throw new Error('relay health response is invalid');
  return body;
}

async function runRelayCommand(positionals) {
  if (positionals.length === 1) {
    const relay = getConfiguredRelay({ allowEmpty: true });
    if (relay) {
      console.log(relay);
    } else {
      console.log('尚未配置中转节点。');
      console.log('设置方式: chat-agent relay <URL>');
    }
    return;
  }

  const requested = positionals.slice(1);
  if (requested.length === 1 && (requested[0] === 'reset' || requested[0] === 'clear')) {
    updateConfig({ relay: '' });
    console.log('已清除已保存的中转节点。');
    return;
  }

  const value = requested[0] === 'set' ? requested[1] : requested[0];
  if (!value || requested.length > (requested[0] === 'set' ? 2 : 1)) {
    throw new Error('用法: chat-agent relay <URL> | chat-agent relay reset');
  }

  const relay = normalizeRelayUrl(value);
  updateConfig({ relay });
  console.log(`已切换中转节点: ${relay}`);
  try {
    const health = await checkRelayHealth(relay);
    console.log(`节点健康检查通过，当前隧道数: ${health.activeTunnels ?? 0}`);
  } catch (err) {
    console.error(`警告: 节点已保存，但健康检查失败: ${err.message}`);
  }
}

async function runKeyCommand(positionals) {
  if (positionals.length === 1) {
    const config = loadConfig();
    if (config.key) {
      console.log(`注册密钥已保存: ${getConfigPath()}`);
    } else {
      console.log('尚未保存注册密钥。');
      console.log("设置方式: printf '%s' '<REGISTER_KEY>' | chat-agent key set");
    }
    return;
  }

  if (positionals[1] !== 'set' || positionals.length > 3) {
    throw new Error("用法: printf '%s' '<REGISTER_KEY>' | chat-agent key set");
  }

  let key = positionals[2];
  if (!key) {
    if (process.stdin.isTTY) {
      throw new Error('请通过标准输入提供注册密钥');
    }
    key = fs.readFileSync(0, 'utf8').trim();
  }
  if (!key) throw new Error('注册密钥不能为空');
  updateConfig({ key });
  console.log(`注册密钥已保存: ${getConfigPath()}`);
}

function runInviteCommand(args) {
  const relay = getConfiguredRelay();
  const registerKey = getConfiguredKey();
  if (!registerKey) {
    throw new Error("尚未设置注册密钥。请先执行: printf '%s' '<REGISTER_KEY>' | chat-agent key set");
  }

  const prompt = buildInvitePrompt({ relay, registerKey });
  const shouldCopy = args['no-copy'] !== 'true';
  const clipboardResult = shouldCopy
    ? copyTextToClipboard(prompt, {
        mode: normalizeClipboardMode(args.clipboard ?? process.env.CHAT_AGENT_CLIPBOARD),
      })
    : null;

  console.log(prompt);
  console.log('');
  console.log('注意：这段提示词包含中转站注册密钥，只发送给可信的人。');
  if (!shouldCopy) {
    console.log('剪贴板写入已关闭。');
  } else if (!clipboardResult) {
    console.log('自动复制失败，请手动复制上面的提示词。');
  } else if (clipboardResult.verified === false) {
    console.log(
      `已通过终端发送到剪贴板 (${clipboardResult.tool}，需终端支持 OSC 52)。`
    );
  } else {
    console.log(`邀请提示词已复制到剪贴板 (${clipboardResult.tool})。`);
  }
}

function openPromptEditor() {
  const promptInfo = readPromptTemplate();
  if (promptInfo.source === 'default') {
    writePromptTemplate(DEFAULT_PROMPT_TEMPLATE);
  }

  const editor = process.env.VISUAL || process.env.EDITOR || 'vi';
  const parts = editor.trim().split(/\s+/);
  const command = parts.shift();
  const result = spawnSync(command, [...parts, getPromptPath()], { stdio: 'inherit' });
  if (result.error) throw new Error(`无法启动编辑器 ${command}: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`编辑器退出码: ${result.status}`);
  console.log(`提示词已保存: ${getPromptPath()}`);
}

function runPromptCommand(positionals) {
  const action = positionals[1] || 'status';
  if (action === 'status') {
    const promptInfo = readPromptTemplate();
    console.log(`提示词来源: ${promptInfo.source === 'custom' ? '自定义' : '默认模板'}`);
    console.log(`提示词文件: ${promptInfo.path}`);
    console.log(
      '可用变量: {{relay}} {{mcpUrl}} {{fileBaseUrl}} {{tunnelId}} {{token}} {{authHeader}} {{mcpConfigJson}} {{cwd}} {{hostname}} {{platform}} {{guideUrl}} {{repoSummary}}'
    );
    return;
  }
  if (action === 'show') {
    const template = readPromptTemplate().template;
    process.stdout.write(template);
    if (!template.endsWith('\n')) process.stdout.write('\n');
    return;
  }
  if (action === 'edit') {
    openPromptEditor();
    return;
  }
  if (action === 'reset') {
    const promptPath = resetPromptTemplate();
    console.log(`已恢复默认提示词，并移除自定义文件: ${promptPath}`);
    return;
  }
  if (action === 'set') {
    let template;
    if (positionals[2]) {
      template = fs.readFileSync(path.resolve(positionals[2]), 'utf8');
    } else {
      if (process.stdin.isTTY) {
        throw new Error('用法: chat-agent prompt set <文件>');
      }
      template = fs.readFileSync(0, 'utf8');
    }
    const promptPath = writePromptTemplate(template);
    console.log(`自定义提示词已保存: ${promptPath}`);
    return;
  }
  throw new Error('用法: chat-agent prompt [show|edit|set <文件>|reset]');
}

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  const command = args._[0] || 'start';

  if (args.help || command === 'help') {
    printUsage();
    process.exit(0);
  }

  if (command === 'relay') {
    runRelayCommand(args._).catch((err) => {
      console.error(`[agent] ${err.message}`);
      process.exit(1);
    });
  } else if (command === 'key') {
    runKeyCommand(args._).catch((err) => {
      console.error(`[agent] ${err.message}`);
      process.exit(1);
    });
  } else if (command === 'prompt') {
    try {
      runPromptCommand(args._);
    } catch (err) {
      console.error(`[agent] ${err.message}`);
      process.exit(1);
    }
  } else if (command === 'invite') {
    try {
      runInviteCommand(args);
    } catch (err) {
      console.error(`[agent] ${err.message}`);
      process.exit(1);
    }
  } else if (command === 'config') {
    try {
      const config = loadConfig();
      const relay = getConfiguredRelay({ allowEmpty: true });
      console.log(`配置文件: ${getConfigPath()}`);
      console.log(`中转节点: ${relay || '未配置'}`);
      console.log(`注册密钥: ${config.key ? '已保存' : '未保存'}`);
    } catch (err) {
      console.error(`[agent] ${err.message}`);
      process.exit(1);
    }
  } else if (command === 'start') {
    let relay;
    let key;
    let promptInfo;
    let clipboardMode;
    try {
      relay = args.relay ? normalizeRelayUrl(args.relay) : getConfiguredRelay({ allowEmpty: true });
      key = args.key ?? getConfiguredKey();
      promptInfo = readPromptTemplate();
      clipboardMode = normalizeClipboardMode(args.clipboard ?? process.env.CHAT_AGENT_CLIPBOARD);
    } catch (err) {
      console.error(`[agent] ${err.message}`);
      process.exit(1);
    }
    if (!relay) {
      console.error('[agent] 尚未配置中转节点。');
      console.error('请先执行: chat-agent relay <URL>');
      process.exit(1);
    }
    if (!key) {
      console.error('[agent] 尚未设置注册密钥。');
      console.error("请先执行: printf '%s' '<REGISTER_KEY>' | chat-agent key set");
      process.exit(1);
    }

    const agent = startAgent({
      relay,
      key,
      cwd: args.cwd,
      shell: args.shell,
      promptTemplate: promptInfo.template,
      silent: true,
    });

    let shuttingDown = false;
    let cleanupControls = () => {};
    const shutdown = () => {
      if (shuttingDown) return;
      shuttingDown = true;
      cleanupControls();
      console.log('\n[agent] 正在关闭隧道...');
      agent.stop().then(() => process.exit(0));
    };

    const shouldCopy = args['no-copy'] !== 'true' && args.copy !== 'false';
    agent.ready
      .then(async ({ token, tunnelId, httpBase, mcpUrl, mcpConfigJson, prompt }) => {
        let health = { activeTunnels: 1 };
        try {
          health = await checkRelayHealth(httpBase);
        } catch {}

        const clipboardResult = shouldCopy
          ? copyTextToClipboard(prompt, { mode: clipboardMode })
          : null;
        printStatusPanel({
          relay: httpBase,
          mcpUrl,
          tunnelId,
          token,
          cwd: path.resolve(args.cwd || process.cwd()),
          health,
          promptSource:
            promptInfo.source === 'custom' ? `自定义 (${promptInfo.path})` : '默认模板',
          clipboardTool: clipboardResult,
          autoCopy: shouldCopy,
        });
        console.log(prompt);
        console.log(ansi(`\n── 按 Ctrl+C 或 q 关闭隧道，临时密钥将立即失效 ${'─'.repeat(16)}`, '2'));

        const logClipboardResult = (result, label) => {
          if (!result) {
            console.log(`\r\n${ansi('[agent] 未能访问系统剪贴板', '31')}`);
          } else if (result.verified === false) {
            console.log(
              `\r\n${ansi(`[agent] ✓ 已通过终端发送${label}`, '32')} (${result.tool}，需终端支持剪贴板写入)`
            );
          } else {
            console.log(`\r\n${ansi(`[agent] ✓ ${label}已复制到剪贴板`, '32')} (${result.tool})`);
          }
        };
        const copyPrompt = () => {
          logClipboardResult(copyTextToClipboard(prompt, { mode: clipboardMode }), '接入提示词');
        };
        const copyMcp = () => {
          logClipboardResult(
            copyTextToClipboard(mcpConfigJson, { mode: clipboardMode }),
            'MCP 客户端 JSON 配置'
          );
        };
        const refreshStatus = () => {
          checkRelayHealth(httpBase)
            .then((nextHealth) => {
              console.log(
                `\r\n${ansi('[agent] ✓ 中转站在线', '32')} · ${
                  nextHealth.activeTunnels ?? 0
                } 个活跃隧道`
              );
            })
            .catch((err) => {
              console.log(`\r\n${ansi(`[agent] 中转站状态检查失败: ${err.message}`, '31')}`);
            });
        };

        cleanupControls = setupInteractiveControls({
          onCopy: copyPrompt,
          onCopyMcp: copyMcp,
          onRefresh: refreshStatus,
          onQuit: shutdown,
        });
        if (shouldCopy && clipboardResult) {
          const copyNotice =
            clipboardResult.verified === false
              ? '[agent] 启动时已通过终端发送接入信息（若未写入本机剪贴板，请确认终端已启用 OSC 52）；按 c 重发，按 m 发送 MCP JSON。'
              : '[agent] 启动时已自动复制接入信息；按 c 重复制，按 m 复制 MCP JSON。';
          console.log(ansi(copyNotice, '2'));
        } else if (!shouldCopy) {
          console.log(ansi('[agent] 自动复制已关闭；按 c 复制提示词，按 m 复制 MCP JSON。', '2'));
        } else {
          console.log(ansi('[agent] 自动复制失败；按 c 重试，按 m 复制 MCP JSON。', '33'));
        }
      })
      .catch((err) => {
        console.error(`[agent] 注册失败: ${err.message}`);
        process.exit(1);
      });

    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  } else {
    console.error(`[agent] 未知命令: ${command}`);
    printUsage();
    process.exit(1);
  }
}

module.exports = {
  startAgent,
  buildAgentPrompt,
  buildInvitePrompt,
  buildMcpClientConfig,
  buildOsc52Sequence,
  collectRepoSummary,
  copyTextToClipboard,
  copyToClipboard,
  isSshSession,
  normalizeClipboardMode,
  parseArgs,
};
