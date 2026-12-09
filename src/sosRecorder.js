function makeBiquad(type, freq, fs = 16000, q = 0.7071) {
  const w0 = (2 * Math.PI * freq) / fs;
  const cosW = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  let b0;
  let b1;
  let b2;
  if (type === 'highpass') {
    b0 = (1 + cosW) / 2;
    b1 = -(1 + cosW);
    b2 = (1 + cosW) / 2;
  } else {
    b0 = (1 - cosW) / 2;
    b1 = 1 - cosW;
    b2 = (1 - cosW) / 2;
  }
  const a0 = 1 + alpha;
  return {
    b0: b0 / a0,
    b1: b1 / a0,
    b2: b2 / a0,
    a1: (-2 * cosW) / a0,
    a2: (1 - alpha) / a0,
    x1: 0,
    x2: 0,
    y1: 0,
    y2: 0
  };
}

function stepBiquad(f, x) {
  const y = f.b0 * x + f.b1 * f.x1 + f.b2 * f.x2 - f.a1 * f.y1 - f.a2 * f.y2;
  f.x2 = f.x1;
  f.x1 = x;
  f.y2 = f.y1;
  f.y1 = y;
  return y;
}

/**
 * Applies a 24 dB/oct voice bandpass (260 Hz - 3.3 kHz) and adaptive noise gate
 * to raw 16 kHz Int16 PCM audio, returning a clean Int16Array.
 */
function denoisePcm16(rawChunks, sampleRate = 16000) {
  const totalBytes = rawChunks.reduce((sum, b) => sum + b.length, 0);
  const totalSamples = Math.floor(totalBytes / 2);
  if (totalSamples <= 0) return new Int16Array(0);

  const hp1 = makeBiquad('highpass', 220, sampleRate);
  const hp2 = makeBiquad('highpass', 220, sampleRate);
  const lp1 = makeBiquad('lowpass', 3400, sampleRate);
  const lp2 = makeBiquad('lowpass', 3400, sampleRate);

  const floatBuf = new Float32Array(totalSamples);
  let writePos = 0;

  for (const chunk of rawChunks) {
    const usableBytes = chunk.length - (chunk.length % 2);
    for (let i = 0; i < usableBytes; i += 2) {
      const sample = chunk.readInt16LE(i) / 32768.0;
      let s = stepBiquad(hp1, sample);
      s = stepBiquad(hp2, s);
      s = stepBiquad(lp1, s);
      s = stepBiquad(lp2, s);
      floatBuf[writePos++] = s;
    }
  }

  // Smooth voice soft-expander with hold + gentle peak normalization (avoids syllable chopping)
  const blockSize = 1024;
  let noiseFloor = 0.006;
  let gateEnv = 0.35;
  let holdBlocks = 0;
  let peak = 0;
  const out = new Int16Array(totalSamples);

  for (let start = 0; start < totalSamples; start += blockSize) {
    const end = Math.min(totalSamples, start + blockSize);
    let sumSq = 0;
    for (let i = start; i < end; i++) {
      const v = floatBuf[i];
      sumSq += v * v;
    }
    const rms = Math.sqrt(sumSq / Math.max(1, end - start));
    if (rms < noiseFloor) noiseFloor = 0.85 * noiseFloor + 0.15 * rms;
    else noiseFloor = 0.995 * noiseFloor + 0.005 * rms;
    noiseFloor = Math.min(0.12, Math.max(0.0015, noiseFloor));

    const gateThresh = Math.max(0.008, noiseFloor * 1.75);
    if (rms >= gateThresh) holdBlocks = 4;
    else if (holdBlocks > 0) holdBlocks--;
    const targetGate = holdBlocks > 0 ? 1.0 : 0.32;

    for (let i = start; i < end; i++) {
      const coef = targetGate > gateEnv ? 0.015 : 0.0015;
      gateEnv += coef * (targetGate - gateEnv);
      const val = floatBuf[i] * gateEnv;
      floatBuf[i] = val;
      const absV = Math.abs(val);
      if (absV > peak) peak = absV;
    }
  }

  const normGain = peak > 0.04 ? Math.min(2.8, 0.72 / peak) : 1.0;
  for (let i = 0; i < totalSamples; i++) {
    const scaled = Math.max(-0.98, Math.min(0.98, floatBuf[i] * normGain));
    out[i] = Math.round(scaled * 32767);
  }

  return out;
}

