# ChatAgentBridge

轻量级多机反向隧道与 **主机端 MCP（Model Context Protocol）** 桥接工具。采用“**哑中转 + 胖主机端**”架构（Protocol v2）：公网中转站仅做鉴权、路由、限流与二进制分片流式转发；MCP 服务端、输出截断、端到端 `gzip` 压缩和文件流全部运行在电脑端 `agent/` 进程中，适合低配置、小带宽的公网服务器长期支撑多台主机动态接入。

## 架构概览

- **公网中转站 `relay/`（盲流式转发）**：仅依赖 `ws`，纯内存维护活跃隧道。不安装 MCP SDK，不解析业务 JSON-RPC 负载，不做 Base64 编解码，关闭 `perMessageDeflate`。单帧载荷受 32 KiB 分片约束，并内置多机配额保护。
- **电脑提供方 `agent/`（主机端 MCP Server）**：主动向中转站建立反向 WebSocket 隧道，默认共享运行命令时的当前目录。在本地直接提供无状态 **Streamable HTTP MCP**（`POST /mcp`，兼容 `2026-07-28` 与 `2025-11-25` / `2025-06-18` / `2025-03-26`），同时兼容原有 REST 接口（`/info`、`/exec`、`/file`、`/guide`）与 `WS /term` 交互式终端。
- **服务调用方**：无需安装本地客户端。拿到 `chat-agent` 生成的 MCP 端点 URL 和临时密钥 `rt_<tunnelId>_<secret>` 即可直接连接；电脑端按 `q` 或 `Ctrl+C` 退出后密钥立即失效。

完整二进制帧格式与状态机见 [docs/protocol-v2.md](docs/protocol-v2.md)。

> 升级提示：Protocol v2 将 HTTP 隧道从 JSON 消息改为二进制流式帧，**升级时请同步更新公网中转站 `relay/` 和本地电脑端 `agent/`**。

## 目录结构

```text
ChatAgentBridge/
├── docs/
│   └── protocol-v2.md         # 二进制流式帧与主机端 MCP 协议规范
├── relay/                     # 公网盲中转（仅依赖 ws，零 MCP 依赖）
│   ├── .env.example
│   └── src/
│       ├── frame.js           # 10 字节固定头二进制帧编解码
│       └── server.js          # 多机路由、配额、限流与流式透明转发
├── agent/                     # 电脑端 CLI 与本地 MCP Server（仅依赖 ws + 可选 node-pty）
│   └── src/
│       ├── cli.js             # 全局命令 chat-agent、状态面板与交互终端
│       ├── config.js          # 配置与自定义提示词模板管理
│       ├── frame.js           # 与 relay/src/frame.js 保持逐字节一致
│       ├── host-ops.js        # 命令执行（头尾截断 + 断连终止进程树）与文本读写
│       ├── http-handler.js    # 隧道虚拟 HTTP 路由、流式文件传输与 gzip 透传
│       └── mcp.js             # 双代无状态 Streamable HTTP MCP 处理器
├── client/                    # 可选的交互式终端 CLI 与脚本示例
├── scripts/
│   └── install-relay.sh       # Ubuntu / Debian systemd 一键部署脚本
├── userscripts/
│   └── gemini-auto-allow.user.js  # Gemini 确认横幅自动允许用户脚本
├── install.sh                 # 本地 chat-agent 一键安装脚本
└── test/
    └── integration.test.js    # 多机、MCP 双代协议、流式传输与限流集成测试
```

## 环境要求

- Node.js >= 18
- npm
- 本地剪贴板工具（可选）：macOS `pbcopy` / Linux `wl-copy`、`xclip` 或 `xsel` / Windows `clip`（WSL 支持 `clip.exe`）；SSH 会话默认通过终端 OSC 52 发送（支持 `tmux` / `screen`，或通过 `CHAT_AGENT_CLIPBOARD_CMD` 指定自定义命令）

## 一键安装本地 `chat-agent`

```bash
git clone git@github.com:zjsycwmrbig/ChatAgentBridge.git
cd ChatAgentBridge
./install.sh
```

首次连接时配置中转站地址并保存注册密钥（存储在 `~/.config/chat-agent-bridge/config.json`，权限 `0600`）：

```bash
chat-agent relay https://relay.example.com
printf '%s' '<REGISTER_KEY>' | chat-agent key set
```

## 邀请他人安装

配置好中转站和注册密钥后，可以生成一份直接发给对方 AI 的安装任务：

```bash
chat-agent invite
```

