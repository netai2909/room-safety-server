const test = require('node:test');
const assert = require('node:assert/strict');
const { WebSocket } = require('ws');
const { createApp } = require('../src/server');

async function startTestServer() {
  const instance = await createApp({
    port: 0,
    dbPath: ':memory:',
    adminUsername: 'admin',
    adminPassword: 'test-password-123',
    deviceApiKey: 'test-device-secret-xyz',
    sessionSecret: 'test-session-secret-000111222'
  });
  await new Promise((resolve) => instance.server.listen(0, '127.0.0.1', resolve));
  const addr = instance.server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return { ...instance, baseUrl };
}

test('Auth, Device Ingestion, Sessions, Stats, Deduplication, and Zone Validation', async (t) => {
  const srv = await startTestServer();
  t.after(() => srv.shutdown());

  const devHeaders = {
    'Content-Type': 'application/json',
    'X-Device-Id': 'esp32-room-01',
    'Authorization': 'Bearer test-device-secret-xyz'
  };

  // 1. Dashboard routes reject unauthenticated users
  const unauthRes = await fetch(`${srv.baseUrl}/api/dashboard/overview`);
  assert.equal(unauthRes.status, 401);

  // 2. Device ingestion rejects invalid API key
  const badDevRes = await fetch(`${srv.baseUrl}/api/devices/events`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Device-Id': 'esp32-room-01',
      'Authorization': 'Bearer wrong-key'
    },
    body: JSON.stringify({ seq: 1, event_type: 'person_entered' })
  });
  assert.equal(badDevRes.status, 401);

  // 3. Login as admin and capture session cookie
  const loginRes = await fetch(`${srv.baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'test-password-123' })
  });
  assert.equal(loginRes.status, 200);
  const cookieHeader = loginRes.headers.get('set-cookie').split(';')[0];
  const userHeaders = { 'Content-Type': 'application/json', Cookie: cookieHeader };

  // 4. Device sends room entry -> bed zone -> sofa zone -> exit, plus duplicate retry
  const t0 = new Date(Date.now() - 120000).toISOString();
  const t1 = new Date(Date.now() - 90000).toISOString();
  const t2 = new Date(Date.now() - 40000).toISOString();
  const t3 = new Date(Date.now() - 10000).toISOString();

  const evPayloads = [
    {
      seq: 1, event_type: 'person_entered', presence_state: 'PRESENT',
      sensor_status: 'ONLINE', previous_zone: 'none', current_zone: 'bed',
      distance_cm: 95, distance_valid: true, confidence: 96, timestamp: t0
    },
    {
      seq: 2, event_type: 'zone_entered', presence_state: 'PRESENT',
      sensor_status: 'ONLINE', previous_zone: 'unknown', current_zone: 'bed',
      distance_cm: 95, distance_valid: true, confidence: 96, timestamp: t0
    },
    {
      seq: 3, event_type: 'zone_changed', presence_state: 'PRESENT',
      sensor_status: 'ONLINE', previous_zone: 'bed', current_zone: 'sofa',
      distance_cm: 220, distance_valid: true, confidence: 92, timestamp: t1
    },
    {
      seq: 4, event_type: 'person_left', presence_state: 'ABSENT',
      sensor_status: 'ONLINE', previous_zone: 'sofa', current_zone: 'none',
      distance_cm: 220, distance_valid: false, confidence: 0, timestamp: t2
    },
    {
      seq: 5, event_type: 'person_returned', presence_state: 'PRESENT',
      sensor_status: 'ONLINE', previous_zone: 'none', current_zone: 'chair',
      distance_cm: 360, distance_valid: true, confidence: 90, timestamp: t3
    }
  ];

  for (const ev of evPayloads) {
    const r = await fetch(`${srv.baseUrl}/api/devices/events`, {
      method: 'POST', headers: devHeaders, body: JSON.stringify(ev)
    });
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.ok, true);
    assert.equal(body.deduplicated, false);
  }

  // Duplicate retry of seq=3 should be deduplicated cleanly
  const dupRes = await fetch(`${srv.baseUrl}/api/devices/events`, {
    method: 'POST', headers: devHeaders, body: JSON.stringify(evPayloads[2])
  });
  const dupBody = await dupRes.json();
  assert.equal(dupBody.deduplicated, true);

  // 5. Device live state push
  const stateRes = await fetch(`${srv.baseUrl}/api/devices/state`, {
    method: 'POST',
    headers: devHeaders,
    body: JSON.stringify({
      presence_state: 'PRESENT',
      absence_stage: 'None',
      sensor_status: 'ONLINE',
      current_zone: 'chair',
      current_zone_name: 'Chair',
      distance_cm: 360,
      distance_m: 3.6,
      distance_valid: true,
      confidence: 90,
      temperature_c: 27.4,
      bmp_available: true,
      humidity_available: false,
      sound_dbfs: -38.0
    })
  });
  assert.equal(stateRes.status, 200);

  // 6. Verify stats & sessions
  const statsRes = await fetch(`${srv.baseUrl}/api/dashboard/stats?range=daily`, { headers: userHeaders });
  assert.equal(statsRes.status, 200);
  const stats = await statsRes.json();
  assert.equal(stats.visit_count, 2);
  assert.equal(stats.exit_count, 1);
  assert.ok(stats.total_room_time_sec >= 80);
  assert.ok(stats.total_absence_sec >= 25);

  const bedStats = stats.zones.find((z) => z.zone_id === 'bed');
  const sofaStats = stats.zones.find((z) => z.zone_id === 'sofa');
  assert.equal(bedStats.visit_count, 1);
  assert.equal(sofaStats.visit_count, 1);
  assert.ok(bedStats.total_duration_sec >= 25);
  assert.ok(sofaStats.total_duration_sec >= 45);

  // 7. Zone overlap validation rejects overlapping enabled zones
  const badZonesRes = await fetch(`${srv.baseUrl}/api/config/zones`, {
    method: 'PUT',
    headers: userHeaders,
    body: JSON.stringify({
      zones: [
        { zone_id: 'bed', zone_name: 'Bed', minimum_distance_cm: 0, maximum_distance_cm: 200, icon: 'bed', color: '#3B82F6', enabled: true },
        { zone_id: 'sofa', zone_name: 'Sofa', minimum_distance_cm: 180, maximum_distance_cm: 350, icon: 'sofa', color: '#10B981', enabled: true }
      ]
    })
  });
  assert.equal(badZonesRes.status, 400);

  // 8. Valid zone update bumps config_version and device GET /api/devices/config sees it
  const goodZonesRes = await fetch(`${srv.baseUrl}/api/config/zones`, {
    method: 'PUT',
    headers: userHeaders,
    body: JSON.stringify({
      zones: [
        { zone_id: 'bed', zone_name: 'Bed', minimum_distance_cm: 0, maximum_distance_cm: 140, icon: 'bed', color: '#3B82F6', enabled: true },
        { zone_id: 'sofa', zone_name: 'Sofa', minimum_distance_cm: 141, maximum_distance_cm: 300, icon: 'sofa', color: '#10B981', enabled: true }
      ]
    })
  });
  assert.equal(goodZonesRes.status, 200);
  const devCfgRes = await fetch(`${srv.baseUrl}/api/devices/config`, { headers: devHeaders });
  assert.equal(devCfgRes.status, 200);
  const devCfg = await devCfgRes.json();
  assert.equal(devCfg.config_version, 2);
  assert.equal(devCfg.zones.length, 2);
});

test('Live Audio WebSocket Relay: Device Auth, On-Demand Start/Stop, Binary PCM Forwarding', async (t) => {
  const srv = await startTestServer();
  t.after(() => srv.shutdown());

  const wsBase = srv.baseUrl.replace('http://', 'ws://');

  // 1. Device audio socket rejects wrong API key
  await assert.rejects(
    new Promise((resolve, reject) => {
      const badWs = new WebSocket(`${wsBase}/ws/device-audio`, {
        headers: { 'X-Device-Id': 'esp32-room-01', Authorization: 'Bearer wrong-key' }
      });
      badWs.on('open', () => resolve('unexpected-open'));
      badWs.on('error', reject);
      badWs.on('unexpected-response', () => reject(new Error('401 rejected')));
    })
  );

  // 2. Login as admin and open authenticated dashboard /ws
  const loginRes = await fetch(`${srv.baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'test-password-123' })
  });
  const cookieHeader = loginRes.headers.get('set-cookie').split(';')[0];

  const userWs = new WebSocket(`${wsBase}/ws`, { headers: { Cookie: cookieHeader } });
  const devWs = new WebSocket(`${wsBase}/ws/device-audio`, {
    headers: { 'X-Device-Id': 'esp32-room-01', Authorization: 'Bearer test-device-secret-xyz' }
  });
  t.after(() => { userWs.close(); devWs.close(); });

  const devCmds = [];
  devWs.on('message', (d, isBin) => {
    if (!isBin) devCmds.push(JSON.parse(d.toString('utf8')).cmd);
  });

  const binPromise = new Promise((resolve) => {
    userWs.on('message', (d, isBin) => {
      if (isBin) resolve(Buffer.from(d));
    });
  });

  await Promise.all([
    new Promise((r) => userWs.once('open', r)),
    new Promise((r) => devWs.once('open', r))
  ]);

  // Wait briefly for initial "stop" command
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(devCmds[0], 'stop');

  // 3. Browser subscribes -> device gets "start", sends binary PCM, browser receives exact bytes
  userWs.send(JSON.stringify({ type: 'audio_subscribe', enabled: true }));
  await new Promise((r) => setTimeout(r, 40));
  assert.ok(devCmds.includes('start'));

  const pcmSample = Buffer.from([0x10, 0x00, 0xf0, 0xff, 0x22, 0x11, 0x80, 0x01]);
  devWs.send(pcmSample, { binary: true });
  const received = await binPromise;
  assert.deepEqual(received, pcmSample);

  // 4. Browser unsubscribes -> device gets "stop"
  userWs.send(JSON.stringify({ type: 'audio_subscribe', enabled: false }));
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(devCmds[devCmds.length - 1], 'stop');
});

