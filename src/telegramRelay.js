/**
 * In-memory Telegram Bot API relay for connected ESP32 devices.
 * Credentials are supplied by the authenticated device over TLS WebSocket,
 * held only in memory for that active socket, and never written to disk or DB.
 */
function createTelegramRelay({ fetchFn = globalThis.fetch, pollIntervalMs = 1500 } = {}) {
  const devices = new Map(); // deviceId -> entry
  let closed = false;

  async function callTelegram(token, method, payload) {
    if (typeof fetchFn !== 'function' || !token) {
      return { ok: false, description: 'Fetch or token unavailable' };
    }
    const url = `https://api.telegram.org/bot${token}/${method}`;
    try {
      const res = await fetchFn(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload || {})
      });
      const data = await res.json().catch(() => null);
      if (data && typeof data === 'object') return data;
      return { ok: res.ok, description: `HTTP ${res.status}` };
    } catch (err) {
      return { ok: false, description: err?.message || 'Network error' };
    }
  }

  function sendJson(ws, payload) {
    if (ws && ws.readyState === 1) {
      try {
        ws.send(JSON.stringify(payload));
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  function stopEntry(entry) {
    if (!entry) return;
    if (entry.timer) {
      clearInterval(entry.timer);
      entry.timer = null;
    }
    entry.active = false;
  }

  async function pollUpdates(deviceId, entry) {
    if (closed || !entry.active || entry.polling || entry.ws.readyState !== 1) return;
    entry.polling = true;
    try {
      const body = {
        timeout: 0,
        limit: 10,
        allowed_updates: ['message', 'callback_query']
      };
      if (entry.offset > 0) body.offset = entry.offset;

      const data = await callTelegram(entry.token, 'getUpdates', body);
      if (!entry.active || closed || !data?.ok || !Array.isArray(data.result)) return;

      const firstPoll = !entry.initializedOffset;
      entry.initializedOffset = true;
      const nowSec = Math.floor(Date.now() / 1000);

      for (const u of data.result) {
        if (typeof u.update_id === 'number') {
          entry.offset = Math.max(entry.offset, u.update_id + 1);
        }
        if (u.callback_query) {
          const cb = u.callback_query;
          const msgDate = cb.message?.date || 0;
          if (firstPoll && msgDate > 0 && nowSec - msgDate > 90) continue;
          const qid = String(cb.id || '');
          const chatId = String(cb.message?.chat?.id ?? cb.from?.id ?? '');
          const from = String(cb.from?.first_name || cb.from?.username || 'Caregiver');
          const text = String(cb.data || '').trim();
          if (qid) {
            callTelegram(entry.token, 'answerCallbackQuery', {
              callback_query_id: qid,
              text: 'Processing...'
            }).catch(() => {});
          }
          if (chatId && text) {
            sendJson(entry.ws, {
              type: 'tg_update',
              upd_type: 'callback_query',
              chat_id: chatId,
              from,
              text,
              qid
            });
          }
        } else if (u.message && typeof u.message.text === 'string') {
          const m = u.message;
          if (firstPoll && m.date > 0 && nowSec - m.date > 90) continue;
          const chatId = String(m.chat?.id ?? '');
          const from = String(m.from?.first_name || m.from?.username || 'Caregiver');
          const text = String(m.text || '').trim();
          if (chatId && text) {
            sendJson(entry.ws, {
              type: 'tg_update',
              upd_type: 'message',
              chat_id: chatId,
              from,
              text,
              qid: ''
            });
          }
        }
      }
    } finally {
      entry.polling = false;
    }
  }

  function registerDevice(deviceId, cfg, ws) {
    const token = String(cfg?.bot_token || '').trim();
    const chatId = String(cfg?.chat_id || '').trim();
    const chatId2 = String(cfg?.chat_id_2 || '').trim();
    if (!deviceId || !token || !chatId || !ws) return false;

    const prev = devices.get(deviceId);
    if (prev) stopEntry(prev);

    const entry = {
      ws,
      token,
      chatId,
      chatId2,
      offset: prev && prev.token === token ? prev.offset : 0,
      initializedOffset: prev && prev.token === token ? prev.initializedOffset : false,
      polling: false,
      active: true,
      timer: null
    };
    devices.set(deviceId, entry);

    callTelegram(token, 'setMyCommands', {
      commands: [
        { command: 'menu', description: 'Control menu' },
        { command: 'status', description: 'Room status' },
        { command: 'summary', description: "Today's summary" },
        { command: 'check', description: 'Beep device' },
        { command: 'ack', description: 'Acknowledge SOS' },
        { command: 'mute', description: 'Mute sound alerts' },
        { command: 'unmute', description: 'Resume sound alerts' }
      ]
    }).catch(() => {});

    pollUpdates(deviceId, entry).catch(() => {});
    if (pollIntervalMs > 0) {
      entry.timer = setInterval(() => {
        pollUpdates(deviceId, entry).catch(() => {});
      }, pollIntervalMs);
      if (typeof entry.timer.unref === 'function') entry.timer.unref();
    }
    return true;
  }

  function unregisterDevice(deviceId, ws = null) {
    const entry = devices.get(deviceId);
    if (!entry) return;
    if (ws && entry.ws !== ws) return;
    stopEntry(entry);
    devices.delete(deviceId);
  }

  function getDeviceConfig(deviceId) {
    const entry = devices.get(deviceId);
    if (!entry || !entry.active) return null;
    return {
      botToken: entry.token,
      chatId: entry.chatId,
      chatId2: entry.chatId2
    };
  }

  async function handleDeviceSend(deviceId, msg, ws) {
    const entry = devices.get(deviceId);
    const reqId = Number(msg?.id || 0);
    if (!entry || !entry.token) {
      if (reqId) sendJson(ws, { type: 'tg_sent', id: reqId, ok: false });
      return { ok: false };
    }
    const chatId = String(msg?.chat_id || entry.chatId || '').trim();
    const text = String(msg?.text || '');
    if (!chatId || !text) {
      if (reqId) sendJson(ws, { type: 'tg_sent', id: reqId, ok: false });
      return { ok: false };
    }
    const payload = { chat_id: chatId, text };
    if (msg?.parse_mode) payload.parse_mode = String(msg.parse_mode);
    if (msg?.reply_markup && typeof msg.reply_markup === 'object') {
      payload.reply_markup = msg.reply_markup;
    }
    const res = await callTelegram(entry.token, 'sendMessage', payload);
    const ok = Boolean(res?.ok);
    if (reqId) {
      sendJson(ws, {
        type: 'tg_sent',
        id: reqId,
        ok,
        ...(ok ? {} : { desc: String(res?.description || 'Telegram error').slice(0, 120) })
      });
    }
    return { ok };
  }

  function close() {
    closed = true;
    for (const entry of devices.values()) stopEntry(entry);
    devices.clear();
  }

  return {
    registerDevice,
    unregisterDevice,
    getDeviceConfig,
    handleDeviceSend,
    close
  };
}

module.exports = { createTelegramRelay };
