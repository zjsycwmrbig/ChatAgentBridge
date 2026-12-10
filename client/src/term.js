#!/usr/bin/env node
'use strict';

const WebSocket = require('ws');

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const cur = argv[i];
    if (cur === '--help' || cur === '-h') {
      args.help = true;
    } else if (cur.startsWith('--')) {
      const key = cur.slice(2);
      const val = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
      args[key] = val;
    }
  }
  return args;
}

function toWsUrl(relayUrl) {
  const trimmed = relayUrl.replace(/\/+$/, '');
  if (trimmed.startsWith('https://')) return 'wss://' + trimmed.slice(8);
  if (trimmed.startsWith('http://')) return 'ws://' + trimmed.slice(7);
  if (trimmed.startsWith('ws://') || trimmed.startsWith('wss://')) return trimmed;
  return 'ws://' + trimmed;
}

const args = parseArgs(process.argv.slice(2));
const relayUrl = args.relay || process.env.RELAY_URL;
const token = args.token || process.env.TUNNEL_TOKEN;

if (args.help || !relayUrl || !token) {
  console.log(`用法:
  node src/term.js --relay <中转站地址> --token <临时密钥>

示例:
  node src/term.js --relay https://relay.example.com --token rt_xxxxx
`);
  process.exit(args.help ? 0 : 1);
}

const cols = process.stdout.columns || 80;
const rows = process.stdout.rows || 24;
const wsUrl = `${toWsUrl(relayUrl)}/term?token=${encodeURIComponent(token)}&cols=${cols}&rows=${rows}`;

const ws = new WebSocket(wsUrl);

function restoreStdin() {
  if (process.stdin.isTTY) {
    try {
      process.stdin.setRawMode(false);
    } catch {}
  }
  process.stdin.pause();
}

ws.on('open', () => {
  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true);
  }
  process.stdin.resume();

  process.stdin.on('data', (chunk) => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(chunk.toString('utf8'));
    }
  });

  if (process.stdout.isTTY) {
    process.stdout.on('resize', () => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(
          JSON.stringify({
            type: 'resize',
            cols: process.stdout.columns || 80,
            rows: process.stdout.rows || 24,
          })
        );
      }
    });
  }
});

ws.on('message', (data) => {
  process.stdout.write(data.toString('utf8'));
});

ws.on('close', (code, reason) => {
  restoreStdin();
  const msg = reason ? reason.toString('utf8') : '';
  console.error(`\r\n[client] 连接已关闭 (code=${code}${msg ? `, ${msg}` : ''})`);
  process.exit(0);
});

ws.on('error', (err) => {
  restoreStdin();
  console.error('[client] 连接失败:', err.message);
  process.exit(1);
});
