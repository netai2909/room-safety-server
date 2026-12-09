const crypto = require('crypto');
const { hashToken } = require('./db');

const COOKIE_NAME = 'rss_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function verifyPassword(password, storedHash) {
  if (!password || !storedHash || !storedHash.includes(':')) return false;
  const [salt, expectedHex] = storedHash.split(':');
  const actualBuf = crypto.scryptSync(String(password), salt, 64);
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (actualBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

function signSession(user, secret, ttlMs = SESSION_TTL_MS) {
  const payload = Buffer.from(
    JSON.stringify({
      sub: user.id ?? user.sub,
      username: user.username,
      role: user.role,
      exp: Date.now() + ttlMs
    })
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function signWsToken(user, secret) {
  return signSession(user, secret, 10 * 60 * 1000);
}

function verifySessionToken(token, secret) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return null;
  const expectedSig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!parsed.exp || Date.now() > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    out[k] = decodeURIComponent(v);
  }
  return out;
}

function getSessionFromReq(req, secret) {
  const cookies = parseCookies(req.headers.cookie);
  if (cookies[COOKIE_NAME]) {
    const sess = verifySessionToken(cookies[COOKIE_NAME], secret);
    if (sess) return sess;
  }
  const authHdr = String(req.headers.authorization || '').trim();
  if (authHdr.toLowerCase().startsWith('bearer ')) {
    const sess = verifySessionToken(authHdr.slice(7).trim(), secret);
    if (sess) return sess;
  }
  try {
    const url = new URL(req.url, 'http://localhost');
    const qToken = url.searchParams.get('token');
    if (qToken) return verifySessionToken(qToken, secret);
  } catch {}
  return null;
}

function setSessionCookie(res, token, secure) {
  const flags = [
    `${COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`
  ];
  if (secure) flags.push('Secure');
  res.setHeader('Set-Cookie', flags.join('; '));
}

function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}

function requireUser(secret) {
  return (req, res, next) => {
    const session = getSessionFromReq(req, secret);
    if (!session) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    req.user = session;
    return next();
  };
}

/** Verify ESP32 device credentials from request headers (HTTP or WebSocket upgrade). */
async function authenticateDeviceCredentials(db, headers, fallbackDeviceId = '') {
  const deviceId = String(headers['x-device-id'] || fallbackDeviceId || '').trim();
  const authHeader = String(headers.authorization || '');
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

  if (!deviceId || !token) {
    return { ok: false, status: 401, error: 'Missing device credentials' };
  }

  const row = await db.get('SELECT device_id, api_key_hash, config_version FROM devices WHERE device_id = ?', deviceId);
  if (!row) {
    return { ok: false, status: 401, error: 'Unknown device' };
  }

  const providedHash = Buffer.from(hashToken(token), 'hex');
  const storedHash = Buffer.from(row.api_key_hash, 'hex');
  if (providedHash.length !== storedHash.length || !crypto.timingSafeEqual(providedHash, storedHash)) {
    return { ok: false, status: 401, error: 'Invalid device API key' };
  }

  return { ok: true, device: { deviceId: row.device_id, configVersion: row.config_version } };
}

function requireDevice(db) {
  return async (req, res, next) => {
    try {
      const auth = await authenticateDeviceCredentials(db, req.headers, req.body?.device_id);
      if (!auth.ok) {
        return res.status(auth.status).json({ error: auth.error });
      }
      req.device = auth.device;
      return next();
    } catch (err) {
      return next(err);
    }
  };
}

function createRateLimiter({ windowMs = 60000, maxRequests = 180 } = {}) {
  const hits = new Map();
  return (req, res, next) => {
    const key = String(req.headers['x-device-id'] || req.ip || 'anon');
    const now = Date.now();
    let entry = hits.get(key);
    if (!entry || now >= entry.resetAt) {
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(key, entry);
    }
    entry.count++;
    if (entry.count > maxRequests) {
      return res.status(429).json({ error: 'Rate limit exceeded' });
    }
    return next();
  };
}

module.exports = {
  COOKIE_NAME,
  verifyPassword,
  signSession,
  signWsToken,
  verifySessionToken,
  getSessionFromReq,
  setSessionCookie,
  clearSessionCookie,
  requireUser,
  authenticateDeviceCredentials,
  requireDevice,
  createRateLimiter
};
