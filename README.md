# relay-term

轻量级三方反向隧道终端与文件网关，全程基于 **HTTP / WebSocket** 运行，让没有公网 IP 的电脑可以一键暴露临时终端和文件读写能力，同时让仅支持 HTTP/WebSocket 的调用方获得接近 SSH 的体验。

## 架构概览

- **公网中转站（`relay/`）**：部署在公网服务器（如阿里云），纯内存维护活跃隧道，无数据库。负责鉴权、临时密钥签发以及 HTTP/WebSocket 流量中转。
- **电脑提供方（`agent/`）**：运行在需要被控制的电脑上。启动命令行后主动连上中转站建立反向隧道，并打印本次会话的**临时密钥**；按 `Ctrl+C` 或关机后隧道自动断开，临时密钥立即失效。
- **服务调用方（`client/`）**：拿着中转站地址和临时密钥，既可通过 HTTP（`POST /exec`、`GET/PUT /file`）执行命令和读写文件，也可通过 WebSocket（`WS /term`）进入完整交互式终端。

## 目录结构

```text
relay-term/
├── relay/                 # 公网中转站（仅依赖 ws）
│   ├── .env.example
│   └── src/server.js
├── agent/                 # 电脑提供方 CLI（ws + 可选 node-pty / 自动降级 python3 pty）
│   └── src/cli.js
├── client/                # 服务调用方工具与示例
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

### 2. 启动公网中转站（阿里云等公网服务器）

```bash
cd relay
cp .env.example .env
# 编辑 .env，将 REGISTER_KEY 改成你的强随机密钥
npm start
```

默认监听 `0.0.0.0:8080`。生产环境建议用 Caddy 或 Nginx 反代一层 HTTPS/WSS。

### 3. 启动电脑提供方（本地电脑）

```bash
node agent/src/cli.js --relay http://<公网IP或域名>:8080 --key <你的REGISTER_KEY>
```

连接成功后会在终端打印：

```text
==============================================
  隧道已建立 (Relay-Term Agent)
==============================================
  接入地址 : https://relay.example.com
  临时密钥 : rt_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
  工作目录 : /path/to/your/dir
  终端引擎 : node-pty
...
  按 Ctrl+C 关闭隧道，临时密钥将立即失效
==============================================
```

> 说明：电脑端优先使用 `node-pty` 提供完整 PTY 体验；如果本机缺少 C++ 编译环境导致 `node-pty` 未安装，会自动降级使用 `python3` 的 `pty` 模块（Linux/macOS）或管道 Shell，开箱即用。

### 4. 服务调用方连接

#### 方式 A：交互式终端（类 SSH）

```bash
node client/src/term.js --relay http://<公网IP或域名>:8080 --token rt_xxxx
```

#### 方式 B：HTTP 执行命令（适合脚本 / AI 调用）

```bash
curl -X POST http://<公网IP或域名>:8080/exec \
  -H "Authorization: Bearer rt_xxxx" \
  -H "Content-Type: application/json" \
  -d '{"cmd": "pwd && ls -la"}'
```

#### 方式 C：HTTP 读写文件

```bash
# 上传 / 写入文件
curl -X PUT "http://<公网IP或域名>:8080/file?path=hello.txt" \
  -H "Authorization: Bearer rt_xxxx" \
  --data-binary "hello world"

# 读取 / 下载文件
curl "http://<公网IP或域名>:8080/file?path=hello.txt" \
  -H "Authorization: Bearer rt_xxxx"
```

也可以参考 `client/examples/exec.sh` 和 `client/examples/client.py`。

## 接口一览

| 接口 | 方法 / 协议 | 鉴权 | 说明 |
| :--- | :--- | :--- | :--- |
| `/health` | `GET` | 无 | 健康检查与当前活跃隧道数 |
| `/register` | `WS` | `REGISTER_KEY` | 电脑提供方注册反向隧道，获取临时 `token` |
| `/info` | `GET` | `Bearer <token>` | 获取已连接主机的基本信息 |
| `/exec` | `POST` | `Bearer <token>` | 执行单条命令，JSON 传 `{"cmd", "cwd?", "timeoutMs?"}` |
| `/file` | `GET` / `PUT` | `Bearer <token>` | 通过 `?path=...` 读取或写入文件 |
| `/term` | `WS` | `?token=<token>` | 完整交互式终端，支持 `{"type":"resize","cols":80,"rows":24}` |

## 生产部署（套 HTTPS / WSS）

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
