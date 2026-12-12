#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AGENT_DIR="$ROOT_DIR/agent"

if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  echo "错误: 需要 Node.js >= 18 和 npm。" >&2
  echo "macOS 可执行: brew install node" >&2
  echo "Ubuntu 可执行: sudo apt install -y nodejs npm" >&2
  exit 1
fi

NODE_MAJOR="$(node -p "Number(process.versions.node.split('.')[0])")"
if [ "$NODE_MAJOR" -lt 18 ]; then
  echo "错误: 当前 Node.js 版本为 $(node --version)，需要 >= 18。" >&2
  exit 1
fi

echo "==> 安装 chat-agent 依赖"
npm --prefix "$AGENT_DIR" install --no-audit --no-fund

echo "==> 注册全局命令"
npm install -g "$AGENT_DIR" --no-audit --no-fund

if [ -n "${CHAT_AGENT_RELAY:-}" ]; then
  chat-agent relay "$CHAT_AGENT_RELAY"
fi

if [ -n "${CHAT_AGENT_REGISTER_KEY:-}" ]; then
  printf '%s' "$CHAT_AGENT_REGISTER_KEY" | chat-agent key set
fi

echo
echo "安装完成: $(command -v chat-agent)"
echo "直接运行: chat-agent"
echo "查看配置: chat-agent config"

if chat-agent config | grep -q "中转节点: 未配置"; then
  echo
  echo "尚未配置中转节点。请执行:"
  echo "  chat-agent relay https://relay.example.com"
fi

if ! chat-agent key | grep -q "已保存"; then
  echo
  echo "尚未配置注册密钥。请在中转站执行:"
  echo "  sudo sed -n 's/^REGISTER_KEY=//p' /etc/chat-agent-bridge/relay.env"
  echo "然后在本地执行:"
  echo "  printf '%s' '<REGISTER_KEY>' | chat-agent key set"
fi
