#!/usr/bin/env bash
# 使用 curl 通过 HTTP 操作远端主机的示例
set -euo pipefail

RELAY="${RELAY_URL:-http://127.0.0.1:8080}"
TOKEN="${TUNNEL_TOKEN:?请先设置环境变量 TUNNEL_TOKEN=rt_xxxx}"

echo "=== 1. 查看主机信息 ==="
curl -sS "$RELAY/info" -H "Authorization: Bearer $TOKEN"
echo -e "\n"

echo "=== 2. 执行命令 ==="
curl -sS -X POST "$RELAY/exec" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"cmd":"uname -a && pwd && ls -la"}'
echo -e "\n"

echo "=== 3. 上传文件 ==="
printf "hello from relay-term\n" | curl -sS -X PUT "$RELAY/file?path=relay_demo.txt" \
  -H "Authorization: Bearer $TOKEN" \
  --data-binary @-
echo -e "\n"

echo "=== 4. 下载文件 ==="
curl -sS "$RELAY/file?path=relay_demo.txt" \
  -H "Authorization: Bearer $TOKEN"
echo ""
