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
  DEFAULT_RELAY_URL,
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

function buildAgentPrompt(httpBase, token, context = {}, template = DEFAULT_PROMPT_TEMPLATE) {
  const tunnelId = context.tunnelId || '';
  const mcpUrl = tunnelId ? `${httpBase}/t/${tunnelId}/mcp` : `${httpBase}/mcp`;
  const values = {
    relay: httpBase,
    mcpUrl,
    tunnelId,
    token,
    authHeader: `Authorization: Bearer ${token}`,
    mcpConfigJson: buildMcpClientConfig(mcpUrl, token),
    cwd: context.cwd || process.cwd(),
    hostname: context.hostname || os.hostname(),
    platform: context.platform || `${process.platform}-${process.arch}`,
    guideUrl: `${httpBase}/guide?token=${token}`,
  };
  return String(template).replace(/{{\s*([a-zA-Z0-9_]+)\s*}}/g, (match, key) => {
    return Object.prototype.hasOwnProperty.call(values, key) ? values[key] : match;
  });
}

function copyToClipboard(text) {
  let candidates;
  if (process.platform === 'darwin') {
    candidates = [{ command: 'pbcopy', args: [] }];
  } else if (process.platform === 'win32') {
    candidates = [{ command: 'clip', args: [] }];
  } else {
    candidates = [
      { command: 'wl-copy', args: [] },
      { command: 'xclip', args: ['-selection', 'clipboard'] },
      { command: 'xsel', args: ['--clipboard', '--input'] },
    ];
  }

  for (const candidate of candidates) {
    const result = spawnSync(candidate.command, candidate.args, {
      input: text,
      encoding: 'utf8',
      timeout: 5000,
    });
    if (!result.error && result.status === 0) return candidate.command;
  }
  return null;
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
  const clipboardStatus = autoCopy
    ? clipboardTool
      ? `已复制 (${clipboardTool})`
      : '自动复制失败'
    : '自动复制已关闭';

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
    DEFAULT_RELAY_URL;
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
  chat-agent relay reset            恢复预设节点 ${DEFAULT_RELAY_URL}

注册密钥（仅首次或更换中转节点时需要）:
  chat-agent key                    查看是否已保存
  printf '%s' '<REGISTER_KEY>' | chat-agent key set

提示词:
  chat-agent prompt                 查看提示词配置
  chat-agent prompt edit            使用 $EDITOR 编辑自定义提示词
  chat-agent prompt show            显示当前提示词模板
  chat-agent prompt set <文件>      从文件导入提示词模板
  chat-agent prompt reset           恢复默认提示词

可用变量:
  {{relay}} {{mcpUrl}} {{tunnelId}} {{token}} {{authHeader}} {{mcpConfigJson}} {{cwd}} {{hostname}} {{platform}} {{guideUrl}}

其他:
  chat-agent config                 查看非敏感配置
  chat-agent --cwd <目录>           指定共享工作目录
  chat-agent --no-copy              不自动复制接入提示词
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
    const relay = getConfiguredRelay();
    console.log(relay);
    console.log(`预设节点: ${DEFAULT_RELAY_URL}`);
    return;
  }

  const requested = positionals.slice(1);
  if (requested.length === 1 && requested[0] === 'reset') {
    updateConfig({ relay: DEFAULT_RELAY_URL });
    console.log(`已恢复预设中转节点: ${DEFAULT_RELAY_URL}`);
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
      '可用变量: {{relay}} {{mcpUrl}} {{tunnelId}} {{token}} {{authHeader}} {{mcpConfigJson}} {{cwd}} {{hostname}} {{platform}} {{guideUrl}}'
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
  } else if (command === 'config') {
    try {
      const config = loadConfig();
      console.log(`配置文件: ${getConfigPath()}`);
      console.log(`中转节点: ${getConfiguredRelay()}`);
      console.log(`注册密钥: ${config.key ? '已保存' : '未保存'}`);
      console.log(`预设节点: ${DEFAULT_RELAY_URL}`);
    } catch (err) {
      console.error(`[agent] ${err.message}`);
      process.exit(1);
    }
  } else if (command === 'start') {
    let relay;
    let key;
    let promptInfo;
    try {
      relay = args.relay ? normalizeRelayUrl(args.relay) : getConfiguredRelay();
      key = args.key ?? getConfiguredKey();
      promptInfo = readPromptTemplate();
    } catch (err) {
      console.error(`[agent] ${err.message}`);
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

        const clipboardCommand = shouldCopy ? copyToClipboard(prompt) : null;
        printStatusPanel({
          relay: httpBase,
          mcpUrl,
          tunnelId,
          token,
          cwd: path.resolve(args.cwd || process.cwd()),
          health,
          promptSource:
            promptInfo.source === 'custom' ? `自定义 (${promptInfo.path})` : '默认模板',
          clipboardTool: clipboardCommand,
          autoCopy: shouldCopy,
        });
        console.log(prompt);
        console.log(ansi(`\n── 按 Ctrl+C 或 q 关闭隧道，临时密钥将立即失效 ${'─'.repeat(16)}`, '2'));

        const copyPrompt = () => {
          const tool = copyToClipboard(prompt);
          if (tool) {
            console.log(`\r\n${ansi('[agent] ✓ 接入提示词已复制到剪贴板', '32')} (${tool})`);
          } else {
            console.log(`\r\n${ansi('[agent] 未能访问系统剪贴板', '31')}`);
          }
        };
        const copyMcp = () => {
          const tool = copyToClipboard(mcpConfigJson);
          if (tool) {
            console.log(`\r\n${ansi('[agent] ✓ MCP 客户端 JSON 配置已复制到剪贴板', '32')} (${tool})`);
          } else {
            console.log(`\r\n${ansi('[agent] 未能访问系统剪贴板', '31')}`);
          }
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
        if (shouldCopy && clipboardCommand) {
          console.log(
            ansi('[agent] 启动时已自动复制接入信息；按 c 重复制，按 m 复制 MCP JSON。', '2')
          );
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
  buildMcpClientConfig,
  copyToClipboard,
  parseArgs,
};