命令会读取当前中转站地址和注册密钥，生成安装、配置、启动步骤，把目标项目目录的 MCP 接入信息返回给你，并自动复制完整提示词到剪贴板。保存到文件或关闭复制时可使用：

```bash
chat-agent invite --no-copy > invite.txt
chat-agent invite --clipboard osc52
```

邀请提示词包含中转站注册密钥，只应发送给可信的人。拿到密钥的人可以向你的中转站注册新的主机隧道；临时 `rt_` 接入密钥仍由每次 `chat-agent` 启动单独生成，并在该进程退出时失效。修改中转站的 `REGISTER_KEY` 后，所有邀请过的主机都需要重新配置。

## 日常使用

在要共享的项目目录中运行：

```bash
cd /path/to/project
chat-agent
```

启动后会展示中转站地址、专属 MCP 端点（`http://<relay>/t/<tunnelId>/mcp`）、隧道 ID、在线隧道数、工作目录与临时密钥，并自动复制接入信息。运行期快捷键：

| 按键 | 功能 |
| :--- | :--- |
| `c` | 再次复制接入提示词 |
| `m` | 复制 MCP 客户端 JSON 配置片段 |
| `r` | 刷新中转站状态和活跃隧道数 |
| `q` / `Ctrl+C` | 关闭隧道并立即失效临时密钥 |

常用子命令与参数：

```bash
chat-agent --cwd /path/to/project          # 临时指定工作目录
chat-agent --clipboard <auto|osc52|local>  # 指定剪贴板模式（SSH 下 auto 优先 OSC 52）
chat-agent --no-copy                       # 关闭启动时自动复制
chat-agent relay [URL|reset]               # 查看、切换或清除已保存的中转节点
chat-agent key                             # 查看是否已保存注册密钥
chat-agent prompt [show|edit|set|reset]    # 自定义提示词模板
chat-agent config                          # 查看非敏感配置
```

默认提示词已内联精简工具签名、批处理/`gzip`/快照协作约定与当前仓库文件快照（`{{repoSummary}}`），减少首次连接的协议探测轮次。可用变量：`{{relay}}`、`{{mcpUrl}}`、`{{fileBaseUrl}}`、`{{tunnelId}}`、`{{token}}`、`{{authHeader}}`、`{{mcpConfigJson}}`、`{{cwd}}`、`{{hostname}}`、`{{platform}}`、`{{guideUrl}}`、`{{repoSummary}}`。

## Gemini 自动允许用户脚本（可选）

项目附带 [Gemini Auto-Allow Banner](userscripts/gemini-auto-allow.user.js)，用于在 Gemini 页面出现“允許 / 允许 / Allow”确认横幅时自动点击。该脚本与 `chat-agent` 隧道彼此独立，只在你访问 `https://gemini.google.com/*` 时运行。

### 安装

1. 在浏览器中安装 Tampermonkey 或 Violentmonkey 用户脚本管理器。
2. 确认扩展已启用，然后打开仓库中的 [gemini-auto-allow.user.js](userscripts/gemini-auto-allow.user.js)，或直接打开原始脚本地址：

   ```text
   https://raw.githubusercontent.com/zjsycwmrbig/ChatAgentBridge/main/userscripts/gemini-auto-allow.user.js
   ```

3. 用户脚本管理器识别脚本后，点击“安装”。
4. 打开或刷新 `https://gemini.google.com/`。页面右下方出现“自动允许: 开 / 关”按钮即表示脚本已运行。

### 使用与安全设置

- 点击右下角浮标可全局启用或停用自动允许（通过 `GM_addValueChangeListener` / `BroadcastChannel` 跨标签页实时同步）；`Alt+点击` 浮标可在**仅当前标签页**暂停或恢复。
- 后台标签页命中 DOM 变更时改走微任务立即尝试并放宽 `0×0` 几何尺寸拦截，同时优先启用 Web Worker 心跳兜底（遇 CSP 自动降级为 `setInterval`）。若要同时自动放行多个活动对话，请将对话分别放在**多个独立标签页**中运行，并在浏览器设置里将 `https://gemini.google.com` 加入“永不休眠 / 始终保持活跃”白名单。
- 打开用户脚本管理器的菜单，可切换全局状态、暂停/恢复当前标签页、切换“潜在风险卡片”或立即扫描当前页面。
- 脚本默认会将潜在风险横幅也自动允许。如果不希望这样，请在菜单中把“潜在风险卡片”切换为“跳过”。
- `allowedTitles` 可限制只处理指定标题；`blockedPatterns` 可添加正则表达式拦截危险操作。修改后需在用户脚本管理器中保存并刷新 Gemini 页面。
- 自动允许会替你做确认决定，请只在了解当前 Gemini 任务风险时使用，并定期检查脚本是否仍符合你的安全要求。

