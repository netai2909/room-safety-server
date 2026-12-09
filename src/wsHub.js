const { WebSocketServer } = require('ws');
const { getSessionFromReq, authenticateDeviceCredentials } = require('./auth');

/** Manages authenticated dashboard WebSockets (/ws) and ESP32 live audio relay (/ws/device-audio). */
function createWsHub(server, sessionSecret, db) {
  const userWss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
  const deviceWss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
  const audioSubscribers = new Set();
  const deviceSockets = new Map(); // deviceId -> ws
  const forcedDevices = new Set(); // deviceIds forced to stream (e.g. SOS recording)
  const audioFrameListeners = new Set();
  const deviceMessageListeners = new Set();
  const deviceDisconnectListeners = new Set();
  const controlListeners = new Set();

  function isDeviceStreamingRequired(deviceId) {
    return audioSubscribers.size > 0 || forcedDevices.has(deviceId);
  }

  function getAudioStatus() {
    const connected = deviceSockets.size > 0;
    const streaming = connected && (audioSubscribers.size > 0 || forcedDevices.size > 0);
    return {
      device_connected: connected,
      streaming,
      subscribers: audioSubscribers.size,
      sos_recording: forcedDevices.size > 0,
      sample_rate: 16000,
      bits_per_sample: 16,
      channels: 1
    };
  }

  function broadcast(type, payload) {
    const msg = JSON.stringify({ type, payload, ts: new Date().toISOString() });
    for (const client of userWss.clients) {
      if (client.readyState === 1) {
        client.send(msg);
      }
    }
  }

  function syncDeviceAudioCommand() {
    for (const [devId, devWs] of deviceSockets.entries()) {
      if (devWs.readyState === 1) {
        devWs.send(JSON.stringify({ cmd: isDeviceStreamingRequired(devId) ? 'start' : 'stop' }));
      }
    }
    broadcast('audio_status', getAudioStatus());
  }

  function setDeviceForceStream(deviceId, enabled) {
    if (enabled) forcedDevices.add(deviceId);
    else forcedDevices.delete(deviceId);
    syncDeviceAudioCommand();
  }

  function onDeviceAudio(listener) {
    audioFrameListeners.add(listener);
    return () => audioFrameListeners.delete(listener);
  }

  function onDeviceMessage(listener) {
    deviceMessageListeners.add(listener);
    return () => deviceMessageListeners.delete(listener);
  }

  function onDeviceDisconnect(listener) {
    deviceDisconnectListeners.add(listener);
    return () => deviceDisconnectListeners.delete(listener);
  }

  function sendToDevice(deviceId, payload) {
    const devWs = deviceSockets.get(deviceId);
    if (devWs && devWs.readyState === 1) {
      devWs.send(JSON.stringify(payload));
      return true;
    }
    return false;
  }

  function onControlMessage(listener) {
    controlListeners.add(listener);
    return () => controlListeners.delete(listener);
  }

  server.on('upgrade', async (req, socket, head) => {
    const url = new URL(req.url, 'http://localhost');

    if (url.pathname === '/ws') {
      const session = getSessionFromReq(req, sessionSecret);
      if (!session) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      userWss.handleUpgrade(req, socket, head, (ws) => {
        ws.user = session;
        userWss.emit('connection', ws, req);
      });
      return;
    }

    if (url.pathname === '/ws/device-audio' && db) {
      const auth = await authenticateDeviceCredentials(db, req.headers).catch(() => ({ ok: false }));
      if (!auth.ok) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      deviceWss.handleUpgrade(req, socket, head, (ws) => {
        ws.deviceId = auth.device.deviceId;
        deviceWss.emit('connection', ws, req);
      });
      return;
    }

    socket.destroy();
  });

  userWss.on('connection', (ws) => {
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    ws.send(JSON.stringify({
      type: 'connected',
      payload: { audio: getAudioStatus() },
      ts: new Date().toISOString()
    }));

    ws.on('message', (raw, isBinary) => {
      if (isBinary) return;
      try {
        const msg = JSON.parse(raw.toString('utf8'));
        if (msg?.type === 'audio_subscribe') {
          const want = Boolean(msg.enabled);
          if (want) audioSubscribers.add(ws);
          else audioSubscribers.delete(ws);
          syncDeviceAudioCommand();
        } else {
          for (const listener of controlListeners) {
            try { listener(msg, ws); } catch {}
          }
        }
      } catch {
        // Ignore malformed control payloads
      }
    });

    ws.on('close', () => {
      if (audioSubscribers.delete(ws)) {
        syncDeviceAudioCommand();
      }
    });
  });

  deviceWss.on('connection', (ws) => {
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });

    const prev = deviceSockets.get(ws.deviceId);
    if (prev && prev !== ws) {
      prev.terminate();
    }
    deviceSockets.set(ws.deviceId, ws);
    ws.send(JSON.stringify({ cmd: isDeviceStreamingRequired(ws.deviceId) ? 'start' : 'stop' }));
    broadcast('audio_status', getAudioStatus());

    ws.on('message', (data, isBinary) => {
      if (!isBinary) {
        try {
          const msg = JSON.parse(data.toString('utf8'));
          for (const listener of deviceMessageListeners) {
            try { listener(ws.deviceId, msg, ws); } catch {}
          }
        } catch {}
        return;
      }
      for (const listener of audioFrameListeners) {
        try {
          listener(ws.deviceId, data);
        } catch {}
      }
      if (audioSubscribers.size === 0) return;
      for (const client of audioSubscribers) {
        if (client.readyState === 1 && client.bufferedAmount < 65536) {
          client.send(data, { binary: true });
        }
      }
    });

    ws.on('close', () => {
      if (deviceSockets.get(ws.deviceId) === ws) {
        deviceSockets.delete(ws.deviceId);
        broadcast('audio_status', getAudioStatus());
      }
      for (const listener of deviceDisconnectListeners) {
        try { listener(ws.deviceId, ws); } catch {}
      }
    });
  });

  const heartbeatTimer = setInterval(() => {
    for (const group of [userWss.clients, deviceWss.clients]) {
      for (const ws of group) {
        if (!ws.isAlive) {
          ws.terminate();
          continue;
        }
        ws.isAlive = false;
        ws.ping();
      }
    }
  }, 30000);
  heartbeatTimer.unref();

  function close() {
    clearInterval(heartbeatTimer);
    userWss.close();
    deviceWss.close();
  }

  return { broadcast, getAudioStatus, setDeviceForceStream, onDeviceAudio, onDeviceMessage, onDeviceDisconnect, sendToDevice, onControlMessage, close };
}

module.exports = { createWsHub };
