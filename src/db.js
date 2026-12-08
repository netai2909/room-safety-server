const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function createLocalAdapter(dbPath) {
  const { DatabaseSync } = require('node:sqlite');
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  }
  const raw = new DatabaseSync(dbPath);
  raw.exec('PRAGMA journal_mode = WAL;');
  raw.exec('PRAGMA foreign_keys = ON;');

  const adapter = {
    async get(sql, ...args) {
      return raw.prepare(sql).get(...args);
    },
    async all(sql, ...args) {
      return raw.prepare(sql).all(...args);
    },
    async run(sql, ...args) {
      const res = raw.prepare(sql).run(...args);
      return {
        lastInsertRowid: res.lastInsertRowid !== undefined ? Number(res.lastInsertRowid) : 0,
        changes: res.changes ?? 0
      };
    },
    async exec(sql) {
      raw.exec(sql);
    },
    async transaction(fn) {
      raw.exec('BEGIN IMMEDIATE');
      try {
        const res = await fn(adapter);
        raw.exec('COMMIT');
        return res;
      } catch (err) {
        try { raw.exec('ROLLBACK'); } catch {}
        throw err;
      }
    },
    close() {
      raw.close();
    }
  };
  return adapter;
}

function normalizeLibsqlRow(row) {
  if (!row) return undefined;
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    out[k] = typeof v === 'bigint' ? Number(v) : v;
  }
  return out;
}

