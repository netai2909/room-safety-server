const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function loadDotEnv(envPath) {
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();
    if (process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

function loadConfig(overrides = {}) {
  const serverRoot = path.resolve(__dirname, '..');
  loadDotEnv(path.join(serverRoot, '.env'));

  const isVercel = process.env.VERCEL === '1';
  const tursoUrl = String(overrides.tursoUrl ?? (overrides.dbPath ? '' : process.env.TURSO_DATABASE_URL) ?? '').trim();
  const tursoAuthToken = String(overrides.tursoAuthToken ?? (overrides.dbPath ? '' : process.env.TURSO_AUTH_TOKEN) ?? '').trim();

  let sessionSecret = String(overrides.sessionSecret || process.env.SESSION_SECRET || '').trim();
  const dataDir = overrides.dataDir || path.join(serverRoot, 'data');

  if (!isVercel && !tursoUrl) {
    fs.mkdirSync(dataDir, { recursive: true });
    const runtimeSecretsPath = path.join(dataDir, 'runtime-secrets.json');
    let persisted = {};
    if (fs.existsSync(runtimeSecretsPath)) {
      try {
        persisted = JSON.parse(fs.readFileSync(runtimeSecretsPath, 'utf8'));
      } catch {
        persisted = {};
      }
    }
    if (!sessionSecret && !persisted.sessionSecret) {
      persisted.sessionSecret = crypto.randomBytes(32).toString('hex');
      fs.writeFileSync(runtimeSecretsPath, JSON.stringify(persisted, null, 2), { mode: 0o600 });
    }
    if (!sessionSecret) sessionSecret = persisted.sessionSecret;
  }

  if (!sessionSecret) {
    sessionSecret = crypto.randomBytes(32).toString('hex');
  }

  return {
    isVercel,
    port: Number(overrides.port ?? process.env.PORT ?? 3000),
    host: overrides.host || process.env.HOST || '0.0.0.0',
    dbPath: overrides.dbPath || process.env.DB_PATH || path.join(dataDir, 'room_safety.db'),
    tursoUrl,
    tursoAuthToken,
    wsRelayUrl: String(overrides.wsRelayUrl ?? process.env.WS_RELAY_URL ?? '').trim().replace(/\/+$/, ''),
    defaultDeviceId: String(overrides.defaultDeviceId || process.env.DEFAULT_DEVICE_ID || 'esp32-room-01').trim(),
    adminUsername: String(overrides.adminUsername || process.env.ADMIN_USERNAME || 'admin').trim(),
    adminPassword: String(overrides.adminPassword || process.env.ADMIN_PASSWORD || 'changeme123').trim(),
    deviceApiKey: String(overrides.deviceApiKey || process.env.DEVICE_API_KEY || 'rss_dev_local_key_2026').trim(),
    sessionSecret,
    cookieSecure: String(overrides.cookieSecure ?? process.env.COOKIE_SECURE ?? (isVercel ? 'true' : 'false')).trim() === 'true',
    telegramBotToken: String(overrides.telegramBotToken ?? process.env.TELEGRAM_BOT_TOKEN ?? '').trim(),
    telegramChatId: String(overrides.telegramChatId ?? process.env.TELEGRAM_CHAT_ID ?? '').trim(),
    sosRecordDurationSec: Math.max(5, Math.min(300, Number(overrides.sosRecordDurationSec ?? process.env.SOS_RECORD_DURATION_SEC ?? 30))),
    publicDir: path.join(serverRoot, 'public')
  };
}

module.exports = { loadConfig };
