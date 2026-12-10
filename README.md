# ChatAgentBridge

轻量级三方反向隧道终端与文件桥接工具，专为 AI / Chat Agent 零配置直连主机设计。电脑端只需要运行一个 `chat-agent` 命令，即可建立反向隧道、获取自动生成的临时密钥，并把接入提示词输出到终端和系统剪贴板。

## 架构概览

- **公网中转站 `relay/`**：运行在公网服务器上，纯内存维护活跃隧道，无数据库；负责鉴权、临时密钥签发、HTTP / WebSocket 中转，并提供 `/guide` 自描述接口。
- **电脑提供方 `agent/`**：运行在需要被控制的电脑上；主动向中转站注册，默认共享命令运行时的当前目录。
- **服务调用方**：不需要安装客户端。拿到提示词后，用任意 HTTP 客户端调用 `/exec`、`/file`，或通过 `/term` WebSocket 连接交互式终端。

## 环境要求

- Node.js >= 18
- npm
- 本地剪贴板工具：
  - macOS：系统自带 `pbcopy`
  - Linux：`wl-copy`、`xclip` 或 `xsel` 任选其一
  - Windows：系统自带 `clip`

## 一键安装本地 `chat-agent`

```bash
git clone git@github.com:zjsycwmrbig/ChatAgentBridge.git
cd ChatAgentBridge
./install.sh
```

安装脚本会：

1. 检查 Node.js 版本
2. 安装 `agent/` 依赖
3. 将 `chat-agent` 注册到全局命令行
4. 若设置了 `CHAT_AGENT_RELAY` 或 `CHAT_AGENT_REGISTER_KEY` 环境变量，同时写入本地配置

默认中转站预设为：

```text
https://relay.example.com
```

首次连接未配置密钥的中转站时，需要保存该中转站的注册密钥：

```bash
printf '%s' '<REGISTER_KEY>' | chat-agent key set
```

注册密钥保存在：

```text
~/.config/chat-agent-bridge/config.json
```

文件权限为 `0600`。日常调用密钥由中转站在每次启动时自动生成，不需要手动设置。

## 日常使用

在希望共享给调用方的项目目录中直接运行：

```bash
cd /path/to/project
chat-agent
```

`chat-agent` 会默认使用当前工作目录，不会固定到仓库目录。启动后展示：

- 中转站地址与在线状态
- 活跃隧道数量
- 当前工作目录
- 临时密钥
- 当前提示词来源
- 剪贴板状态
- 可直接发送给服务调用方的完整提示词

启动时会自动复制提示词。运行期间可使用：

| 按键 | 功能 |
| :--- | :--- |
| `c` | 再次复制接入提示词 |
| `r` | 刷新中转站状态和活跃隧道数 |
| `q` | 关闭隧道并退出 |
| `Ctrl+C` | 关闭隧道并退出 |

无桌面环境可关闭启动时自动复制：

```bash
chat-agent --no-copy
```

临时指定工作目录：

```bash
chat-agent --cwd /path/to/project
```

## 切换中转节点

```bash
chat-agent relay
chat-agent relay http://relay.example.com:8080
chat-agent relay https://relay.example.com
chat-agent relay reset
```

`chat-agent relay <URL>` 会保存节点并立即执行 `/health` 检查。不同中转站可能使用不同注册密钥，切换后按需更新：

```bash
printf '%s' '<NEW_REGISTER_KEY>' | chat-agent key set
chat-agent key
```

## 自定义接入提示词

默认提示词会包含中转站、临时密钥、鉴权头、命令执行、文件读写和完整说明。

使用编辑器修改：

```bash
chat-agent prompt edit
```

编辑完成后，下次运行 `chat-agent` 或按 `c` 复制时都会使用新模板。

其他提示词命令：

```bash
chat-agent prompt                 # 查看当前来源和文件路径
chat-agent prompt show            # 显示当前模板
chat-agent prompt set prompt.md   # 从文件导入模板
chat-agent prompt reset           # 恢复默认模板
```

模板支持以下变量：

| 变量 | 内容 |
| :--- | :--- |
| `{{relay}}` | 当前中转站地址 |
| `{{token}}` | 本次自动生成的临时密钥 |
| `{{authHeader}}` | 完整 `Authorization: Bearer ...` |
| `{{cwd}}` | 当前共享工作目录 |
| `{{hostname}}` | 电脑主机名 |
| `{{platform}}` | 操作系统与 CPU 架构 |
| `{{guideUrl}}` | 带本次 token 的 `/guide` 地址 |

