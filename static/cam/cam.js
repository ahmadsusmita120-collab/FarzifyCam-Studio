/**
 * Farzify Cam PWA — iPhone 13 Pro & Android Wireless 4K 24fps WebRTC Camera Client
 * Uses HTTPS REST long-polling for signaling (100% immune to iOS Safari wss:// self-signed cert blocks)
 * and WebRTC RTCDataChannel for sub-2ms bidirectional studio remote control.
 */
(() => {
  'use strict';

  const params = new URLSearchParams(location.search);
  const ROOM = params.get('room') || 'main';

  const el = {
    video: document.getElementById('localVideo'),
    tallyBorder: document.getElementById('tallyBorder'),
    statusPill: document.getElementById('statusPill'),
    statusText: document.getElementById('statusText'),
    recBadge: document.getElementById('recBadge'),
    recTimer: document.getElementById('recTimer'),
    telemetryText: document.getElementById('telemetryText'),
    oledBtn: document.getElementById('oledBtn'),
    torchBtn: document.getElementById('torchBtn'),
    settingsToggleBtn: document.getElementById('settingsToggleBtn'),
    startOverlay: document.getElementById('startOverlay'),
    startCamBtn: document.getElementById('startCamBtn'),
    startError: document.getElementById('startError'),
    initRes: document.getElementById('initRes'),
    initFps: document.getElementById('initFps'),
    initFacing: document.getElementById('initFacing'),
    initBitrate: document.getElementById('initBitrate'),
    bottomDock: document.getElementById('bottomDock'),
    lensBar: document.getElementById('lensBar'),
    flipBtn: document.getElementById('flipBtn'),
    orientBtn: document.getElementById('orientBtn'),
    qualityCycleBtn: document.getElementById('qualityCycleBtn'),
    reconnectBtn: document.getElementById('reconnectBtn'),
    stopBtn: document.getElementById('stopBtn'),
    drawer: document.getElementById('drawer'),
    closeDrawerBtn: document.getElementById('closeDrawerBtn'),
    rawDeviceSelect: document.getElementById('rawDeviceSelect'),
    liveRes: document.getElementById('liveRes'),
    liveFps: document.getElementById('liveFps'),
    liveBitrate: document.getElementById('liveBitrate'),
    brVal: document.getElementById('brVal'),
    hwSliders: document.getElementById('hwSliders'),
    capsNote: document.getElementById('capsNote'),
    oledCurtain: document.getElementById('oledCurtain'),
    oledRecDot: document.getElementById('oledRecDot'),
    oledStats: document.getElementById('oledStats'),
    prompterBox: document.getElementById('prompterBox'),
    prompterText: document.getElementById('prompterText'),
    orientHint: document.getElementById('orientHint'),
  };

  // Register lightweight service worker for PWA installability
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/cam/sw.js').catch(() => {});
  }

  let localStream = null;
  let videoTrack = null;
  let videoSender = null;
  let pc = null;
  let dataChannel = null;
  let wakeLock = null;
  let pollingActive = false;
  let pollSeq = 0;
  let offerCreatedAt = 0;
  let offerSent = false;
  let queuedLocalIce = [];
  let pendingRemoteIce = [];
  let sawVpnOnlyIce = false;
  let telemetryTimer = null;
  let prevBytesSent = 0;
  let prevStatsTs = 0;
  let prevEncTime = 0;
  let prevEncFrames = 0;
  let prevPktDelay = 0;
  let prevPktSent = 0;
  let lastTapTime = 0;
  let torchOn = false;
  let isRecording = false;
  let currentFacing = 'environment';
  let currentDeviceId = null;
  let currentWidth = 1920;
  let currentHeight = 1080;
  let currentFps = 24;
  let targetBitrateMbps = 18;
  let preferredCodec = 'H264';
  let desiredOrientation = 'auto'; // 'auto' | 'landscape' | 'portrait'
  let manualFocusLocked = false;
  let lockedFocusDistance = null;
  let cameraSwitchInFlight = false;
  let pendingSwitchOpts = null;
  let discoveredCameras = [];
  let allCameras = [];

  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

  function setStatus(state, text) {
    el.statusPill.className = `pill pill-${state}`;
    el.statusText.textContent = text;
  }

  function showStartError(msg) {
    el.startError.textContent = msg;
    el.startError.classList.remove('hidden');
  }

  // -------------------------------------------------------------------------
  // Wake Lock (prevents iPhone / Android screen from sleeping mid-shoot)
  // -------------------------------------------------------------------------
  async function requestWakeLock() {
    try {
      if ('wakeLock' in navigator) {
        wakeLock = await navigator.wakeLock.request('screen');
      }
    } catch (_) {}
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && localStream) {
      requestWakeLock();
    }
  });

  // -------------------------------------------------------------------------
  // Camera Discovery & Lens Categorization (iPhone 13 Pro 0.5x / 1x / 3x / Front + Android)
  // -------------------------------------------------------------------------
  function classifyLens(label, idx) {
    const l = (label || '').toLowerCase();
    const isFront = l.includes('front') || l.includes('user') || l.includes('selfie') || l.includes('جلو');
    if (isFront) return { short: 'سلفی', role: 'front', order: 40, label: label || `Front ${idx + 1}` };

    if (l.includes('dual') || l.includes('triple') || l.includes('دوگانه') || l.includes('سه‌گانه') || l.includes('سه گانه')) {
      return { short: 'ترکیبی', role: 'multi', order: 80 + idx, label: label || 'Multi Lens' };
    }
    if (l.includes('ultra') || l.includes('0.5') || l.includes('فوق عریض')) {
      return { short: '0.5×', role: 'ultrawide', order: 10, label: label || 'Ultra Wide 0.5x' };
    }
    if (l.includes('tele') || l.includes('3x') || l.includes('2x') || l.includes('تله')) {
      return { short: '3×', role: 'telephoto', order: 30, label: label || 'Telephoto 3x' };
    }
    if (l.includes('back') || l.includes('rear') || l.includes('wide') || l.includes('عقب') || l.includes('پشت')) {
      return { short: '1× اصلی', role: 'wide', order: 20, label: label || 'Main Wide 1x' };
    }
    return { short: `لنز ${idx + 1}`, role: 'other', order: 50 + idx, label: label || `Camera ${idx + 1}` };
  }

  async function refreshCameraList() {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const vids = devices.filter((d) => d.kind === 'videoinput');
      const seenShorts = new Set();
      const all = vids.map((d, idx) => {
        const meta = classifyLens(d.label, idx);
        let short = meta.short;
        if (seenShorts.has(short)) {
          short = `${short} #${idx + 1}`;
        }
        seenShorts.add(short);
        return {
          deviceId: d.deviceId,
          label: meta.label,
          short,
          role: meta.role,
          order: meta.order,
        };
      });
      all.sort((a, b) => a.order - b.order);
      allCameras = all;
      // Prefer physical lenses (0.5x, 1x Main, 3x, Selfie) so iPhone Dual/Triple combos don't clutter or zoom-crop!
      const physical = all.filter((c) => c.role !== 'multi');
      discoveredCameras = physical.length >= 2 ? physical : all;
      renderCameraControls();
    } catch (_) {}
  }

  function renderCameraControls() {
    const activeId = videoTrack?.getSettings()?.deviceId || currentDeviceId;

    // Quick lens pills at bottom
    el.lensBar.innerHTML = '';
    const primaryPills = discoveredCameras.slice(0, 6);
    primaryPills.forEach((cam) => {
      const btn = document.createElement('button');
      btn.className = 'lens-pill' + (cam.deviceId === activeId ? ' active' : '');
      btn.textContent = cam.short;
      btn.onclick = () => switchCamera({ deviceId: cam.deviceId });
      el.lensBar.appendChild(btn);
    });

    // Full raw list inside settings drawer (includes multi/auto combos for advanced use)
    el.rawDeviceSelect.innerHTML = '';
    (allCameras.length ? allCameras : discoveredCameras).forEach((cam) => {
      const opt = document.createElement('option');
      opt.value = cam.deviceId;
      opt.textContent = `${cam.short} — ${cam.label}`;
      if (cam.deviceId === activeId) opt.selected = true;
      el.rawDeviceSelect.appendChild(opt);
    });
  }

  // -------------------------------------------------------------------------
  // Hardware Capabilities (Full on Android Chrome, Auto-detected on iOS Safari)
  // -------------------------------------------------------------------------
  function getSafeCapabilities() {
    if (!videoTrack || typeof videoTrack.getCapabilities !== 'function') return {};
    try {
      const c = videoTrack.getCapabilities() || {};
      const out = {};
      ['zoom', 'focusDistance', 'exposureCompensation', 'colorTemperature'].forEach((k) => {
        if (c[k] && typeof c[k].min === 'number' && typeof c[k].max === 'number') {
          out[k] = { min: c[k].min, max: c[k].max, step: c[k].step || 0.1 };
        }
      });
      ['focusMode', 'exposureMode', 'whiteBalanceMode'].forEach((k) => {
        if (Array.isArray(c[k]) && c[k].length) out[k] = c[k];
      });
      if (typeof c.torch === 'boolean') out.torch = c.torch;
      return out;
    } catch (_) {
      return {};
    }
  }

  function renderHardwareSliders() {
    const caps = getSafeCapabilities();
    const settings = videoTrack ? videoTrack.getSettings() : {};
    el.hwSliders.innerHTML = '';

    // Torch toggle visibility
    if (caps.torch) {
      el.torchBtn.classList.remove('hidden');
    } else {
      el.torchBtn.classList.add('hidden');
    }

    const sliderDefs = [
      { key: 'zoom', label: 'زوم اپتیکال / سخت‌افزاری' },
      { key: 'exposureCompensation', label: 'نوردهی سخت‌افزاری (EV)' },
      { key: 'focusDistance', label: 'فاصله فوکوس دستی' },
      { key: 'colorTemperature', label: 'دمای رنگ سخت‌افزاری (K)' },
    ];

    let anyHw = false;
    sliderDefs.forEach((def) => {
      if (!caps[def.key]) return;
      anyHw = true;
      const range = caps[def.key];
      const curVal = settings[def.key] ?? range.min;
      const wrap = document.createElement('label');
      wrap.className = 'field';
      wrap.innerHTML = `<span>${def.label}: <b>${Number(curVal).toFixed(2)}</b></span>`;
      const input = document.createElement('input');
      input.type = 'range';
      input.min = range.min;
      input.max = range.max;
      input.step = range.step || (range.max - range.min) / 50;
      input.value = curVal;
      input.oninput = async () => {
        wrap.querySelector('b').textContent = Number(input.value).toFixed(2);
        await applyHardwareConstraint(def.key, Number(input.value));
      };
      wrap.appendChild(input);
      el.hwSliders.appendChild(wrap);
    });

    if (!anyHw) {
      el.capsNote.innerHTML = isIOS
        ? '<b>آیفون (Safari):</b> فوکوس خودکار تشخیص چهره و بوکه سخت‌افزاری Portrait اپل (در 1080p HD) فعال است. تمامی تنظیمات رنگ، نور و کادربندی از استودیو PC اعمال می‌شوند.'
        : 'تنظیمات سخت‌افزاری اضافه برای این لنز گزارش نشد؛ کنترل رنگ و قاب از استودیو PC فعال است.';
    } else {
      el.capsNote.textContent = 'کنترل سخت‌افزاری کامل این لنز شناسایی شد و هم از گوشی و هم از PC قابل تنظیم است.';
    }
  }

  async function applyHardwareConstraint(key, value) {
    if (!videoTrack || typeof videoTrack.applyConstraints !== 'function') return false;
    try {
      const adv = {};
      if (key === 'focusDistance') {
        manualFocusLocked = true;
        lockedFocusDistance = Number(value);
        adv.focusMode = 'manual';
        adv.focusDistance = lockedFocusDistance;
      } else if (key === 'focusMode') {
        const mode = String(value);
        manualFocusLocked = (mode === 'manual');
        adv.focusMode = mode;
        if (manualFocusLocked && lockedFocusDistance !== null) {
          adv.focusDistance = lockedFocusDistance;
        }
      } else if (key === 'exposureCompensation') {
        adv.exposureMode = 'continuous';
        adv.exposureCompensation = value;
      } else if (key === 'colorTemperature') {
        adv.whiteBalanceMode = 'manual';
        adv.colorTemperature = value;
      } else {
        adv[key] = value;
      }

      // First try direct top-level constraint (Android Samsung Camera2 respects top-level focusMode:'manual' strictly!)
      try {
        await videoTrack.applyConstraints(adv);
        return true;
      } catch (_) {
        await videoTrack.applyConstraints({ advanced: [adv] });
        return true;
      }
    } catch (_) {
      return false;
    }
  }

  function updateOrientationHintUI() {
    if (!el.orientHint || !videoTrack) return;
    const st = videoTrack.getSettings();
    const w = st.width || el.video.videoWidth || 0;
    const h = st.height || el.video.videoHeight || 0;
    const wantLandButGotPort = desiredOrientation === 'landscape' && h > w && w > 0;
    const wantPortButGotLand = desiredOrientation === 'portrait' && w > h && h > 0;
    if (wantLandButGotPort) {
      el.orientHint.textContent = 'برای لنداسکیپ واقعی، گوشی را افقی بچرخانید (قفل چرخش خاموش)';
      el.orientHint.classList.remove('hidden');
    } else if (wantPortButGotLand) {
      el.orientHint.textContent = 'برای ریلز کامل، گوشی را عمودی بگیرید';
      el.orientHint.classList.remove('hidden');
    } else {
      el.orientHint.classList.add('hidden');
    }
  }

  // -------------------------------------------------------------------------
  // Camera Capture & Seamless Live Track Replacement
  // -------------------------------------------------------------------------
  async function openCameraStream({ deviceId = null, facingMode = null, width = currentWidth, height = currentHeight, fps = currentFps } = {}) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('مرورگر دسترسی دوربین را مسدود کرده است. مطمئن شوید آدرس با https:// باز شده است.');
    }

    const longSide = Math.max(width, height);
    const shortSide = Math.min(width, height);
    const reqW = desiredOrientation === 'portrait' ? shortSide : longSide;
    const reqH = desiredOrientation === 'portrait' ? longSide : shortSide;

    const videoConstraints = {
      width: longSide <= 1920 ? { ideal: reqW, max: longSide } : { ideal: reqW },
      height: longSide <= 1920 ? { ideal: reqH, max: longSide } : { ideal: reqH },
      frameRate: { ideal: fps, max: Math.max(30, fps) },
    };
    if (desiredOrientation === 'landscape') {
      videoConstraints.aspectRatio = { ideal: 16 / 9 };
    } else if (desiredOrientation === 'portrait') {
      videoConstraints.aspectRatio = { ideal: 9 / 16 };
    }

    if (deviceId) {
      // CRITICAL for iOS Safari: MUST use { exact } so WebKit physically switches lenses (0.5x / 1x / 3x / Front)!
      videoConstraints.deviceId = { exact: deviceId };
    } else if (facingMode) {
      videoConstraints.facingMode = { ideal: facingMode };
    }

    // Stop previous track BEFORE opening a new lens on iOS Safari (avoids hardware lock error!)
    if (localStream) {
      localStream.getTracks().forEach((t) => t.stop());
      localStream = null;
      videoTrack = null;
    }

    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: videoConstraints });
    } catch (firstErr) {
      // Graceful fallback: keep exact deviceId if possible, relaxing only resolution/fps
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: deviceId
            ? { deviceId: { exact: deviceId }, width: { ideal: Math.min(1920, longSide) }, height: { ideal: Math.min(1080, shortSide) } }
            : { facingMode: { ideal: facingMode || 'environment' }, width: { ideal: Math.min(1920, longSide) }, height: { ideal: Math.min(1080, shortSide) } },
        });
      } catch (secondErr) {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: deviceId ? { deviceId: { exact: deviceId } } : { facingMode: facingMode || 'environment' },
        });
      }
    }

    localStream = stream;
    videoTrack = stream.getVideoTracks()[0];
    if (videoTrack) {
      videoTrack.contentHint = 'motion';
      // Ensure physical lens never starts digitally zoomed-in on iOS/Android
      try {
        const caps = typeof videoTrack.getCapabilities === 'function' ? videoTrack.getCapabilities() : null;
        if (caps?.zoom && typeof caps.zoom.min === 'number' && typeof caps.zoom.max === 'number') {
          const neutralZoom = (caps.zoom.min <= 1.0 && caps.zoom.max >= 1.0) ? 1.0 : caps.zoom.min;
          await videoTrack.applyConstraints({ advanced: [{ zoom: neutralZoom }] });
        }
        // Preserve user's explicit Manual Focus Lock across resolution/orientation switches!
        if (manualFocusLocked && lockedFocusDistance !== null && caps?.focusDistance) {
          await applyHardwareConstraint('focusDistance', lockedFocusDistance);
        }
      } catch (_) {}
      const st = videoTrack.getSettings();
      currentDeviceId = st.deviceId || deviceId;
      if (st.facingMode) currentFacing = st.facingMode;
    }

    // Mandatory iOS Safari inline muted attributes BEFORE assigning srcObject
    el.video.setAttribute('autoplay', '');
    el.video.setAttribute('playsinline', '');
    el.video.muted = true;
    el.video.srcObject = stream;
    try {
      await el.video.play();
    } catch (_) {}

    currentWidth = width;
    currentHeight = height;
    currentFps = fps;
    updateQualityUI();
    await refreshCameraList();
    renderHardwareSliders();
    updateOrientationHintUI();

    // Update active WebRTC connection cleanly:
    // On iOS Safari WebKit, renegotiating on physical lens change guarantees fresh encoder FOV/resolution (never stuck on old zoom!).
    if (pc && videoTrack) {
      if (isIOS) {
        await createAndSendOffer();
      } else {
        const sender = videoSender || pc.getSenders().find((s) => s.track && s.track.kind === 'video') || pc.getSenders()[0];
        if (sender) {
          try {
            await sender.replaceTrack(videoTrack);
            await applySenderBitrate(sender);
          } catch (_) {
            await createAndSendOffer();
          }
        }
      }
    }

    sendMetaToStudio();
    return stream;
  }

  async function switchCamera(opts) {
    // Serialize camera switches (latest-wins queue) so rapid Studio commands NEVER overlap getUserMedia on iOS Safari!
    if (cameraSwitchInFlight) {
      pendingSwitchOpts = opts;
      return;
    }
    cameraSwitchInFlight = true;
    try {
      let next = opts;
      while (next) {
        const cur = next;
        next = null;
        try {
          setStatus('connecting', 'تغییر لنز...');
          await openCameraStream(cur);
          setStatus(pc && pc.connectionState === 'connected' ? 'live' : 'connecting',
            pc && pc.connectionState === 'connected' ? 'متصل به استودیو' : 'در انتظار استودیو...');
        } catch (err) {
          setStatus('error', 'خطای تغییر لنز');
          console.error(err);
        }
        if (pendingSwitchOpts) {
          next = pendingSwitchOpts;
          pendingSwitchOpts = null;
        }
      }
    } finally {
      cameraSwitchInFlight = false;
    }
  }

  function updateQualityUI() {
    const resKey = `${currentWidth}x${currentHeight}`;
    el.liveRes.value = resKey;
    el.liveFps.value = String(currentFps);
    const label = currentWidth >= 3800 ? '4K' : currentWidth >= 2500 ? '2K' : currentWidth >= 1900 ? '1080p' : '720p';
    el.qualityCycleBtn.textContent = `${label} ${currentFps}fps`;
  }

  // -------------------------------------------------------------------------
  // SDP Codec Preference & High-Bitrate LAN Tuning (25-45 Mbps for crisp 4K24!)
  // -------------------------------------------------------------------------
  function tuneSdpForHighBitrate(sdp, maxBitrateMbps, codecPref) {
    const lines = sdp.split('\r\n');
    const out = [];
    const kbps = Math.round(maxBitrateMbps * 1000);
    const minKbps = Math.round(Math.max(4000, kbps * 0.45));
    const startKbps = Math.round(Math.max(8000, kbps * 0.75));
    let inVideo = false;
    let addedBandwidth = false;

    for (let i = 0; i < lines.length; i++) {
      let line = lines[i];
      if (line.startsWith('m=video ')) {
        inVideo = true;
        addedBandwidth = false;
        out.push(line);
        continue;
      }
      if (line.startsWith('m=') && !line.startsWith('m=video ')) {
        inVideo = false;
      }
      if (inVideo && line.startsWith('c=IN ') && !addedBandwidth) {
        out.push(line);
        out.push(`b=AS:${kbps}`);
        out.push(`b=TIAS:${kbps * 1000}`);
        addedBandwidth = true;
        continue;
      }
      if (inVideo && line.startsWith('a=fmtp:')) {
        if (!line.includes('x-google-max-bitrate')) {
          line += `;x-google-min-bitrate=${minKbps};x-google-start-bitrate=${startKbps};x-google-max-bitrate=${kbps}`;
        }
      }
      out.push(line);
    }
    return out.join('\r\n');
  }

  async function applySenderBitrate(sender) {
    if (!sender || typeof sender.getParameters !== 'function') return;
    const maxBps = targetBitrateMbps * 1_000_000;
    try {
      const p = sender.getParameters();
      if (!p.encodings || !p.encodings.length) p.encodings = [{}];
      p.encodings[0].maxBitrate = maxBps;
      p.encodings[0].maxFramerate = currentFps;
      p.encodings[0].scaleResolutionDownBy = 1.0;
      p.encodings[0].priority = 'high';
      p.encodings[0].networkPriority = 'high';
      p.degradationPreference = 'maintain-resolution';
      await sender.setParameters(p);
    } catch (_) {
      // Safari fallback without degradationPreference if restricted
      try {
        const p2 = sender.getParameters();
        if (!p2.encodings || !p2.encodings.length) p2.encodings = [{}];
        p2.encodings[0].maxBitrate = maxBps;
        await sender.setParameters(p2);
      } catch (__) {}
    }
  }

  function applyCodecPreference(transceiver) {
    if (!transceiver || typeof transceiver.setCodecPreferences !== 'function') return;
    if (typeof RTCRtpSender === 'undefined' || !RTCRtpSender.getCapabilities) return;
    try {
      const caps = RTCRtpSender.getCapabilities('video');
      if (!caps || !caps.codecs) return;
      const want = preferredCodec.toUpperCase();
      // Prioritize Constrained Baseline H.264 (42e0/4200) first -> ZERO B-frame reorder latency!
      const isBaselineH264 = (c) =>
        c.mimeType.toUpperCase().includes('H264') &&
        ((c.sdpFmtpLine || '').toLowerCase().includes('42e0') || (c.sdpFmtpLine || '').toLowerCase().includes('4200'));
      const lowLatH264 = caps.codecs.filter(isBaselineH264);
      const primary = caps.codecs.filter((c) => c.mimeType.toUpperCase().includes(want) && !isBaselineH264(c));
      const h264 = caps.codecs.filter((c) => c.mimeType.toUpperCase().includes('H264') && !isBaselineH264(c) && !primary.includes(c));
      const rest = caps.codecs.filter((c) => !lowLatH264.includes(c) && !primary.includes(c) && !h264.includes(c));
      const ordered = want === 'H264'
        ? [...new Set([...lowLatH264, ...primary, ...h264, ...rest])]
        : [...new Set([...primary, ...lowLatH264, ...h264, ...rest])];
      if (ordered.length) transceiver.setCodecPreferences(ordered);
    } catch (_) {}
  }

  // -------------------------------------------------------------------------
  // HTTPS REST Signaling (Zero WSS Self-Signed Cert Failure on iOS Safari!)
  // -------------------------------------------------------------------------
  async function signalSend(type, payload = {}) {
    try {
      await fetch('/api/signal/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          room: ROOM,
          sender: 'phone',
          target: 'studio',
          type,
          payload,
        }),
      });
    } catch (e) {
      console.warn('signalSend failed', e);
    }
  }

  async function startPollingLoop() {
    if (pollingActive) return;
    pollingActive = true;
    while (pollingActive) {
      try {
        const res = await fetch(`/api/signal/poll?room=${encodeURIComponent(ROOM)}&client=phone&since=${pollSeq}&timeout=12`, {
          cache: 'no-store',
        });
        if (!res.ok) {
          await new Promise((r) => setTimeout(r, 1500));
          continue;
        }
        const data = await res.json();
        if (typeof data.next_seq === 'number') pollSeq = data.next_seq;
        for (const msg of data.messages || []) {
          await handleSignalMessage(msg);
        }
      } catch (_) {
        await new Promise((r) => setTimeout(r, 1500));
      }
    }
  }

  async function handleSignalMessage(msg) {
    if (msg.type === 'studio_ready' || msg.type === 'peer_reset') {
      // Never tear down a fresh offer (< 4s old) or an active connected stream!
      const age = Date.now() - offerCreatedAt;
      if (pc && (pc.connectionState === 'connected' || age < 4000)) {
        return;
      }
      await createAndSendOffer();
      return;
    }
    if (msg.type === 'answer' && pc && msg.payload?.sdp) {
      try {
        if (pc.signalingState === 'have-local-offer') {
          await pc.setRemoteDescription(new RTCSessionDescription(msg.payload));
          for (const cand of pendingRemoteIce) {
            try { await pc.addIceCandidate(new RTCIceCandidate(cand)); } catch (_) {}
          }
          pendingRemoteIce = [];
        }
      } catch (e) {
        console.warn('setRemoteDescription error', e);
      }
      return;
    }
    if (msg.type === 'ice' && pc && msg.payload?.candidate) {
      if (!pc.remoteDescription) {
        pendingRemoteIce.push(msg.payload);
        return;
      }
      try {
        await pc.addIceCandidate(new RTCIceCandidate(msg.payload));
      } catch (_) {}
      return;
    }
    if (msg.type === 'control') {
      await handleStudioCommand(msg.payload || {});
    }
  }

  // -------------------------------------------------------------------------
  // WebRTC Peer Connection + DataChannel Remote Control
  // -------------------------------------------------------------------------
  async function createAndSendOffer() {
    if (!localStream || !videoTrack) return;
    if (pc) {
      try { pc.close(); } catch (_) {}
      pc = null;
      dataChannel = null;
    }

    offerCreatedAt = Date.now();
    offerSent = false;
    queuedLocalIce = [];
    pendingRemoteIce = [];
    sawVpnOnlyIce = false;

    setStatus('connecting', 'در حال اتصال به استودیو...');
    const currentPc = new RTCPeerConnection({
      iceServers: [], // Pure local LAN P2P — zero internet dependency!
      bundlePolicy: 'max-bundle',
    });
    pc = currentPc;

    const sender = currentPc.addTrack(videoTrack, localStream);
    videoSender = sender;
    const transceiver = currentPc.getTransceivers().find((t) => t.sender === sender);
    applyCodecPreference(transceiver);

    dataChannel = currentPc.createDataChannel('farzify-control', { ordered: true });
    dataChannel.onopen = () => {
      sendMetaToStudio();
    };
    dataChannel.onmessage = (ev) => {
      try {
        const cmd = JSON.parse(ev.data);
        handleStudioCommand(cmd);
      } catch (_) {}
    };

    currentPc.onicecandidate = (ev) => {
      if (pc !== currentPc || !ev.candidate) return;
      const json = ev.candidate.toJSON();
      const cStr = json.candidate || '';
      if (cStr.includes(' 198.18.') || cStr.includes(' 100.64.')) {
        sawVpnOnlyIce = true;
      }
      if (!offerSent) {
        queuedLocalIce.push(json);
      } else {
        signalSend('ice', json);
      }
    };

    currentPc.onconnectionstatechange = () => {
      if (pc !== currentPc) return;
      const st = currentPc.connectionState;
      if (st === 'connected') {
        setStatus('live', 'متصل • زنده');
        applySenderBitrate(sender);
        sendMetaToStudio();
      } else if (st === 'connecting') {
        setStatus('connecting', 'در حال برقراری تصویر...');
      } else if (st === 'failed') {
        setStatus('error', sawVpnOnlyIce ? 'فیلترشکن گوشی را خاموش کنید' : 'خطای فایروال — اتصال مجدد');
      } else if (st === 'disconnected') {
        setStatus('error', 'قطع ارتباط موقت...');
      }
    };

    // Spec-compliant offer without pre-setLocalDescription SDP munging (100% Safari + WebView2 safe!)
    const offer = await currentPc.createOffer({ offerToReceiveAudio: false, offerToReceiveVideo: false });
    await currentPc.setLocalDescription(offer);
    await signalSend('offer', { type: offer.type, sdp: offer.sdp });
    offerSent = true;

    // Flush any ICE candidates gathered during setLocalDescription STRICTLY AFTER offer is sent!
    for (const c of queuedLocalIce) {
      await signalSend('ice', c);
    }
    queuedLocalIce = [];
  }

  function sendControl(obj) {
    if (dataChannel && dataChannel.readyState === 'open') {
      try {
        dataChannel.send(JSON.stringify(obj));
        return;
      } catch (_) {}
    }
    signalSend('telemetry', obj);
  }

  function sendMetaToStudio() {
    const st = videoTrack ? videoTrack.getSettings() : {};
    sendControl({
      kind: 'meta',
      isIOS,
      userAgent: navigator.userAgent,
      cameras: discoveredCameras,
      activeDeviceId: st.deviceId || currentDeviceId,
      settings: {
        width: st.width || currentWidth,
        height: st.height || currentHeight,
        frameRate: st.frameRate || currentFps,
        facingMode: st.facingMode || currentFacing,
        zoom: st.zoom,
        focusMode: st.focusMode || (manualFocusLocked ? 'manual' : 'continuous'),
        focusDistance: lockedFocusDistance !== null && manualFocusLocked ? lockedFocusDistance : st.focusDistance,
        exposureCompensation: st.exposureCompensation,
        colorTemperature: st.colorTemperature,
      },
      manualFocusLocked,
      desiredOrientation,
      targetBitrateMbps,
      preferredCodec,
      capabilities: getSafeCapabilities(),
      torchOn,
    });
  }

  async function handleStudioCommand(cmd) {
    const action = cmd.action;
    if (action === 'switch_camera') {
      await switchCamera({ deviceId: cmd.deviceId || null, facingMode: cmd.facingMode || null });
    } else if (action === 'set_format') {
      const w = Number(cmd.width) || currentWidth;
      const h = Number(cmd.height) || currentHeight;
      const fps = Number(cmd.fps) || currentFps;
      if (cmd.orientation) {
        desiredOrientation = cmd.orientation;
        updateOrientBtnUI();
        try {
          if (screen.orientation) {
            if (desiredOrientation === 'landscape' && screen.orientation.lock) screen.orientation.lock('landscape').catch(() => {});
            else if (desiredOrientation === 'portrait' && screen.orientation.lock) screen.orientation.lock('portrait').catch(() => {});
            else if (screen.orientation.unlock) screen.orientation.unlock();
          }
        } catch (_) {}
      }
      if (cmd.bitrateMbps) {
        targetBitrateMbps = Number(cmd.bitrateMbps);
        el.liveBitrate.value = String(targetBitrateMbps);
        el.brVal.textContent = `${targetBitrateMbps} Mbps`;
      }
      if (cmd.codec) preferredCodec = cmd.codec;
      await switchCamera({ deviceId: currentDeviceId, width: w, height: h, fps });
      if (pc) {
        const sender = pc.getSenders().find((s) => s.track && s.track.kind === 'video');
        await applySenderBitrate(sender);
      }
    } else if (action === 'set_bitrate') {
      targetBitrateMbps = Number(cmd.bitrateMbps) || 25;
      el.liveBitrate.value = String(targetBitrateMbps);
      el.brVal.textContent = `${targetBitrateMbps} Mbps`;
      if (pc) {
        const sender = pc.getSenders().find((s) => s.track && s.track.kind === 'video');
        await applySenderBitrate(sender);
      }
    } else if (action === 'set_hw') {
      await applyHardwareConstraint(cmd.key, cmd.value);
      if (cmd.key === 'torch') {
        torchOn = Boolean(cmd.value);
        el.torchBtn.classList.toggle('active', torchOn);
        sendMetaToStudio();
      } else if (cmd.key === 'focusMode') {
        sendMetaToStudio();
      }
      // NOTE: Do NOT call sendMetaToStudio() on continuous slider drags (focusDistance/zoom/etc.)
      // so Studio's slider never gets destroyed or snapped back to min while dragging!
    } else if (action === 'set_focus_mode') {
      const mode = cmd.mode === 'manual' ? 'manual' : 'continuous';
      if (mode === 'continuous') {
        manualFocusLocked = false;
        lockedFocusDistance = null;
      }
      await applyHardwareConstraint('focusMode', mode);
      sendMetaToStudio();
    } else if (action === 'set_oled') {
      toggleOledSaver(Boolean(cmd.enabled));
    } else if (action === 'set_tally') {
      isRecording = Boolean(cmd.recording);
      el.tallyBorder.classList.toggle('recording', isRecording);
      el.recBadge.classList.toggle('hidden', !isRecording);
      el.oledRecDot.classList.toggle('rec', isRecording);
      if (cmd.timer) el.recTimer.textContent = `REC ${cmd.timer}`;
    } else if (action === 'set_prompter') {
      const txt = (cmd.text || '').trim();
      if (cmd.enabled && txt) {
        el.prompterText.textContent = txt;
        el.prompterBox.classList.remove('hidden');
      } else {
        el.prompterBox.classList.add('hidden');
      }
    } else if (action === 'set_orientation') {
      const nextOri = cmd.orientation || 'auto';
      desiredOrientation = nextOri;
      updateOrientBtnUI();
      // Try locking screen orientation on Android Chrome when allowed
      try {
        if (screen.orientation) {
          if (nextOri === 'landscape' && screen.orientation.lock) {
            screen.orientation.lock('landscape').catch(() => {});
          } else if (nextOri === 'portrait' && screen.orientation.lock) {
            screen.orientation.lock('portrait').catch(() => {});
          } else if (screen.orientation.unlock) {
            screen.orientation.unlock();
          }
        }
      } catch (_) {}
      // Re-request native sensor orientation on BOTH iOS Safari & Android Chrome!
      if (localStream && (nextOri === 'landscape' || nextOri === 'portrait')) {
        await switchCamera({ deviceId: currentDeviceId, width: currentWidth, height: currentHeight, fps: currentFps });
      }
      updateOrientationHintUI();
    } else if (action === 'show_ios_portrait_tip') {
      if (el.orientHint) {
        el.orientHint.textContent = 'از بالا-راست آیفون بکشید پایین ← Audio & Video ← f Portrait را روشن کنید (بوکه سخت‌افزاری اپل)';
        el.orientHint.classList.remove('hidden');
        el.orientHint.onclick = () => el.orientHint.classList.add('hidden');
        setTimeout(() => { updateOrientationHintUI(); }, 10000);
      }
    } else if (action === 'request_meta') {
      sendMetaToStudio();
    } else if (action === 'renegotiate') {
      await createAndSendOffer();
    }
  }

  // -------------------------------------------------------------------------
  // Live Telemetry Loop (Actual Resolution, FPS, Mbps, Codec)
  // -------------------------------------------------------------------------
  function startTelemetry() {
    stopTelemetry();
    prevBytesSent = 0;
    prevStatsTs = performance.now();
    prevEncTime = 0;
    prevEncFrames = 0;
    prevPktDelay = 0;
    prevPktSent = 0;
    telemetryTimer = setInterval(async () => {
      if (!videoTrack) return;
      const st = videoTrack.getSettings();
      let w = st.width || el.video.videoWidth || currentWidth;
      let h = st.height || el.video.videoHeight || currentHeight;
      let fps = Math.round(st.frameRate || currentFps);
      let mbps = 0;
      let encodeMs = 0;
      let packetSendMs = 0;
      let codec = preferredCodec;

      if (pc && pc.connectionState === 'connected') {
        try {
          const stats = await pc.getStats();
          stats.forEach((r) => {
            if (r.type === 'outbound-rtp' && r.kind === 'video') {
              if (r.frameWidth) w = r.frameWidth;
              if (r.frameHeight) h = r.frameHeight;
              if (r.framesPerSecond) fps = Math.round(r.framesPerSecond);
              const now = performance.now();
              if (prevBytesSent > 0 && now > prevStatsTs) {
                const deltaBytes = r.bytesSent - prevBytesSent;
                const deltaSec = (now - prevStatsTs) / 1000;
                mbps = Math.max(0, (deltaBytes * 8) / (deltaSec * 1_000_000));
              }
              prevBytesSent = r.bytesSent || 0;
              prevStatsTs = now;

              if (typeof r.totalEncodeTime === 'number' && typeof r.framesEncoded === 'number') {
                const dT = r.totalEncodeTime - prevEncTime;
                const dF = r.framesEncoded - prevEncFrames;
                if (dF > 0 && dT >= 0) encodeMs = Math.min(200, (dT / dF) * 1000);
                prevEncTime = r.totalEncodeTime;
                prevEncFrames = r.framesEncoded;
              }
              if (typeof r.totalPacketSendDelay === 'number' && typeof r.packetsSent === 'number') {
                const dP = r.totalPacketSendDelay - prevPktDelay;
                const dN = r.packetsSent - prevPktSent;
                if (dN > 0 && dP >= 0) packetSendMs = Math.min(150, (dP / dN) * 1000);
                prevPktDelay = r.totalPacketSendDelay;
                prevPktSent = r.packetsSent;
              }
            }
            if (r.type === 'codec' && r.mimeType && r.mimeType.startsWith('video/')) {
              codec = r.mimeType.replace('video/', '');
            }
          });
        } catch (_) {}
      }

      const txt = `${w}×${h} • ${fps}fps • ${mbps.toFixed(1)} Mbps`;
      el.telemetryText.textContent = txt;
      el.oledStats.textContent = `${isRecording ? '● REC • ' : 'LIVE • '}${txt}`;

      sendControl({
        kind: 'stats',
        width: w,
        height: h,
        fps,
        mbps: Number(mbps.toFixed(2)),
        encodeMs: Number(encodeMs.toFixed(1)),
        packetSendMs: Number(packetSendMs.toFixed(1)),
        codec,
        connectionState: pc ? pc.connectionState : 'idle',
      });
    }, 1000);
  }

  function stopTelemetry() {
    if (telemetryTimer) {
      clearInterval(telemetryTimer);
      telemetryTimer = null;
    }
  }

  function toggleOledSaver(forceState = null) {
    const show = forceState !== null ? forceState : el.oledCurtain.classList.contains('hidden');
    el.oledCurtain.classList.toggle('hidden', !show);
    el.oledBtn.classList.toggle('active', show);
  }

  // Double-tap anywhere on OLED black curtain to wake UI
  el.oledCurtain.addEventListener('click', () => {
    const now = Date.now();
    if (now - lastTapTime < 380) {
      toggleOledSaver(false);
    }
    lastTapTime = now;
  });

  // -------------------------------------------------------------------------
  // UI Button Event Wiring
  // -------------------------------------------------------------------------
  el.startCamBtn.addEventListener('click', async () => {
    el.startError.classList.add('hidden');
    const [w, h] = el.initRes.value.split('x').map(Number);
    const fps = Number(el.initFps.value);
    const facing = el.initFacing.value;
    targetBitrateMbps = Number(el.initBitrate.value);
    el.liveBitrate.value = String(targetBitrateMbps);
    el.brVal.textContent = `${targetBitrateMbps} Mbps`;

    el.startCamBtn.disabled = true;
    try {
      await requestWakeLock();
      await openCameraStream({ facingMode: facing, width: w, height: h, fps });

      // On iPhone 13 Pro, facingMode:'environment' often lands on virtual "Back Triple Camera" (which starts zoomed/cropped!).
      // Immediately switch to the true physical 1x Main Wide lens ("Back Camera") if available!
      if (facing === 'environment') {
        const activeLabel = (videoTrack?.label || '').toLowerCase();
        const wideCam = discoveredCameras.find((c) => c.role === 'wide');
        if (wideCam && wideCam.deviceId !== currentDeviceId && (
          activeLabel.includes('dual') || activeLabel.includes('triple') || activeLabel.includes('tele') ||
          activeLabel.includes('دوگانه') || activeLabel.includes('سه‌گانه') || activeLabel.includes('تله')
        )) {
          await openCameraStream({ deviceId: wideCam.deviceId, width: w, height: h, fps });
        }
      }

      el.startOverlay.classList.add('hidden');
      el.bottomDock.classList.remove('hidden');

      const resetRes = await fetch('/api/signal/reset', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ room: ROOM, sender: 'phone' }),
      });
      try {
        const rd = await resetRes.json();
        if (typeof rd.seq === 'number') pollSeq = rd.seq;
      } catch (_) {}

      await createAndSendOffer();
      startPollingLoop();
      startTelemetry();
    } catch (err) {
      showStartError(err?.message || 'خطا در دسترسی به دوربین گوشی.');
      el.startCamBtn.disabled = false;
    }
  });

  el.oledBtn.addEventListener('click', () => toggleOledSaver());

  el.torchBtn.addEventListener('click', async () => {
    torchOn = !torchOn;
    const ok = await applyHardwareConstraint('torch', torchOn);
    if (!ok) torchOn = !torchOn;
    el.torchBtn.classList.toggle('active', torchOn);
    sendMetaToStudio();
  });

  el.settingsToggleBtn.addEventListener('click', () => el.drawer.classList.toggle('hidden'));
  el.closeDrawerBtn.addEventListener('click', () => el.drawer.classList.add('hidden'));

  el.rawDeviceSelect.addEventListener('change', () => {
    switchCamera({ deviceId: el.rawDeviceSelect.value });
  });

  el.liveRes.addEventListener('change', () => {
    const [w, h] = el.liveRes.value.split('x').map(Number);
    switchCamera({ deviceId: currentDeviceId, width: w, height: h, fps: currentFps });
  });

  el.liveFps.addEventListener('change', () => {
    switchCamera({ deviceId: currentDeviceId, width: currentWidth, height: currentHeight, fps: Number(el.liveFps.value) });
  });

  el.liveBitrate.addEventListener('input', async () => {
    targetBitrateMbps = Number(el.liveBitrate.value);
    el.brVal.textContent = `${targetBitrateMbps} Mbps`;
    if (pc) {
      const sender = pc.getSenders().find((s) => s.track && s.track.kind === 'video');
      await applySenderBitrate(sender);
    }
  });

  function updateOrientBtnUI() {
    if (!el.orientBtn) return;
    el.orientBtn.textContent = desiredOrientation === 'landscape'
      ? 'افقی ۱۶:۹'
      : desiredOrientation === 'portrait'
        ? 'عمودی ۹:۱۶'
        : 'افقی / عمودی';
  }

  if (el.orientBtn) {
    el.orientBtn.addEventListener('click', async () => {
      desiredOrientation = desiredOrientation === 'landscape' ? 'portrait' : 'landscape';
      updateOrientBtnUI();
      // On Android Chrome, entering fullscreen inside a real tap gesture unlocks screen.orientation.lock()!
      if (!isIOS && !document.fullscreenElement && document.documentElement.requestFullscreen) {
        try { await document.documentElement.requestFullscreen(); } catch (_) {}
      }
      await handleStudioCommand({ action: 'set_orientation', orientation: desiredOrientation });
    });
  }

  // Whenever user physically rotates phone (Android/iPhone with Orientation Lock OFF), sync Studio immediately!
  let orientDebounce = null;
  const onPhysicalRotate = () => {
    clearTimeout(orientDebounce);
    orientDebounce = setTimeout(() => {
      if (!localStream || !videoTrack) return;
      updateOrientationHintUI();
      sendMetaToStudio();
    }, 350);
  };
  if (screen.orientation && screen.orientation.addEventListener) {
    screen.orientation.addEventListener('change', onPhysicalRotate);
  }
  window.addEventListener('orientationchange', onPhysicalRotate);

  el.flipBtn.addEventListener('click', () => {
    const nextFacing = currentFacing === 'user' ? 'environment' : 'user';
    const targetRole = nextFacing === 'user' ? 'front' : 'wide';
    const match = discoveredCameras.find((c) => c.role === targetRole);
    if (match) switchCamera({ deviceId: match.deviceId });
    else switchCamera({ facingMode: nextFacing });
  });

  const qualityCycle = [
    { w: 1920, h: 1080, fps: 24 },
    { w: 3840, h: 2160, fps: 24 },
    { w: 3840, h: 2160, fps: 30 },
    { w: 1920, h: 1080, fps: 60 },
  ];
  el.qualityCycleBtn.addEventListener('click', () => {
    const curLong = Math.max(currentWidth, currentHeight);
    const curIdx = qualityCycle.findIndex((q) => q.w === curLong && q.fps === currentFps);
    const nextIdx = (curIdx + 1) % qualityCycle.length;
    const q = qualityCycle[nextIdx];
    switchCamera({ deviceId: currentDeviceId, width: q.w, height: q.h, fps: q.fps });
  });

  el.reconnectBtn.addEventListener('click', () => createAndSendOffer());

  el.stopBtn.addEventListener('click', () => {
    pollingActive = false;
    stopTelemetry();
    if (pc) { try { pc.close(); } catch (_) {} pc = null; }
    if (localStream) { localStream.getTracks().forEach((t) => t.stop()); localStream = null; }
    videoTrack = null;
    el.startCamBtn.disabled = false;
    el.startOverlay.classList.remove('hidden');
    el.bottomDock.classList.add('hidden');
    el.drawer.classList.add('hidden');
    setStatus('idle', 'متوقف شد');
  });
})();
