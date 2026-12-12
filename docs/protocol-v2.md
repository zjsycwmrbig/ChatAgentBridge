# ChatAgentBridge Protocol v2（流式盲中转 + 主机端 MCP）

## 1. 设计目标

面向**多台主机动态接入**且**公网中转站资源受限**的场景，将协议解析、工具执行、输出截断与压缩全部下沉到主机端 `agent/`，中转站 `relay/` 仅保留极简的鉴权、路由、限流与二进制分片透传：

- `relay/` 零 MCP 依赖，不对业务请求/响应体执行 `JSON.parse`，不做 Base64 编解码，关闭 WebSocket `perMessageDeflate`。
- 每台主机仅维持 1 条 WebSocket 长连接，所有并发 HTTP 请求（`/mcp`、`/info`、`/exec`、`/file`、`/guide` 等）通过 32 位 `streamId` 多路复用。
- 单帧二进制载荷上限受 `CHUNK_SIZE`（32 KiB）与 `MAX_HEAD_BYTES`（64 KiB）约束，即使流式传输大文件，中转站内存也保持平稳。
- 未来若需进一步降低中转站常驻内存，可按本规范将 `relay/` 替换为 Go/Rust 实现，`agent/` 与调用方无需改动。

## 2. 令牌格式与多机路由

主机通过 `WS /register`（校验 `REGISTER_KEY`，常量时间比对）接入后，中转站签发临时凭证：

```text
rt_<tunnelId>_<secret>
```

- `tunnelId`：8 位小写十六进制短标识（4 字节随机），**中转站日志仅打印 `tunnelId`，不打印完整密钥**。
- `secret`：32 位小写十六进制随机数（16 字节随机）。
- 支持两种等效接入路径（均需携带 `Authorization: Bearer <token>`、`X-Tunnel-Token` 或 `?token=`）：
  - `POST /t/<tunnelId>/mcp`（推荐，便于网关日志观测与按主机区分；若路径里的 `tunnelId` 与 Token 不匹配则返回 `401`）
  - `POST /mcp`

中转站转发给主机端时会自动剥离 `/t/<tunnelId>` 前缀，并移除 `authorization`、`x-tunnel-token` 与逐跳（hop-by-hop）HTTP 头。

## 3. WebSocket 帧分层

同一条 `/register` WebSocket 连接同时承载两类帧：

- **文本帧（Text Frame）**：极轻控制面与兼容的交互终端通道
  - Relay → Agent：`registered`（包含 `protocolVersion: 2`、`tunnelId`、`token`、`heartbeatMs`、`chunkSize`）、`term_open`、`term_in`、`term_resize`、`term_close`
  - Agent → Relay：`term_out`、`term_exit`
- **二进制帧（Binary Frame）**：全量 HTTP 透传流（Big-Endian，固定 10 字节帧头）

```text
 0                   1                   2                   3
 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|  version (1)  |  frameType    |       streamId (high 16)      |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|       streamId (low 16)       |     payloadLength (high 16)   |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|     payloadLength (low 16)    |       raw payload bytes ...   |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
```

| `frameType` | 名称 | 载荷格式 | 方向 | 说明 |
| :--- | :--- | :--- | :--- | :--- |
| `0x01` | `HTTP_HEAD` | UTF-8 JSON（≤ 64 KiB） | 双向 | 请求：`{ method, path, baseUrl, headers }`；响应：`{ status, headers }` |
| `0x02` | `HTTP_BODY` | 原始二进制字节（≤ 32 KiB） | 双向 | 零 Base64、零 JSON 包装 |
| `0x03` | `HTTP_END` | 空（0 字节） | 双向 | 正常结束当前方向的流 |
| `0x04` | `HTTP_ABORT` | 可选 UTF-8 简短原因（≤ 256 字节） | 双向 | 立即中止该 `streamId`，释放句柄并终止主机端在途子进程 |

## 4. 流状态机与回收规则

