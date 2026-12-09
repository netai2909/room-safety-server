const VALID_EVENT_TYPES = new Set([
  'person_entered',
  'presence_detected',
  'presence_lost',
  'temporary_absence_started',
  'person_left',
  'person_returned',
  'zone_changed',
  'zone_entered',
  'zone_exited',
  'absence_duration_updated',
  'sensor_online',
  'sensor_offline',
  'sensor_error',
  'device_online',
  'device_offline',
  'sos_triggered',
  'sos_acknowledged',
  'sos_cleared',
  'loud_sound_detected',
  'temperature_warning',
  'temperature_critical',
  'temperature_rapid_rise',
  'temperature_normal',
  'sensor_fault',
  'sensor_recovered',
  'sound_muted',
  'sound_unmuted'
]);

const VALID_PRESENCE_STATES = new Set([
  'UNKNOWN',
  'PRESENT',
  'TEMPORARILY_ABSENT',
  'ABSENT',
  'SENSOR_ERROR'
]);

function normalizeEventTimestamp(rawTs, nowIso) {
  if (typeof rawTs === 'string' && !rawTs.startsWith('uptime:')) {
    const ms = Date.parse(rawTs);
    if (!Number.isNaN(ms)) {
      const nowMs = Date.now();
      // Guard against wildly skewed future clocks (> 5 min ahead)
      if (ms <= nowMs + 5 * 60 * 1000 && ms >= Date.parse('2023-01-01T00:00:00Z')) {
        return new Date(ms).toISOString();
      }
    }
  }
  return nowIso;
}

function diffSeconds(startIso, endIso) {
  const s = Date.parse(startIso);
  const e = Date.parse(endIso);
  if (Number.isNaN(s) || Number.isNaN(e) || e <= s) return 0;
  return Math.round((e - s) / 1000);
}