/** Encodes a mono Int16Array PCM buffer into a standard RIFF/WAV Buffer. */
function encodeWav(pcm16, sampleRate = 16000) {
  const dataBytes = pcm16.length * 2;
  const buf = Buffer.allocUnsafe(44 + dataBytes);

  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); // PCM chunk size
  buf.writeUInt16LE(1, 20);  // PCM format
  buf.writeUInt16LE(1, 22);  // Mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // Byte rate
  buf.writeUInt16LE(2, 32);  // Block align
  buf.writeUInt16LE(16, 34); // Bits per sample
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);

  for (let i = 0; i < pcm16.length; i++) {
    buf.writeInt16LE(pcm16[i], 44 + i * 2);
  }
  return buf;
}

function createSosRecorder({ db, wsHub, cfg, fetchFn = globalThis.fetch, getTelegramConfig = null }) {
  const active = new Map(); // deviceId -> { startedAt, durationSec, chunks, timer, triggerSource }

  function getStatus(deviceId) {
    const rec = active.get(deviceId);
    if (!rec) {
      return { recording: false, device_id: deviceId };
    }
    const elapsedSec = Math.max(0, Math.floor((Date.now() - rec.startedAtMs) / 1000));
    return {
      recording: true,
      device_id: deviceId,
      trigger_source: rec.triggerSource,
      started_at: rec.startedAt,
      duration_sec: rec.durationSec,
      remaining_sec: Math.max(0, rec.durationSec - elapsedSec)
    };
  }

  async function sendToTelegram({ wavBuffer, deviceId, startedAt, durationSec }) {
    const liveTg = typeof getTelegramConfig === 'function' ? getTelegramConfig(deviceId) : null;
    const botToken = cfg.telegramBotToken || liveTg?.botToken || '';
    const chatId = cfg.telegramChatId || liveTg?.chatId || '';
    const chatId2 = (liveTg?.chatId2 && liveTg.chatId2 !== chatId) ? liveTg.chatId2 : '';
    if (!botToken || !chatId) {
      return { sent: false, error: 'Telegram bot token or chat ID not configured' };
    }
    if (typeof fetchFn !== 'function') {
      return { sent: false, error: 'Fetch API unavailable' };
    }

    const stamp = startedAt.replace(/[:.]/g, '-');
    const filename = `sos_${deviceId}_${stamp}.wav`;
    const url = `https://api.telegram.org/bot${botToken}/sendAudio`;

    const buildForm = (targetChat) => {
      const form = new FormData();
      form.append('chat_id', targetChat);
      form.append('title', `SOS Audio (${durationSec}s, Noise-Filtered)`);
      form.append('caption', `🚨 SOS Audio Recording (${durationSec}s, noise-filtered)\nDevice: ${deviceId}\nTime: ${startedAt}`);
      form.append('audio', new Blob([wavBuffer], { type: 'audio/wav' }), filename);
      return form;
    };

    const res = await fetchFn(url, { method: 'POST', body: buildForm(chatId) });
    if (chatId2) {
      fetchFn(url, { method: 'POST', body: buildForm(chatId2) }).catch(() => {});
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      return { sent: false, error: `Telegram HTTP ${res.status}: ${text.slice(0, 180)}` };
    }
    return { sent: true, error: null };
  }

  async function finalizeRecording(deviceId) {
    const rec = active.get(deviceId);
    if (!rec) return null;
    active.delete(deviceId);
    clearTimeout(rec.timer);
    wsHub.setDeviceForceStream(deviceId, false);
    wsHub.broadcast('sos_recording_status', getStatus(deviceId));

    const completedAt = new Date().toISOString();
    const actualSec = Math.max(1, Math.round((Date.now() - rec.startedAtMs) / 1000));
    const pcm16 = denoisePcm16(rec.chunks, 16000);
    if (pcm16.length === 0) {
      return { saved: false, reason: 'No audio frames received from device' };
    }

    const wavBuffer = encodeWav(pcm16, 16000);
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
    const info = await db.run(`
      INSERT INTO sos_recordings (
        device_id, trigger_source, started_at, completed_at, duration_sec,
        sample_rate, mime_type, byte_size, filtered, telegram_sent, telegram_error, expires_at, audio_data
      ) VALUES (?, ?, ?, ?, ?, 16000, 'audio/wav', ?, 1, 0, NULL, ?, ?)
    `, deviceId, rec.triggerSource, rec.startedAt, completedAt, actualSec, wavBuffer.length, expiresAt, wavBuffer);

    const recordingId = Number(info.lastInsertRowid);
    let tg = { sent: false, error: null };
    try {
      tg = await sendToTelegram({
        wavBuffer,
        deviceId,
        startedAt: rec.startedAt,
        durationSec: actualSec
      });
    } catch (err) {
      tg = { sent: false, error: err?.message || 'Telegram upload failed' };
    }

    await db.run(
      'UPDATE sos_recordings SET telegram_sent = ?, telegram_error = ? WHERE id = ?',
      tg.sent ? 1 : 0, tg.error, recordingId
    );

    const summary = {
      id: recordingId,
      device_id: deviceId,
      trigger_source: rec.triggerSource,
      started_at: rec.startedAt,
      completed_at: completedAt,
      duration_sec: actualSec,
      byte_size: wavBuffer.length,
      filtered: true,
      telegram_sent: tg.sent,
      telegram_error: tg.error,
      expires_at: expiresAt
    };
    wsHub.broadcast('sos_recording_saved', summary);
    return { saved: true, ...summary };
  }

  function startRecording(deviceId, triggerSource = 'device_sos', durationSec = cfg.sosRecordDurationSec) {
    if (active.has(deviceId)) {
      return { ok: true, alreadyRecording: true, status: getStatus(deviceId) };
    }
    const dur = Math.max(5, Math.min(300, Number(durationSec || 60)));
    const startedAtMs = Date.now();
    const startedAt = new Date(startedAtMs).toISOString();

    const rec = {
      deviceId,
      triggerSource,
      startedAt,
      startedAtMs,
      durationSec: dur,
      chunks: [],
      timer: setTimeout(() => {
        finalizeRecording(deviceId).catch((err) => {
          console.error('SOS recording finalize failed:', err?.message || err);
        });
      }, dur * 1000)
    };
    rec.timer.unref();
    active.set(deviceId, rec);

    wsHub.setDeviceForceStream(deviceId, true);
    const status = getStatus(deviceId);
    wsHub.broadcast('sos_recording_status', status);
    return { ok: true, alreadyRecording: false, status };
  }

  function pushAudioFrame(deviceId, frameBuffer) {
    const rec = active.get(deviceId);
    if (!rec || !Buffer.isBuffer(frameBuffer)) return;
    // Cap buffered raw audio at ~15 MB (~480s) for safety
    if (rec.chunks.length < 15000) {
      rec.chunks.push(Buffer.from(frameBuffer));
    }
  }

  async function stopRecording(deviceId) {
    if (!active.has(deviceId)) return { ok: true, recording: false };
    const result = await finalizeRecording(deviceId);
    return { ok: true, recording: false, result };
  }

  function close() {
    for (const rec of active.values()) {
      clearTimeout(rec.timer);
    }
    active.clear();
  }

  return {
    startRecording,
    stopRecording,
    pushAudioFrame,
    getStatus,
    close
  };
}

module.exports = { createSosRecorder, denoisePcm16, encodeWav };
