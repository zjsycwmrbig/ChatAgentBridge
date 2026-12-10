#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RELAY_SOURCE="$ROOT_DIR/relay"
APP_DIR="/opt/chat-agent-bridge"
CONFIG_DIR="/etc/chat-agent-bridge"
SERVICE_NAME="chat-agent-bridge"
RELEASE_ID="$(date +%Y%m%d%H%M%S)"
RELEASE_DIR="$APP_DIR/releases/$RELEASE_ID"

if [ "${EUID:-$(id -u)}" -ne 0 ]; then
  echo "错误: 请使用 sudo 运行此脚本。" >&2
  exit 1
fi

if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  echo "错误: 需要 Node.js >= 18 和 npm。" >&2
  echo "Ubuntu 推荐先安装 Node.js 20: https://deb.nodesource.com/" >&2
  exit 1
fi

NODE_MAJOR="$(node -p "Number(process.versions.node.split('.')[0])")"
if [ "$NODE_MAJOR" -lt 18 ]; then
  echo "错误: 当前 Node.js 版本为 $(node --version)，需要 >= 18。" >&2
  exit 1
fi

if ! command -v systemctl >/dev/null 2>&1; then
  echo "错误: 此脚本要求 systemd。" >&2
  exit 1
fi

if ! id chatbridge >/dev/null 2>&1; then
  useradd --system --home-dir "$APP_DIR" --shell /usr/sbin/nologin chatbridge
fi

install -d -o root -g root -m 0755 "$APP_DIR" "$APP_DIR/releases" "$RELEASE_DIR" "$CONFIG_DIR"
(
  cd "$RELAY_SOURCE"
  tar --exclude='./node_modules' --exclude='./.env' -cf - .
) | tar -xf - -C "$RELEASE_DIR"
npm --prefix "$RELEASE_DIR" ci --omit=dev --no-audit --no-fund
ln -sfn "$RELEASE_DIR" "$APP_DIR/current"

if [ ! -f "$CONFIG_DIR/relay.env" ]; then
  umask 027
  {
    printf 'PORT=8080\n'
    printf 'HOST=0.0.0.0\n'
    printf 'REGISTER_KEY=%s\n' "$(openssl rand -hex 32)"
    printf 'HEARTBEAT_MS=15000\n'
    printf 'EXEC_TIMEOUT_MS=60000\n'
    printf 'MAX_BODY_BYTES=20971520\n'
  } > "$CONFIG_DIR/relay.env"
fi
chown root:chatbridge "$CONFIG_DIR/relay.env"
chmod 0640 "$CONFIG_DIR/relay.env"

NODE_BIN="$(command -v node)"
cat > "/etc/systemd/system/$SERVICE_NAME.service" <<UNIT
[Unit]
Description=ChatAgentBridge Public Relay
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=chatbridge
Group=chatbridge
WorkingDirectory=$APP_DIR/current/relay
EnvironmentFile=$CONFIG_DIR/relay.env
ExecStart=$NODE_BIN src/server.js
Restart=on-failure
RestartSec=3
TimeoutStopSec=15
UMask=0027
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=strict
ProtectHome=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictSUIDSGID=yes
LockPersonality=yes
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
CapabilityBoundingSet=

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
systemctl enable "$SERVICE_NAME.service"
systemctl restart "$SERVICE_NAME.service"

sleep 1
systemctl --no-pager --full status "$SERVICE_NAME.service"
curl --noproxy '*' -fsS "http://127.0.0.1:8080/health"
echo
echo "中转站已安装并启动。"
echo "配置文件: $CONFIG_DIR/relay.env"
echo "查看注册密钥:"
echo "  sudo sed -n 's/^REGISTER_KEY=//p' $CONFIG_DIR/relay.env"