## 安装与配置公网中转站

适用于带 systemd 的 Ubuntu / Debian 服务器：

```bash
git clone git@github.com:zjsycwmrbig/ChatAgentBridge.git
cd ChatAgentBridge
sudo ./scripts/install-relay.sh
```

查看自动生成的注册密钥：

```bash
sudo sed -n 's/^REGISTER_KEY=//p' /etc/chat-agent-bridge/relay.env
```

`relay/.env`（或 `/etc/chat-agent-bridge/relay.env`）支持的关键低配多机调优参数：

| 变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `PORT` / `HOST` | `8080` / `0.0.0.0` | 监听端口与地址 |
| `REGISTER_KEY` | — | 主机注册隧道的固定密钥 |
| `HEARTBEAT_MS` | `15000` | WebSocket 心跳检测间隔（ms） |
| `MAX_TUNNELS` | `50` | 同时在线最大主机隧道数（超限返回 `503`） |
| `MAX_IN_FLIGHT_PER_TUNNEL` | `8` | 单台主机最大在途并发 HTTP 请求数（超限返回 `429`） |
| `MAX_BUFFERED_BYTES` | `1048576` | 单隧道发送缓冲高水位（字节，默认 1 MiB） |
| `MAX_MCP_BODY_BYTES` | `2097152` | `/mcp` 请求体上限（字节，默认 2 MiB） |
| `MAX_BODY_BYTES` | `20971520` | 其他路径（如 `/file` 上传）请求体上限（字节，默认 20 MiB） |
| `STREAM_TIMEOUT_MS` | `120000` | 单流空闲超时（ms） |
| `MAX_STREAM_DURATION_MS` | `360000` | 单流最大总时长（ms） |
| `ALLOWED_ORIGINS` | 空 | 允许的浏览器 `Origin` 白名单（逗号分隔；非白名单返回 `403`） |

手动运行方式：

```bash
cd relay
cp .env.example .env
# 编辑 .env 设置 REGISTER_KEY
npm ci --omit=dev
npm start
```

生产环境建议通过 Caddy 或 Nginx 前置提供 HTTPS / WSS（许多远程 MCP 客户端要求 HTTPS），并在需要浏览器直连时配置 `ALLOWED_ORIGINS`。

## MCP 工具一览

端点支持 `POST /t/<tunnelId>/mcp` 与 `POST /mcp`（携带 `Authorization: Bearer <token>`）；非 `POST` 请求返回 `405`（`Allow: POST`）。

| 工具 | 行为标注 | 参数 | 说明 |
| :--- | :--- | :--- | :--- |
| `host_info` | 只读 | 无 | 返回主机名、平台架构、默认工作目录与隧道 ID |
| `read_file` | 只读 | `path`, `offsetLines?`, `maxLines?`, `maxBytes?` | 流式按行读取 UTF-8 文本（默认上限 64 KiB），拒绝二进制文件 |
| `run_command` | 写 / 破坏性 | `cmd`, `cwd?`, `timeoutMs?`, `maxOutputBytes?` | 执行非交互式命令，主机端截断头尾（默认每路 64 KiB），客户端断连即终止进程树 |
| `write_file` | 写 / 破坏性 | `path`, `content` | 自动创建父目录并原子写入 UTF-8 文本文件 |

兼容客户端 JSON 配置示例（可在 `chat-agent` 运行界面按 `m` 直接复制）：

```json
{
  "mcpServers": {
    "chat-agent-bridge": {
      "type": "http",
      "url": "https://relay.example.com/t/<tunnelId>/mcp",
      "headers": {
        "Authorization": "Bearer rt_<tunnelId>_<secret>"
      }
    }
  }
}
```

## 兼容接口

以下接口同样走二进制流式盲中转（大文件无 Base64 膨胀）：

- `GET /health`：中转站健康检查（无需鉴权，返回 `protocolVersion: 2`、`activeTunnels`、`maxTunnels`）
- `GET /guide`：返回 MCP 与 REST 接入说明
- `GET /info`：获取主机基础信息
- `POST /exec`：执行单条命令（`{"cmd", "cwd?", "timeoutMs?", "maxOutputBytes?"}`）
- `GET /file?path=...` / `PUT /file?path=...`：二进制流式下载 / 原子上传
- `WS /term?token=<token>`（或 `/t/<tunnelId>/term`）：交互式伪终端（可配合 `node client/src/term.js` 使用）

## 运行集成测试

```bash
npm test
```
