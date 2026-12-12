'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULT_RELAY_URL = 'https://relay.example.com';
const DEFAULT_PROMPT_TEMPLATE = `你好，接下来请协助我处理当前项目。

这是我们的项目目录：{{cwd}}
请把它作为本次协作的项目根目录，优先在这个目录内读取、修改和验证文件；除非任务确实需要，不要把它当成临时目录或无关沙箱。

当前可以通过 ChatAgentBridge 直接连接到这台主机：
- MCP 端点: {{mcpUrl}}
- 鉴权方式: {{authHeader}}
- 可用工具: host_info, read_file, run_command, write_file
- 隧道标识: {{tunnelId}}
- 协议说明: {{guideUrl}}

建议这样开始：
1. 先调用 host_info 确认主机和项目目录，再读取与任务相关的文件。
2. 修改前先理解现有结构；完成后运行必要的测试或检查。
3. 删除、覆盖、迁移或执行高风险命令前，先说明影响并谨慎处理。
4. 结束时简要说明改了什么、验证结果和仍需注意的事项。

请不要在回答中复述临时密钥。
`;

function getConfigPath() {
  if (process.env.CHAT_AGENT_CONFIG) {
    return path.resolve(process.env.CHAT_AGENT_CONFIG);
  }
  const configRoot = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(configRoot, 'chat-agent-bridge', 'config.json');
}

function loadConfig() {
  const configPath = getConfigPath();
  if (!fs.existsSync(configPath)) return {};

  let config;
  try {
    config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (err) {
    throw new Error(`Cannot read config ${configPath}: ${err.message}`);
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error(`Invalid config ${configPath}: expected a JSON object`);
  }
  return config;
}

function saveConfig(config) {
  const configPath = getConfigPath();
  const dir = path.dirname(configPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {}

  const tmpPath = `${configPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmpPath, configPath);
  try {
    fs.chmodSync(configPath, 0o600);
  } catch {}
  return configPath;
}

function updateConfig(updates) {
  const config = { ...loadConfig(), ...updates };
  for (const [key, value] of Object.entries(config)) {
    if (value === undefined || value === null || value === '') delete config[key];
  }
  saveConfig(config);
  return config;
}

function normalizeRelayUrl(value) {
  const trimmed = String(value || '').trim().replace(/\/+$/, '');
  if (!trimmed) throw new Error('Relay URL cannot be empty');

  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
    ? trimmed
    : `http://${trimmed}`;
  let parsed;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error(`Invalid relay URL: ${value}`);
  }
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(parsed.protocol)) {
    throw new Error('Relay URL must use http, https, ws, or wss');
  }
  return withScheme;
}

function getConfiguredRelay() {
  const config = loadConfig();
  return normalizeRelayUrl(
    process.env.CHAT_AGENT_RELAY || process.env.RELAY_URL || config.relay || DEFAULT_RELAY_URL
  );
}

function getConfiguredKey() {
  const config = loadConfig();
  return process.env.CHAT_AGENT_REGISTER_KEY ?? process.env.REGISTER_KEY ?? config.key ?? '';
}

function getPromptPath(config = loadConfig()) {
  if (config.promptFile) {
    return path.resolve(config.promptFile.replace(/^~(?=$|\/|\\)/, os.homedir()));
  }
  return path.join(path.dirname(getConfigPath()), 'prompt.md');
}

function readPromptTemplate() {
  const promptPath = getPromptPath();
  if (!fs.existsSync(promptPath)) {
    return {
      template: DEFAULT_PROMPT_TEMPLATE,
      source: 'default',
      path: promptPath,
    };
  }
  return {
    template: fs.readFileSync(promptPath, 'utf8'),
    source: 'custom',
    path: promptPath,
  };
}

function writePromptTemplate(template) {
  if (!template || !template.trim()) throw new Error('Prompt template cannot be empty');
  const promptPath = getPromptPath();
  const dir = path.dirname(promptPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${promptPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, template, { mode: 0o600 });
  fs.renameSync(tmpPath, promptPath);
  try {
    fs.chmodSync(promptPath, 0o600);
  } catch {}
  return promptPath;
}

function resetPromptTemplate() {
  const promptPath = getPromptPath();
  if (fs.existsSync(promptPath)) fs.unlinkSync(promptPath);
  return promptPath;
}

module.exports = {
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
  saveConfig,
  updateConfig,
  writePromptTemplate,
};
