'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULT_RELAY_URL = '';
const DEFAULT_PROMPT_TEMPLATE = `你好，这是我们的项目，请协助我处理这个目录中的任务。

项目目录：{{cwd}}
主机环境：{{hostname}}（{{platform}}）

ChatAgentBridge 接入信息：
- MCP 端点: {{mcpUrl}}
- 鉴权方式: {{authHeader}}
- 隧道标识: {{tunnelId}}
- 文件通道: GET/PUT {{fileBaseUrl}}?path=<路径>（二进制流，带上述鉴权头，上限 20 MiB）
- 协议说明: {{guideUrl}}

直接调用规范（无需先访问 /guide、server/discover、tools/list 或 host_info）：
- POST {{mcpUrl}}，请求头携带 Authorization、Content-Type: application/json、Accept-Encoding: gzip、MCP-Protocol-Version: 2026-07-28、Mcp-Method: tools/call、Mcp-Name: <工具名>
- 请求体: {"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"<工具名>","arguments":{...}}}
- host_info({}) — 主机元数据
- read_file({path, offsetLines?, maxLines?, maxBytes?}) — 读取 UTF-8 文本（默认 64 KiB，最大 512 KiB，拒绝二进制）
- write_file({path, content}) — 原子覆盖 UTF-8 文本（自动建父目录并保留原文件权限位）
- run_command({cmd, cwd?, timeoutMs?, maxOutputBytes?}) — 非交互命令（字段名为 cmd；默认 60s/64 KiB，最大 300s/512 KiB）
- list_skills({}) — 列出主机反重力（Antigravity）可用技能（只读，不含其他工具目录）
- read_skill({name, file?, offsetLines?, maxLines?, maxBytes?}) — 按名称只读反重力技能的 SKILL.md 或同目录附属文件

高效协作约定：
- 复用连接并合并批次：优先在本地建临时脚本复用 Keep-Alive 与 gzip，多请求并发 4–6（单隧道默认上限 8）；多条命令合并进单次 run_command，只读与写/执行分轮避免互相影响。
- 读仓与离线处理：1–3 个已知文件直接并发 read_file；多文件或全仓任务优先用 git ls-files -co --exclude-standard -z | tar --null -T - -czf /tmp/cab_snap.tar.gz 后经 GET 文件通道拉回本地镜像并删远端临时包，搜索、编辑与静态检查尽量在本地完成（勿把未审阅工作区推送到公开 Git 临时分支）。
- 回写与验证：多文件改动优先上传 unified diff，单次 run_command 执行 git apply --check && git apply && rm 并串联测试与 git status -s。
- 降级与安全：run_command 受限时改并发 read_file；write_file 受限时直接输出补丁文件。勿打印 .env 或密钥值；未明确要求前勿 git commit / git push 或执行破坏性命令，勿终止当前 chat-agent 进程。
{{antigravitySkills}}{{repoSummary}}`;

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

function getConfiguredRelay(options = {}) {
  const config = loadConfig();
  const raw = process.env.CHAT_AGENT_RELAY || process.env.RELAY_URL || config.relay || '';
  if (!String(raw).trim()) {
    if (options.allowEmpty) return '';
    throw new Error('尚未配置中转节点。请先执行: chat-agent relay <URL>');
  }
  return normalizeRelayUrl(raw);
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
