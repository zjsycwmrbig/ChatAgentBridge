'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULT_RELAY_URL = 'https://relay.example.com';

function getConfigPath() {
  if (process.env.CHAT_AGENT_CONFIG) {
    return path.resolve(process.env.CHAT_AGENT_CONFIG);
  }
  const configRoot = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(configRoot, 'chat-agent-bridge', 'config.json');
}

function loadConfig() {
  const configPath = getConfigPath();
  if (!fs.existsSync(configPath)) return {};

  let config;
  try {
    config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (err) {
    throw new Error(`Cannot read config ${configPath}: ${err.message}`);
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error(`Invalid config ${configPath}: expected a JSON object`);
  }
  return config;
}

function saveConfig(config) {
  const configPath = getConfigPath();
  const dir = path.dirname(configPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {}

  const tmpPath = `${configPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmpPath, configPath);
  try {
    fs.chmodSync(configPath, 0o600);
  } catch {}
  return configPath;
}

function updateConfig(updates) {
  const config = { ...loadConfig(), ...updates };
  for (const [key, value] of Object.entries(config)) {
    if (value === undefined || value === null || value === '') delete config[key];
  }
  saveConfig(config);
  return config;
}

function normalizeRelayUrl(value) {
  const trimmed = String(value || '').trim().replace(/\/+$/, '');
  if (!trimmed) throw new Error('Relay URL cannot be empty');

  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
    ? trimmed
    : `http://${trimmed}`;
  let parsed;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error(`Invalid relay URL: ${value}`);
  }
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(parsed.protocol)) {
    throw new Error('Relay URL must use http, https, ws, or wss');
  }
  return withScheme;
}

function getConfiguredRelay() {
  const config = loadConfig();
  return normalizeRelayUrl(
    process.env.CHAT_AGENT_RELAY || process.env.RELAY_URL || config.relay || DEFAULT_RELAY_URL
  );
}

function getConfiguredKey() {
  const config = loadConfig();
  return process.env.CHAT_AGENT_REGISTER_KEY ?? process.env.REGISTER_KEY ?? config.key ?? '';
}

module.exports = {
  DEFAULT_RELAY_URL,
  getConfigPath,
  getConfiguredKey,
  getConfiguredRelay,
  loadConfig,
  normalizeRelayUrl,
  saveConfig,
  updateConfig,
};