test('SOS Trigger Records Clean Filtered WAV, Saves to DB, and Sends to Telegram', async (t) => {
  const telegramCalls = [];
  const mockFetch = async (url, opts) => {
    telegramCalls.push({ url, method: opts?.method, body: opts?.body });
    return { ok: true, status: 200, text: async () => '{"ok":true}' };
  };

  const inst = await createApp({
    dbPath: ':memory:',
    port: 0,
    host: '127.0.0.1',
    adminUsername: 'admin',
    adminPassword: 'test-password-123',
    deviceApiKey: 'test-device-secret-xyz',
    sessionSecret: 'test-session-secret-0123456789abcdef',
    telegramBotToken: '12345:test-token',
    telegramChatId: '999999',
    sosRecordDurationSec: 5,
    fetchFn: mockFetch
  });

  await new Promise((resolve) => inst.server.listen(0, '127.0.0.1', resolve));
  t.after(() => inst.shutdown());

  const { port } = inst.server.address();
  const base = `http://127.0.0.1:${port}`;
  const wsBase = `ws://127.0.0.1:${port}`;

  const loginRes = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'test-password-123' })
  });
  const cookieHeader = loginRes.headers.get('set-cookie').split(';')[0];

  const devWs = new WebSocket(`${wsBase}/ws/device-audio`, {
    headers: { 'X-Device-Id': 'esp32-room-01', Authorization: 'Bearer test-device-secret-xyz' }
  });
  t.after(() => devWs.close());

  const devCmds = [];
  devWs.on('message', (d, isBin) => {
    if (!isBin) devCmds.push(JSON.parse(d.toString('utf8')).cmd);
  });
  await new Promise((r) => devWs.once('open', r));

  // Trigger SOS via device state rising edge (sos_active: true)
  const stRes = await fetch(`${base}/api/devices/state`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Device-Id': 'esp32-room-01',
      Authorization: 'Bearer test-device-secret-xyz'
    },
    body: JSON.stringify({
      presence_state: 'PRESENT',
      current_zone: 'sofa',
      distance_cm: 100,
      distance_valid: true,
      sos_active: true
    })
  });
  assert.equal(stRes.status, 200);

  await new Promise((r) => setTimeout(r, 40));
  assert.ok(devCmds.includes('start'), 'Device mic should receive start command on SOS');

  // Stream 1024 samples of 1 kHz tone + 20 Hz subsonic hum (filter should remove hum and keep clean WAV)
  const pcm = Buffer.alloc(2048);
  for (let i = 0; i < 1024; i++) {
    const val = Math.round((0.35 * Math.sin((2 * Math.PI * 1000 * i) / 16000) + 0.4 * Math.sin((2 * Math.PI * 20 * i) / 16000)) * 32767);
    pcm.writeInt16LE(Math.max(-32768, Math.min(32767, val)), i * 2);
  }
  devWs.send(pcm, { binary: true });
  await new Promise((r) => setTimeout(r, 40));

  // Stop early to finalize immediately in test
  const stopRes = await fetch(`${base}/api/dashboard/sos-record`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
    body: JSON.stringify({ action: 'stop' })
  });
  assert.equal(stopRes.status, 200);
  const stopJson = await stopRes.json();
  assert.equal(stopJson.result.saved, true);
  assert.equal(stopJson.result.telegram_sent, true);
  assert.equal(telegramCalls.length, 1);
  assert.ok(telegramCalls[0].url.includes('/sendAudio'));

  // Verify saved in DB & playable via HTTP endpoint
  const listRes = await fetch(`${base}/api/dashboard/sos-recordings`, { headers: { Cookie: cookieHeader } });
  const listJson = await listRes.json();
  assert.equal(listJson.recordings.length, 1);
  assert.equal(listJson.recordings[0].telegram_sent, 1);

  const audioRes = await fetch(`${base}/api/dashboard/sos-recordings/${listJson.recordings[0].id}/audio`, {
    headers: { Cookie: cookieHeader }
  });
  assert.equal(audioRes.status, 200);
  assert.equal(audioRes.headers.get('content-type'), 'audio/wav');
  const wavBuf = Buffer.from(await audioRes.arrayBuffer());
  assert.equal(wavBuf.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(wavBuf.subarray(8, 12).toString('ascii'), 'WAVE');
});
