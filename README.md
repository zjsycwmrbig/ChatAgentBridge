# ChatAgentBridge

轻量级三方反向隧道终端与文件桥接工具，专为 **AI / Chat Agent 零配置直连主机**设计。全程基于 **HTTP / WebSocket** 运行：电脑端一条命令建隧道、自动生成包含接入点和临时密钥的提示词；调用方（AI 助手或脚本）拿到提示词即可零配置直接操作主机，电脑关闭后隧道自动断开、密钥立即失效。

## 架构概览

- **公网中转站（`relay/`）**：部署在公网服务器（如阿里云），纯内存维护活跃隧道，无数据库。负责鉴权、临时密钥签发、HTTP/WebSocket 流量中转，并提供 `/guide` 自描述接口。
- **电脑提供方（`agent/`）**：运行在需要被控制的电脑上。启动后主动连上中转站建立反向隧道，并直接打印一段**可复制发给 AI 的接入提示词**；按 `Ctrl+C` 或关机后立即断开。
- **服务调用方（零配置优先）**：
  - **最轻量用法**：不需要安装任何本地客户端，拿到提示词后直接用 `curl` 或任意语言原生 HTTP 请求即可调用 `/exec` 和 `/file`。
  - **交互式终端（可选 `client/`）**：需要类 SSH 实时交互终端时，可直接连接 `WS /term` 或使用内置的 `client/src/term.js`。

## 目录结构

```text
ChatAgentBridge/
├── relay/                 # 公网中转站（仅依赖 ws，纯内存无数据库）
│   ├── .env.example
│   └── src/server.js
├── agent/                 # 电脑提供方 CLI（启动即输出可复制给 AI 的接入提示词）
│   └── src/cli.js
├── client/                # 可选的交互式终端客户端与调用示例
│   ├── src/term.js        # 类 SSH 交互式终端 CLI
│   └── examples/
│       ├── exec.sh        # curl 调用示例
│       └── client.py      # 零依赖 Python 客户端
└── test/
    └── integration.test.js
```

## 快速开始

### 1. 安装依赖

需要 Node.js >= 18：

```bash
npm run install:all
```

### 2. 启动公网中转站（公网服务器）

```bash
cd relay
cp .env.example .env
# 编辑 .env，将 REGISTER_KEY 改成你的强随机密钥
npm start
```

默认监听 `0.0.0.0:8080`。生产环境建议套一层 Caddy / Nginx 提供 HTTPS/WSS。

### 3. 启动电脑提供方（本地电脑）

```bash
cd agent
npm install -g .

# 默认节点已预设为 https://relay.example.com
printf '%s' '<你的REGISTER_KEY>' | chat-agent key set
chat-agent
```

以后只需运行 `chat-agent` 即可。切换中转节点：

```bash
chat-agent relay https://relay.example.com
chat-agent relay reset
```

连接成功后，终端会直接打印一段**可直接发给 AI / 调用方的接入提示词**，并自动复制到系统剪贴板。无桌面环境可使用 `chat-agent --no-copy`。每次启动都会由中转站自动生成一个新的 `rt_` 临时密钥：

```text
--- 直接复制下面这段提示词发给 AI / 调用方（零配置直连） ---
你现在可以通过 ChatAgentBridge 直接操作我的电脑主机（无需安装客户端，直接发 HTTP 请求即可）：
- 接入点: https://relay.example.com
- 临时密钥: rt_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
- 鉴权方式: HTTP 请求头带 Authorization: Bearer rt_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
- 执行命令: POST https://relay.example.com/exec  Body: {"cmd": "你的命令"}
- 读取文件: GET https://relay.example.com/file?path=文件路径
- 写入文件: PUT https://relay.example.com/file?path=文件路径  (Body 为文件内容)
- 完整说明: GET https://relay.example.com/guide?token=rt_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
------------------------------------------------------------
```

把这段话直接粘贴给支持执行命令或发起 HTTP 请求的 AI（如 Gemini、Claude、Codex 等），**无需在调用方做任何安装或配置**，即可立刻执行命令、查看和修改文件。

> 说明：电脑端优先使用 `node-pty` 提供完整 PTY 体验；如果 `node-pty` 未安装或原生模块无法启动，会自动降级使用 `python3` 的 `pty` 模块（Linux/macOS）或管道 Shell，开箱即用。

### 4. 可选：人工交互式终端（类 SSH）

```bash
node client/src/term.js --relay http://<公网IP或域名>:8080 --token rt_xxxx
```

## 接口一览

| 接口 | 方法 / 协议 | 鉴权 | 说明 |
| :--- | :--- | :--- | :--- |
| `/health` | `GET` | 无 | 健康检查与当前活跃隧道数 |
| `/guide` | `GET` | 可选 `?token=` | 返回自描述 Markdown 接入指南（带 token 时自动填充示例） |
| `/register` | `WS` | `REGISTER_KEY` | 电脑提供方注册反向隧道，获取临时 `token` |
| `/info` | `GET` | `Bearer <token>` | 获取已连接主机的基本信息 |
| `/exec` | `POST` | `Bearer <token>` | 执行单条命令，JSON 传 `{"cmd", "cwd?", "timeoutMs?"}` |
| `/file` | `GET` / `PUT` | `Bearer <token>` | 通过 `?path=...` 读取或写入文件 |
| `/term` | `WS` | `?token=<token>` | 完整交互式终端，支持 `{"type":"resize","cols":80,"rows":24}` |

## 生产部署（HTTPS / WSS）

使用 Caddy 反代只需 3 行配置（自动申请证书并原生支持 WebSocket）：

```caddyfile
relay.yourdomain.com {
    reverse_proxy 127.0.0.1:8080
}
```

## 运行集成测试

```bash
npm test
```
