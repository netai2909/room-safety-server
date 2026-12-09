const http = require('http');
const path = require('path');
const express = require('express');
const { loadConfig } = require('./config');
const { initDatabase } = require('./db');
const {
  verifyPassword,
  signSession,
  signWsToken,
  getSessionFromReq,
  setSessionCookie,
  clearSessionCookie,
  requireUser,
  requireDevice,
  createRateLimiter
} = require('./auth');
const { createWsHub } = require('./wsHub');
const { createPresenceService } = require('./presenceService');
const { createSosRecorder } = require('./sosRecorder');
const { createTelegramRelay } = require('./telegramRelay');

async function createApp(overrides = {}) {
  const cfg = loadConfig(overrides);
  const db = await initDatabase(cfg);
  const app = express();
  const server = http.createServer(app);
  const wsHub = cfg.isVercel ? null : createWsHub(server, cfg.sessionSecret, db);
  const telegramRelay = wsHub
    ? createTelegramRelay({
        fetchFn: overrides.fetchFn,
        pollIntervalMs: overrides.telegramPollMs ?? 1500
      })
    : null;
  const sosRecorder = wsHub
    ? createSosRecorder({
        db,
        wsHub,
        cfg,
        fetchFn: overrides.fetchFn,
        getTelegramConfig: telegramRelay ? (id) => telegramRelay.getDeviceConfig(id) : null
      })
    : null;
  if (wsHub && sosRecorder) {
    wsHub.onDeviceAudio((deviceId, frame) => sosRecorder.pushAudioFrame(deviceId, frame));
  }
  const service = createPresenceService(db, wsHub, sosRecorder);
  if (wsHub) {
    wsHub.onControlMessage((msg, ws) => {
      const devId = String(msg?.device_id || cfg.defaultDeviceId).trim();
      const actor = ws?.user?.username || 'Caregiver';
      if (msg?.type === 'sos_record' && sosRecorder) {
        if (msg.action === 'stop') sosRecorder.stopRecording(devId).catch(() => {});
        else {
          const dur = msg.duration_sec ? Number(msg.duration_sec) : cfg.sosRecordDurationSec;
          sosRecorder.startRecording(devId, 'web_sos', dur);
        }
      } else if (msg?.type === 'sos_ack') {
        service.acknowledgeSos(devId, actor).catch(() => {});
      } else if (msg?.type === 'sos_trigger') {
        service.triggerSos(devId, actor).catch(() => {});
      } else if (msg?.type === 'sound_mute') {
        service.setSoundMute(devId, msg.minutes ?? 60, actor).catch(() => {});
      }
    });
    wsHub.onDeviceMessage((deviceId, msg, ws) => {
      if (msg?.type === 'state' && msg.payload) {
        service.ingestDeviceState(deviceId, msg.payload).catch(() => {});
      } else if (msg?.type === 'event' && msg.payload) {
        service.ingestDeviceEvent(deviceId, msg.payload).catch(() => {});
      } else if (msg?.type === 'tg_config' && telegramRelay) {
        telegramRelay.registerDevice(deviceId, msg, ws);
      } else if (msg?.type === 'tg_send' && telegramRelay) {
        telegramRelay.handleDeviceSend(deviceId, msg, ws).catch(() => {});
      }
    });
    wsHub.onDeviceDisconnect((deviceId, ws) => {
      if (telegramRelay) telegramRelay.unregisterDevice(deviceId, ws);
    });
  }

  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    next();
  });
  app.use(express.json({ limit: '64kb' }));

  const loginLimiter = createRateLimiter({ windowMs: 60000, maxRequests: 20 });
  const deviceLimiter = createRateLimiter({ windowMs: 60000, maxRequests: 300 });
  const userAuth = requireUser(cfg.sessionSecret);
  const deviceAuth = requireDevice(db);

  // ---- Health & Runtime Config ----
  app.get('/api/health', (req, res) => {
    res.json({
      ok: true,
      service: 'room-safety-presence-server',
      db: cfg.tursoUrl ? 'turso' : 'sqlite',
      time: new Date().toISOString()
    });
  });

  app.get('/api/config/runtime', (req, res) => {
    res.json({
      wsRelayUrl: cfg.wsRelayUrl,
      wsEnabled: Boolean(!cfg.isVercel || cfg.wsRelayUrl)
    });
  });

  // ---- User Auth ----
  app.post('/api/auth/login', loginLimiter, async (req, res) => {
    try {
      const username = String(req.body?.username || '').trim();
      const password = String(req.body?.password || '');
      if (!username || !password) {
        return res.status(400).json({ error: 'Username and password required' });
      }
      const user = await db.get('SELECT id, username, password_hash, role FROM users WHERE username = ?', username);
      if (!user || !verifyPassword(password, user.password_hash)) {
        return res.status(401).json({ error: 'Invalid username or password' });
      }
      const token = signSession(user, cfg.sessionSecret);
      setSessionCookie(res, token, cfg.cookieSecure);
      return res.json({ ok: true, user: { id: user.id, username: user.username, role: user.role } });
    } catch (err) {
      return res.status(500).json({ error: err.message || 'Login failed' });
    }
  });

  app.post('/api/auth/logout', (req, res) => {
    clearSessionCookie(res);
    res.json({ ok: true });
  });

  app.get('/api/auth/me', (req, res) => {
    const session = getSessionFromReq(req, cfg.sessionSecret);
    if (!session) return res.status(401).json({ authenticated: false });
    return res.json({
      authenticated: true,
      user: { id: session.sub, username: session.username, role: session.role }
    });
  });

  app.get('/api/auth/ws-token', userAuth, (req, res) => {
    return res.json({ token: signWsToken(req.user, cfg.sessionSecret) });
  });

  // ---- Device Endpoints (ESP32 Bearer Auth) ----
  app.post('/api/devices/events', deviceLimiter, deviceAuth, async (req, res) => {
    try {
      const result = await service.ingestDeviceEvent(req.device.deviceId, req.body);
      return res.status(200).json({
        ok: true,
        seq: result.seq,
        deduplicated: result.deduplicated,
        config_version: result.config_version
      });
    } catch (err) {
      return res.status(err.status || 500).json({ error: err.message || 'Failed to ingest event' });
    }
  });

  app.post('/api/devices/state', deviceLimiter, deviceAuth, async (req, res) => {
    try {
      const result = await service.ingestDeviceState(req.device.deviceId, req.body);
      return res.status(200).json(result);
    } catch (err) {
      return res.status(err.status || 500).json({ error: err.message || 'Failed to update state' });
    }
  });

  app.get('/api/devices/config', deviceLimiter, deviceAuth, async (req, res) => {
    try {
      const config = await service.getDeviceConfig(req.device.deviceId);
      if (!config) return res.status(404).json({ error: 'Device not found' });
      return res.json(config);
    } catch (err) {
      return res.status(500).json({ error: err.message || 'Failed to load device config' });
    }
  });

  app.get('/api/devices/commands', deviceLimiter, deviceAuth, async (req, res) => {
    try {
      const st = await db.get(
        'SELECT sos_active, sound_muted_until, last_sos_ack FROM device_state WHERE device_id = ?',
        req.device.deviceId
      );
      return res.json({
        sos_active: Boolean(st?.sos_active),
        sound_muted_until: st?.sound_muted_until || null,
        last_sos_ack: st?.last_sos_ack || null,
        config_version: req.device.configVersion
      });
    } catch (err) {
      return res.status(500).json({ error: err.message || 'Failed to load device commands' });
    }
  });

  // ---- Dashboard Endpoints (Authenticated User) ----
  function resolveDeviceId(req) {
    return String(req.query.deviceId || req.body?.device_id || cfg.defaultDeviceId).trim();
  }

  app.get('/api/dashboard/overview', userAuth, async (req, res) => {
    try {
      const devId = resolveDeviceId(req);
      const overview = await service.getOverview(devId);
      if (!overview) return res.status(404).json({ error: 'Device not found' });
      return res.json({
        ...overview,
        audio: wsHub ? wsHub.getAudioStatus() : { device_connected: false, streaming: false, sample_rate: 16000, bits_per_sample: 16, channels: 1 },
        sos_recording: sosRecorder ? sosRecorder.getStatus(devId) : { recording: false, device_id: devId }
      });
    } catch (err) {
      return res.status(500).json({ error: err.message || 'Failed to load overview' });
    }
  });

  async function forwardToRelay(req) {
    if (!cfg.wsRelayUrl || typeof (overrides.fetchFn || globalThis.fetch) !== 'function') return null;
    const fetchImpl = overrides.fetchFn || globalThis.fetch;
    const token = signWsToken(req.user, cfg.sessionSecret);
    const relayOrigin = cfg.wsRelayUrl.replace(/^ws(s?):\/\//i, 'http$1://').replace(/\/+$/, '');
    const targetUrl = `${relayOrigin}${req.originalUrl}`;
    const res = await fetchImpl(targetUrl, {
      method: req.method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`
      },
      body: req.method === 'POST' ? JSON.stringify(req.body || {}) : undefined
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data) throw new Error(data?.error || `Relay HTTP ${res.status}`);
    return data;
  }

  app.post('/api/dashboard/sos-record', userAuth, async (req, res) => {
    if (!sosRecorder) {
      if (cfg.wsRelayUrl) {
        try {
          return res.json(await forwardToRelay(req));
        } catch (err) {
          return res.status(502).json({ error: err.message || 'Relay server unavailable' });
        }
      }
      return res.status(503).json({ error: 'Audio recording requires the WebSocket relay server' });
    }
    const devId = resolveDeviceId(req);
    const action = String(req.body?.action || 'start');
    if (action === 'stop') {
      const stopped = await sosRecorder.stopRecording(devId);
      return res.json(stopped);
    }
    const dur = req.body?.duration_sec ? Number(req.body.duration_sec) : cfg.sosRecordDurationSec;
    const started = sosRecorder.startRecording(devId, 'web_sos', dur);
    return res.json(started);
  });

  app.post('/api/dashboard/sos/ack', userAuth, async (req, res) => {
    try {
      if (!wsHub && cfg.wsRelayUrl) {
        try {
          return res.json(await forwardToRelay(req));
        } catch {}
      }
      const result = await service.acknowledgeSos(resolveDeviceId(req), req.user?.username || 'Caregiver');
      return res.json(result);
    } catch (err) {
      return res.status(500).json({ error: err.message || 'Failed to acknowledge SOS' });
    }
  });

  app.post('/api/dashboard/sos/trigger', userAuth, async (req, res) => {
    try {
      if (!wsHub && cfg.wsRelayUrl) {
        try {
          return res.json(await forwardToRelay(req));
        } catch {}
      }
      const result = await service.triggerSos(resolveDeviceId(req), req.user?.username || 'Caregiver');
      return res.json(result);
    } catch (err) {
      return res.status(500).json({ error: err.message || 'Failed to trigger SOS' });
    }
  });

  app.post('/api/dashboard/sound/mute', userAuth, async (req, res) => {
    try {
      if (!wsHub && cfg.wsRelayUrl) {
        try {
          return res.json(await forwardToRelay(req));
        } catch {}
      }
      const minutes = req.body?.minutes ?? 60;
      const result = await service.setSoundMute(resolveDeviceId(req), minutes, req.user?.username || 'Caregiver');
      return res.json(result);
    } catch (err) {
      return res.status(500).json({ error: err.message || 'Failed to update sound mute' });
    }
  });

  app.get('/api/dashboard/sos-recordings', userAuth, async (req, res) => {
    try {
      const devId = resolveDeviceId(req);
      await service.sweepExpiredRecordings();
      const limit = Math.max(1, Math.min(50, Number(req.query.limit || 20) | 0));
      const recordings = await db.all(`
        SELECT id, device_id, trigger_source, started_at, completed_at, duration_sec,
               sample_rate, mime_type, byte_size, filtered, telegram_sent, telegram_error, expires_at
        FROM sos_recordings
        WHERE device_id = ?
        ORDER BY started_at DESC
        LIMIT ?
      `, devId, limit);
      return res.json({ recordings });
    } catch (err) {
      return res.status(500).json({ error: err.message || 'Failed to load recordings' });
    }
  });

  app.delete('/api/dashboard/sos-recordings', userAuth, async (req, res) => {
    try {
      const result = await service.deleteAllRecordings(resolveDeviceId(req));
      return res.json(result);
    } catch (err) {
      return res.status(500).json({ error: err.message || 'Failed to delete recordings' });
    }
  });

  app.delete('/api/dashboard/sos-recordings/:id', userAuth, async (req, res) => {
    try {
      const devId = resolveDeviceId(req);
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ error: 'Invalid recording id' });
      }
      const result = await service.deleteRecording(devId, id);
      if (!result.deleted) return res.status(404).json({ error: 'Recording not found' });
      return res.json(result);
    } catch (err) {
      return res.status(500).json({ error: err.message || 'Failed to delete recording' });
    }
  });

  app.get('/api/dashboard/sos-recordings/:id/audio', userAuth, async (req, res) => {
    try {
      const devId = resolveDeviceId(req);
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ error: 'Invalid recording id' });
      }
      const row = await db.get(
        'SELECT mime_type, byte_size, audio_data FROM sos_recordings WHERE id = ? AND device_id = ?',
        id, devId
      );
      if (!row) return res.status(404).json({ error: 'Recording not found' });
      res.setHeader('Content-Type', row.mime_type || 'audio/wav');
      res.setHeader('Content-Length', String(row.byte_size));
      res.setHeader('Content-Disposition', `inline; filename="sos-recording-${id}.wav"`);
      return res.send(Buffer.from(row.audio_data));
    } catch (err) {
      return res.status(500).json({ error: err.message || 'Failed to stream recording' });
    }
  });

  app.get('/api/dashboard/events', userAuth, async (req, res) => {
    try {
      const events = await service.getEvents(resolveDeviceId(req), {
        date: req.query.date,
        eventType: req.query.type,
        limit: req.query.limit
      });
      return res.json({ events });
    } catch (err) {
      return res.status(500).json({ error: err.message || 'Failed to load events' });
    }
  });

  app.get('/api/dashboard/stats', userAuth, async (req, res) => {
    try {
      const stats = await service.getStats(
        resolveDeviceId(req),
        req.query.range === 'weekly' ? 'weekly' : 'daily',
        req.query.date || null
      );
      return res.json(stats);
    } catch (err) {
      return res.status(500).json({ error: err.message || 'Failed to load stats' });
    }
  });

  app.get('/api/dashboard/sessions', userAuth, async (req, res) => {
    try {
      const sessions = await service.getSessions(resolveDeviceId(req), {
        date: req.query.date,
        limit: req.query.limit
      });
      return res.json({ sessions });
    } catch (err) {
      return res.status(500).json({ error: err.message || 'Failed to load sessions' });
    }
  });

  app.get('/api/config/zones', userAuth, async (req, res) => {
    try {
      const config = await service.getDeviceConfig(resolveDeviceId(req));
      if (!config) return res.status(404).json({ error: 'Device not found' });
      return res.json({ zones: config.zones, config_version: config.config_version });
    } catch (err) {
      return res.status(500).json({ error: err.message || 'Failed to load zones' });
    }
  });

  app.put('/api/config/zones', userAuth, async (req, res) => {
    try {
      const updated = await service.updateZones(resolveDeviceId(req), req.body?.zones);
      return res.json({ ok: true, ...updated });
    } catch (err) {
      return res.status(err.status || 500).json({ error: err.message || 'Failed to update zones' });
    }
  });

  app.get('/api/config/tracking', userAuth, async (req, res) => {
    try {
      const config = await service.getDeviceConfig(resolveDeviceId(req));
      if (!config) return res.status(404).json({ error: 'Device not found' });
      return res.json({ tracking: config.tracking, config_version: config.config_version });
    } catch (err) {
      return res.status(500).json({ error: err.message || 'Failed to load tracking settings' });
    }
  });

  app.put('/api/config/tracking', userAuth, async (req, res) => {
    try {
      const updated = await service.updateTrackingSettings(resolveDeviceId(req), req.body || {});
      return res.json({ ok: true, ...updated });
    } catch (err) {
      return res.status(err.status || 500).json({ error: err.message || 'Failed to update tracking settings' });
    }
  });

  // ---- Static Frontend ----
  app.use(express.static(cfg.publicDir));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api/') || req.path === '/ws') return next();
    res.sendFile(path.join(cfg.publicDir, 'index.html'));
  });

  const watchdogTimer = cfg.isVercel
    ? null
    : setInterval(() => {
        service.sweepOfflineDevices().catch(() => {});
        service.sweepExpiredRecordings().catch(() => {});
      }, 15000);
  if (watchdogTimer) watchdogTimer.unref();

  function shutdown() {
    if (watchdogTimer) clearInterval(watchdogTimer);
    if (telegramRelay) telegramRelay.close();
    if (sosRecorder) sosRecorder.close();
    if (wsHub) wsHub.close();
    db.close();
    server.close();
  }

  return { app, server, db, cfg, service, wsHub, sosRecorder, telegramRelay, shutdown };
}

if (require.main === module) {
  createApp()
    .then((instance) => {
      instance.server.listen(instance.cfg.port, instance.cfg.host, () => {
        console.log(`Room Safety & Presence Server listening on http://${instance.cfg.host}:${instance.cfg.port}`);
        console.log(`Default device ID: ${instance.cfg.defaultDeviceId} (DB: ${instance.cfg.tursoUrl ? 'Turso' : 'SQLite'})`);
      });
    })
    .catch((err) => {
      console.error('Failed to start server:', err);
      process.exit(1);
    });
}

module.exports = { createApp };