1. **发起**：中转站校验 `Origin`（若配置 `ALLOWED_ORIGINS`）、Token、单隧道并发上限 `MAX_IN_FLIGHT_PER_TUNNEL`、发送缓冲高水位 `MAX_BUFFERED_BYTES` 与声明体大小后，分配递增的非零 `uint32` `streamId`，发送 `HTTP_HEAD`。
2. **上行流式分片**：请求体每收到一块即按 `CHUNK_SIZE` 零拷贝切片发 `HTTP_BODY`；若累计字节超限（`/mcp` 默认 2 MiB，其他路径默认 20 MiB），立即发送 `HTTP_ABORT` 并回 `413`；若 `ws.bufferedAmount` 超过高水位则暂停读取等待排空（超时回 `504` 并 `HTTP_ABORT`）。上行结束后发 `HTTP_END`。
3. **下行流式回写**：中转站收到 `HTTP_HEAD` 后立刻 `writeHead`，每收到一帧 `HTTP_BODY` 直接写入响应流并刷新空闲超时计时器，收到 `HTTP_END` 后 `res.end()` 并移除 `streamId`。
4. **中断与清理**：
   - 调用方提前断开连接 → 中转站删除流并下发 `HTTP_ABORT`，主机端触发 `AbortController` 终止子进程树或删除未完成上传的临时文件。
   - 空闲超过 `STREAM_TIMEOUT_MS` 或总时长超过 `MAX_STREAM_DURATION_MS` → 返回 `504`（若尚未发送响应头）并下发 `HTTP_ABORT`。
   - 主机 WS 断开或心跳超时 → 中转站清理 `tunnels` 条目，仅回收该主机的在途 HTTP 流与终端会话，不影响其他在线主机。

## 5. 主机端 MCP 表现层（`POST /mcp`）

`agent/src/mcp.js` 在主机本地提供无状态 **Streamable HTTP** MCP 服务端（非 `POST` 请求返回 `405` 与 `Allow: POST`），同时兼容两代协议：

- **`2026-07-28`（无状态核心）**：支持 `server/discover`（返回 `supportedVersions`、`resultType: "complete"`、`ttlMs`、`cacheScope`）、`ping`、`tools/list`（带 `resultType`、`ttlMs`、`cacheScope`）、`tools/call`（带 `resultType`、`content`、`structuredContent`、`isError`）；校验 `MCP-Protocol-Version`（不支持返回 HTTP `400` / `-32022`）及可选镜像头 `Mcp-Method`、`Mcp-Name`（不匹配返回 HTTP `400` / `-32020`）；未知方法返回 HTTP `404` / `-32601`。
- **`2025-11-25` / `2025-06-18` / `2025-03-26`（存量 Streamable HTTP）**：支持 `initialize` 协商、无 `id` 通知（如 `notifications/initialized` 返回 `202`）、`ping`、`tools/list`、`tools/call`（`2025-06-18` 及以上附带 `structuredContent`）。

内置 4 个确定性排序工具：

- `host_info`（只读）：返回主机名、平台架构、工作目录、隧道 ID 与协议版本。
- `read_file`（只读）：读取 UTF-8 文本文件，支持 `offsetLines`、`maxLines`、`maxBytes`（默认 64 KiB），自动拒绝二进制文件。
- `run_command`（写/潜在破坏性）：执行非交互式 Shell 命令，在主机端对 `stdout` / `stderr` 执行头尾保留截断（默认每路 64 KiB），支持超时与断开自动终止进程树。
- `write_file`（写/潜在破坏性）：自动创建父目录并原子写入 UTF-8 文本文件。

此外，当调用方发送 `Accept-Encoding: gzip` 且响应体达到 2 KiB 以上时，主机端在离机前直接做 `gzip` 压缩，中转站零解压原样透传。

## 6. 同步约束

`scripts/install-relay.sh` 与 `install.sh` 分别独立打包 `relay/` 和 `agent/`，因此 `relay/src/frame.js` 与 `agent/src/frame.js` 保持逐字节一致的独立副本，由 `npm test` 自动校验。