示例：

```markdown
你现在可以通过 ChatAgentBridge 操作我的项目主机。

- Relay: {{relay}}
- Token: {{token}}
- Project: {{cwd}}
- Guide: {{guideUrl}}

请优先在当前项目目录中操作，并在执行破坏性命令前说明原因。
```

## 安装公网中转站

以下流程适用于带 systemd 的 Ubuntu / Debian 服务器，例如阿里云 ECS。

### 1. 准备 Node.js

```bash
node --version
```

要求 Node.js >= 18。若未安装，可使用 NodeSource：

```bash
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get install -y nodejs
```

### 2. 安装并启动中转站

在服务器上克隆项目：

```bash
git clone git@github.com:zjsycwmrbig/ChatAgentBridge.git
cd ChatAgentBridge
```

执行中转站安装脚本：

```bash
sudo ./scripts/install-relay.sh
```

脚本会：

1. 创建 systemd 服务 `chat-agent-bridge.service`
2. 创建运行用户 `chatbridge`
3. 将每次安装保存到 `/opt/chat-agent-bridge/releases/<时间戳>`
4. 更新 `/opt/chat-agent-bridge/current` 软链接
5. 安装生产依赖
6. 自动生成强随机 `REGISTER_KEY`
7. 启用并启动服务

配置文件和注册密钥：

```text
/etc/chat-agent-bridge/relay.env
```

查看注册密钥：

```bash
sudo sed -n 's/^REGISTER_KEY=//p' /etc/chat-agent-bridge/relay.env
```

服务管理：

```bash
sudo systemctl status chat-agent-bridge
sudo systemctl restart chat-agent-bridge
sudo journalctl -u chat-agent-bridge -f
```

### 3. 放行防火墙

默认监听 `8080`。若直接使用 HTTP：

```bash
sudo ufw allow 8080/tcp
```

云服务器还需在安全组中放行对应 TCP 端口。

验证：

```bash
curl http://<服务器IP>:8080/health
```

预期返回：

```json
{"ok":true,"activeTunnels":0}
```

### 手动安装方式

不使用安装脚本时：

```bash
cd relay
cp .env.example .env
```

编辑 `.env`，至少修改：

```dotenv
PORT=8080
HOST=0.0.0.0
REGISTER_KEY=<强随机字符串>
```

然后：

```bash
npm install
npm start
```

## 服务调用示例

启动 `chat-agent` 后，把自动复制的提示词直接交给 AI。也可以手动调用：

```bash
RELAY=https://relay.example.com
TOKEN=rt_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx

curl -sS "$RELAY/info" \
  -H "Authorization: Bearer $TOKEN"

curl -sS -X POST "$RELAY/exec" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"cmd":"pwd && ls -la"}'

curl -sS "$RELAY/file?path=README.md" \
  -H "Authorization: Bearer $TOKEN"
```

## 接口一览

| 接口 | 方法 / 协议 | 鉴权 | 说明 |
| :--- | :--- | :--- | :--- |
| `/health` | `GET` | 无 | 健康检查与当前活跃隧道数 |
| `/guide` | `GET` | 可选 `?token=` | 返回自描述 Markdown 接入指南 |
| `/register` | `WS` | `REGISTER_KEY` | 电脑提供方注册反向隧道 |
| `/info` | `GET` | `Bearer <token>` | 获取已连接主机信息 |
| `/exec` | `POST` | `Bearer <token>` | 执行命令，JSON 支持 `cmd`、`cwd`、`timeoutMs` |
| `/file` | `GET` / `PUT` | `Bearer <token>` | 通过 `path` 读取或写入文件 |
| `/term` | `WS` | `?token=<token>` | 交互式终端，支持 resize |

## 可选交互式终端客户端

```bash
node client/src/term.js \
  --relay https://relay.example.com \
  --token rt_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
```

## HTTPS / WSS

当前中转站可使用 HTTP，但公网长期使用时建议通过 Caddy 或 Nginx 提供 HTTPS / WSS。Caddy 示例：

```caddyfile
relay.example.com {
    reverse_proxy 127.0.0.1:8080
}
```

配置后切换中转节点：

```bash
chat-agent relay https://relay.example.com
```

## 运行测试

```bash
npm test
```

> 电脑端优先使用 `node-pty`。若原生 PTY 模块无法启动，会自动降级到 `python3` PTY；仍然不可用时再使用管道 Shell。
