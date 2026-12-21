# ChatAgentBridge

> **🚀 油猴脚本一键安装 / 更新（`v2.14.0`）**：[**点击直接安装 Better Gemini (`better-gemini.user.js`)**](https://raw.githubusercontent.com/zjsycwmrbig/ChatAgentBridge/main/userscripts/better-gemini.user.js)
> （需先安装 Tampermonkey 或 Violentmonkey；支持自动允许、账号对话分区、卡死自动刷新，以及可选免 Token 本机桥接 `#` 选文件夹与 `/` 呼出反重力 Skills）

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
│       ├── daemon.js          # 后台守护进程启停与本地隧道状态管理
│       ├── ttl.js             # 隧道生存期解析、格式化与长定时器
│       ├── frame.js           # 与 relay/src/frame.js 保持逐字节一致
│       ├── host-ops.js        # 命令执行（头尾截断 + 断连终止进程树）与文本读写
│       ├── http-handler.js    # 隧道虚拟 HTTP 路由、流式文件传输与 gzip 透传
│       └── mcp.js             # 双代无状态 Streamable HTTP MCP 处理器
├── client/                    # 可选的交互式终端 CLI 与脚本示例
├── scripts/
│   └── install-relay.sh       # Ubuntu / Debian systemd 一键部署脚本
├── userscripts/
│   └── better-gemini.user.js  # Gemini 工作区抽屉：按账号本地对话分区与自动允许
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

### 后台运行与指定生存期（TTL）

如果不希望占用前台终端，或需要定时自动回收临时密钥，可使用 `-d` / `--daemon` 与 `-t` / `--ttl`（支持 `s`、`m`、`h`、`d` 组合，如 `30m`、`2h`、`1h30m`、`1d`）：

```bash
chat-agent -d --ttl 2h                     # 后台启动隧道，2 小时后自动关闭并失效密钥
chat-agent --ttl 30m                       # 前台启动隧道，30 分钟后自动关闭
chat-agent list                            # 查看运行中的后台隧道（别名: ls, ps）
chat-agent info [tunnelId]                 # 查看并复制后台隧道接入信息（--mcp 复制 JSON）
chat-agent stop [tunnelId|all]             # 停止指定或全部后台隧道（别名: kill）
chat-agent logs [tunnelId]                 # 查看后台隧道日志路径与尾部日志
```

后台模式会在当前终端等待注册完成并自动复制接入信息后退出，进程独立驻留后台，状态保存在 `~/.config/chat-agent-bridge/tunnels/`（权限 `0600`）。中转站与主机端同时支持生存期到期自动清理（老版本中转站也可仅靠主机端自动到期，完全向后兼容）。

常用子命令与参数：

```bash
chat-agent --cwd /path/to/project          # 临时指定工作目录
chat-agent -d / --daemon                   # 后台守护模式运行隧道
chat-agent -t / --ttl <时长>               # 指定隧道生存期（也可通过 CHAT_AGENT_TTL 设置默认值）
chat-agent --clipboard <auto|osc52|local>  # 指定剪贴板模式（SSH 下 auto 优先 OSC 52）
chat-agent --no-copy                       # 关闭启动时自动复制
chat-agent --no-skills                     # 关闭反重力 Skills 注入与只读工具
chat-agent bridge [start|status|logs|stop] # 可选本机桥接（仅监听 127.0.0.1，跨设备走 SSH 转发）
chat-agent relay [URL|reset]               # 查看、切换或清除已保存的中转节点
chat-agent key                             # 查看是否已保存注册密钥
chat-agent prompt [show|edit|set|reset]    # 自定义提示词模板
chat-agent config                          # 查看非敏感配置
```

默认提示词已内联精简工具签名、批处理/`gzip`/快照协作约定与当前仓库文件快照（`{{repoSummary}}`），减少首次连接的协议探测轮次。可用变量：`{{relay}}`、`{{mcpUrl}}`、`{{fileBaseUrl}}`、`{{tunnelId}}`、`{{token}}`、`{{authHeader}}`、`{{mcpConfigJson}}`、`{{cwd}}`、`{{hostname}}`、`{{platform}}`、`{{guideUrl}}`、`{{ttl}}`、`{{expiresAt}}`、`{{antigravitySkills}}`、`{{repoSummary}}`。

## Gemini 工作区用户脚本（自动允许 + 对话分区，可选）

项目附带 [Better Gemini](userscripts/better-gemini.user.js)（`v2.14.0`），与 `chat-agent` 隧道彼此独立，仅在访问 `https://gemini.google.com/*` 时运行。脚本以隐藏在屏幕侧边的磁吸细条驻留，点击或快捷键展开悬浮毛玻璃抽屉，整合**按账号本地隔离的对话分区**与**多标签页后台自动允许**两项能力（从 1.x 升级会直接保留原有自动允许开关设置）。

### 一键安装

> **👉 [点击一键安装 / 更新至 v2.14.0（Tampermonkey / Violentmonkey）](https://raw.githubusercontent.com/zjsycwmrbig/ChatAgentBridge/main/userscripts/better-gemini.user.js)**

1. 在浏览器中安装 Tampermonkey 或 Violentmonkey 用户脚本管理器。
2. 确认扩展已启用，然后打开仓库中的 [better-gemini.user.js](userscripts/better-gemini.user.js)，或直接打开原始脚本地址：

   ```text
   https://raw.githubusercontent.com/zjsycwmrbig/ChatAgentBridge/main/userscripts/better-gemini.user.js
   ```

3. 用户脚本管理器识别脚本后点击“安装 / 更新”（若提示新增权限请确认允许）。
4. 打开或**刷新** `https://gemini.google.com/`。页面侧边出现带呼吸状态条的极简磁吸手柄即表示脚本已运行。

### Bash 扫描与执行

在 **增强 → 本机桥接 → Bash 扫描与执行** 选择扫描范围、默认展开状态、系统通知和目标主机。快捷箱的 Bash 页按时间倒序列出命令，支持搜索主机、描述和正文。展开后可复制、执行或回填结果。普通代码块只允许手动执行，沿用开头的 `# @host:`、`# @cwd:` 和 `# @desc:` 注释。

默认开启 **接入隧道时自动附加 Bash 协议**。通过 `#`、快捷箱或隧道列表新建、复用或复制连接时，脚本将原有 MCP 接入提示词和 Bash 协议一次性填入输入框并复制，使用实际主机别名和项目绝对路径。只需补充任务并发送。关闭该开关后保留原提示词。终端单独运行 `chat-agent` 的模板不变。

接入本身不授权执行。如果需要直接执行，在设置中单独授权一次并填入带新编号的协议。协议 v1 要求模型在需要协助时返回单个 Bash 块，以下编号仅作示例：

```bash
# @bridge: v1 00000000-0000-4000-8000-000000000000
# @host: local
# @cwd: /work/my project
# @desc: 查看当前目录
# @cmd
pwd
# @end
```

协议只发送 `@cmd` 和 `@end` 之间的正文，工作目录由 `@cwd` 指定，省略时使用主目录。**直接执行会让模型以目标主机的用户权限运行任意命令**，格式校验无法判断命令是否安全。仅对可信任务授权。默认手动；在已有对话授权一次后，只有新回复的主机、目录与本次编号匹配、回复已完成并稳定时才直接执行。切换对话、主机、断开连接或超过 10 分钟会撤销待执行授权，不能停止已发出的命令。开始和结束均有页面提示，系统通知依赖脚本管理器授权。

**直接执行后自动验证**（默认关闭）：授权前开启后，脚本会尝试把本次命令的主机、目录、描述、退出码、耗时、超时状态和输出发送到原 Gemini 对话，请智能体对照任务给出「已完成 / 未完成 / 证据不足」及依据。标准输出和错误输出各保留最多 4000 个字符，超长时保留首尾。输出可能含敏感信息，凭证检测不能保证识别所有隐私数据。已有草稿、对话已变化或无法确认发送按钮时不自动提交。验证不续签执行授权，也不自动重试。手动执行仍由用户决定是否回填。

### 侧边抽屉与交互

- **平时贴边隐藏**：静息状态以醒目的侧边磁吸标签（`26px × 112px`，带呼吸状态条、状态色微光边与常驻方向箭头）驻留，自动适配 Gemini 深/浅色主题；悬停仅横向丝滑展开计数，后台自动放行时触发脉冲闪光与轻量边缘提示条；上下拖拽可调整高度并自动吸附左右边缘。
- **快捷唤出、钉住与字号**：点击手柄或按 `Alt+K` 展开悬浮毛玻璃抽屉（顶部为 `分区` 与 `增强` 双页签，在 `分区` 页自动聚焦搜索框）；点击右上角图钉可钉住抽屉；点击底栏 `Aa` 或在 `增强` 页可在 **小 / 标准 / 大 / 特大** 4 档字号间切换（抽屉宽度联动微调，跨标签页同步）；按 `Alt+点击` 手柄可快速暂停/恢复本页自动允许。

### 对话分区（`分区` 页）

- **纯本地重定位**：仅在浏览器脚本存储中维护对话 ID、标题、别名、置顶与分区映射，**不复制聊天正文，也不调用 Gemini 后端写入接口**，原始对话列表不受影响。
- **按 Google 账号自动隔离**：优先提取当前账号邮箱并在本地做 SHA-256 哈希分桶（界面仅展示脱敏标识，如 `xi***@gmail.com`）；尚未识别到邮箱时暂存到 `/u/N` 槽位，识别后自动认领合并。跨标签页采用分表存储、字段级 LWW 合并与 7 天删除墓碑，减少多开覆盖。
- **排序与高效整理**：分区**默认按最近触发排序**（访问、切换、归类入组、新建分区或触发自动允许均刷新时间并跨标签页同步），顶部快捷归类芯片同步跟随；拖动分区标题行（或点上下箭头）可带平滑位移动画调整顺序并自动切换为`手动排序`（与拖入对话归类互不干扰），随时可点分区区头的排序胶囊一键切回`最近触发`。同时支持当前对话一键归类/置顶、实时搜索、8 色内联新建/编辑分区、平滑折叠、行内快捷移动与改别名、双击内联确认删除及一键批量新标签页打开（`>= 6` 个时二次确认）。跳转优先复用侧边栏原链接实现 SPA 无刷新切换，动态拼接 `/u/N` 前缀，重定向到非对话页自动标记为`可能失效`。
- **多标签页活跃状态与备份**：若某个对话正在其他标签页打开，条目旁会实时显示在线点（该标签页自动允许生效中时呈绿色呼吸灯）；底部支持当前账号分区配置的 JSON 导出与导入（可选**合并**或**覆盖**）。

### 增强设置（`增强` 页）

`增强` 页将辅助能力统一归组为**自动允许**、**对话自动化**、**后台保活**与**外观与交互**四个区块（用户脚本管理器菜单同步保留常用入口）：

- **自动允许控制**：可切换全局开关（跨标签页实时同步）、仅暂停当前标签页、潜在风险卡片策略，并查看统计与最近 5 条放行/跳过记录。
- **多对话侧栏自动切换**（默认开启，随自动允许开关与本页暂停同步）：巡检左侧对话列表右侧的状态指示（原生识别 `.trailing-slot-content` / `remy-goal-status-badge` 的 `needs-input`、`flag` 旗标与 `gemtooltip` 如“須輸入內容”，兼容告警图标/ARIA/彩色圆点及可选“同时轮询运行中转圈对话”，自动过滤置顶图钉、三点菜单与已完成勾号），跳过正在其他活跃标签页开启的对话，并通过跨标签页认领锁、冷却窗口（切过去若无放行横幅自动退避 45 秒，旗标消失再出现立即恢复）、用户输入/草稿防打断机制自动切到待确认对话执行放行；抽屉 `分区` 列表同步标注 `待确认` / `运行中` 徽章，支持自定义状态 CSS 选择器或关键词并可点“切下一个”测试。
- **卡死对话自动刷新**（默认开启，默认及最大阈值 **60 秒**）：仅在当前对话处于生成/执行态（如存在停止按钮、主区加载指示或侧栏运行中状态）且剔除计时数字（如 `58s` / `0:59`）后的内容指纹持续停滞时计时，支持 `30s` / `45s` / `60s` 三档（上限严格限制为 1 分钟）。刷新前提供 5 秒可点击“取消”的倒计时提示，并内置草稿防丢、待人工确认横幅暂停、离线暂停、睡眠唤醒宽限与 **10 分钟最多连续刷新 3 次**的防循环熔断保护。
- **新建对话自动进入任务模式**（默认关闭）：开启后，进入空白新对话页（`/app`）或点击“新对话”时自动检测并启用任务模式（优先点击输入区直达按钮，否则自动打开 `工具 / Tools` 菜单匹配；每轮新对话仅尝试一次，若已开始输入则跳过，避免打扰）。支持在开关下方自定义逗号分隔的**匹配名称**并点“试运行”验证。
- **外观与交互**：支持 4 档抽屉字体大小调节、悬停边缘自动展开与调试日志开关。
- **后台 / 非聚焦标签页保活**：在 `document-start` 注入可开关的**后台渲染保活**（动态保持 `visibilityState` / `hasFocus` 为活跃态，窗口被遮挡或切到后台时以低频定时泵驱动挂起的 `requestAnimationFrame` 队列），配合每标签页独立的 Web Lock 抗冻结、微任务即时点击、Web Worker 心跳（4 秒握手超时后遇 CSP 自动降级）、open ShadowRoot 兜底扫描、3 级升级点击重试以及可选的**静音强力保活**（零振幅 `AudioContext`，需页内任意点击后激活）。
- **多对话运行方式**：支持**单标签页侧栏自动巡检切换**（需保持左侧对话栏可见且相关对话在列表中），也兼容**多独立标签页并行运行**（两者通过活跃状态联动与认领锁防冲突）。建议同时在浏览器设置中将 `https://gemini.google.com` 加入“永不休眠 / 始终保持活跃”白名单，防止标签页被内存节省程序卸载。
- **安全边界**：脚本默认会将潜在风险横幅也自动允许；如不希望自动放行，可在抽屉或菜单中关闭对应策略。`allowedTitles` 可限制只处理指定标题，`blockedPatterns` 可添加正则表达式拦截危险操作（修改后保存并刷新页面生效）。自动允许会替你做确认决定，请只在了解当前任务风险时启用。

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
| `list_skills` | 只读 | 无 | 列出主机反重力（Antigravity）可用技能（工作区 `.agents/skills` / `.agent/skills` 与全局 `~/.gemini/config/skills` / `~/.gemini/antigravity/skills`） |
| `read_skill` | 只读 | `name`, `file?`, `offsetLines?`, `maxLines?`, `maxBytes?` | 按名称只读反重力技能的 `SKILL.md` 或同目录附属文件（防路径穿越） |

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
