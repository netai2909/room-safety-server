(() => {
  const state = {
    overview: null,
    stateReceivedAtMs: Date.now(),
    statsRange: 'daily',
    ws: null,
    wsEnabled: true,
    prevSosActive: false,
    prevTempCrit: false,
    pollTimer: null,
    durationTimer: null,
    zonesDraft: [],
    audio: {
      deviceConnected: false,
      streaming: false,
      wantListen: false,
      muted: false,
      filterEnabled: true,
      gain: 1.0,
      liveDbfs: null,
      ctx: null,
      procNode: null,
      postLp: null,
      gainNode: null,
      analyser: null,
      ring: new Float32Array(32768),
      writeIdx: 0,
      readPos: 0,
      playingReady: false,
      noiseFloor: 0.006,
      gateEnv: 0.35,
      holdBlocks: 0,
      lastSample: 0,
      rafId: null
    },
    sosRecording: {
      recording: false,
      started_at: null,
      duration_sec: 60
    }
  };

  const $ = (id) => document.getElementById(id);

  function playEmergencyChime() {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      const ctx = state.audio.ctx || new Ctx();
      if (ctx.state === 'suspended') ctx.resume().catch(() => {});
      const now = ctx.currentTime;
      [880, 660, 880].forEach((freq, idx) => {
        const osc = ctx.createOscillator();
        const g = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.value = freq;
        g.gain.setValueAtTime(0.08, now + idx * 0.16);
        g.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.16 + 0.14);
        osc.connect(g);
        g.connect(ctx.destination);
        osc.start(now + idx * 0.16);
        osc.stop(now + idx * 0.16 + 0.15);
      });
    } catch {}
  }

  function fmtDur(sec) {
    const s = Math.max(0, Number(sec || 0) | 0);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    if (h > 0) return `${h}h ${m}m`;
    if (m > 0) return `${m}m ${r}s`;
    return `${r}s`;
  }

  function fmtTime(iso) {
    if (!iso) return '--';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }

  function fmtShortTime(iso) {
    if (!iso) return '--';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  function todayDateStr() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  async function api(url, opts = {}) {
    const res = await fetch(url, {
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
      ...opts
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && url !== '/api/auth/login') {
      showLogin();
      throw new Error('Authentication required');
    }
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  function showLogin() {
    stopAudioFeed(false);
    if (state.ws) { state.ws.close(); state.ws = null; }
    if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
    if (state.durationTimer) { clearInterval(state.durationTimer); state.durationTimer = null; }
    $('appView').classList.add('hidden');
    $('loginView').classList.remove('hidden');
  }

  function showApp() {
    $('loginView').classList.add('hidden');
    $('appView').classList.remove('hidden');
  }

  function presenceDisplay(st) {
    if (!st) return { text: 'UNKNOWN', cls: 'state-unknown', heroCls: 'hero-unknown', sub: '' };
    if (st.presence_state === 'SENSOR_ERROR' || st.sensor_status === 'OFFLINE') {
      return { text: 'SENSOR FAULT', cls: 'state-error', heroCls: 'hero-error', sub: 'Radar offline — occupancy cannot be determined' };
    }
    if (st.presence_state === 'PRESENT') {
      return { text: 'OCCUPIED', cls: 'state-present', heroCls: 'hero-present', sub: 'Presence confirmed by HLK-LD2420 radar' };
    }
    if (st.presence_state === 'TEMPORARILY_ABSENT') {
      const stage = st.absence_stage || 'Temporarily absent';
      return { text: stage.toUpperCase(), cls: 'state-temp', heroCls: 'hero-temp', sub: 'Detection interrupted — awaiting 20s vacancy delay' };
    }
    if (st.presence_state === 'ABSENT') {
      const stage = st.absence_stage && st.absence_stage !== 'None' ? st.absence_stage : 'Empty';
      return { text: stage.toUpperCase(), cls: 'state-absent', heroCls: 'hero-absent', sub: 'Room currently vacant' };
    }
    return { text: 'INITIALIZING', cls: 'state-unknown', heroCls: 'hero-unknown', sub: 'Radar warm-up (3s)' };
  }

  function zoneLabel(zoneId) {
    if (!zoneId || zoneId === 'unknown' || zoneId === 'none') return 'Unassigned';
    const found = (state.overview?.zones || []).find((z) => z.zone_id === zoneId);
    if (found) return found.zone_name;
    return String(zoneId).replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
  }

  function zoneIconSvg(icon) {
    const icons = {
      bed: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 4v16"/><path d="M2 8h18a2 2 0 0 1 2 2v10"/><path d="M2 17h20"/><path d="M6 8v9"/></svg>',
      sofa: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 9V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v3"/><path d="M2 11v5a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-5a2 2 0 0 0-4 0v2H6v-2a2 2 0 0 0-4 0z"/><path d="M4 18v2"/><path d="M20 18v2"/></svg>',
      chair: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 19v-3a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v3"/><path d="M6 14V6a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v8"/><path d="M4 14h16"/></svg>',
      door: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M13 4h3a2 2 0 0 1 2 2v14"/><path d="M2 20h3"/><path d="M13 20h9"/><path d="M10 12v.01"/><path d="M13 4.562v16.157a1 1 0 0 1-1.242.97L5 20V5.562a2 2 0 0 1 1.515-1.94l4-1A2 2 0 0 1 13 4.561z"/></svg>',
      desk: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="4" rx="1"/><path d="M5 8v12"/><path d="M19 8v12"/><path d="M5 13h14"/></svg>',
      zone: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="3"/></svg>'
    };
    return icons[icon] || icons.zone;
  }

  function renderLiveDurations() {
    const ov = state.overview;
    if (!ov || !ov.state) return;
    const st = ov.state;
    const isUnknownZone = !st.current_zone || st.current_zone === 'unknown' || st.current_zone === 'none';
    const elapsedSec = st.connectivity_status === 'ONLINE'
      ? Math.max(0, Math.floor((Date.now() - state.stateReceivedAtMs) / 1000))
      : 0;

    const zoneDurEl = $('zoneDurationVal');
    if (zoneDurEl) {
      zoneDurEl.textContent = !isUnknownZone
        ? fmtDur((st.current_zone_duration_sec || 0) + (st.presence_state === 'PRESENT' ? elapsedSec : 0))
        : '--';
    }
    $('sessionDurationVal').textContent = st.presence_state === 'PRESENT' || st.presence_state === 'TEMPORARILY_ABSENT'
      ? fmtDur((st.current_session_sec || 0) + elapsedSec)
      : '0s';
    $('absenceDurationVal').textContent = st.presence_state === 'ABSENT' || st.presence_state === 'TEMPORARILY_ABSENT'
      ? fmtDur((st.current_absence_sec || 0) + elapsedSec)
      : '0s';
    renderSosRecordingUi();
  }

  function renderSosRecordingUi() {
    const btn = $('sosRecordBtn');
    const txt = $('sosRecStatusText');
    if (!btn || !txt) return;
    const rec = state.sosRecording;
    const bar = btn.closest('.sos-rec-bar');
    if (rec && rec.recording) {
      const elapsed = rec.started_at ? Math.max(0, Math.floor((Date.now() - Date.parse(rec.started_at)) / 1000)) : 0;
      const rem = Math.max(0, (rec.duration_sec || 30) - elapsed);
      btn.textContent = `Stop (${rem}s)`;
      txt.textContent = `Recording event audio (${rem}s left) → temporary storage & Telegram...`;
      if (bar) bar.classList.add('is-recording');
    } else if (!state.wsEnabled) {
      btn.textContent = 'Record SOS Clip (30s)';
      btn.disabled = true;
      txt.textContent = 'Live WebSocket relay required for web recording (ESP32 still records & sends to Telegram)';
      if (bar) bar.classList.remove('is-recording');
    } else {
      btn.textContent = 'Record SOS Clip (30s)';
      btn.disabled = !state.audio.deviceConnected;
      txt.textContent = state.audio.deviceConnected
        ? 'Event-triggered WAV capture (30s SOS / 15s Loud Sound) · 15-min auto-delete'
        : 'Connect device audio relay to record from web (ESP32 still records & sends to Telegram)';
      if (bar) bar.classList.remove('is-recording');
    }
  }

  function renderAudioUi() {
    const pill = $('audioStatusPill');
    const toggleBtn = $('audioToggleBtn');
    const muteBtn = $('audioMuteBtn');
    const dbEl = $('audioLiveDb');
    if (!pill || !toggleBtn || !muteBtn || !dbEl) return;
    const a = state.audio;
    const idleHint = $('audioIdleHint');

    if (!state.wsEnabled) {
      pill.textContent = 'Relay Not Set';
      pill.className = 'pill pill-sm pill-neutral';
      toggleBtn.textContent = 'Listen Live';
      toggleBtn.className = 'btn btn-primary audio-big-btn';
      toggleBtn.disabled = true;
      muteBtn.disabled = true;
      if (idleHint) {
        idleHint.textContent = 'Set WS_RELAY_URL or run Node server for live browser audio';
        idleHint.classList.remove('hidden');
      }
    } else if (a.wantListen && a.deviceConnected) {
      toggleBtn.disabled = false;
      pill.textContent = a.streaming ? 'Streaming 16 kHz' : 'Starting...';
      pill.className = `pill pill-sm ${a.streaming ? 'pill-ok' : 'pill-warn'}`;
      toggleBtn.textContent = 'Stop Audio';
      toggleBtn.className = 'btn btn-danger audio-big-btn';
      muteBtn.disabled = false;
      if (idleHint) idleHint.classList.add('hidden');
    } else if (a.deviceConnected) {
      pill.textContent = 'Ready (Standby)';
      pill.className = 'pill pill-sm pill-subtle';
      toggleBtn.textContent = 'Listen Live';
      toggleBtn.className = 'btn btn-primary audio-big-btn';
      toggleBtn.disabled = false;
      muteBtn.disabled = true;
      if (idleHint) idleHint.classList.remove('hidden');
    } else {
      pill.textContent = 'Mic Offline';
      pill.className = 'pill pill-sm pill-neutral';
      toggleBtn.textContent = a.wantListen ? 'Stop Waiting' : 'Listen Live';
      toggleBtn.className = `btn ${a.wantListen ? 'btn-danger' : 'btn-primary'} audio-big-btn`;
      toggleBtn.disabled = false;
      muteBtn.disabled = true;
      if (idleHint) idleHint.classList.toggle('hidden', a.wantListen);
    }

    muteBtn.textContent = a.muted ? 'Unmute' : 'Mute';
    const filterBtn = $('audioFilterBtn');
    const filterHint = $('audioFilterHint');
    if (filterBtn) {
      filterBtn.textContent = a.filterEnabled ? 'Filter: ON' : 'Filter: OFF';
      filterBtn.className = `btn btn-filter audio-big-btn ${a.filterEnabled ? 'active' : ''}`;
    }
    if (filterHint) {
      filterHint.textContent = a.filterEnabled
        ? '260 Hz–3.3 kHz voice bandpass + adaptive noise gate active.'
        : 'Raw mode: filter bypassed (unfiltered 16 kHz mic audio).';
    }
    dbEl.textContent = (a.wantListen && a.liveDbfs !== null) ? `${a.liveDbfs.toFixed(0)} dBFS` : '-- dBFS';
  }

  function renderLiveState() {
    const ov = state.overview;
    if (!ov || !ov.state) return;
    const st = ov.state;

    const rawName = (ov.device.name || 'Monitored Room').replace(/\s*\([^)]*ESP32[^)]*\)/i, '').trim();
    $('deviceSubtitle').textContent = rawName || 'Monitored Room';

    // Connectivity pill (clean single-line)
    const espOnline = st.connectivity_status === 'ONLINE';
    $('espPill').textContent = espOnline ? 'Online' : 'Offline';
    const espWrap = $('espPillWrap');
    if (espWrap) {
      espWrap.className = `conn-pill ${espOnline ? 'is-online' : 'is-offline'}`;
      espWrap.title = `Device: ${ov.device.device_id} (${st.connectivity_status})`;
    }
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
      $('wsPill').className = `status-dot ${espOnline ? 'dot-ok' : 'dot-neutral'}`;
    }

    const senOk = st.sensor_status === 'ONLINE';
    $('sensorPill').textContent = senOk ? 'Online' : (st.sensor_status === 'OFFLINE' ? 'Offline' : String(st.sensor_status || '--'));
    $('sensorPill').style.color = senOk ? 'var(--ok-light)' : (st.sensor_status === 'OFFLINE' ? 'var(--danger-light)' : 'var(--warn-light)');

    $('sosBanner').classList.toggle('hidden', !st.sos_active);
    const sosBannerMeta = $('sosBannerMeta');
    if (sosBannerMeta) {
      sosBannerMeta.textContent = st.sos_reminders > 0
        ? `Reminder ${st.sos_reminders}/5 · Check the monitored room immediately.`
        : 'Assistance button pressed or triggered · Check the monitored room immediately.';
    }
    const heroSosBtn = $('heroSosBtn');
    const heroAckBtn = $('heroAckBtn');
    if (heroSosBtn) heroSosBtn.classList.toggle('hidden', Boolean(st.sos_active));
    if (heroAckBtn) heroAckBtn.classList.toggle('hidden', !st.sos_active);

    const lastAckLine = $('lastAckLine');
    if (lastAckLine) {
      if (st.last_sos_ack && !st.sos_active) {
        lastAckLine.textContent = `Last SOS acknowledged by ${st.last_sos_ack}`;
        lastAckLine.classList.remove('hidden');
      } else {
        lastAckLine.classList.add('hidden');
      }
    }

    const lastEl = $('lastUpdateText');
    if (lastEl) lastEl.textContent = `Updated: ${fmtTime(st.last_seen_at || st.updated_at)}`;

    const disp = presenceDisplay(st);
    const heroCard = $('heroCard');
    if (heroCard) heroCard.className = `hero-card ${disp.heroCls}`;
    const badge = $('presenceBadge');
    badge.textContent = disp.text;
    badge.className = `presence-state ${disp.cls}`;
    $('absenceStageText').textContent = disp.sub;

    const visitsEl = $('visitsTodayVal');
    if (visitsEl) visitsEl.textContent = String(st.visits_today ?? ov.todayStats?.visit_count ?? 0);

    // Hardware LED Status Mirror (Patent Section 5.10)
    const isPresent = st.presence_state === 'PRESENT';
    const isRec = Boolean(st.recording_active || state.sosRecording?.recording);
    const hasWarning = Boolean(st.sound_alert || (st.temperature_alert && st.temperature_alert > 0) || (st.bmp_available && Number(st.temperature_c) >= 35));
    const hasFault = !espOnline || st.sensor_status === 'OFFLINE' || st.sensor_status === 'SENSOR_ERROR' || !st.bmp_available;

    const ledG = $('ledGreenDot');
    const ledGTxt = $('ledGreenText');
    if (ledG && ledGTxt) {
      ledG.className = `led-bulb led-green ${isPresent ? 'on' : 'off'}`;
      ledGTxt.textContent = isPresent ? 'Steady · Presence Detected' : 'Off · Room Empty';
    }
    const ledY = $('ledYellowDot');
    const ledYTxt = $('ledYellowText');
    if (ledY && ledYTxt) {
      if (isRec) {
        ledY.className = 'led-bulb led-yellow fast-blink';
        ledYTxt.textContent = 'Fast Blink · Recording Audio';
      } else if (hasWarning) {
        ledY.className = 'led-bulb led-yellow on';
        ledYTxt.textContent = 'Steady · Active Warning';
      } else if (hasFault && espOnline) {
        ledY.className = 'led-bulb led-yellow slow-blink';
        ledYTxt.textContent = 'Slow Blink · Sensor Fault';
      } else if (!espOnline) {
        ledY.className = 'led-bulb led-yellow slow-blink';
        ledYTxt.textContent = 'Slow Blink · Device Offline';
      } else {
        ledY.className = 'led-bulb led-yellow off';
        ledYTxt.textContent = 'Off · System Normal';
      }
    }
    const ledR = $('ledRedDot');
    const ledRTxt = $('ledRedText');
    if (ledR && ledRTxt) {
      ledR.className = `led-bulb led-red ${st.sos_active ? 'fast-blink' : 'off'}`;
      ledRTxt.textContent = st.sos_active ? 'Fast Blink · SOS ACTIVE' : 'Off · No SOS';
    }

    // Adaptive Sound Monitor (Patent Section 5.5)
    const liveDb = Number(st.sound_dbfs ?? -120);
    const baseDb = Number(st.sound_baseline_dbfs ?? -65);
    const threshDb = Number(st.sound_threshold_dbfs ?? Math.max(baseDb + 20, -50));
    if ($('soundLiveVal')) $('soundLiveVal').textContent = liveDb > -119 ? `${liveDb.toFixed(1)} dBFS` : '-- dBFS';
    if ($('soundBaseVal')) $('soundBaseVal').textContent = baseDb > -119 ? `${baseDb.toFixed(1)} dBFS` : '-- dBFS';
    if ($('soundThreshVal')) $('soundThreshVal').textContent = `${threshDb.toFixed(1)} dBFS`;

    const clampPct = (db) => Math.max(0, Math.min(100, ((db + 90) / 90) * 100));
    if ($('dbMeterFill')) $('dbMeterFill').style.width = `${liveDb > -119 ? clampPct(liveDb).toFixed(1) : 0}%`;
    if ($('dbThreshMarker')) $('dbThreshMarker').style.left = `${clampPct(threshDb).toFixed(1)}%`;

    const mutedUntilMs = st.sound_muted_until ? Date.parse(st.sound_muted_until) : 0;
    const isMuted = mutedUntilMs > Date.now();
    const soundPill = $('soundAlertPill');
    if (soundPill) {
      if (st.sound_alert) {
        soundPill.textContent = 'LOUD SOUND';
        soundPill.className = 'pill pill-warn pill-sm';
      } else if (isMuted) {
        soundPill.textContent = 'Muted';
        soundPill.className = 'pill pill-subtle pill-sm';
      } else {
        soundPill.textContent = 'Normal';
        soundPill.className = 'pill pill-ok pill-sm';
      }
    }
    if ($('soundMuteStatus')) {
      if (isMuted) {
        const minsLeft = Math.max(1, Math.ceil((mutedUntilMs - Date.now()) / 60000));
        $('soundMuteStatus').textContent = `Sound alerts muted (${minsLeft}m left) · SOS & heat stay active`;
      } else {
        $('soundMuteStatus').textContent = 'Sound alerts active';
      }
    }
    if ($('unmuteBtn')) $('unmuteBtn').classList.toggle('hidden', !isMuted);

    // Environment & System Health (Patent Section 5.9)
    const tempC = Number(st.temperature_c ?? 0);
    const tempLevel = st.temperature_alert || (tempC >= 50 ? 2 : tempC >= 35 ? 1 : 0);
    $('tempVal').textContent = st.bmp_available ? `${tempC.toFixed(1)} °C` : 'N/A';
    if ($('pressureVal')) {
      $('pressureVal').textContent = st.bmp_available && st.pressure_hpa > 0
        ? `${Number(st.pressure_hpa).toFixed(1)} hPa`
        : 'N/A';
    }
    const tempPill = $('tempStatusPill');
    if (tempPill) {
      if (!st.bmp_available) {
        tempPill.textContent = 'BMP280 N/A';
        tempPill.className = 'pill pill-neutral pill-sm';
      } else if (tempLevel >= 2) {
        tempPill.textContent = 'CRITICAL ≥50°C';
        tempPill.className = 'pill pill-danger pill-sm';
      } else if (tempLevel === 1) {
        tempPill.textContent = 'HIGH ≥35°C';
        tempPill.className = 'pill pill-warn pill-sm';
      } else {
        tempPill.textContent = 'Normal';
        tempPill.className = 'pill pill-ok pill-sm';
      }
    }
    if ($('micStatusVal')) {
      $('micStatusVal').textContent = st.mic_ready ? (st.mic_calibrated ? 'Ready' : 'Calibrating') : (espOnline ? 'Standby' : '--');
    }
    if ($('wifiRssiVal')) {
      $('wifiRssiVal').textContent = st.wifi_rssi && st.wifi_rssi < 0 ? `${st.wifi_rssi} dBm` : (espOnline ? 'Connected' : '--');
    }
    $('ramQueueVal').textContent = `${st.ram_queue_pending || 0}/16`;

    const isUnknownZone = !st.current_zone || st.current_zone === 'unknown' || st.current_zone === 'none';
    if ($('currentZoneText')) {
      $('currentZoneText').textContent = st.presence_state === 'ABSENT'
        ? 'Empty'
        : isUnknownZone
          ? 'Detected'
          : (st.current_zone_name || zoneLabel(st.current_zone));
    }
    if ($('distanceText')) {
      $('distanceText').textContent = (st.distance_valid && st.presence_state !== 'ABSENT')
        ? `~${st.last_distance_cm} cm`
        : '--';
    }

    const isCritTemp = st.bmp_available && (st.temperature_alert >= 2 || Number(st.temperature_c) >= 50);
    if ((st.sos_active && !state.prevSosActive) || (isCritTemp && !state.prevTempCrit)) {
      playEmergencyChime();
    }
    state.prevSosActive = Boolean(st.sos_active);
    state.prevTempCrit = Boolean(isCritTemp);
    const settingsDistEl = $('settingsLiveDist');
    if (settingsDistEl) {
      settingsDistEl.textContent = st.distance_valid
        ? `~${st.last_distance_cm} cm (${Number(st.last_distance_m).toFixed(2)} m)`
        : 'Digital OUT1 Mode (Distance not used)';
    }

    const uartSec = $('uartZoneSection');
    if (uartSec) uartSec.classList.toggle('hidden', !st.distance_valid);

    renderLiveDurations();
    if ($('confidenceVal')) $('confidenceVal').textContent = st.distance_valid ? `${st.confidence}%` : '--';
    $('humidityVal').textContent = st.bmp_available
      ? (st.humidity_available ? `${Number(st.humidity_pct).toFixed(1)} %` : 'N/A')
      : 'N/A';
    renderAudioUi();

    // Live radial distance meter (if present in DOM)
    const bar = $('liveRadarBar');
    if (!bar) return;
    const zones = ov.zones || [];
    const maxZone = Math.max(200, ...zones.filter((z) => z.enabled).map((z) => Number(z.maximum_distance_cm) || 0));
    const maxRange = Math.min(1200, Math.ceil((maxZone + 50) / 50) * 50);
    if ($('liveRadarMidLabel')) $('liveRadarMidLabel').textContent = `${Math.round(maxRange / 2)} cm`;
    if ($('liveRadarMaxLabel')) $('liveRadarMaxLabel').textContent = `${maxRange} cm`;
    const marker = $('liveRadarMarker');
    const legend = $('liveRadarLegend');
    bar.querySelectorAll('.live-radar-seg').forEach((el) => el.remove());
    if (legend) legend.innerHTML = '';

    for (const z of zones) {
      if (!z.enabled) continue;
      const min = Math.max(0, Number(z.minimum_distance_cm) || 0);
      const max = Math.max(min, Number(z.maximum_distance_cm) || 0);
      const seg = document.createElement('div');
      seg.className = 'live-radar-seg';
      seg.style.left = `${(min / maxRange) * 100}%`;
      seg.style.width = `${Math.max(1, ((max - min) / maxRange) * 100)}%`;
      seg.style.background = z.color || '#6366f1';
      seg.title = `${z.zone_name}: ${min}–${max} cm`;
      bar.insertBefore(seg, marker);

      if (legend) {
        const chip = document.createElement('span');
        chip.className = 'legend-chip';
        chip.innerHTML = `<span class="legend-dot" style="background:${escapeHtml(z.color || '#6366f1')}"></span>${escapeHtml(z.zone_name)}`;
        legend.appendChild(chip);
      }
    }
    if (st.distance_valid && (st.presence_state === 'PRESENT' || st.presence_state === 'TEMPORARILY_ABSENT')) {
      const pct = Math.min(99, Math.max(1, (Number(st.last_distance_cm) / maxRange) * 100));
      marker.style.left = `${pct.toFixed(1)}%`;
      marker.classList.remove('hidden');
      $('liveRadarDistLabel').textContent = `Target: ~${st.last_distance_cm} cm`;
    } else {
      marker.classList.add('hidden');
      $('liveRadarDistLabel').textContent = 'Target: --';
    }

    // Zone visualization stack
    const zoneMap = $('zoneMap');
    if (!zoneMap) return;
    const zoneStatsMap = new Map((ov.todayStats?.zones || []).map((z) => [z.zone_id, z]));
    zoneMap.innerHTML = '';

    for (const z of zones) {
      const active = z.enabled && st.presence_state === 'PRESENT' && st.current_zone === z.zone_id;
      const zStat = zoneStatsMap.get(z.zone_id);
      const div = document.createElement('div');
      div.className = `zone-slot ${active ? 'active' : ''} ${z.enabled ? '' : 'disabled'}`;
      div.style.setProperty('--zone-color', z.color || '#6366f1');
      div.innerHTML = `
        <div class="zone-slot-left">
          <div class="zone-slot-icon">${zoneIconSvg(z.icon)}</div>
          <div>
            <div class="zone-slot-name">${escapeHtml(z.zone_name)}</div>
            <div class="zone-slot-range">${z.minimum_distance_cm}–${z.maximum_distance_cm} cm · Today ${fmtDur(zStat ? zStat.total_duration_sec : 0)}</div>
          </div>
        </div>
        <span class="zone-slot-badge">${!z.enabled ? 'OFF' : active ? 'PRESENT' : 'EMPTY'}</span>
      `;
      zoneMap.appendChild(div);
    }

    if (st.presence_state === 'PRESENT' && isUnknownZone) {
      const unk = document.createElement('div');
      unk.className = 'zone-slot active';
      unk.style.setProperty('--zone-color', '#818cf8');
      unk.innerHTML = `
        <div class="zone-slot-left">
          <div class="zone-slot-icon">${zoneIconSvg('zone')}</div>
          <div>
            <div class="zone-slot-name">Unassigned / Transitioning</div>
            <div class="zone-slot-range">Distance outside configured zone ranges</div>
          </div>
        </div>
        <span class="zone-slot-badge">ACTIVE</span>
      `;
      zoneMap.appendChild(unk);
    }
  }

  function describeEvent(ev) {
    const cur = zoneLabel(ev.current_zone);
    const prev = zoneLabel(ev.previous_zone);
    const map = {
      person_entered: { text: 'Entered room', dot: 'ev-dot-ok' },
      presence_detected: { text: 'Presence confirmed', dot: 'ev-dot-ok' },
      presence_lost: { text: 'Detection interrupted', dot: 'ev-dot-warn' },
      temporary_absence_started: { text: 'Temporary absence started', dot: 'ev-dot-warn' },
      person_left: { text: 'Left room', dot: 'ev-dot-muted' },
      person_returned: { text: 'Returned to room', dot: 'ev-dot-ok' },
      zone_entered: { text: `Entered ${cur}`, dot: 'ev-dot-accent' },
      zone_changed: { text: `Moved: ${prev} → ${cur}`, dot: 'ev-dot-accent' },
      zone_exited: { text: `Exited ${prev}`, dot: 'ev-dot-muted' },
      absence_duration_updated: { text: `Away (${fmtDur(ev.duration_sec)})`, dot: 'ev-dot-muted' },
      sensor_online: { text: 'Radar sensor online', dot: 'ev-dot-ok' },
      sensor_offline: { text: 'Radar sensor offline', dot: 'ev-dot-bad' },
      sensor_error: { text: 'Radar sensor fault', dot: 'ev-dot-bad' },
      device_online: { text: 'Device connected', dot: 'ev-dot-ok' },
      device_offline: { text: 'Device offline', dot: 'ev-dot-bad' },
      sos_triggered: { text: 'SOS Emergency Triggered', dot: 'ev-dot-bad' },
      sos_acknowledged: { text: 'SOS Acknowledged by Caregiver', dot: 'ev-dot-ok' },
      sos_cleared: { text: 'SOS Cleared Locally', dot: 'ev-dot-ok' },
      loud_sound_detected: { text: 'Sustained Loud Sound Detected', dot: 'ev-dot-warn' },
      temperature_warning: { text: 'High Room Temperature (≥35°C)', dot: 'ev-dot-warn' },
      temperature_critical: { text: 'CRITICAL Temp / Fire Risk (≥50°C)', dot: 'ev-dot-bad' },
      temperature_rapid_rise: { text: 'Rapid Temperature Rise (+4°C/min)', dot: 'ev-dot-warn' },
      temperature_normal: { text: 'Temperature Back to Normal', dot: 'ev-dot-ok' },
      sensor_fault: { text: 'Hardware Sensor Fault', dot: 'ev-dot-bad' },
      sensor_recovered: { text: 'Sensor Recovered', dot: 'ev-dot-ok' },
      sound_muted: { text: 'Sound Alerts Muted', dot: 'ev-dot-muted' },
      sound_unmuted: { text: 'Sound Alerts Resumed', dot: 'ev-dot-ok' }
    };
    return map[ev.event_type] || { text: ev.event_type, dot: 'ev-dot-muted' };
  }

  function renderTimeline(events) {
    const ul = $('timelineList');
    ul.innerHTML = '';
    if (!events || events.length === 0) {
      ul.innerHTML = '<li class="timeline-item"><span class="muted">No activity events match this filter.</span></li>';
      return;
    }
    for (const ev of events) {
      const li = document.createElement('li');
      li.className = 'timeline-item';
      const desc = describeEvent(ev);
      const distInfo = ev.distance_valid ? `~${ev.distance_cm} cm` : '';
      const durInfo = ev.duration_sec > 0 ? (distInfo ? ` · ${fmtDur(ev.duration_sec)}` : fmtDur(ev.duration_sec)) : '';
      li.innerHTML = `
        <span class="ev-dot ${desc.dot}"></span>
        <span class="timeline-time">${fmtShortTime(ev.server_received_at)}</span>
        <span class="timeline-main"><strong>${escapeHtml(desc.text)}</strong></span>
        <span class="timeline-meta">${escapeHtml(distInfo + durInfo)}</span>
      `;
      ul.appendChild(li);
    }
  }

  async function refreshEvents() {
    const date = $('eventDateFilter').value;
    const type = $('eventTypeFilter').value;
    const qs = new URLSearchParams({ type, limit: '80' });
    if (date) qs.set('date', date);
    const data = await api(`/api/dashboard/events?${qs.toString()}`);
    renderTimeline(data.events);
  }

  async function refreshSosRecordings() {
    const box = $('sosRecordingsList');
    if (!box) return;
    try {
      const data = await api('/api/dashboard/sos-recordings?limit=15');
      const list = data.recordings || [];
      const delAllBtn = $('deleteAllSosRecBtn');
      if (delAllBtn) delAllBtn.classList.toggle('hidden', list.length === 0);
      if (list.length === 0) {
        box.innerHTML = '<div class="muted small">No recorded voice clips saved.</div>';
        return;
      }
      box.innerHTML = list.map((r) => {
        const tgBadge = r.telegram_sent
          ? '<span class="pill pill-ok pill-sm">Sent to Telegram</span>'
          : `<span class="pill pill-warn pill-sm" title="${escapeHtml(r.telegram_error || '')}">Temporary Clip</span>`;
        const src = r.trigger_source === 'device_sos'
          ? 'Device SOS'
          : r.trigger_source === 'loud_sound'
            ? 'Sustained Loud Sound'
            : 'Caregiver SOS';
        const kb = Math.max(1, Math.round((r.byte_size || 0) / 1024));
        let ttlText = '';
        if (r.expires_at) {
          const minsLeft = Math.max(0, Math.ceil((Date.parse(r.expires_at) - Date.now()) / 60000));
          ttlText = minsLeft > 0 ? ` · Auto-deletes in ${minsLeft}m` : ' · Expiring';
        }
        return `
          <div class="sos-rec-item">
            <div class="sos-rec-top">
              <div>
                <strong>${escapeHtml(src)} · ${r.duration_sec}s</strong>
                <span class="muted small"> · ${fmtTime(r.started_at)} · ${kb} KB${ttlText}</span>
              </div>
              <div style="display:flex;gap:6px;align-items:center">
                ${tgBadge}
                <a class="btn btn-ghost btn-sm" href="/api/dashboard/sos-recordings/${r.id}/audio" download="clip-${r.id}.wav">WAV</a>
                <button class="btn btn-danger btn-xs del-rec-btn" data-rec-id="${r.id}" type="button">Delete</button>
              </div>
            </div>
            <audio class="sos-rec-audio" controls preload="none" src="/api/dashboard/sos-recordings/${r.id}/audio"></audio>
          </div>
        `;
      }).join('');
      box.querySelectorAll('.del-rec-btn').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const id = btn.getAttribute('data-rec-id');
          await api(`/api/dashboard/sos-recordings/${id}`, { method: 'DELETE' }).catch(() => {});
          refreshSosRecordings().catch(() => {});
        });
      });
    } catch {
      box.innerHTML = '<div class="muted small">Unable to load SOS recordings.</div>';
    }
  }

  function renderActivitySvg(buckets) {
    const box = $('activityChart');
    if (!buckets || buckets.length === 0) {
      box.innerHTML = '<p class="muted small">No data for this window.</p>';
      return;
    }
    const rawMax = Math.max(10, ...buckets.map((b) => b.room_minutes));
    const maxMin = Math.ceil(rawMax / 10) * 10;
    const midMin = Math.round(maxMin / 2);
    const w = 680;
    const h = 196;
    const padL = 38;
    const padT = 16;
    const padB = 28;
    const plotW = w - padL - 12;
    const plotH = h - padT - padB;
    const stepW = plotW / buckets.length;
    const barW = Math.min(44, Math.max(10, Math.floor(stepW) - 6));

    let bars = '';
    buckets.forEach((b, i) => {
      const x = padL + i * stepW + (stepW - barW) / 2;
      const bh = Math.round((b.room_minutes / maxMin) * plotH);
      const y = padT + (plotH - bh);
      const showLabel = buckets.length <= 7 || i % 3 === 0;
      bars += `<rect x="${x.toFixed(1)}" y="${y}" width="${barW}" height="${bh}" rx="4" fill="url(#barGrad)" opacity="0.92">
        <title>${b.label}: ${b.room_minutes} min (${b.events} events)</title>
      </rect>`;
      if (showLabel) {
        bars += `<text x="${(x + barW / 2).toFixed(1)}" y="${h - 7}" text-anchor="middle" fill="#64748b" font-size="11">${b.label}</text>`;
      }
    });

    box.innerHTML = `
      <svg viewBox="0 0 ${w} ${h}" width="100%" role="img" aria-label="Room activity chart">
        <defs>
          <linearGradient id="barGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#4f46e5"/>
            <stop offset="100%" stop-color="#059669"/>
          </linearGradient>
        </defs>
        <line x1="${padL}" y1="${padT}" x2="${w - 10}" y2="${padT}" stroke="rgba(15,23,42,0.08)" stroke-dasharray="3 3" />
        <line x1="${padL}" y1="${padT + plotH / 2}" x2="${w - 10}" y2="${padT + plotH / 2}" stroke="rgba(15,23,42,0.08)" stroke-dasharray="3 3" />
        <line x1="${padL}" y1="${padT + plotH}" x2="${w - 10}" y2="${padT + plotH}" stroke="rgba(15,23,42,0.18)" />
        <text x="${padL - 6}" y="${padT + 4}" text-anchor="end" fill="#64748b" font-size="11">${maxMin}m</text>
        <text x="${padL - 6}" y="${padT + plotH / 2 + 4}" text-anchor="end" fill="#64748b" font-size="11">${midMin}m</text>
        <text x="${padL - 6}" y="${padT + plotH + 3}" text-anchor="end" fill="#64748b" font-size="11">0</text>
        ${bars}
      </svg>
    `;
  }

  async function refreshStats() {
    const date = $('statsDateInput').value || todayDateStr();
    const range = state.statsRange;
    const [stats, sessData] = await Promise.all([
      api(`/api/dashboard/stats?range=${range}&date=${encodeURIComponent(date)}`),
      api(`/api/dashboard/sessions?date=${encodeURIComponent(date)}&limit=30`)
    ]);

    $('kpiRoomTime').textContent = fmtDur(stats.total_room_time_sec);
    $('kpiVisits').textContent = String(stats.visit_count);
    $('kpiExits').textContent = String(stats.exit_count);
    $('kpiAvgSession').textContent = fmtDur(stats.avg_session_sec);
    $('kpiTotalAbsence').textContent = fmtDur(stats.total_absence_sec);
    $('kpiLongestAbsence').textContent = fmtDur(stats.longest_absence_sec);
    $('timelineChartTitle').textContent = range === 'weekly' ? 'Daily Room Activity (7 Days)' : 'Hourly Room Activity';

    renderActivitySvg(stats.timeline_buckets);

    const totalZoneSec = Math.max(1, stats.zones.reduce((acc, z) => acc + Number(z.total_duration_sec || 0), 0));
    const barsEl = $('zoneBars');
    barsEl.innerHTML = '';
    for (const z of stats.zones) {
      const pct = Math.min(100, Math.round((z.total_duration_sec / totalZoneSec) * 100));
      const row = document.createElement('div');
      row.className = 'zbar-row';
      row.innerHTML = `
        <div class="zbar-top">
          <span class="zbar-name"><span class="legend-dot" style="background:${escapeHtml(z.color)}"></span>${escapeHtml(z.zone_name)}</span>
          <span class="muted">${fmtDur(z.total_duration_sec)} · ${pct}% (${z.visit_count})</span>
        </div>
        <div class="zbar-track">
          <div class="zbar-fill" style="width:${pct}%;background:${escapeHtml(z.color)}"></div>
        </div>
      `;
      barsEl.appendChild(row);
    }

    const hasZoneActivity = (stats.zones || []).some((z) => z.visit_count > 0 || z.total_duration_sec > 0);
    if ($('zoneStatsCard')) $('zoneStatsCard').classList.toggle('hidden', !hasZoneActivity);

    const zTable = $('zoneStatsTable');
    zTable.innerHTML = stats.zones.map((z) => `
      <tr>
        <td><span class="zbar-name"><span class="legend-dot" style="background:${escapeHtml(z.color)}"></span>${escapeHtml(z.zone_name)}</span></td>
        <td class="num">${fmtDur(z.total_duration_sec)}</td>
        <td class="num">${z.visit_count}</td>
        <td class="num">${fmtDur(z.avg_duration_sec)}</td>
        <td class="num">${fmtDur(z.longest_visit_sec)}</td>
        <td class="num">${z.last_visit_at ? fmtShortTime(z.last_visit_at) : '--'}</td>
      </tr>
    `).join('');

    const sTable = $('sessionsTable');
    const sessions = sessData.sessions || [];
    sTable.innerHTML = sessions.length
      ? sessions.map((s) => `
          <tr>
            <td>${fmtShortTime(s.entry_time)}</td>
            <td>${s.exit_time ? fmtShortTime(s.exit_time) : '<span class="pill pill-ok pill-sm">Active</span>'}</td>
            <td class="num">${s.exit_time ? fmtDur(s.duration_seconds) : 'Live'}</td>
            <td>${escapeHtml(zoneLabel(s.initial_zone))} (${s.initial_distance_cm} cm)</td>
            <td>${escapeHtml(zoneLabel(s.last_zone))}</td>
          </tr>
        `).join('')
      : '<tr><td colspan="5" class="muted">No room sessions recorded for this date.</td></tr>';
  }

  function renderConfigEditor() {
    const ov = state.overview;
    if (!ov) return;
    state.zonesDraft = (ov.zones || []).map((z) => ({ ...z }));
    renderZoneEditorRows();

    const tr = ov.tracking;
    if (tr) {
      $('setPresenceConf').value = tr.presence_confirmation_seconds;
      $('setAbsenceConf').value = tr.absence_confirmation_seconds;
      $('setTempStage').value = tr.temp_absence_stage_seconds;
      $('setAwayStage').value = tr.possibly_away_stage_seconds;
      $('setZoneConf').value = tr.zone_confirmation_seconds;
      $('setHysteresis').value = tr.zone_hysteresis_cm;
      $('setStatusInterval').value = tr.status_update_interval_seconds;
    }
    $('configVersionBadge').textContent = `Config v${ov.device.config_version}`;
  }

  function renderZoneRuler() {
    const ruler = $('zoneRuler');
    if (!ruler) return;
    ruler.innerHTML = '';
    const maxZone = Math.max(200, ...state.zonesDraft.filter((z) => z.enabled).map((z) => Number(z.maximum_distance_cm) || 0));
    const maxRange = Math.min(1200, Math.ceil((maxZone + 50) / 50) * 50);
    if ($('rulerMidTick')) $('rulerMidTick').textContent = `${Math.round(maxRange / 2)} cm`;
    if ($('rulerMaxTick')) $('rulerMaxTick').textContent = `${maxRange} cm`;
    for (const z of state.zonesDraft) {
      if (!z.enabled) continue;
      const min = Math.max(0, Number(z.minimum_distance_cm) || 0);
      const max = Math.max(min, Number(z.maximum_distance_cm) || 0);
      const leftPct = (min / maxRange) * 100;
      const widthPct = ((max - min) / maxRange) * 100;
      const seg = document.createElement('div');
      seg.className = 'ruler-seg';
      seg.style.left = `${leftPct}%`;
      seg.style.width = `${Math.max(1, widthPct)}%`;
      seg.style.background = z.color || '#6366f1';
      seg.title = `${z.zone_name}: ${min}–${max} cm`;
      seg.textContent = widthPct > 10 ? z.zone_name : '';
      ruler.appendChild(seg);
    }
  }

  function renderZoneEditorRows() {
    const list = $('zoneConfigList');
    list.innerHTML = '';
    state.zonesDraft.forEach((z, idx) => {
      const row = document.createElement('div');
      row.className = 'zone-edit-card';
      row.innerHTML = `
        <div class="zone-edit-top">
          <label class="zfield">
            <span>Name</span>
            <input data-k="zone_name" data-i="${idx}" type="text" placeholder="Zone Name" value="${escapeHtml(z.zone_name)}">
          </label>
          <label class="zfield">
            <span>ID</span>
            <input data-k="zone_id" data-i="${idx}" type="text" placeholder="id" value="${escapeHtml(z.zone_id)}">
          </label>
          <label class="zfield">
            <span>Color</span>
            <input data-k="color" data-i="${idx}" type="color" value="${escapeHtml(z.color || '#6366f1')}">
          </label>
          <label class="zone-toggle">
            <input data-k="enabled" data-i="${idx}" type="checkbox" ${z.enabled ? 'checked' : ''}> Active
          </label>
          <button data-del="${idx}" class="btn btn-danger btn-sm" type="button" title="Remove zone">Remove</button>
        </div>
        <div class="zone-edit-bottom">
          <label class="zfield">
            <span>Min (cm)</span>
            <input data-k="minimum_distance_cm" data-i="${idx}" type="number" min="0" max="1200" value="${z.minimum_distance_cm}">
          </label>
          <label class="zfield">
            <span>Max (cm)</span>
            <input data-k="maximum_distance_cm" data-i="${idx}" type="number" min="1" max="1200" value="${z.maximum_distance_cm}">
          </label>
          <label class="zfield">
            <span>Icon</span>
            <select data-k="icon" data-i="${idx}">
              ${['bed', 'sofa', 'chair', 'door', 'desk', 'zone'].map((ic) => `<option value="${ic}" ${z.icon === ic ? 'selected' : ''}>${ic}</option>`).join('')}
            </select>
          </label>
        </div>
      `;
      list.appendChild(row);
    });

    list.querySelectorAll('input, select').forEach((el) => {
      el.addEventListener('change', (e) => {
        const i = Number(e.target.dataset.i);
        const k = e.target.dataset.k;
        if (k === 'enabled') state.zonesDraft[i][k] = e.target.checked;
        else if (k === 'minimum_distance_cm' || k === 'maximum_distance_cm') state.zonesDraft[i][k] = Number(e.target.value);
        else state.zonesDraft[i][k] = e.target.value;
        renderZoneRuler();
      });
    });

    list.querySelectorAll('[data-del]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        const i = Number(e.target.dataset.del);
        if (state.zonesDraft.length <= 1) return;
        state.zonesDraft.splice(i, 1);
        renderZoneEditorRows();
      });
    });

    renderZoneRuler();
  }

  function showStatusMsg(elId, text, ok) {
    const el = $(elId);
    el.textContent = text;
    el.className = `status-msg ${ok ? 'ok' : 'err'}`;
    el.classList.remove('hidden');
  }

  function makeBiquad(type, freq, fs, q = 0.7071) {
    const w0 = (2 * Math.PI * freq) / fs;
    const cosW = Math.cos(w0);
    const alpha = Math.sin(w0) / (2 * q);
    let b0, b1, b2;
    if (type === 'highpass') {
      b0 = (1 + cosW) / 2; b1 = -(1 + cosW); b2 = (1 + cosW) / 2;
    } else {
      b0 = (1 - cosW) / 2; b1 = 1 - cosW; b2 = (1 - cosW) / 2;
    }
    const a0 = 1 + alpha;
    return {
      b0: b0 / a0, b1: b1 / a0, b2: b2 / a0,
      a1: (-2 * cosW) / a0, a2: (1 - alpha) / a0,
      x1: 0, x2: 0, y1: 0, y2: 0
    };
  }

  function stepBiquad(f, x) {
    const y = f.b0 * x + f.b1 * f.x1 + f.b2 * f.x2 - f.a1 * f.y1 - f.a2 * f.y2;
    f.x2 = f.x1; f.x1 = x; f.y2 = f.y1; f.y1 = y;
    return y;
  }

  function applyAudioFilterRouting() {
    const a = state.audio;
    if (!a.ctx || !a.procNode || !a.gainNode || !a.postLp) return;
    try { a.procNode.disconnect(); } catch {}
    if (a.filterEnabled) {
      a.procNode.connect(a.postLp);
    } else {
      a.procNode.connect(a.gainNode);
    }
  }

  function ensureAudioContext() {
    const a = state.audio;
    if (!a.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      a.ctx = new AudioCtx({ sampleRate: 16000 });
      a.gainNode = a.ctx.createGain();
      a.analyser = a.ctx.createAnalyser();
      a.analyser.fftSize = 512;
      a.gainNode.gain.value = a.muted ? 0 : a.gain;
      a.gainNode.connect(a.analyser);
      a.analyser.connect(a.ctx.destination);

      // Gentle 3.4 kHz post-LPF smooths any gate transitions without compressor makeup-gain hiss
      const postLp = a.ctx.createBiquadFilter();
      postLp.type = 'lowpass';
      postLp.frequency.value = 3400;
      postLp.Q.value = 0.707;
      postLp.connect(a.gainNode);
      a.postLp = postLp;

      // In-processor 24 dB/oct voice bandpass (220 Hz - 3.4 kHz)
      const fs = a.ctx.sampleRate;
      const hp1 = makeBiquad('highpass', 220, fs);
      const hp2 = makeBiquad('highpass', 220, fs);
      const lp1 = makeBiquad('lowpass', 3400, fs);
      const lp2 = makeBiquad('lowpass', 3400, fs);

      // Continuous gapless ring-buffer audio processor sized for internet WS jitter
      const proc = a.ctx.createScriptProcessor(1024, 0, 1);
      const mask = a.ring.length - 1;
      const PREBUF_SAMPLES = 4800; // 300 ms initial jitter margin
      const MAX_LAG_SAMPLES = 14400; // 900 ms upper cap
      proc.onaudioprocess = (ev) => {
        const out = ev.outputBuffer.getChannelData(0);
        if (!a.wantListen) {
          out.fill(0);
          return;
        }
        const avail = a.writeIdx - a.readPos;
        if (!a.playingReady) {
          if (avail < PREBUF_SAMPLES) {
            out.fill(0);
            return;
          }
          a.playingReady = true;
        }
        let trimmed = false;
        if (avail > MAX_LAG_SAMPLES) {
          a.readPos = a.writeIdx - PREBUF_SAMPLES;
          trimmed = true;
        }
        const step = 16000 / a.ctx.sampleRate;
        if ((a.writeIdx - a.readPos) < out.length * step + 2) {
          a.playingReady = false;
          for (let i = 0; i < out.length; i++) {
            a.lastSample *= 0.88;
            out[i] = a.lastSample;
          }
          return;
        }

        let sumSq = 0;
        for (let i = 0; i < out.length; i++) {
          const idx0 = Math.floor(a.readPos);
          const frac = a.readPos - idx0;
          const s0 = a.ring[idx0 & mask];
          const s1 = a.ring[(idx0 + 1) & mask];
          let s = s0 + frac * (s1 - s0);
          if (a.filterEnabled) {
            s = stepBiquad(hp1, s);
            s = stepBiquad(hp2, s);
            s = stepBiquad(lp1, s);
            s = stepBiquad(lp2, s);
          }
          if (trimmed && i < 64) {
            const blend = i / 64;
            s = a.lastSample * (1 - blend) + s * blend;
          }
          out[i] = s;
          sumSq += s * s;
          a.readPos += step;
        }

        if (a.filterEnabled) {
          const rms = Math.sqrt(sumSq / out.length);
          if (rms < a.noiseFloor) a.noiseFloor = 0.85 * a.noiseFloor + 0.15 * rms;
          else a.noiseFloor = 0.995 * a.noiseFloor + 0.005 * rms;
          a.noiseFloor = Math.min(0.12, Math.max(0.0015, a.noiseFloor));

          const gateThresh = Math.max(0.008, a.noiseFloor * 1.75);
          if (rms >= gateThresh) a.holdBlocks = 4;
          else if (a.holdBlocks > 0) a.holdBlocks--;
          const targetGate = (a.holdBlocks > 0) ? 1.0 : 0.32;
          for (let i = 0; i < out.length; i++) {
            const coef = (targetGate > a.gateEnv) ? 0.015 : 0.0015;
            a.gateEnv += coef * (targetGate - a.gateEnv);
            out[i] *= a.gateEnv;
          }
        } else {
          a.gateEnv = 1.0;
        }
        a.lastSample = out[out.length - 1];
      };
      a.procNode = proc;
      applyAudioFilterRouting();
    }
    if (a.ctx.state === 'suspended') {
      a.ctx.resume().catch(() => {});
    }
  }

  function drawAudioCanvas() {
    const canvas = $('audioCanvas');
    if (!canvas) return;
    const ctx2d = canvas.getContext('2d');
    const w = canvas.width;
    const h = canvas.height;
    ctx2d.clearRect(0, 0, w, h);

    ctx2d.strokeStyle = 'rgba(15, 23, 42, 0.14)';
    ctx2d.lineWidth = 1;
    ctx2d.beginPath();
    ctx2d.moveTo(0, h / 2);
    ctx2d.lineTo(w, h / 2);
    ctx2d.stroke();

    const a = state.audio;
    if (a.wantListen && a.analyser) {
      const data = new Uint8Array(a.analyser.fftSize);
      a.analyser.getByteTimeDomainData(data);
      ctx2d.strokeStyle = a.filterEnabled ? '#059669' : '#4f46e5';
      ctx2d.lineWidth = 2;
      ctx2d.beginPath();
      const step = w / data.length;
      for (let i = 0; i < data.length; i++) {
        const v = (data[i] - 128) / 128.0;
        const y = h / 2 + v * (h * 0.42);
        if (i === 0) ctx2d.moveTo(0, y);
        else ctx2d.lineTo(i * step, y);
      }
      ctx2d.stroke();
      a.rafId = requestAnimationFrame(drawAudioCanvas);
    } else {
      a.rafId = null;
    }
  }

  function pushPcm16Frame(arrayBuf) {
    const a = state.audio;
    if (!a.wantListen || !a.ctx || arrayBuf.byteLength < 2) return;
    const samples = new Int16Array(arrayBuf);
    const mask = a.ring.length - 1;
    let sumSq = 0;
    for (let i = 0; i < samples.length; i++) {
      const f = samples[i] / 32768.0;
      a.ring[a.writeIdx & mask] = f;
      a.writeIdx++;
      sumSq += f * f;
    }
    const rms = Math.sqrt(sumSq / samples.length);
    a.liveDbfs = rms > 1e-6 ? 20 * Math.log10(rms) : -120;
    $('audioLiveDb').textContent = `${a.liveDbfs.toFixed(0)} dBFS`;
  }

  function startAudioFeed() {
    const a = state.audio;
    a.wantListen = true;
    a.writeIdx = 0;
    a.readPos = 0;
    a.playingReady = false;
    a.ring.fill(0);
    ensureAudioContext();
    if (!a.rafId) drawAudioCanvas();
    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
      state.ws.send(JSON.stringify({ type: 'audio_subscribe', enabled: true }));
    }
    renderAudioUi();
  }

  function stopAudioFeed(notifyWs = true) {
    const a = state.audio;
    a.wantListen = false;
    a.streaming = false;
    a.liveDbfs = null;
    a.playingReady = false;
    a.writeIdx = 0;
    a.readPos = 0;
    if (a.rafId) { cancelAnimationFrame(a.rafId); a.rafId = null; }
    drawAudioCanvas();
    if (notifyWs && state.ws && state.ws.readyState === WebSocket.OPEN) {
      state.ws.send(JSON.stringify({ type: 'audio_subscribe', enabled: false }));
    }
    renderAudioUi();
  }

  async function connectWebSocket() {
    if (state.ws) { try { state.ws.close(); } catch {} }
    let wsEndpoint = `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/ws`;
    try {
      const rt = await api('/api/config/runtime');
      state.wsEnabled = rt.wsEnabled !== false;
      renderAudioUi();
      renderSosRecordingUi();
      if (!state.wsEnabled) {
        if (state.pollTimer) clearInterval(state.pollTimer);
        state.pollTimer = setInterval(() => loadOverview(false).catch(() => {}), 4000);
        return;
      }
      if (rt.wsRelayUrl) {
        const tokRes = await api('/api/auth/ws-token');
        const relayBase = rt.wsRelayUrl.replace(/^http/i, 'ws').replace(/\/+$/, '');
        wsEndpoint = `${relayBase}/ws?token=${encodeURIComponent(tokRes.token)}`;
      }
    } catch {}
    const ws = new WebSocket(wsEndpoint);
    ws.binaryType = 'arraybuffer';
    state.ws = ws;

    ws.onopen = () => {
      $('wsPill').className = 'status-dot dot-ok';
      if (state.audio.wantListen) {
        ws.send(JSON.stringify({ type: 'audio_subscribe', enabled: true }));
      }
    };

    ws.onmessage = (msg) => {
      if (msg.data instanceof ArrayBuffer) {
        pushPcm16Frame(msg.data);
        return;
      }
      try {
        const data = JSON.parse(msg.data);
        if (data.type === 'connected' && data.payload?.audio) {
          state.audio.deviceConnected = Boolean(data.payload.audio.device_connected);
          state.audio.streaming = Boolean(data.payload.audio.streaming);
          renderAudioUi();
        } else if (data.type === 'audio_status' && data.payload) {
          state.audio.deviceConnected = Boolean(data.payload.device_connected);
          state.audio.streaming = Boolean(data.payload.streaming);
          if (!state.audio.streaming) state.audio.liveDbfs = null;
          renderAudioUi();
          renderSosRecordingUi();
        } else if (data.type === 'sos_recording_status' && data.payload) {
          state.sosRecording = data.payload;
          renderSosRecordingUi();
        } else if (data.type === 'sos_recording_saved') {
          state.sosRecording = { recording: false };
          renderSosRecordingUi();
          refreshSosRecordings().catch(() => {});
        } else if (data.type === 'state_update' || data.type === 'device_offline') {
          if (state.overview && data.payload?.state) {
            state.overview.state = data.payload.state;
            state.stateReceivedAtMs = Date.now();
            renderLiveState();
          }
        } else if (data.type === 'activity_event') {
          if (state.overview && data.payload?.state) {
            state.overview.state = data.payload.state;
            state.stateReceivedAtMs = Date.now();
            renderLiveState();
          }
          refreshEvents().catch(() => {});
          refreshStats().catch(() => {});
        } else if (data.type === 'config_updated') {
          loadOverview(true).catch(() => {});
        }
      } catch {}
    };

    ws.onclose = () => {
      $('wsPill').className = 'status-dot dot-warn';
      state.audio.streaming = false;
      renderAudioUi();
      setTimeout(() => {
        if (!$('appView').classList.contains('hidden')) connectWebSocket();
      }, 4000);
    };
  }

  async function loadOverview(syncConfigForm = false) {
    const ov = await api('/api/dashboard/overview');
    state.overview = ov;
    state.stateReceivedAtMs = Date.now();
    const wsOpen = state.ws && state.ws.readyState === WebSocket.OPEN;
    if (ov.audio && !wsOpen) {
      state.audio.deviceConnected = Boolean(ov.audio.device_connected);
      state.audio.streaming = Boolean(ov.audio.streaming);
    }
    if (ov.sos_recording && !wsOpen) {
      state.sosRecording = ov.sos_recording;
    }
    renderLiveState();
    if (syncConfigForm) renderConfigEditor();
  }

  function escapeHtml(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  async function bootstrapApp() {
    showApp();
    $('eventDateFilter').value = todayDateStr();
    $('statsDateInput').value = todayDateStr();
    drawAudioCanvas();
    await loadOverview(true);
    await Promise.all([refreshEvents(), refreshStats(), refreshSosRecordings()]);
    connectWebSocket();
    if (state.pollTimer) clearInterval(state.pollTimer);
    state.pollTimer = setInterval(() => {
      const wsOpen = state.ws && state.ws.readyState === WebSocket.OPEN;
      if (!wsOpen) {
        loadOverview(false).catch(() => {});
        if (document.querySelector('.page.active')?.id === 'tab-activity') {
          refreshEvents().catch(() => {});
          refreshSosRecordings().catch(() => {});
        }
      }
    }, 5000);
    if (state.durationTimer) clearInterval(state.durationTimer);
    state.durationTimer = setInterval(renderLiveDurations, 1000);
  }

  // Live Audio Controls (if present)
  $('audioToggleBtn')?.addEventListener('click', () => {
    if (state.audio.wantListen) stopAudioFeed(true);
    else startAudioFeed();
  });

  $('audioFilterBtn')?.addEventListener('click', () => {
    state.audio.filterEnabled = !state.audio.filterEnabled;
    applyAudioFilterRouting();
    renderAudioUi();
  });

  $('audioMuteBtn')?.addEventListener('click', () => {
    state.audio.muted = !state.audio.muted;
    if (state.audio.gainNode) {
      state.audio.gainNode.gain.value = state.audio.muted ? 0 : state.audio.gain;
    }
    renderAudioUi();
  });

  $('audioVolume')?.addEventListener('input', (e) => {
    const pct = Number(e.target.value);
    state.audio.gain = pct / 100;
    if ($('audioVolLabel')) $('audioVolLabel').textContent = `${pct}%`;
    if (state.audio.gainNode && !state.audio.muted) {
      state.audio.gainNode.gain.value = state.audio.gain;
    }
  });

  // Event listeners
  $('loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('loginError').classList.add('hidden');
    try {
      await api('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({
          username: $('loginUsername').value.trim(),
          password: $('loginPassword').value
        })
      });
      await bootstrapApp();
    } catch (err) {
      $('loginError').textContent = err.message;
      $('loginError').classList.remove('hidden');
    }
  });

  $('logoutBtn').addEventListener('click', async () => {
    await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
    showLogin();
  });

  $('sosRecordBtn')?.addEventListener('click', async () => {
    const action = state.sosRecording?.recording ? 'stop' : 'start';
    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
      state.ws.send(JSON.stringify({ type: 'sos_record', action }));
      return;
    }
    try {
      const res = await api('/api/dashboard/sos-record', {
        method: 'POST',
        body: JSON.stringify({ action })
      });
      if (res.status) state.sosRecording = res.status;
      else if (action === 'stop') state.sosRecording = { recording: false };
      renderSosRecordingUi();
      if (action === 'stop') refreshSosRecordings().catch(() => {});
    } catch {}
  });

  $('refreshSosRecBtn')?.addEventListener('click', () => refreshSosRecordings().catch(() => {}));
  $('deleteAllSosRecBtn')?.addEventListener('click', async () => {
    await api('/api/dashboard/sos-recordings', { method: 'DELETE' }).catch(() => {});
    refreshSosRecordings().catch(() => {});
  });

  const applyActionState = (res) => {
    if (res?.state && state.overview) {
      state.overview.state = res.state;
      state.stateReceivedAtMs = Date.now();
      renderLiveState();
    }
  };

  const doAckSos = async () => {
    try {
      if (state.ws && state.ws.readyState === WebSocket.OPEN) {
        state.ws.send(JSON.stringify({ type: 'sos_ack' }));
        if (state.overview?.state) {
          state.overview.state.sos_active = 0;
          state.overview.state.sos_reminders = 0;
          renderLiveState();
        }
      } else {
        const res = await api('/api/dashboard/sos/ack', { method: 'POST' });
        applyActionState(res);
      }
      await loadOverview(false).catch(() => {});
      refreshEvents().catch(() => {});
    } catch {}
  };
  $('bannerAckBtn')?.addEventListener('click', doAckSos);
  $('heroAckBtn')?.addEventListener('click', doAckSos);
  $('heroSosBtn')?.addEventListener('click', async () => {
    try {
      if (state.ws && state.ws.readyState === WebSocket.OPEN) {
        state.ws.send(JSON.stringify({ type: 'sos_trigger' }));
        if (state.overview?.state) {
          state.overview.state.sos_active = 1;
          renderLiveState();
        }
      } else {
        const res = await api('/api/dashboard/sos/trigger', { method: 'POST' });
        applyActionState(res);
      }
      await loadOverview(false).catch(() => {});
      refreshEvents().catch(() => {});
    } catch {}
  });
  const doSoundMute = async (minutes) => {
    try {
      if (state.ws && state.ws.readyState === WebSocket.OPEN) {
        state.ws.send(JSON.stringify({ type: 'sound_mute', minutes }));
      } else {
        const res = await api('/api/dashboard/sound/mute', { method: 'POST', body: JSON.stringify({ minutes }) });
        applyActionState(res);
      }
      await loadOverview(false).catch(() => {});
      refreshEvents().catch(() => {});
    } catch {}
  };
  $('mute15Btn')?.addEventListener('click', () => doSoundMute(15));
  $('mute60Btn')?.addEventListener('click', () => doSoundMute(60));
  $('unmuteBtn')?.addEventListener('click', () => doSoundMute(0));

  $('eventDateFilter').addEventListener('change', () => refreshEvents().catch(() => {}));
  $('eventTypeFilter').addEventListener('change', () => refreshEvents().catch(() => {}));
  $('refreshEventsBtn').addEventListener('click', () => refreshEvents().catch(() => {}));

  $('rangeDailyBtn').addEventListener('click', () => {
    state.statsRange = 'daily';
    $('rangeDailyBtn').classList.add('active');
    $('rangeWeeklyBtn').classList.remove('active');
    refreshStats().catch(() => {});
  });
  $('rangeWeeklyBtn').addEventListener('click', () => {
    state.statsRange = 'weekly';
    $('rangeWeeklyBtn').classList.add('active');
    $('rangeDailyBtn').classList.remove('active');
    refreshStats().catch(() => {});
  });
  $('statsDateInput').addEventListener('change', () => refreshStats().catch(() => {}));

  $('addZoneBtn').addEventListener('click', () => {
    if (state.zonesDraft.length >= 8) {
      showStatusMsg('zoneConfigMsg', 'Maximum 8 zones supported.', false);
      return;
    }
    const lastMax = state.zonesDraft.reduce((m, z) => Math.max(m, Number(z.maximum_distance_cm) || 0), 0);
    state.zonesDraft.push({
      zone_id: `zone_${state.zonesDraft.length + 1}`,
      zone_name: `Zone ${state.zonesDraft.length + 1}`,
      minimum_distance_cm: Math.min(1199, lastMax + 1),
      maximum_distance_cm: Math.min(1200, lastMax + 100),
      icon: 'zone',
      color: '#06b6d4',
      enabled: true
    });
    renderZoneEditorRows();
  });

  $('saveZonesBtn').addEventListener('click', async () => {
    try {
      const data = await api('/api/config/zones', {
        method: 'PUT',
        body: JSON.stringify({ zones: state.zonesDraft })
      });
      state.overview.zones = data.zones;
      state.overview.device.config_version = data.config_version;
      renderConfigEditor();
      renderLiveState();
      showStatusMsg('zoneConfigMsg', `Zones saved (config v${data.config_version}). ESP32 will sync on next heartbeat.`, true);
    } catch (err) {
      showStatusMsg('zoneConfigMsg', err.message, false);
    }
  });

  $('trackingForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const payload = {
        presence_confirmation_seconds: Number($('setPresenceConf').value),
        absence_confirmation_seconds: Number($('setAbsenceConf').value),
        temp_absence_stage_seconds: Number($('setTempStage').value),
        possibly_away_stage_seconds: Number($('setAwayStage').value),
        zone_confirmation_seconds: Number($('setZoneConf').value),
        zone_hysteresis_cm: Number($('setHysteresis').value),
        status_update_interval_seconds: Number($('setStatusInterval').value)
      };
      const data = await api('/api/config/tracking', {
        method: 'PUT',
        body: JSON.stringify(payload)
      });
      state.overview.tracking = data.tracking;
      state.overview.device.config_version = data.config_version;
      $('configVersionBadge').textContent = `Config v${data.config_version}`;
      showStatusMsg('trackingMsg', `Settings saved (config v${data.config_version}). ESP32 will sync automatically.`, true);
    } catch (err) {
      showStatusMsg('trackingMsg', err.message, false);
    }
  });

  // Bottom Nav routing
  document.querySelectorAll('.bottom-nav-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.bottom-nav-item').forEach((b) => b.classList.remove('active'));
      document.querySelectorAll('.page').forEach((p) => p.classList.remove('active'));
      btn.classList.add('active');
      $(`tab-${btn.dataset.tab}`).classList.add('active');
      if (btn.dataset.tab === 'activity') refreshSosRecordings().catch(() => {});
      if (btn.dataset.tab === 'stats') refreshStats().catch(() => {});
      if (btn.dataset.tab === 'config') renderConfigEditor();
    });
  });

  // Boot check
  api('/api/auth/me')
    .then(() => bootstrapApp())
    .catch(() => showLogin());
})();