function createTursoAdapter(url, authToken) {
  const { createClient } = require('@libsql/client');
  const client = createClient({ url, authToken });

  function wrapRunner(runner) {
    return {
      async get(sql, ...args) {
        const res = await runner.execute({ sql, args });
        return normalizeLibsqlRow(res.rows[0]);
      },
      async all(sql, ...args) {
        const res = await runner.execute({ sql, args });
        return res.rows.map(normalizeLibsqlRow);
      },
      async run(sql, ...args) {
        const res = await runner.execute({ sql, args });
        return {
          lastInsertRowid: res.lastInsertRowid !== undefined ? Number(res.lastInsertRowid) : 0,
          changes: res.rowsAffected ?? 0
        };
      }
    };
  }

  const base = wrapRunner(client);
  return {
    ...base,
    async exec(sql) {
      await client.executeMultiple(sql);
    },
    async transaction(fn) {
      const tx = await client.transaction('write');
      try {
        const res = await fn(wrapRunner(tx));
        await tx.commit();
        return res;
      } catch (err) {
        try { await tx.rollback(); } catch {}
        throw err;
      }
    },
    close() {
      client.close();
    }
  };
}

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'admin',
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS devices (
    device_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    api_key_hash TEXT NOT NULL,
    config_version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS device_state (
    device_id TEXT PRIMARY KEY,
    presence_state TEXT NOT NULL DEFAULT 'UNKNOWN',
    absence_stage TEXT NOT NULL DEFAULT 'None',
    current_zone TEXT NOT NULL DEFAULT 'unknown',
    current_zone_name TEXT NOT NULL DEFAULT 'Unknown',
    last_distance_cm INTEGER NOT NULL DEFAULT 0,
    last_distance_m REAL NOT NULL DEFAULT 0,
    distance_valid INTEGER NOT NULL DEFAULT 0,
    confidence INTEGER NOT NULL DEFAULT 0,
    current_zone_duration_sec INTEGER NOT NULL DEFAULT 0,
    current_session_sec INTEGER NOT NULL DEFAULT 0,
    current_absence_sec INTEGER NOT NULL DEFAULT 0,
    visits_today INTEGER NOT NULL DEFAULT 0,
    exits_today INTEGER NOT NULL DEFAULT 0,
    temperature_c REAL NOT NULL DEFAULT 0,
    pressure_hpa REAL NOT NULL DEFAULT 0,
    humidity_pct REAL NOT NULL DEFAULT 0,
    humidity_available INTEGER NOT NULL DEFAULT 0,
    bmp_available INTEGER NOT NULL DEFAULT 0,
    mic_ready INTEGER NOT NULL DEFAULT 0,
    mic_calibrated INTEGER NOT NULL DEFAULT 0,
    sound_dbfs REAL NOT NULL DEFAULT -120,
    sound_baseline_dbfs REAL NOT NULL DEFAULT -65,
    sound_threshold_dbfs REAL NOT NULL DEFAULT -45,
    sound_alert INTEGER NOT NULL DEFAULT 0,
    sound_muted_until TEXT,
    temperature_alert INTEGER NOT NULL DEFAULT 0,
    sos_active INTEGER NOT NULL DEFAULT 0,
    sos_reminders INTEGER NOT NULL DEFAULT 0,
    last_sos_ack TEXT,
    recording_active INTEGER NOT NULL DEFAULT 0,
    wifi_rssi INTEGER NOT NULL DEFAULT 0,
    ram_queue_pending INTEGER NOT NULL DEFAULT 0,
    sensor_status TEXT NOT NULL DEFAULT 'INITIALIZING',
    connectivity_status TEXT NOT NULL DEFAULT 'OFFLINE',
    last_seen_at TEXT,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (device_id) REFERENCES devices(device_id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS activity_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    device_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    event_type TEXT NOT NULL,
    previous_zone TEXT NOT NULL DEFAULT 'unknown',
    current_zone TEXT NOT NULL DEFAULT 'unknown',
    distance_cm INTEGER NOT NULL DEFAULT 0,
    distance_valid INTEGER NOT NULL DEFAULT 0,
    confidence INTEGER NOT NULL DEFAULT 0,
    duration_sec INTEGER NOT NULL DEFAULT 0,
    event_timestamp TEXT NOT NULL,
    server_received_at TEXT NOT NULL,
    metadata TEXT,
    FOREIGN KEY (device_id) REFERENCES devices(device_id) ON DELETE CASCADE
  );

  CREATE UNIQUE INDEX IF NOT EXISTS idx_events_dedup
    ON activity_events(device_id, seq, event_type, event_timestamp);
  CREATE INDEX IF NOT EXISTS idx_events_device_received
    ON activity_events(device_id, server_received_at DESC);

  CREATE TABLE IF NOT EXISTS room_sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    device_id TEXT NOT NULL,
    entry_time TEXT NOT NULL,
    exit_time TEXT,
    duration_seconds INTEGER NOT NULL DEFAULT 0,
    initial_zone TEXT NOT NULL DEFAULT 'unknown',
    initial_distance_cm INTEGER NOT NULL DEFAULT 0,
    last_zone TEXT NOT NULL DEFAULT 'unknown',
    last_distance_cm INTEGER NOT NULL DEFAULT 0,
    FOREIGN KEY (device_id) REFERENCES devices(device_id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_room_sessions_device_entry
    ON room_sessions(device_id, entry_time DESC);

  CREATE TABLE IF NOT EXISTS zone_sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    device_id TEXT NOT NULL,
    zone_id TEXT NOT NULL,
    start_time TEXT NOT NULL,
    end_time TEXT,
    duration_seconds INTEGER NOT NULL DEFAULT 0,
    FOREIGN KEY (device_id) REFERENCES devices(device_id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_zone_sessions_device_start
    ON zone_sessions(device_id, start_time DESC);

  CREATE TABLE IF NOT EXISTS absence_sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    device_id TEXT NOT NULL,
    start_time TEXT NOT NULL,
    end_time TEXT,
    duration_seconds INTEGER NOT NULL DEFAULT 0,
    stage TEXT NOT NULL DEFAULT 'Temporarily absent',
    FOREIGN KEY (device_id) REFERENCES devices(device_id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_absence_sessions_device_start
    ON absence_sessions(device_id, start_time DESC);

  CREATE TABLE IF NOT EXISTS zone_config (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    device_id TEXT NOT NULL,
    zone_id TEXT NOT NULL,
    zone_name TEXT NOT NULL,
    minimum_distance_cm INTEGER NOT NULL,
    maximum_distance_cm INTEGER NOT NULL,
    icon TEXT NOT NULL DEFAULT 'zone',
    color TEXT NOT NULL DEFAULT '#3B82F6',
    enabled INTEGER NOT NULL DEFAULT 1,
    sort_order INTEGER NOT NULL DEFAULT 0,
    UNIQUE(device_id, zone_id),
    FOREIGN KEY (device_id) REFERENCES devices(device_id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS tracking_settings (
    device_id TEXT PRIMARY KEY,
    presence_confirmation_seconds INTEGER NOT NULL DEFAULT 2,
    absence_confirmation_seconds INTEGER NOT NULL DEFAULT 10,
    temp_absence_stage_seconds INTEGER NOT NULL DEFAULT 30,
    possibly_away_stage_seconds INTEGER NOT NULL DEFAULT 300,
    zone_confirmation_seconds INTEGER NOT NULL DEFAULT 3,
    zone_hysteresis_cm INTEGER NOT NULL DEFAULT 20,
    status_update_interval_seconds INTEGER NOT NULL DEFAULT 10,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (device_id) REFERENCES devices(device_id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS sos_recordings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    device_id TEXT NOT NULL,
    trigger_source TEXT NOT NULL DEFAULT 'device_sos',
    started_at TEXT NOT NULL,
    completed_at TEXT NOT NULL,
    duration_sec INTEGER NOT NULL DEFAULT 60,
    sample_rate INTEGER NOT NULL DEFAULT 16000,
    mime_type TEXT NOT NULL DEFAULT 'audio/wav',
    byte_size INTEGER NOT NULL,
    filtered INTEGER NOT NULL DEFAULT 1,
    telegram_sent INTEGER NOT NULL DEFAULT 0,
    telegram_error TEXT,
    expires_at TEXT,
    audio_data BLOB NOT NULL,
    FOREIGN KEY (device_id) REFERENCES devices(device_id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_sos_recordings_device_started
    ON sos_recordings(device_id, started_at DESC);
`;

async function initDatabase(cfg) {
  const db = cfg.tursoUrl
    ? createTursoAdapter(cfg.tursoUrl, cfg.tursoAuthToken)
    : createLocalAdapter(cfg.dbPath);

  await db.exec(SCHEMA_SQL);

  // Safe migrations for existing databases
  const migrations = [
    'ALTER TABLE device_state ADD COLUMN pressure_hpa REAL NOT NULL DEFAULT 0',
    'ALTER TABLE device_state ADD COLUMN mic_ready INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE device_state ADD COLUMN mic_calibrated INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE device_state ADD COLUMN sound_baseline_dbfs REAL NOT NULL DEFAULT -65',
    'ALTER TABLE device_state ADD COLUMN sound_threshold_dbfs REAL NOT NULL DEFAULT -45',
    'ALTER TABLE device_state ADD COLUMN sound_alert INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE device_state ADD COLUMN sound_muted_until TEXT',
    'ALTER TABLE device_state ADD COLUMN temperature_alert INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE device_state ADD COLUMN sos_reminders INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE device_state ADD COLUMN last_sos_ack TEXT',
    'ALTER TABLE device_state ADD COLUMN recording_active INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE device_state ADD COLUMN wifi_rssi INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE sos_recordings ADD COLUMN expires_at TEXT'
  ];
  for (const sql of migrations) {
    try { await db.exec(sql); } catch {}
  }

  const nowIso = new Date().toISOString();

  const existingUser = await db.get('SELECT id FROM users WHERE username = ?', cfg.adminUsername);
  if (!existingUser) {
    await db.run(
      'INSERT INTO users (username, password_hash, role, created_at) VALUES (?, ?, ?, ?)',
      cfg.adminUsername, hashPassword(cfg.adminPassword), 'admin', nowIso
    );
  }

  const devId = cfg.defaultDeviceId;
  const apiKeyHash = hashToken(cfg.deviceApiKey);
  const existingDevice = await db.get('SELECT device_id FROM devices WHERE device_id = ?', devId);
  if (!existingDevice) {
    await db.run(
      'INSERT INTO devices (device_id, name, api_key_hash, config_version, created_at) VALUES (?, ?, ?, 1, ?)',
      devId, 'Monitored Room (ESP32 + LD2420 + INMP441 + BMP280)', apiKeyHash, nowIso
    );
  } else {
    await db.run('UPDATE devices SET api_key_hash = ? WHERE device_id = ?', apiKeyHash, devId);
  }

  await db.run('INSERT OR IGNORE INTO device_state (device_id, updated_at) VALUES (?, ?)', devId, nowIso);

  const zoneRow = await db.get('SELECT COUNT(*) AS cnt FROM zone_config WHERE device_id = ?', devId);
  if ((zoneRow?.cnt || 0) === 0) {
    const defaults = [
      { id: 'bed', name: 'Bed', min: 0, max: 150, icon: 'bed', color: '#3B82F6', order: 0 },
      { id: 'sofa', name: 'Sofa', min: 151, max: 300, icon: 'sofa', color: '#10B981', order: 1 },
      { id: 'chair', name: 'Chair', min: 301, max: 450, icon: 'chair', color: '#F59E0B', order: 2 },
      { id: 'door', name: 'Door Area', min: 451, max: 600, icon: 'door', color: '#8B5CF6', order: 3 }
    ];
    for (const z of defaults) {
      await db.run(
        `INSERT INTO zone_config
         (device_id, zone_id, zone_name, minimum_distance_cm, maximum_distance_cm, icon, color, enabled, sort_order)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`,
        devId, z.id, z.name, z.min, z.max, z.icon, z.color, z.order
      );
    }
  }

  await db.run('INSERT OR IGNORE INTO tracking_settings (device_id, updated_at) VALUES (?, ?)', devId, nowIso);

  return db;
}

module.exports = { initDatabase, hashPassword, hashToken };