function validateZoneList(zones) {
  if (!Array.isArray(zones) || zones.length === 0 || zones.length > 8) {
    return 'Zones must be a non-empty array of 1 to 8 items.';
  }
  const seenIds = new Set();
  const normalized = [];

  for (let i = 0; i < zones.length; i++) {
    const z = zones[i] || {};
    const zoneId = String(z.zone_id || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
    const zoneName = String(z.zone_name || '').trim();
    const minCm = Number(z.minimum_distance_cm);
    const maxCm = Number(z.maximum_distance_cm);
    const icon = String(z.icon || 'zone').trim().slice(0, 20) || 'zone';
    const color = /^#[0-9a-fA-F]{6}$/.test(String(z.color || '')) ? String(z.color) : '#3B82F6';
    const enabled = z.enabled === undefined ? true : Boolean(z.enabled);

    if (!zoneId || !zoneName) {
      return `Zone #${i + 1} requires a valid zone_id and zone_name.`;
    }
    if (seenIds.has(zoneId)) {
      return `Duplicate zone_id '${zoneId}'.`;
    }
    seenIds.add(zoneId);

    if (!Number.isInteger(minCm) || !Number.isInteger(maxCm) || minCm < 0 || maxCm > 1200 || minCm >= maxCm) {
      return `Zone '${zoneName}' must satisfy 0 <= minimum_distance_cm < maximum_distance_cm <= 1200.`;
    }

    normalized.push({
      zone_id: zoneId,
      zone_name: zoneName.slice(0, 32),
      minimum_distance_cm: minCm,
      maximum_distance_cm: maxCm,
      icon,
      color,
      enabled: enabled ? 1 : 0,
      sort_order: i
    });
  }

  const active = normalized.filter((z) => z.enabled === 1);
  for (let i = 0; i < active.length; i++) {
    for (let j = i + 1; j < active.length; j++) {
      if (active[i].minimum_distance_cm <= active[j].maximum_distance_cm &&
          active[j].minimum_distance_cm <= active[i].maximum_distance_cm) {
        return `Enabled zones '${active[i].zone_name}' and '${active[j].zone_name}' overlap.`;
      }
    }
  }

  return { ok: true, zones: normalized };
}

function createPresenceService(db, wsHub, sosRecorder = null) {
  const sosCommandLocks = new Map(); // deviceId -> { targetSos: 0|1, untilMs: number }
  async function closeOpenZoneSessions(tx, deviceId, endTimeIso) {
    const open = await tx.all(
      'SELECT id, start_time FROM zone_sessions WHERE device_id = ? AND end_time IS NULL',
      deviceId
    );
    for (const row of open) {
      await tx.run(
        'UPDATE zone_sessions SET end_time = ?, duration_seconds = ? WHERE id = ?',
        endTimeIso, diffSeconds(row.start_time, endTimeIso), row.id
      );
    }
  }

  async function closeOpenRoomSessions(tx, deviceId, endTimeIso, lastZone, lastDistCm) {
    const open = await tx.all(
      'SELECT id, entry_time FROM room_sessions WHERE device_id = ? AND exit_time IS NULL',
      deviceId
    );
    for (const row of open) {
      await tx.run(
        'UPDATE room_sessions SET exit_time = ?, duration_seconds = ?, last_zone = ?, last_distance_cm = ? WHERE id = ?',
        endTimeIso, diffSeconds(row.entry_time, endTimeIso), lastZone, lastDistCm, row.id
      );
    }
  }

  async function closeOpenAbsenceSessions(tx, deviceId, endTimeIso, dropIfTemporaryOnly = false) {
    const open = await tx.all(
      'SELECT id, start_time, stage FROM absence_sessions WHERE device_id = ? AND end_time IS NULL',
      deviceId
    );
    for (const row of open) {
      if (dropIfTemporaryOnly && row.stage === 'Temporarily absent') {
        await tx.run('DELETE FROM absence_sessions WHERE id = ?', row.id);
      } else {
        await tx.run(
          'UPDATE absence_sessions SET end_time = ?, duration_seconds = ? WHERE id = ?',
          endTimeIso, diffSeconds(row.start_time, endTimeIso), row.id
        );
      }
    }
  }

  async function resolveZoneName(runner, deviceId, zoneId) {
    if (!zoneId || zoneId === 'unknown' || zoneId === 'none') return 'Unknown';
    const row = await runner.get(
      'SELECT zone_name FROM zone_config WHERE device_id = ? AND zone_id = ?',
      deviceId, zoneId
    );
    return row ? row.zone_name : zoneId;
  }

  async function ingestDeviceEvent(deviceId, payload) {
    const eventType = String(payload?.event_type || '').trim();
    if (!VALID_EVENT_TYPES.has(eventType)) {
      const err = new Error(`Invalid event_type '${eventType}'`);
      err.status = 400;
      throw err;
    }

    const seq = Number(payload?.seq ?? 0);
    if (!Number.isInteger(seq) || seq < 0) {
      const err = new Error('Invalid seq');
      err.status = 400;
      throw err;
    }

    const presenceState = VALID_PRESENCE_STATES.has(payload?.presence_state)
      ? payload.presence_state
      : 'UNKNOWN';
    const sensorStatus = String(payload?.sensor_status || 'ONLINE').slice(0, 24);
    const prevZone = String(payload?.previous_zone || 'unknown').slice(0, 24);
    const curZone = String(payload?.current_zone || 'unknown').slice(0, 24);
    const distCm = Math.max(0, Math.min(1200, Number(payload?.distance_cm || 0) | 0));
    const distValid = payload?.distance_valid ? 1 : 0;
    const confidence = Math.max(0, Math.min(100, Number(payload?.confidence || 0) | 0));
    const durationSec = Math.max(0, Number(payload?.duration_sec || 0) | 0);
    const nowIso = new Date().toISOString();
    const rawTs = String(payload?.timestamp || nowIso);
    const effectiveTs = normalizeEventTimestamp(rawTs, nowIso);
    const metadata = JSON.stringify({
      uptime_ms: payload?.uptime_ms ?? null,
      note: payload?.note ? String(payload.note).slice(0, 120) : null,
      raw_timestamp: rawTs
    });

    const result = await db.transaction(async (tx) => {
      const ins = await tx.run(`
        INSERT OR IGNORE INTO activity_events (
          device_id, seq, event_type, previous_zone, current_zone,
          distance_cm, distance_valid, confidence, duration_sec,
          event_timestamp, server_received_at, metadata
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
        deviceId, seq, eventType, prevZone, curZone,
        distCm, distValid, confidence, durationSec,
        effectiveTs, nowIso, metadata
      );

      const dev = await tx.get('SELECT config_version FROM devices WHERE device_id = ?', deviceId);
      const configVersion = dev ? dev.config_version : 1;

      if (ins.changes === 0) {
        return { ok: true, deduplicated: true, seq, config_version: configVersion };
      }

      const insertedId = Number(ins.lastInsertRowid);

      if (eventType === 'person_entered' || eventType === 'person_returned') {
        await closeOpenAbsenceSessions(tx, deviceId, effectiveTs, false);
        const openSess = await tx.get(
          'SELECT id FROM room_sessions WHERE device_id = ? AND exit_time IS NULL',
          deviceId
        );
        if (!openSess) {
          await tx.run(`
            INSERT INTO room_sessions
            (device_id, entry_time, initial_zone, initial_distance_cm, last_zone, last_distance_cm)
            VALUES (?, ?, ?, ?, ?, ?)
          `, deviceId, effectiveTs, curZone, distCm, curZone, distCm);
        }
      } else if (eventType === 'temporary_absence_started') {
        const openAbs = await tx.get(
          'SELECT id FROM absence_sessions WHERE device_id = ? AND end_time IS NULL',
          deviceId
        );
        if (!openAbs) {
          await tx.run(
            'INSERT INTO absence_sessions (device_id, start_time, stage) VALUES (?, ?, ?)',
            deviceId, effectiveTs, 'Temporarily absent'
          );
        }
      } else if (eventType === 'presence_detected') {
        await closeOpenAbsenceSessions(tx, deviceId, effectiveTs, true);
      } else if (eventType === 'person_left') {
        await closeOpenZoneSessions(tx, deviceId, effectiveTs);
        await closeOpenRoomSessions(tx, deviceId, effectiveTs, prevZone, distCm);
        const openAbs = await tx.get(
          'SELECT id FROM absence_sessions WHERE device_id = ? AND end_time IS NULL',
          deviceId
        );
        if (openAbs) {
          await tx.run('UPDATE absence_sessions SET stage = ? WHERE id = ?', 'Absent', openAbs.id);
        } else {
          await tx.run(
            'INSERT INTO absence_sessions (device_id, start_time, stage) VALUES (?, ?, ?)',
            deviceId, effectiveTs, 'Absent'
          );
        }
      } else if (eventType === 'zone_entered' || eventType === 'zone_changed' || eventType === 'zone_exited') {
        await closeOpenZoneSessions(tx, deviceId, effectiveTs);
        if (curZone && curZone !== 'unknown' && curZone !== 'none') {
          await tx.run(
            'INSERT INTO zone_sessions (device_id, zone_id, start_time) VALUES (?, ?, ?)',
            deviceId, curZone, effectiveTs
          );
        }
      } else if (eventType === 'sensor_offline' || eventType === 'sensor_error') {
        await closeOpenZoneSessions(tx, deviceId, effectiveTs);
      }

      let sosOverrideSql = '';
      const sosArgs = [];
      if (eventType === 'sos_acknowledged' || eventType === 'sos_cleared') {
        sosCommandLocks.delete(deviceId);
        sosOverrideSql = ', sos_active = 0, sos_reminders = 0';
        if (eventType === 'sos_acknowledged' && note) {
          sosOverrideSql += ', last_sos_ack = ?';
          sosArgs.push(String(note).slice(0, 80));
        }
      } else if (eventType === 'sos_triggered') {
        sosCommandLocks.delete(deviceId);
        sosOverrideSql = ', sos_active = 1';
      }

      const zoneName = await resolveZoneName(tx, deviceId, curZone);
      await tx.run(`
        UPDATE device_state SET
          presence_state = ?,
          current_zone = ?,
          current_zone_name = ?,
          last_distance_cm = ?,
          last_distance_m = ?,
          distance_valid = ?,
          confidence = ?,
          sensor_status = ?,
          connectivity_status = 'ONLINE',
          last_seen_at = ?,
          updated_at = ?${sosOverrideSql}
        WHERE device_id = ?
      `,
        presenceState,
        curZone,
        zoneName,
        distCm,
        Number((distCm / 100).toFixed(2)),
        distValid,
        confidence,
        sensorStatus,
        nowIso,
        nowIso,
        ...sosArgs,
        deviceId
      );

      const savedEvent = await tx.get('SELECT * FROM activity_events WHERE id = ?', insertedId);
      const state = await tx.get('SELECT * FROM device_state WHERE device_id = ?', deviceId);

      return {
        ok: true,
        deduplicated: false,
        seq,
        config_version: configVersion,
        event: savedEvent,
        state
      };
    });

    if (!result.deduplicated && wsHub) {
      wsHub.broadcast('activity_event', { deviceId, event: result.event, state: result.state });
    }

    return result;
  }

  async function ingestDeviceState(deviceId, payload) {
    const presenceState = VALID_PRESENCE_STATES.has(payload?.presence_state)
      ? payload.presence_state
      : 'UNKNOWN';
    const absenceStage = String(payload?.absence_stage || 'None').slice(0, 32);
    const sensorStatus = String(payload?.sensor_status || 'ONLINE').slice(0, 24);
    const curZone = String(payload?.current_zone || 'unknown').slice(0, 24);
    const curZoneName = String(payload?.current_zone_name || (await resolveZoneName(db, deviceId, curZone))).slice(0, 32);
    const distCm = Math.max(0, Math.min(1200, Number(payload?.distance_cm || 0) | 0));
    const distM = Number(payload?.distance_m ?? (distCm / 100));
    const distValid = payload?.distance_valid ? 1 : 0;
    const confidence = Math.max(0, Math.min(100, Number(payload?.confidence || 0) | 0));
    const curZoneDur = Math.max(0, Number(payload?.current_zone_duration_sec || 0) | 0);
    const curSessSec = Math.max(0, Number(payload?.current_session_sec || 0) | 0);
    const curAbsSec = Math.max(0, Number(payload?.current_absence_sec || 0) | 0);
    const visitsToday = Math.max(0, Number(payload?.visits_today || 0) | 0);
    const exitsToday = Math.max(0, Number(payload?.exits_today || 0) | 0);
    const tempC = Number(payload?.temperature_c ?? 0);
    const pressureHpa = Number(payload?.pressure_hpa ?? 0);
    const humPct = Number(payload?.humidity_pct ?? 0);
    const humAvail = payload?.humidity_available ? 1 : 0;
    const bmpAvail = payload?.bmp_available ? 1 : 0;
    const micReady = payload?.mic_ready ? 1 : 0;
    const micCalibrated = payload?.mic_calibrated ? 1 : 0;
    const soundDbfs = Number(payload?.sound_dbfs ?? -120);
    const soundBaseline = Number(payload?.sound_baseline_dbfs ?? -65);
    const soundThreshold = Number(payload?.sound_threshold_dbfs ?? Math.max(soundBaseline + 20, -50));
    const soundAlert = payload?.sound_alert ? 1 : 0;
    const soundMutedUntil = payload?.sound_muted_until ? String(payload.sound_muted_until).slice(0, 40) : null;
    const tempAlert = Math.max(0, Math.min(2, Number(payload?.temperature_alert || 0) | 0));
    let sosActive = payload?.sos_active ? 1 : 0;
    let sosReminders = Math.max(0, Number(payload?.sos_reminders || 0) | 0);
    const lock = sosCommandLocks.get(deviceId);
    if (lock) {
      if (Date.now() > lock.untilMs || sosActive === lock.targetSos) {
        sosCommandLocks.delete(deviceId);
      } else {
        sosActive = lock.targetSos;
        if (sosActive === 0) sosReminders = 0;
      }
    }
    const lastSosAck = payload?.last_sos_ack ? String(payload.last_sos_ack).slice(0, 80) : null;
    const recordingActive = payload?.recording_active ? 1 : 0;
    const wifiRssi = Number(payload?.wifi_rssi ?? 0) | 0;
    const ramPending = Math.max(0, Number(payload?.ram_queue_pending || 0) | 0);
    const nowIso = new Date().toISOString();

    const prevState = await db.get('SELECT sos_active, sound_alert, sound_muted_until FROM device_state WHERE device_id = ?', deviceId);
    const sosTriggeredNow = sosActive === 1 && (!prevState || !prevState.sos_active);
    const soundTriggeredNow = soundAlert === 1 && (!prevState || !prevState.sound_alert);
    const isMuted = prevState?.sound_muted_until && Date.parse(prevState.sound_muted_until) > Date.now();

    await db.run(`
      UPDATE device_state SET
        presence_state = ?,
        absence_stage = ?,
        current_zone = ?,
        current_zone_name = ?,
        last_distance_cm = ?,
        last_distance_m = ?,
        distance_valid = ?,
        confidence = ?,
        current_zone_duration_sec = ?,
        current_session_sec = ?,
        current_absence_sec = ?,
        visits_today = ?,
        exits_today = ?,
        temperature_c = ?,
        pressure_hpa = ?,
        humidity_pct = ?,
        humidity_available = ?,
        bmp_available = ?,
        mic_ready = ?,
        mic_calibrated = ?,
        sound_dbfs = ?,
        sound_baseline_dbfs = ?,
        sound_threshold_dbfs = ?,
        sound_alert = ?,
        sound_muted_until = COALESCE(?, sound_muted_until),
        temperature_alert = ?,
        sos_active = ?,
        sos_reminders = ?,
        last_sos_ack = COALESCE(?, last_sos_ack),
        recording_active = ?,
        wifi_rssi = ?,
        ram_queue_pending = ?,
        sensor_status = ?,
        connectivity_status = 'ONLINE',
        last_seen_at = ?,
        updated_at = ?
      WHERE device_id = ?
    `,
      presenceState, absenceStage, curZone, curZoneName,
      distCm, Number.isFinite(distM) ? distM : 0, distValid, confidence,
      curZoneDur, curSessSec, curAbsSec, visitsToday, exitsToday,
      Number.isFinite(tempC) ? tempC : 0,
      Number.isFinite(pressureHpa) ? pressureHpa : 0,
      Number.isFinite(humPct) ? humPct : 0,
      humAvail, bmpAvail, micReady, micCalibrated,
      Number.isFinite(soundDbfs) ? soundDbfs : -120,
      Number.isFinite(soundBaseline) ? soundBaseline : -65,
      Number.isFinite(soundThreshold) ? soundThreshold : -45,
      soundAlert, soundMutedUntil, tempAlert,
      sosActive, sosReminders, lastSosAck, recordingActive, wifiRssi,
      ramPending, sensorStatus, nowIso, nowIso, deviceId
    );

    const dev = await db.get('SELECT config_version FROM devices WHERE device_id = ?', deviceId);
    const state = await db.get('SELECT * FROM device_state WHERE device_id = ?', deviceId);

    if (wsHub) {
      wsHub.broadcast('state_update', { deviceId, state });
    }
    if (sosTriggeredNow && sosRecorder) {
      sosRecorder.startRecording(deviceId, 'device_sos');
    } else if (soundTriggeredNow && !isMuted && sosRecorder) {
      sosRecorder.startRecording(deviceId, 'loud_sound', 15);
    }

    return {
      ok: true,
      config_version: dev ? dev.config_version : 1,
      server_time: nowIso
    };
  }

  async function getDeviceConfig(deviceId, runner = db) {
    const dev = await runner.get('SELECT device_id, name, config_version FROM devices WHERE device_id = ?', deviceId);
    if (!dev) return null;
    const rawZones = await runner.all(
      'SELECT zone_id, zone_name, minimum_distance_cm, maximum_distance_cm, icon, color, enabled, sort_order FROM zone_config WHERE device_id = ? ORDER BY sort_order ASC',
      deviceId
    );
    const zones = rawZones.map((z) => ({ ...z, enabled: Boolean(z.enabled) }));
    const tracking = await runner.get('SELECT * FROM tracking_settings WHERE device_id = ?', deviceId);
    return {
      device_id: dev.device_id,
      name: dev.name,
      config_version: dev.config_version,
      zones,
      tracking
    };
  }

  async function updateZones(deviceId, zonesInput) {
    const check = validateZoneList(zonesInput);
    if (typeof check === 'string') {
      const err = new Error(check);
      err.status = 400;
      throw err;
    }

    const updated = await db.transaction(async (tx) => {
      await tx.run('DELETE FROM zone_config WHERE device_id = ?', deviceId);
      for (const z of check.zones) {
        await tx.run(`
          INSERT INTO zone_config
          (device_id, zone_id, zone_name, minimum_distance_cm, maximum_distance_cm, icon, color, enabled, sort_order)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
          deviceId, z.zone_id, z.zone_name,
          z.minimum_distance_cm, z.maximum_distance_cm,
          z.icon, z.color, z.enabled, z.sort_order
        );
      }
      await tx.run('UPDATE devices SET config_version = config_version + 1 WHERE device_id = ?', deviceId);
      return getDeviceConfig(deviceId, tx);
    });

    if (wsHub) {
      wsHub.broadcast('config_updated', { deviceId, config: updated });
    }
    return updated;
  }

  async function updateTrackingSettings(deviceId, input) {
    const fields = {
      presence_confirmation_seconds: [1, 60],
      absence_confirmation_seconds: [3, 1800],
      temp_absence_stage_seconds: [5, 600],
      possibly_away_stage_seconds: [30, 3600],
      zone_confirmation_seconds: [1, 60],
      zone_hysteresis_cm: [0, 100],
      status_update_interval_seconds: [2, 300]
    };

    const current = await db.get('SELECT * FROM tracking_settings WHERE device_id = ?', deviceId);
    if (!current) {
      const err = new Error('Device not found');
      err.status = 404;
      throw err;
    }

    const next = { ...current };
    for (const [k, [minV, maxV]] of Object.entries(fields)) {
      if (input[k] !== undefined) {
        const val = Number(input[k]);
        if (!Number.isInteger(val) || val < minV || val > maxV) {
          const err = new Error(`${k} must be an integer between ${minV} and ${maxV}`);
          err.status = 400;
          throw err;
        }
        next[k] = val;
      }
    }

    const nowIso = new Date().toISOString();
    const updated = await db.transaction(async (tx) => {
      await tx.run(`
        UPDATE tracking_settings SET
          presence_confirmation_seconds = ?,
          absence_confirmation_seconds = ?,
          temp_absence_stage_seconds = ?,
          possibly_away_stage_seconds = ?,
          zone_confirmation_seconds = ?,
          zone_hysteresis_cm = ?,
          status_update_interval_seconds = ?,
          updated_at = ?
        WHERE device_id = ?
      `,
        next.presence_confirmation_seconds,
        next.absence_confirmation_seconds,
        next.temp_absence_stage_seconds,
        next.possibly_away_stage_seconds,
        next.zone_confirmation_seconds,
        next.zone_hysteresis_cm,
        next.status_update_interval_seconds,
        nowIso,
        deviceId
      );
      await tx.run('UPDATE devices SET config_version = config_version + 1 WHERE device_id = ?', deviceId);
      return getDeviceConfig(deviceId, tx);
    });

    if (wsHub) {
      wsHub.broadcast('config_updated', { deviceId, config: updated });
    }
    return updated;
  }

  function getDateWindow(range, dateStr) {
    const base = dateStr && /^\d{4}-\d{2}-\d{2}$/.test(dateStr)
      ? new Date(`${dateStr}T00:00:00`)
      : new Date();
    const end = new Date(base);
    end.setHours(23, 59, 59, 999);
    const start = new Date(base);
    if (range === 'weekly') {
      start.setDate(start.getDate() - 6);
    }
    start.setHours(0, 0, 0, 0);
    return {
      startIso: start.toISOString(),
      endIso: end.toISOString(),
      startMs: start.getTime(),
      endMs: end.getTime(),
      date: `${base.getFullYear()}-${String(base.getMonth() + 1).padStart(2, '0')}-${String(base.getDate()).padStart(2, '0')}`
    };
  }

  async function getOverview(deviceId) {
    const cfg = await getDeviceConfig(deviceId);
    if (!cfg) return null;
    const [state, recentEvents, todayStats] = await Promise.all([
      db.get('SELECT * FROM device_state WHERE device_id = ?', deviceId),
      db.all('SELECT * FROM activity_events WHERE device_id = ? ORDER BY server_received_at DESC, id DESC LIMIT 25', deviceId),
      getStats(deviceId, 'daily')
    ]);
    return {
      device: { device_id: cfg.device_id, name: cfg.name, config_version: cfg.config_version },
      state,
      zones: cfg.zones,
      tracking: cfg.tracking,
      recentEvents,
      todayStats
    };
  }

  async function getEvents(deviceId, { date, eventType, limit = 100 } = {}) {
    const lim = Math.max(1, Math.min(500, Number(limit) || 100));
    const clauses = ['device_id = ?'];
    const params = [deviceId];

    if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
      const win = getDateWindow('daily', date);
      clauses.push('server_received_at >= ? AND server_received_at <= ?');
      params.push(win.startIso, win.endIso);
    }
    if (eventType && eventType !== 'all') {
      clauses.push('event_type = ?');
      params.push(eventType);
    }
    params.push(lim);
    return db.all(
      `SELECT * FROM activity_events WHERE ${clauses.join(' AND ')} ORDER BY server_received_at DESC, id DESC LIMIT ?`,
      ...params
    );
  }

  async function getSessions(deviceId, { date, limit = 50 } = {}) {
    const lim = Math.max(1, Math.min(200, Number(limit) || 50));
    const clauses = ['device_id = ?'];
    const params = [deviceId];
    if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
      const win = getDateWindow('daily', date);
      clauses.push('entry_time >= ? AND entry_time <= ?');
      params.push(win.startIso, win.endIso);
    }
    params.push(lim);
    return db.all(
      `SELECT * FROM room_sessions WHERE ${clauses.join(' AND ')} ORDER BY entry_time DESC LIMIT ?`,
      ...params
    );
  }

  async function getStats(deviceId, range = 'daily', dateStr = null) {
    const win = getDateWindow(range === 'weekly' ? 'weekly' : 'daily', dateStr);
    const nowIso = new Date().toISOString();

    const [roomRows, absenceRows, zoneConfigs, zoneRows, eventsInWindow] = await Promise.all([
      db.all(`
        SELECT * FROM room_sessions
        WHERE device_id = ? AND entry_time <= ? AND (exit_time IS NULL OR exit_time >= ?)
      `, deviceId, win.endIso, win.startIso),
      db.all(`
        SELECT * FROM absence_sessions
        WHERE device_id = ? AND start_time <= ? AND (end_time IS NULL OR end_time >= ?)
      `, deviceId, win.endIso, win.startIso),
      db.all('SELECT * FROM zone_config WHERE device_id = ? ORDER BY sort_order ASC', deviceId),
      db.all(`
        SELECT * FROM zone_sessions
        WHERE device_id = ? AND start_time <= ? AND (end_time IS NULL OR end_time >= ?)
      `, deviceId, win.endIso, win.startIso),
      db.all(`
        SELECT event_type, server_received_at FROM activity_events
        WHERE device_id = ? AND server_received_at >= ? AND server_received_at <= ?
        ORDER BY server_received_at ASC
      `, deviceId, win.startIso, win.endIso)
    ]);

    let totalRoomTimeSec = 0;
    let completedRoomSessions = 0;
    let exitCount = 0;
    for (const r of roomRows) {
      const sMs = Math.max(win.startMs, Date.parse(r.entry_time));
      const eMs = Math.min(win.endMs, Date.now(), r.exit_time ? Date.parse(r.exit_time) : Date.now());
      if (eMs > sMs) totalRoomTimeSec += Math.round((eMs - sMs) / 1000);
      if (r.exit_time) {
        completedRoomSessions++;
        exitCount++;
      }
    }

    let totalAbsenceSec = 0;
    let longestAbsenceSec = 0;
    for (const a of absenceRows) {
      const sMs = Math.max(win.startMs, Date.parse(a.start_time));
      const eMs = Math.min(win.endMs, Date.now(), a.end_time ? Date.parse(a.end_time) : Date.now());
      const dur = eMs > sMs ? Math.round((eMs - sMs) / 1000) : 0;
      totalAbsenceSec += dur;
      if (dur > longestAbsenceSec) longestAbsenceSec = dur;
    }

    const zoneMap = new Map();
    for (const z of zoneConfigs) {
      zoneMap.set(z.zone_id, {
        zone_id: z.zone_id,
        zone_name: z.zone_name,
        color: z.color,
        icon: z.icon,
        enabled: Boolean(z.enabled),
        minimum_distance_cm: z.minimum_distance_cm,
        maximum_distance_cm: z.maximum_distance_cm,
        total_duration_sec: 0,
        visit_count: 0,
        avg_duration_sec: 0,
        longest_visit_sec: 0,
        last_visit_at: null
      });
    }

    for (const zr of zoneRows) {
      const entry = zoneMap.get(zr.zone_id);
      if (!entry) continue;
      const sMs = Math.max(win.startMs, Date.parse(zr.start_time));
      const eMs = Math.min(win.endMs, Date.now(), zr.end_time ? Date.parse(zr.end_time) : Date.now());
      const dur = eMs > sMs ? Math.round((eMs - sMs) / 1000) : 0;
      entry.total_duration_sec += dur;
      entry.visit_count++;
      if (dur > entry.longest_visit_sec) entry.longest_visit_sec = dur;
      if (!entry.last_visit_at || zr.start_time > entry.last_visit_at) {
        entry.last_visit_at = zr.start_time;
      }
    }

    const zones = Array.from(zoneMap.values()).map((z) => ({
      ...z,
      avg_duration_sec: z.visit_count > 0 ? Math.round(z.total_duration_sec / z.visit_count) : 0
    }));

    const buckets = [];
    if (range === 'weekly') {
      for (let d = 0; d < 7; d++) {
        const dt = new Date(win.startMs + d * 86400000);
        const label = `${dt.getMonth() + 1}/${dt.getDate()}`;
        const bStart = dt.getTime();
        const bEnd = bStart + 86400000;
        let roomSec = 0;
        for (const r of roomRows) {
          const sMs = Math.max(bStart, Date.parse(r.entry_time));
          const eMs = Math.min(bEnd, Date.now(), r.exit_time ? Date.parse(r.exit_time) : Date.now());
          if (eMs > sMs) roomSec += Math.round((eMs - sMs) / 1000);
        }
        const evCount = eventsInWindow.filter((ev) => {
          const t = Date.parse(ev.server_received_at);
          return t >= bStart && t < bEnd;
        }).length;
        buckets.push({ label, room_minutes: Math.round(roomSec / 60), events: evCount });
      }
    } else {
      for (let h = 0; h < 24; h++) {
        const bStart = win.startMs + h * 3600000;
        const bEnd = bStart + 3600000;
        let roomSec = 0;
        for (const r of roomRows) {
          const sMs = Math.max(bStart, Date.parse(r.entry_time));
          const eMs = Math.min(bEnd, Date.now(), r.exit_time ? Date.parse(r.exit_time) : Date.now());
          if (eMs > sMs) roomSec += Math.round((eMs - sMs) / 1000);
        }
        const evCount = eventsInWindow.filter((ev) => {
          const t = Date.parse(ev.server_received_at);
          return t >= bStart && t < bEnd;
        }).length;
        buckets.push({
          label: `${String(h).padStart(2, '0')}:00`,
          room_minutes: Math.round(roomSec / 60),
          events: evCount
        });
      }
    }

    return {
      range: range === 'weekly' ? 'weekly' : 'daily',
      date: win.date,
      generated_at: nowIso,
      total_room_time_sec: totalRoomTimeSec,
      visit_count: roomRows.length,
      exit_count: exitCount,
      avg_session_sec: roomRows.length > 0 ? Math.round(totalRoomTimeSec / roomRows.length) : 0,
      completed_sessions: completedRoomSessions,
      total_absence_sec: totalAbsenceSec,
      longest_absence_sec: longestAbsenceSec,
      absence_count: absenceRows.length,
      zones,
      timeline_buckets: buckets
    };
  }

  async function sweepOfflineDevices() {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const rows = await db.all(`
      SELECT ds.device_id, ds.last_seen_at, ds.connectivity_status, ts.status_update_interval_seconds
      FROM device_state ds
      LEFT JOIN tracking_settings ts ON ts.device_id = ds.device_id
      WHERE ds.connectivity_status = 'ONLINE'
    `);

    for (const r of rows) {
      const intervalSec = Number(r.status_update_interval_seconds || 10);
      const staleMs = Math.max(30000, intervalSec * 3 * 1000);
      const lastMs = r.last_seen_at ? Date.parse(r.last_seen_at) : 0;
      if (!lastMs || nowMs - lastMs > staleMs) {
        await db.run(
          "UPDATE device_state SET connectivity_status = 'OFFLINE', updated_at = ? WHERE device_id = ?",
          nowIso, r.device_id
        );
        const state = await db.get('SELECT * FROM device_state WHERE device_id = ?', r.device_id);
        if (wsHub) {
          wsHub.broadcast('device_offline', { deviceId: r.device_id, state });
        }
      }
    }
  }

  async function recordCaregiverEvent(deviceId, eventType, note) {
    const nowIso = new Date().toISOString();
    const seq = Math.floor(Date.now() / 1000);
    const st = await db.get('SELECT * FROM device_state WHERE device_id = ?', deviceId);
    const metadata = JSON.stringify({ note: String(note || '').slice(0, 120), source: 'caregiver_dashboard' });
    await db.run(`
      INSERT OR IGNORE INTO activity_events (
        device_id, seq, event_type, previous_zone, current_zone,
        distance_cm, distance_valid, confidence, duration_sec,
        event_timestamp, server_received_at, metadata
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
    `,
      deviceId, seq, eventType,
      st?.current_zone || 'unknown', st?.current_zone || 'unknown',
      st?.last_distance_cm || 0, st?.distance_valid || 0, st?.confidence || 0,
      nowIso, nowIso, metadata
    );
    const saved = await db.get(
      'SELECT * FROM activity_events WHERE device_id = ? ORDER BY id DESC LIMIT 1',
      deviceId
    );
    return saved;
  }

  async function acknowledgeSos(deviceId, actorName = 'Caregiver') {
    const nowIso = new Date().toISOString();
    const ackText = `${String(actorName).slice(0, 32)} at ${nowIso}`;
    sosCommandLocks.set(deviceId, { targetSos: 0, untilMs: Date.now() + 8000 });
    await db.run(
      'UPDATE device_state SET sos_active = 0, sos_reminders = 0, last_sos_ack = ?, updated_at = ? WHERE device_id = ?',
      ackText, nowIso, deviceId
    );
    const ev = await recordCaregiverEvent(deviceId, 'sos_acknowledged', `SOS acknowledged by ${actorName}`);
    const row = await db.get('SELECT * FROM device_state WHERE device_id = ?', deviceId);
    const state = row ? { ...row, sos_active: 0, sos_reminders: 0, last_sos_ack: ackText, updated_at: nowIso } : { device_id: deviceId, sos_active: 0, sos_reminders: 0, last_sos_ack: ackText };
    if (wsHub) {
      wsHub.sendToDevice(deviceId, { cmd: 'ack', by: actorName });
      wsHub.broadcast('state_update', { deviceId, state });
      if (ev) wsHub.broadcast('activity_event', { deviceId, event: ev, state });
    }
    return { ok: true, state };
  }

  async function triggerSos(deviceId, actorName = 'Caregiver') {
    const nowIso = new Date().toISOString();
    sosCommandLocks.set(deviceId, { targetSos: 1, untilMs: Date.now() + 8000 });
    await db.run(
      'UPDATE device_state SET sos_active = 1, sos_reminders = 0, updated_at = ? WHERE device_id = ?',
      nowIso, deviceId
    );
    const ev = await recordCaregiverEvent(deviceId, 'sos_triggered', `SOS triggered from dashboard by ${actorName}`);
    const row = await db.get('SELECT * FROM device_state WHERE device_id = ?', deviceId);
    const state = row ? { ...row, sos_active: 1, sos_reminders: 0, updated_at: nowIso } : { device_id: deviceId, sos_active: 1, sos_reminders: 0 };
    if (wsHub) {
      wsHub.sendToDevice(deviceId, { cmd: 'sos', by: actorName });
      wsHub.broadcast('state_update', { deviceId, state });
      if (ev) wsHub.broadcast('activity_event', { deviceId, event: ev, state });
    }
    if (sosRecorder) {
      sosRecorder.startRecording(deviceId, 'web_sos');
    }
    return { ok: true, state };
  }

  async function setSoundMute(deviceId, minutes = 60, actorName = 'Caregiver') {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const mins = Math.max(0, Math.min(720, Number(minutes) || 0));
    const mutedUntil = mins > 0 ? new Date(nowMs + mins * 60000).toISOString() : null;
    await db.run(
      'UPDATE device_state SET sound_muted_until = ?, sound_alert = CASE WHEN ? > 0 THEN 0 ELSE sound_alert END, updated_at = ? WHERE device_id = ?',
      mutedUntil, mins, nowIso, deviceId
    );
    const evType = mins > 0 ? 'sound_muted' : 'sound_unmuted';
    const evNote = mins > 0 ? `Sound alerts muted for ${mins} min by ${actorName}` : `Sound alerts resumed by ${actorName}`;
    const ev = await recordCaregiverEvent(deviceId, evType, evNote);
    const state = await db.get('SELECT * FROM device_state WHERE device_id = ?', deviceId);
    if (wsHub) {
      wsHub.sendToDevice(deviceId, { cmd: 'mute', minutes: mins });
      wsHub.broadcast('state_update', { deviceId, state });
      if (ev) wsHub.broadcast('activity_event', { deviceId, event: ev, state });
    }
    return { ok: true, muted_until: mutedUntil, state };
  }

  async function deleteRecording(deviceId, recordingId) {
    const res = await db.run(
      'DELETE FROM sos_recordings WHERE id = ? AND device_id = ?',
      recordingId, deviceId
    );
    return { ok: true, deleted: res.changes > 0 };
  }

  async function deleteAllRecordings(deviceId) {
    const res = await db.run('DELETE FROM sos_recordings WHERE device_id = ?', deviceId);
    return { ok: true, deletedCount: res.changes || 0 };
  }

  async function sweepExpiredRecordings() {
    const nowIso = new Date().toISOString();
    await db.run(
      'DELETE FROM sos_recordings WHERE expires_at IS NOT NULL AND expires_at <= ?',
      nowIso
    );
  }

  return {
    ingestDeviceEvent,
    ingestDeviceState,
    getDeviceConfig,
    updateZones,
    updateTrackingSettings,
    getOverview,
    getEvents,
    getSessions,
    getStats,
    sweepOfflineDevices,
    acknowledgeSos,
    triggerSos,
    setSoundMute,
    deleteRecording,
    deleteAllRecordings,
    sweepExpiredRecordings
  };
}

module.exports = { createPresenceService, validateZoneList };
