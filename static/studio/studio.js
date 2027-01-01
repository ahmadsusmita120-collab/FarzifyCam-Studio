/**
 * Farzify Cam Studio — Native Windows Desktop Orchestrator v2.1
 * Includes:
 *   - 6 iPhone Pro Filming Modes (Cinematic, Product Showcase, Studio Portrait, Macro 0.5x, Action, Standard)
 *   - 4 One-Click Smart Face/Body Framing Targets (Face Only, Face + Upper Body, Half Body, Full Wide)
 *   - Hand / Product Showcase Cinematic Rack-Focus & Smart Hand Zoom (Offline MediaPipe HandLandmarker)
 *   - Right-aligned Native Windows 11 Controls & Pure Persian RTL Typography
 */

import { WebGLCinemaEngine, parseCubeLut } from '/static/studio/webgl_engine.js?v=36';
import { StudioAIEngine, FRAMING_MODES } from '/static/studio/ai_tracker.js?v=36';
import { StudioAudioEngine } from '/static/studio/audio_engine.js?v=36';
import { CINEMA_PRESETS, DEFAULT_GRADE, DEFAULT_FRAMING_PRESETS } from '/static/studio/presets.js?v=36';

const params = new URLSearchParams(location.search);
const ROOM = params.get('room') || 'main';
const CLEAN_MODE = params.get('mode') === 'clean';
const IS_DESKTOP_HINT = params.get('desktop') === '1';
if (CLEAN_MODE) document.body.classList.add('clean-mode');

function desktopApi() {
  return window.pywebview && window.pywebview.api ? window.pywebview.api : null;
}

const STORAGE_KEY = 'farzify_cam_studio_v21';

const appState = {
  sourceMode: 'none',
  cameraMode: 'cinematic', // cinematic | showcase | portrait | macro | action | standard
  outputWidth: 1920,
  outputHeight: 1080,
  outputFps: 24,
  aspect: 'auto',
  zoom: 1.0,
  panX: 0.0,
  panY: 0.0,
  rotation: 0.0,
  rot90: 0,
  mirrorX: false,
  flipY: false,
  fitContain: false,
  // Smart Body/Face Framing + Hand Showcase
  autoFrameEnabled: false,
  frameStyle: 'upper_body', // face | upper_body | half_body | wide
  headroom: 0.17,
  smoothSpeed: 0.07,
  deadzone: 0.025,
  handFocusEnabled: true,
  handZoomEnabled: false,
  speakZoomEnabled: true,
  manualFocusLock: false,
  tapFocusPicking: false,
  manualFocusPoint: null, // { cx, cy, rx, ry, screenX, screenY }
  showFaceBox: true,
  // Optics / Bokeh (Hardware iPhone 13 Pro LiDAR Portrait by default — ZERO artificial software blur!)
  bokehSource: 'hardware', // 'hardware' | 'software'
  bokehStrength: 0.0,
  bokehFeather: 0.45,
  bgDim: 0.0,
  micProtect: true,
  // Color Grading
  grade: { ...DEFAULT_GRADE },
  activePresetId: 'camo_warm',
  // Preview Overlays
  showGrid: false,
  showSafe916: false,
  showHist: false,
  compareEnabled: false,
  compareSplit: 0.5,
  // Custom manual framing slots (hotkeys 1-4)
  framingPresets: structuredClone(DEFAULT_FRAMING_PRESETS),
  activeSlot: 1,
  phoneOledDim: false,
  autoLipSync: true,
};

let glideTween = null;
let lastAutoSrcKey = '';

// Video-frame-paced zero-lag rendering state (avoids 144Hz/165Hz wasted 4K GPU passes!)
let videoFrameDirty = true;
let sceneDirty = true;
let rvfcRunning = false;
let lastVuTs = 0;
let lastRecFramePushMs = 0;
let recVideoTrack = null;
let cachedCanvasW = 0;
let cachedCanvasH = 0;

// Real-time WebRTC glass-to-glass latency estimator for automatic PC-mic lip-sync!
let latencyStatsPrev = { jbDelay: 0, jbCount: 0, decTime: 0, decCount: 0 };
let smoothedVideoLatencyMs = 0;
let phoneTelemetryLatency = { encodeMs: 0, packetSendMs: 0, fps: 24 };

function enforceZeroJitter(peerConn) {
  if (!peerConn) return;
  try {
    for (const r of peerConn.getReceivers()) {
      if (r.track && r.track.kind === 'video') {
        try { r.playoutDelayHint = 0.0; } catch (_) {}
        try { r.jitterBufferTarget = 0; } catch (_) {}
      }
    }
  } catch (_) {}
}

async function pollWebRtcLipSync() {
  if (!pc || pc.connectionState !== 'connected') {
    latencyStatsPrev = { jbDelay: 0, jbCount: 0, decTime: 0, decCount: 0 };
    if ($('measuredLatencyBadge')) $('measuredLatencyBadge').textContent = '';
    return;
  }
  // Keep Chromium WebRTC jitter buffer pinned at absolute minimum (prevents drift to 150ms+!)
  enforceZeroJitter(pc);

  try {
    const stats = await pc.getStats();
    let jbMs = 0;
    let decMs = 0;
    let rttMs = 8;
    let fps = phoneTelemetryLatency.fps || appState.outputFps || 24;

    stats.forEach((r) => {
      if (r.type === 'inbound-rtp' && r.kind === 'video') {
        if (r.framesPerSecond > 5) fps = r.framesPerSecond;
        const dJbDelay = (r.jitterBufferDelay || 0) - latencyStatsPrev.jbDelay;
        const dJbCount = (r.jitterBufferEmittedCount || 0) - latencyStatsPrev.jbCount;
        if (dJbCount > 0 && dJbDelay >= 0) {
          jbMs = (dJbDelay / dJbCount) * 1000;
        }
        const dDecTime = (r.totalDecodeTime || 0) - latencyStatsPrev.decTime;
        const dDecCount = (r.framesDecoded || 0) - latencyStatsPrev.decCount;
        if (dDecCount > 0 && dDecTime >= 0) {
          decMs = (dDecTime / dDecCount) * 1000;
        }
        latencyStatsPrev = {
          jbDelay: r.jitterBufferDelay || 0,
          jbCount: r.jitterBufferEmittedCount || 0,
          decTime: r.totalDecodeTime || 0,
          decCount: r.framesDecoded || 0,
        };
      }
      if (r.type === 'candidate-pair' && (r.state === 'succeeded' || r.nominated) && typeof r.currentRoundTripTime === 'number') {
        rttMs = r.currentRoundTripTime * 1000;
      }
    });

    // Empirically calibrated full glass-to-glass pipeline (verified on real 4K24 recordings):
    // Phone camera ISP + sensor readout (~2.2 frames) + real phone HW encodeMs + packetSendMs
    // + Wi-Fi/USB RTT/2 + WebRTC jitter buffer + PC decode + WebGL render (~8ms) - USB mic (~14ms)
    const phoneEncMs = phoneTelemetryLatency.encodeMs > 0 ? phoneTelemetryLatency.encodeMs : 35;
    const phonePktMs = phoneTelemetryLatency.packetSendMs || 0;
    const sensorIspMs = (1000 / Math.max(15, Math.min(60, fps))) * 2.2 + 24;
    const rawEst = Math.max(40, Math.min(580, (rttMs * 0.5) + jbMs + decMs + phoneEncMs + phonePktMs + sensorIspMs));
    smoothedVideoLatencyMs = smoothedVideoLatencyMs === 0
      ? rawEst
      : (smoothedVideoLatencyMs * 0.65 + rawEst * 0.35);

    const roundedMs = Math.round(smoothedVideoLatencyMs / 5) * 5;
    if ($('measuredLatencyBadge')) {
      $('measuredLatencyBadge').textContent = `(تأخیر تصویر ~${roundedMs}ms)`;
    }

    // Lock delayNode while recording so audio pitch never warbles; update smoothly before/between takes!
    if (appState.autoLipSync && !isRecording) {
      audioEngine.applySettings({ syncOffsetMs: roundedMs });
      if ($('syncMsSlider')) $('syncMsSlider').value = roundedMs;
      if ($('valSyncMs')) $('valSyncMs').textContent = `${roundedMs} ms`;
    }
  } catch (_) {}
}

function markDirty() {
  sceneDirty = true;
}

function attachVideoFramePacer() {
  if (rvfcRunning || typeof remoteVideo.requestVideoFrameCallback !== 'function') return;
  rvfcRunning = true;
  const onFrame = (nowMs) => {
    // ZERO-HOP DIRECT RENDER: render the exact microsecond WebRTC delivers a decoded video frame!
    // Eliminates +17..42ms extra rAF VSync wait & eliminates beat-frequency frame duplicates!
    videoFrameDirty = true;
    renderCurrentFrame(nowMs || performance.now(), true, true);
    remoteVideo.requestVideoFrameCallback(onFrame);
  };
  remoteVideo.requestVideoFrameCallback(onFrame);
}

let hwDragging = false;

function syncFocusModeUI() {
  const mode = appState.manualFocusLock
    ? 'manual'
    : appState.autoFrameEnabled
      ? 'face_af'
      : appState.handFocusEnabled
        ? 'static_rack'
        : 'manual';

  document.querySelectorAll('#focusModeSeg [data-focusmode]').forEach((b) => {
    b.classList.toggle('active', b.dataset.focusmode === mode);
  });
  if ($('focusModeStatus')) {
    $('focusModeStatus').textContent = mode === 'face_af'
      ? 'ردیابی خودکار'
      : mode === 'static_rack'
        ? 'کادر ثابت + فوکوس شیء'
        : appState.manualFocusPoint
          ? 'قفل نقطه فوکوس'
          : 'قفل کامل دستی';
  }
  if ($('tapFocusBtn')) {
    $('tapFocusBtn').classList.toggle('active', appState.tapFocusPicking || Boolean(appState.manualFocusPoint));
    $('tapFocusBtn').textContent = appState.tapFocusPicking
      ? 'روی تصویر کلیک کنید...'
      : appState.manualFocusPoint
        ? 'نقطه فوکوس قفل است'
        : 'نقطه فوکوس روی تصویر';
  }
  renderCanvas.style.cursor = appState.tapFocusPicking ? 'crosshair' : 'grab';
}

async function setFocusMode(mode, silent = false) {
  glideTween = null;
  if (mode === 'manual') {
    // 100% locked static framing + 100% locked focus (ZERO AI tracking or rack-focus!)
    appState.manualFocusLock = true;
    appState.autoFrameEnabled = false;
    appState.handFocusEnabled = false;
    appState.handZoomEnabled = false;
    $('autoFrameToggle').checked = false;
    $('quickAutoFrameBtn').classList.remove('active');
    syncBokehAndHandUI();
    syncFocusModeUI();
    markDirty();
    if (!silent) showToast('قفل کامل دستی فعال شد — هیچ زوم یا فوکوس خودکاری انجام نمی‌شود');
  } else if (mode === 'static_rack') {
    // STATIC MANUAL FRAMING (NEVER zooms or pans away!) + Auto Rack-Focus onto item held close to lens!
    appState.manualFocusLock = false;
    appState.tapFocusPicking = false;
    appState.manualFocusPoint = null;
    appState.autoFrameEnabled = false;
    appState.handFocusEnabled = true;
    appState.handZoomEnabled = false;
    $('autoFrameToggle').checked = false;
    $('quickAutoFrameBtn').classList.remove('active');
    syncBokehAndHandUI();
    syncFocusModeUI();
    markDirty();
    await aiEngine.init();
    aiEngine.ensureHandModel();
    if (!silent) showToast('کادر ثابت استاتیک فعال شد — با آوردن آیتم جلوی لنز، رویش فوکوس و پشتش تار می‌شود');
  } else if (mode === 'face_af') {
    // Pro Auto-Focus: Full Upper-Body/Face Gimbal + Zoom ONLY on deliberately held-up item close to lens!
    appState.manualFocusLock = false;
    appState.tapFocusPicking = false;
    appState.manualFocusPoint = null;
    appState.autoFrameEnabled = true;
    appState.handFocusEnabled = true;
    appState.handZoomEnabled = true;
    if (appState.frameStyle === 'wide') appState.frameStyle = 'upper_body';
    $('autoFrameToggle').checked = true;
    $('quickAutoFrameBtn').classList.add('active');
    aiEngine.resetTracking(appState.zoom, appState.panX, appState.panY);
    if (phoneMeta?.capabilities?.focusMode?.includes('continuous')) {
      sendPhoneCommand({ action: 'set_focus_mode', mode: 'continuous' });
    }
    syncBokehAndHandUI();
    syncFocusModeUI();
    markDirty();
    await aiEngine.init();
    aiEngine.ensureHandModel();
    if (!silent) showToast('ردیابی خودکار بالاتنه و چهره + زوم روی آیتم نزدیک لنز فعال شد');
  }
}

function disableAutoForManual() {
  // Moving manual Zoom/Pan/Canvas locks framing STATICALLY (stops auto-zoom/pan!),
  // while preserving item rack-focus if the user is in Static+Rack mode!
  glideTween = null;
  if (appState.autoFrameEnabled) {
    appState.autoFrameEnabled = false;
    $('autoFrameToggle').checked = false;
    $('quickAutoFrameBtn').classList.remove('active');
  }
  if (appState.handZoomEnabled) {
    appState.handZoomEnabled = false;
    $('handZoomToggle').checked = false;
  }
  syncBokehAndHandUI();
  syncFocusModeUI();
  markDirty();
}

async function loadSavedState() {
  let saved = null;
  try {
    const api = desktopApi();
    if (api && typeof api.load_app_config === 'function') {
      const diskCfg = await api.load_app_config();
      if (diskCfg && Object.keys(diskCfg).length) saved = diskCfg;
    }
  } catch (_) {}

  if (!saved) {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) saved = JSON.parse(raw);
    } catch (_) {}
  }

  if (!saved) return false;
  if (saved.grade) Object.assign(appState.grade, saved.grade);
  if (Array.isArray(saved.framingPresets) && saved.framingPresets.length === 4) {
    appState.framingPresets = saved.framingPresets;
  }
  if (typeof saved.syncOffsetMs === 'number') audioEngine.settings.syncOffsetMs = saved.syncOffsetMs;
  if (typeof saved.autoLipSync === 'boolean') appState.autoLipSync = saved.autoLipSync;
  if (typeof saved.activePresetId === 'string') appState.activePresetId = saved.activePresetId;
  if (typeof saved.mirrorX === 'boolean') appState.mirrorX = saved.mirrorX;
  if (typeof saved.frameStyle === 'string') appState.frameStyle = saved.frameStyle;
  return true;
}

function saveStateSoon() {
  clearTimeout(saveStateSoon._t);
  saveStateSoon._t = setTimeout(() => {
    const snapshot = {
      grade: appState.grade,
      framingPresets: appState.framingPresets,
      syncOffsetMs: audioEngine.settings.syncOffsetMs,
      autoLipSync: appState.autoLipSync,
      activePresetId: appState.activePresetId,
      mirrorX: appState.mirrorX,
      frameStyle: appState.frameStyle,
    };
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(snapshot)); } catch (_) {}
    try {
      const api = desktopApi();
      if (api && typeof api.save_app_config === 'function') api.save_app_config(snapshot);
    } catch (_) {}
  }, 450);
}

const $ = (id) => document.getElementById(id);

const renderCanvas = $('renderCanvas');
const overlayCanvas = $('overlayCanvas');
const overlayCtx = overlayCanvas.getContext('2d');
const histCanvas = $('histCanvas');
const histCtx = histCanvas.getContext('2d');
const remoteVideo = $('remoteVideo');

// Zero-reflow cached canvas dimensions for preview overlays
if (typeof ResizeObserver !== 'undefined') {
  new ResizeObserver((entries) => {
    for (const entry of entries) {
      cachedCanvasW = Math.round(entry.contentRect.width);
      cachedCanvasH = Math.round(entry.contentRect.height);
      markDirty();
    }
  }).observe(renderCanvas);
}

const glEngine = new WebGLCinemaEngine(renderCanvas);
const aiEngine = new StudioAIEngine();
const audioEngine = new StudioAudioEngine();

const demoCanvas = document.createElement('canvas');
demoCanvas.width = 1920;
demoCanvas.height = 1080;
const demoCtx = demoCanvas.getContext('2d');

const histSampleCanvas = document.createElement('canvas');
histSampleCanvas.width = 160;
histSampleCanvas.height = 90;
const histSampleCtx = histSampleCanvas.getContext('2d', { willReadFrequently: true });

const vcamCanvas = document.createElement('canvas');
vcamCanvas.width = 1920;
vcamCanvas.height = 1080;
const vcamCtx = vcamCanvas.getContext('2d');

let pc = null;
let dataChannel = null;
let pollSeq = 0;
let pendingRemoteIce = [];
let phoneMeta = null;
let serverState = null;
const loadedLuts = new Map();
let availableLuts = [];

let isRecording = false;
let isFinalizing = false;
let recWs = null;
let mediaRecorder = null;
let recStartTs = 0;
let recTimerInt = null;
let preTapBokehSource = null;

let vcamActive = false;
let vcamWs = null;
let vcamBusy = false;
let vcamLastSentTs = 0;
let vcamTargetFps = 30;
let vcamW = 1920;
let vcamH = 1080;

let toastTimer = null;
function showToast(msg, durationMs = 2800) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), durationMs);
}

// ---------------------------------------------------------------------------
// Native Windows Titlebar Controls (Pinned at Standard Windows Top-Right!)
// ---------------------------------------------------------------------------
function wireNativeDesktopControls() {
  const winBox = $('winControls');
  const hasDesktop = IS_DESKTOP_HINT || Boolean(desktopApi());
  if (!hasDesktop) {
    winBox.classList.add('hidden');
    return;
  }
  winBox.classList.remove('hidden');

  $('winMinBtn').onclick = () => desktopApi()?.win_minimize?.();
  $('winMaxBtn').onclick = () => desktopApi()?.win_toggle_maximize?.();
  $('winCloseBtn').onclick = () => desktopApi()?.win_close?.();
  $('winFsBtn').onclick = async () => {
    const res = await desktopApi()?.win_toggle_fullscreen?.();
    if (res) $('winFsBtn').classList.toggle('active', Boolean(res.fullscreen));
  };
  $('winPinBtn').onclick = async () => {
    const res = await desktopApi()?.win_toggle_on_top?.();
    if (res) {
      $('winPinBtn').classList.toggle('active', Boolean(res.on_top));
      showToast(res.on_top ? 'پنجره روی همه برنامه‌ها سنجاق شد' : 'سنجاق پنجره برداشته شد');
    }
  };

  $('titlebar').addEventListener('dblclick', (e) => {
    if (e.target.closest('.no-drag')) return;
    desktopApi()?.win_toggle_maximize?.();
  });
}

async function pollSystemTelemetry() {
  try {
    let data = null;
    const api = desktopApi();
    if (api && typeof api.get_system_telemetry === 'function') {
      data = await api.get_system_telemetry();
    } else {
      const res = await fetch('/api/system/telemetry', { cache: 'no-store' });
      if (res.ok) data = await res.json();
    }
    if (data) {
      $('hwCpuText').textContent = `CPU ${Math.round(data.cpu_pct)}%`;
      $('hwDiskText').textContent = `${data.disk_drive} ${data.disk_free_gb} GB`;
    }
  } catch (_) {}
}

// ---------------------------------------------------------------------------
// iPhone Pro Filming Modes (Cinematic, Product Showcase, Portrait, Macro, Action, Standard)
// ---------------------------------------------------------------------------
const CAMERA_MODE_TITLES = {
  cinematic: 'سینمایی',
  showcase: 'معرفی محصول',
  portrait: 'پرتره استودیو',
  macro: 'ماکرو نزدیک',
  action: 'اکشن ضدلرزش',
  standard: 'استاندارد ۴کا',
};

function syncStudioAndPhoneResolution(reqW, reqH, fps = 24, sendToPhone = true, orientationOverride = null) {
  const longSide = Math.max(reqW, reqH);
  const shortSide = Math.min(reqW, reqH);
  const cleanFps = [24, 30, 60].includes(Number(fps)) ? Number(fps) : 24;

  // 1. Update phone format selectors in Tab 1
  const phoneKey = longSide >= 3800 ? '3840x2160'
    : longSide >= 2500 ? '2560x1440'
      : longSide >= 1900 ? '1920x1080'
        : '1280x720';
  if ($('phoneResSelect')) $('phoneResSelect').value = phoneKey;
  if ($('phoneFpsSelect')) $('phoneFpsSelect').value = String(cleanFps);

  // 2. Update Studio top output preset (respecting Reels 9:16 vs Landscape 16:9!)
  const isReels = appState.aspect === '9:16';
  let targetPreset;
  if (isReels) {
    if (longSide >= 3800) targetPreset = '2160x3840@24';
    else targetPreset = cleanFps >= 60 ? '1080x1920@60' : '1080x1920@24';
  } else {
    if (longSide >= 3800) targetPreset = cleanFps >= 30 ? '3840x2160@30' : '3840x2160@24';
    else if (longSide >= 2500) targetPreset = '2560x1440@24';
    else targetPreset = cleanFps >= 60 ? '1920x1080@60' : cleanFps >= 30 ? '1920x1080@30' : '1920x1080@24';
  }
  const sel = $('outputPresetSelect');
  if (sel && [...sel.options].some((o) => o.value === targetPreset)) {
    sel.value = targetPreset;
  }
  lastAutoSrcKey = '';
  if (!isRecording) applyOutputCanvasResolution();

  // 3. Push matching sensor resolution (+ optional atomic orientation) directly to iPhone/Android!
  if (sendToPhone && appState.sourceMode === 'phone') {
    const bitrateMbps = Number($('phoneBitrateSlider')?.value) || 18;
    const codec = $('phoneCodecSelect')?.value || 'H264';
    const cmd = { action: 'set_format', width: longSide, height: shortSide, fps: cleanFps, bitrateMbps, codec };
    if (orientationOverride) cmd.orientation = orientationOverride;
    sendPhoneCommand(cmd);
  }
}

async function applyCameraMode(mode) {
  appState.cameraMode = mode;
  $('activeCameraModeLabel').textContent = CAMERA_MODE_TITLES[mode] || mode;
  document.querySelectorAll('#iphoneModesGrid .mode-tile').forEach((el) => {
    el.classList.toggle('active', el.dataset.cmode === mode);
  });
  $('quickCinematicBtn').classList.toggle('active', mode === 'cinematic');

  if (mode === 'cinematic') {
    // True iPhone 13 Pro Hardware Cinematic Mode: strictly 1080p HD 24fps (exact A15 Portrait/Cinematic pipeline!)
    syncStudioAndPhoneResolution(1920, 1080, 24, true);
    appState.manualFocusLock = false;
    appState.manualFocusPoint = null;
    appState.tapFocusPicking = false;
    const useSw = appState.bokehSource === 'software';
    appState.bokehStrength = useSw ? 0.44 : 0.0;
    appState.bgDim = useSw ? 0.12 : 0.0;
    appState.micProtect = true;
    appState.autoFrameEnabled = true;
    appState.speakZoomEnabled = true;
    appState.handFocusEnabled = true;
    appState.handZoomEnabled = true;
    if (appState.frameStyle === 'wide') appState.frameStyle = 'upper_body';
    $('autoFrameToggle').checked = true;
    $('quickAutoFrameBtn').classList.add('active');
    aiEngine.resetTracking(appState.zoom, appState.panX, appState.panY);
    await applyCinemaPreset('camo_warm');
    syncBokehAndHandUI();
    syncFocusModeUI();
    await aiEngine.init();
    aiEngine.ensureHandModel();
    if (!useSw && phoneMeta?.isIOS) {
      sendPhoneCommand({ action: 'show_ios_portrait_tip' });
      showToast('حالت سینمایی 1080p HD فعال شد (آماده بوکه سخت‌افزاری Portrait آیفون ۱۳ پرو)');
    } else {
      showToast(useSw
        ? 'حالت سینمایی 1080p HD فعال شد (بوکه نرم‌افزاری + ردیابی چهره)'
        : 'حالت سینمایی 1080p HD فعال شد (آماده بوکه سخت‌افزاری آیفون + زوم هنگام صحبت)');
    }
  } else if (mode === 'showcase') {
    // Product Showcase: Zooms onto item held close to lens + lets iPhone LiDAR rack-focus cleanly in Hardware mode!
    appState.manualFocusLock = false;
    appState.manualFocusPoint = null;
    appState.autoFrameEnabled = true;
    appState.handFocusEnabled = true;
    appState.handZoomEnabled = true;
    const useSw = appState.bokehSource === 'software';
    appState.bokehStrength = useSw ? 0.42 : 0.0;
    appState.bgDim = useSw ? 0.12 : 0.0;
    appState.micProtect = true;
    await selectSmartFrameMode('upper_body', true);
    syncBokehAndHandUI();
    syncFocusModeUI();
    await aiEngine.init();
    await aiEngine.ensureHandModel();
    showToast('حالت معرفی محصول فعال شد — آیتم را نزدیک لنز نگه دارید');
  } else if (mode === 'portrait') {
    // iPhone 13 Pro Hardware Portrait also runs natively at 1080p HD!
    syncStudioAndPhoneResolution(1920, 1080, 24, true);
    appState.manualFocusLock = false;
    appState.manualFocusPoint = null;
    appState.autoFrameEnabled = true;
    const useSw = appState.bokehSource === 'software';
    appState.bokehStrength = useSw ? 0.48 : 0.0;
    appState.bgDim = useSw ? 0.18 : 0.0;
    appState.micProtect = true;
    appState.handFocusEnabled = true;
    appState.handZoomEnabled = false;
    await selectSmartFrameMode('upper_body', true);
    await applyCinemaPreset('soft_portrait');
    syncBokehAndHandUI();
    syncFocusModeUI();
    await aiEngine.init();
    aiEngine.ensureHandModel();
    if (!useSw && phoneMeta?.isIOS) sendPhoneCommand({ action: 'show_ios_portrait_tip' });
    showToast(useSw ? 'حالت پرتره 1080p با بوکه نرم‌افزاری فعال شد' : 'حالت پرتره 1080p HD فعال شد (آماده Portrait سخت‌افزاری آیفون)');
  } else if (mode === 'macro') {
    // Switch iPhone 13 Pro remotely to 0.5x Ultra Wide lens (focuses down to 2cm!)
    appState.bokehStrength = 0.0;
    appState.bgDim = 0.0;
    appState.autoFrameEnabled = false;
    appState.handFocusEnabled = false;
    appState.handZoomEnabled = false;
    syncBokehAndHandUI();
    $('autoFrameToggle').checked = false;
    $('quickAutoFrameBtn').classList.remove('active');
    const ultraCam = (phoneMeta?.cameras || []).find((c) => c.role === 'ultrawide');
    if (ultraCam) {
      sendPhoneCommand({ action: 'switch_camera', deviceId: ultraCam.deviceId });
      showToast('حالت ماکرو فعال شد (لنز فوق‌عریض ۰.۵× برای فوکوس بسیار نزدیک)');
    } else {
      showToast('حالت ماکرو فعال شد — لنز ۰.۵× را از بخش لنزها انتخاب کنید');
    }
  } else if (mode === 'action') {
    appState.autoFrameEnabled = true;
    appState.smoothSpeed = 0.035; // Ultra-silky stabilization
    appState.deadzone = 0.04;
    appState.bokehStrength = 0.0;
    appState.bgDim = 0.0;
    appState.handFocusEnabled = false;
    appState.handZoomEnabled = false;
    $('smoothSlider').value = appState.smoothSpeed;
    $('valSmooth').textContent = appState.smoothSpeed.toFixed(3);
    $('deadzoneSlider').value = appState.deadzone;
    $('valDeadzone').textContent = `${(appState.deadzone * 100).toFixed(1)}%`;
    glideToFrame(1.14, 0, 0, 0);
    syncBokehAndHandUI();
    showToast('حالت اکشن و ضدلرزش نرم فعال شد');
  } else if (mode === 'standard') {
    syncStudioAndPhoneResolution(3840, 2160, 24, true);
    appState.bokehStrength = 0.0;
    appState.bgDim = 0.0;
    appState.handFocusEnabled = false;
    appState.handZoomEnabled = false;
    appState.autoFrameEnabled = false;
    $('autoFrameToggle').checked = false;
    $('quickAutoFrameBtn').classList.remove('active');
    await applyCinemaPreset('clean_youtube');
    glideToFrame(1.0, 0, 0, 0);
    syncBokehAndHandUI();
    syncFocusModeUI();
    const wideCam = (phoneMeta?.cameras || []).find((c) => c.role === 'wide');
    if (wideCam) sendPhoneCommand({ action: 'switch_camera', deviceId: wideCam.deviceId });
    showToast('حالت استاندارد ۴کا شفاف فعال شد');
  }
}

// ---------------------------------------------------------------------------
// 4-Mode Smart Body / Face Framing (Face Only / Upper Body / Half Body / Wide)
// ---------------------------------------------------------------------------
const FRAME_MODE_LABELS = {
  face: 'فقط صورت (کلوزآپ)',
  upper_body: 'صورت و بالاتنه',
  half_body: 'نیم‌تنه و میز',
  wide: 'نمای باز کامل',
};

function glideToFrame(zoom, panX, panY, rotation = 0) {
  glideTween = {
    startTs: performance.now(),
    duration: 540,
    from: { zoom: appState.zoom, panX: appState.panX, panY: appState.panY, rotation: appState.rotation },
    to: { zoom, panX, panY, rotation },
  };
}

async function selectSmartFrameMode(modeKey, silent = false) {
  appState.frameStyle = modeKey;
  document.querySelectorAll('[data-fmode]').forEach((el) => {
    el.classList.toggle('active', el.dataset.fmode === modeKey);
  });

  const cfg = FRAMING_MODES[modeKey] || FRAMING_MODES.upper_body;

  if (modeKey === 'wide') {
    appState.autoFrameEnabled = false;
    appState.handZoomEnabled = false;
    $('autoFrameToggle').checked = false;
    $('quickAutoFrameBtn').classList.remove('active');
    syncBokehAndHandUI();
    syncFocusModeUI();
    glideToFrame(1.0, 0.0, 0.0, 0.0);
    if (!silent) showToast('کادر روی نمای باز کامل تنظیم شد');
  } else {
    appState.headroom = cfg.defaultHeadroom;
    $('headroomSlider').value = appState.headroom;
    $('valHeadroom').textContent = `${Math.round(appState.headroom * 100)}%`;

    // Enable Pro Face Gimbal + Auto Hand-Zoom when user picks Face / Upper Body / Half Body!
    appState.manualFocusLock = false;
    appState.manualFocusPoint = null;
    appState.autoFrameEnabled = true;
    appState.handFocusEnabled = true;
    appState.handZoomEnabled = true;
    $('autoFrameToggle').checked = true;
    $('quickAutoFrameBtn').classList.add('active');
    aiEngine.resetTracking(appState.zoom, appState.panX, appState.panY);
    syncBokehAndHandUI();
    syncFocusModeUI();

    // Immediate tasteful preview glide even while AI detects face or in Demo mode
    const previewZoom = modeKey === 'face' ? 1.85 : modeKey === 'upper_body' ? 1.34 : 1.12;
    const previewPanY = modeKey === 'face' ? -0.07 : modeKey === 'upper_body' ? -0.04 : -0.02;
    if (appState.sourceMode === 'demo' || !aiEngine.ready) {
      glideToFrame(previewZoom, 0.0, previewPanY, 0.0);
    }
    await aiEngine.init();
    aiEngine.ensureHandModel();
    if (!silent) showToast(`کادر هوشمند: ${FRAME_MODE_LABELS[modeKey]} (با زوم خودکار روی دست)`);
  }
  saveStateSoon();
}

function syncBokehAndHandUI() {
  $('bokehSlider').value = appState.bokehStrength;
  $('valBokeh').textContent = `${Math.round(appState.bokehStrength * 100)}%`;
  $('featherSlider').value = appState.bokehFeather;
  $('valFeather').textContent = `${Math.round(appState.bokehFeather * 100)}%`;
  $('bgDimSlider').value = appState.bgDim;
  $('valBgDim').textContent = `${Math.round(appState.bgDim * 100)}%`;
  if ($('micProtectCheck')) $('micProtectCheck').checked = appState.micProtect;
  if ($('speakZoomToggle')) $('speakZoomToggle').checked = appState.speakZoomEnabled;
  $('handFocusToggle').checked = appState.handFocusEnabled;
  $('handZoomToggle').checked = appState.handZoomEnabled;
  $('quickHandFocusBtn').classList.toggle('active', appState.handFocusEnabled || appState.handZoomEnabled);
  document.querySelectorAll('#bokehSourceSeg [data-bsource]').forEach((b) => {
    b.classList.toggle('active', b.dataset.bsource === appState.bokehSource);
  });
  if ($('bokehSourceBadge')) {
    $('bokehSourceBadge').textContent = appState.bokehSource === 'hardware' ? 'سخت‌افزاری آیفون' : 'نرم‌افزاری گرافیک';
  }
}

function setBokehSource(src, silent = false) {
  appState.bokehSource = src === 'software' ? 'software' : 'hardware';
  if (appState.bokehSource === 'hardware') {
    appState.bokehStrength = 0.0;
    appState.bgDim = 0.0;
    glEngine.clearMask();
    if (!silent) showToast('حالت بوکه سخت‌افزاری آیفون فعال شد — تاری نرم‌افزاری خاموش شد');
  } else {
    if (appState.bokehStrength < 0.05) {
      appState.bokehStrength = 0.44;
      appState.bgDim = 0.12;
    }
    if (!silent) showToast('حالت بوکه نرم‌افزاری کارت گرافیک فعال شد');
  }
  syncBokehAndHandUI();
  markDirty();
}

// ---------------------------------------------------------------------------
// Backend State & QR Pairing
// ---------------------------------------------------------------------------
async function fetchServerState(overrideIp = null) {
  const url = overrideIp
    ? `/api/state?room=${encodeURIComponent(ROOM)}&ip=${encodeURIComponent(overrideIp)}`
    : `/api/state?room=${encodeURIComponent(ROOM)}`;
  const res = await fetch(url, { cache: 'no-store' });
  serverState = await res.json();

  const nicSel = $('nicSelect');
  nicSel.innerHTML = '';
  for (const iface of serverState.interfaces || []) {
    const opt = document.createElement('option');
    opt.value = iface.ip;
    const tag = iface.kind === 'usb' ? 'کابل USB · بدون تأخیر' : iface.kind === 'lan' ? 'LAN / Wi-Fi' : iface.kind.toUpperCase();
    opt.textContent = `${iface.name} — ${iface.ip} (${tag})`;
    if (iface.ip === serverState.selected_ip) opt.selected = true;
    nicSel.appendChild(opt);
  }

  updateStageQrMode();
  $('modalQrCam').src = serverState.qr_cam;
  $('modalCamUrl').textContent = serverState.cam_url;
  $('modalQrSetup').src = serverState.qr_setup;
  $('modalSetupUrl').textContent = serverState.setup_url;
  $('obsCleanUrlBox').textContent = serverState.studio_clean_url;

  const encList = serverState.recording?.ffmpeg?.encoders || ['libx264'];
  const encSel = $('encoderSelect');
  const currentEnc = encSel.value;
  encSel.innerHTML = '';
  const encLabels = {
    h264_nvenc: 'انکودر گرافیکی انویدیا (پیشنهادی)',
    hevc_nvenc: 'انکودر فشرده انویدیا (HEVC)',
    h264_qsv: 'انکودر اینتل کوییک‌سینک (H.264)',
    hevc_qsv: 'انکودر اینتل کوییک‌سینک (HEVC)',
    libx264: 'انکودر پردازنده (نرم‌افزاری)',
    copy: 'ذخیره فوری بدون انکود مجدد',
  };
  for (const code of [...encList, 'copy']) {
    const opt = document.createElement('option');
    opt.value = code;
    opt.textContent = encLabels[code] || code;
    encSel.appendChild(opt);
  }
  if ([...encSel.options].some((o) => o.value === currentEnc)) encSel.value = currentEnc;

  $('recFolderInput').value = serverState.recording?.output_dir || '';
  renderRecordingsList(serverState.recordings || []);
}

let stageQrMode = 'direct';
function updateStageQrMode() {
  if (!serverState) return;
  if (stageQrMode === 'direct') {
    $('stageQrImg').src = serverState.qr_cam;
    $('stageUrlText').textContent = serverState.cam_url;
  } else {
    $('stageQrImg').src = serverState.qr_setup;
    $('stageUrlText').textContent = serverState.setup_url;
  }
  $('qrModeDirect').classList.toggle('active', stageQrMode === 'direct');
  $('qrModeSetup').classList.toggle('active', stageQrMode === 'setup');
}

// ---------------------------------------------------------------------------
// 3D LUTs & Pure Persian Color Grading UI
// ---------------------------------------------------------------------------
async function refreshLutList() {
  const res = await fetch('/api/luts', { cache: 'no-store' });
  const data = await res.json();
  availableLuts = data.luts || [];
  const sel = $('lutSelect');
  sel.innerHTML = '<option value="">بدون فیلتر لوت</option>';
  for (const l of availableLuts) {
    const opt = document.createElement('option');
    opt.value = l.id;
    opt.textContent = `${l.name} (${l.size_kb} KB)`;
    sel.appendChild(opt);
  }
  sel.value = appState.grade.lutId || '';
}

async function activateLutById(lutId) {
  appState.grade.lutId = lutId || '';
  $('lutSelect').value = appState.grade.lutId;
  if (!lutId) {
    appState.grade.lutEnabled = false;
    glEngine.setLut3D(null);
    markDirty();
    return;
  }
  if (loadedLuts.has(lutId)) {
    glEngine.setLut3D(loadedLuts.get(lutId));
    appState.grade.lutEnabled = true;
    markDirty();
    return;
  }
  const meta = availableLuts.find((x) => x.id === lutId);
  if (!meta) return;
  try {
    const txt = await (await fetch(meta.url)).text();
    const parsed = parseCubeLut(txt);
    loadedLuts.set(lutId, parsed);
    glEngine.setLut3D(parsed);
    appState.grade.lutEnabled = true;
    markDirty();
  } catch (err) {
    showToast(`خطا در خواندن فایل لوت: ${err.message}`);
  }
}

// 100% Pure, Crisp Single-Line Persian Slider Labels (Zero Bidi Wrap Bugs!)
const COLOR_SLIDER_DEFS = [
  { key: 'temperature', labelFa: 'دمای رنگ (گرم و سرد)', min: -1, max: 1, step: 0.02, fmt: (v) => (v >= 0 ? `+${Math.round(v * 100)}` : `${Math.round(v * 100)}`) },
  { key: 'tint', labelFa: 'توازن رنگ (سبز و سرخابی)', min: -1, max: 1, step: 0.02, fmt: (v) => Math.round(v * 100) },
  { key: 'exposure', labelFa: 'میزان نوردهی', min: -1.5, max: 1.5, step: 0.02, fmt: (v) => `${v >= 0 ? '+' : ''}${v.toFixed(2)}` },
  { key: 'contrast', labelFa: 'کنتراست سینمایی', min: -0.6, max: 0.8, step: 0.02, fmt: (v) => Math.round(v * 100) },
  { key: 'highlights', labelFa: 'نقاط روشن تصویر', min: -0.8, max: 0.8, step: 0.02, fmt: (v) => Math.round(v * 100) },
  { key: 'shadows', labelFa: 'روشنایی سایه‌ها', min: -0.8, max: 0.8, step: 0.02, fmt: (v) => Math.round(v * 100) },
  { key: 'whites', labelFa: 'سفیدی تصویر', min: -0.5, max: 0.5, step: 0.02, fmt: (v) => Math.round(v * 100) },
  { key: 'blacks', labelFa: 'عمق مشکی', min: -0.5, max: 0.5, step: 0.02, fmt: (v) => Math.round(v * 100) },
  { key: 'skinWarmth', labelFa: 'گرمای طبیعی پوست', min: -0.5, max: 0.8, step: 0.02, fmt: (v) => Math.round(v * 100) },
  { key: 'vibrance', labelFa: 'شادابی رنگ‌ها', min: -0.8, max: 0.8, step: 0.02, fmt: (v) => Math.round(v * 100) },
  { key: 'saturation', labelFa: 'غلظت کلی رنگ', min: -1.0, max: 0.8, step: 0.02, fmt: (v) => Math.round(v * 100) },
  { key: 'sharpen', labelFa: 'وضوح و تیزی جزئیات', min: 0, max: 1.0, step: 0.02, fmt: (v) => `${Math.round(v * 100)}%` },
  { key: 'bloom', labelFa: 'درخشش نرم سینمایی', min: 0, max: 1.0, step: 0.02, fmt: (v) => `${Math.round(v * 100)}%` },
  { key: 'vignette', labelFa: 'حاشیه تیره لنز', min: 0, max: 1.0, step: 0.02, fmt: (v) => `${Math.round(v * 100)}%` },
  { key: 'grain', labelFa: 'بافت فیلم ۳۵ میلی‌متری', min: 0, max: 1.0, step: 0.02, fmt: (v) => `${Math.round(v * 100)}%` },
];

const colorSliderEls = {};

function buildColorUI() {
  const grid = $('presetsGrid');
  grid.innerHTML = '';
  for (const p of CINEMA_PRESETS) {
    const btn = document.createElement('button');
    btn.className = 'preset-tile' + (appState.activePresetId === p.id ? ' active' : '');
    btn.dataset.pid = p.id;
    btn.innerHTML = `<span class="preset-swatch" style="background:${p.swatch}"></span><span>${p.nameFa}</span>`;
    btn.onclick = () => applyCinemaPreset(p.id);
    grid.appendChild(btn);
  }

  const container = $('colorSlidersContainer');
  container.innerHTML = '';
  for (const def of COLOR_SLIDER_DEFS) {
    const block = document.createElement('div');
    block.className = 'slider-field';
    const val = appState.grade[def.key] ?? 0;
    block.innerHTML = `<div class="slider-meta"><span>${def.labelFa}</span><span class="val tabular" dir="ltr">${def.fmt(val)}</span></div>`;
    const input = document.createElement('input');
    input.type = 'range';
    input.min = def.min;
    input.max = def.max;
    input.step = def.step;
    input.value = val;
    const valEl = block.querySelector('.val');
    input.addEventListener('input', () => {
      const nv = parseFloat(input.value);
      appState.grade[def.key] = nv;
      valEl.textContent = def.fmt(nv);
      markDirty();
      saveStateSoon();
    });
    input.addEventListener('dblclick', () => {
      appState.grade[def.key] = 0;
      input.value = 0;
      valEl.textContent = def.fmt(0);
      markDirty();
      saveStateSoon();
    });
    block.appendChild(input);
    container.appendChild(block);
    colorSliderEls[def.key] = { input, valEl, fmt: def.fmt };
  }
}

async function applyCinemaPreset(presetId) {
  const preset = CINEMA_PRESETS.find((x) => x.id === presetId);
  if (!preset) return;
  appState.activePresetId = presetId;
  Object.assign(appState.grade, preset.grade);
  syncColorSlidersFromState();
  await activateLutById(preset.grade.lutId);
  appState.grade.lutEnabled = Boolean(preset.grade.lutEnabled && preset.grade.lutId);
  document.querySelectorAll('.preset-tile').forEach((el) => {
    el.classList.toggle('active', el.dataset.pid === presetId);
  });
  saveStateSoon();
  showToast(`پروفایل «${preset.nameFa}» اعمال شد`);
}

function syncColorSlidersFromState() {
  for (const def of COLOR_SLIDER_DEFS) {
    const ref = colorSliderEls[def.key];
    if (!ref) continue;
    const v = appState.grade[def.key] ?? 0;
    ref.input.value = v;
    ref.valEl.textContent = ref.fmt(v);
  }
  $('lutIntensitySlider').value = appState.grade.lutIntensity;
  $('valLutInt').textContent = `${Math.round(appState.grade.lutIntensity * 100)}%`;
  $('lutSelect').value = appState.grade.lutId || '';
}

function recallManualSlot(slotId) {
  const fp = appState.framingPresets.find((x) => x.id === slotId);
  if (!fp) return;
  appState.activeSlot = slotId;
  appState.autoFrameEnabled = false;
  $('autoFrameToggle').checked = false;
  $('quickAutoFrameBtn').classList.remove('active');
  if (fp.aspect && fp.aspect !== appState.aspect) {
    appState.aspect = fp.aspect;
    $('aspectSelect').value = fp.aspect;
    applyOutputCanvasResolution();
  }
  glideToFrame(fp.zoom, fp.panX, fp.panY, fp.rotation || 0);
  showToast(`قاب ذخیره شده اسلات ${slotId} فعال شد`);
}

function saveManualSlot(slotId) {
  const fp = appState.framingPresets.find((x) => x.id === slotId);
  if (!fp) return;
  fp.zoom = Number(appState.zoom.toFixed(2));
  fp.panX = Number(appState.panX.toFixed(3));
  fp.panY = Number(appState.panY.toFixed(3));
  fp.rotation = Number(appState.rotation.toFixed(1));
  fp.aspect = appState.aspect;
  saveStateSoon();
  showToast(`قاب فعلی در اسلات ${slotId} ذخیره شد`);
}

function syncFrameSlidersUI() {
  $('zoomSlider').value = appState.zoom;
  $('valZoom').textContent = `${appState.zoom.toFixed(2)}×`;
  $('panXSlider').value = appState.panX;
  $('valPanX').textContent = `${Math.round(appState.panX * 100)}%`;
  $('panYSlider').value = appState.panY;
  $('valPanY').textContent = `${Math.round(appState.panY * 100)}%`;
  $('rotSlider').value = appState.rotation;
  $('valRot').textContent = `${appState.rotation.toFixed(1)}°`;
  $('mirrorXBtn').classList.toggle('active', appState.mirrorX);
  $('flipYBtn').classList.toggle('active', appState.flipY);
  $('fitContainBtn').classList.toggle('active', appState.fitContain);
  $('rot90Btn').textContent = appState.rot90 ? `چرخش ${appState.rot90}°` : 'چرخش ۹۰°';
  $('rot90Btn').classList.toggle('active', appState.rot90 !== 0);
  if ($('quickRot90Btn')) {
    $('quickRot90Btn').classList.toggle('active', appState.rot90 !== 0);
    const sp = $('quickRot90Btn').querySelector('.rot-badge');
    if (sp) {
      sp.textContent = `${appState.rot90}°`;
      sp.classList.toggle('hidden', appState.rot90 === 0);
    }
  }
  $('aspectSelect').value = appState.aspect;
  document.querySelectorAll('#aspectDockBar [data-aspect]').forEach((b) => {
    b.classList.toggle('active', b.dataset.aspect === appState.aspect);
  });
  markDirty();
}

function setOutputAspect(mode, { notifyPhone = true, silent = false } = {}) {
  if (isRecording) {
    showToast('برای تغییر فرمت افقی یا ریلز، ابتدا ضبط را متوقف کنید');
    syncFrameSlidersUI();
    return;
  }
  appState.aspect = mode;
  lastAutoSrcKey = '';
  // Explicit 16:9 / 9:16 / 4:5 / 1:1 ALWAYS outputs a clean full-bleed frame (never trapped in black pillarboxes!)
  if (mode !== 'auto') {
    appState.fitContain = false;
  }
  // Keep top resolution preset dropdown aligned with Landscape vs Reels choice (preserving 60fps too!)
  const curPreset = $('outputPresetSelect').value;
  const want60 = curPreset.endsWith('@60');
  if (mode === '9:16' && !curPreset.startsWith('1080x1920') && !curPreset.startsWith('2160x3840')) {
    const want4k = curPreset.startsWith('3840') || curPreset.startsWith('2560');
    $('outputPresetSelect').value = want4k ? '2160x3840@24' : (want60 ? '1080x1920@60' : '1080x1920@24');
  } else if (mode === '16:9' && (curPreset.startsWith('1080x1920') || curPreset.startsWith('2160x3840'))) {
    const want4k = curPreset.startsWith('2160x3840');
    $('outputPresetSelect').value = want4k ? '3840x2160@24' : (want60 ? '1920x1080@60' : '1920x1080@24');
  }

  applyOutputCanvasResolution();
  syncFrameSlidersUI();

  if (notifyPhone && appState.sourceMode === 'phone') {
    const ori = mode === '16:9' ? 'landscape' : mode === '9:16' ? 'portrait' : 'auto';
    sendPhoneCommand({ action: 'set_orientation', orientation: ori });
  }

  if (!silent) {
    const labels = {
      '16:9': 'افقی ۱۶:۹ (لنداسکیپ)',
      '9:16': 'عمودی ۹:۱۶ (ریلز و استوری)',
      '4:5': 'پست اینستاگرام ۴:۵',
      '1:1': 'کادر مربع ۱:۱',
      'auto': 'تطبیق خودکار با چرخش گوشی',
    };
    const rawW = remoteVideo.videoWidth || 0;
    const rawH = remoteVideo.videoHeight || 0;
    const effPortrait = ((appState.rot90 % 180) !== 0) ? (rawW > rawH) : (rawH > rawW);
    if (mode === '16:9' && rawW > 0 && effPortrait) {
      showToast('کادر افقی ۱۶:۹ فعال شد — برای زاویه کامل، گوشی را افقی کنید یا دکمه ۹۰° را بزنید', 3800);
    } else {
      showToast(`قالب خروجی: ${labels[mode] || mode}`);
    }
  }
}

function applyOutputCanvasResolution(srcW = 0, srcH = 0) {
  const selVal = $('outputPresetSelect').value;
  const [dims, fpsStr] = selVal.split('@');
  let [w, h] = dims.split('x').map(Number);
  const fps = Number(fpsStr) || 24;

  const longSide = Math.max(w, h);
  if (appState.aspect === 'auto') {
    const rawW = srcW || remoteVideo.videoWidth || 3840;
    const rawH = srcH || remoteVideo.videoHeight || 2160;
    const swapped = (appState.rot90 % 180) !== 0;
    const effW = swapped ? rawH : rawW;
    const effH = swapped ? rawW : rawH;
    const ratio = effW / Math.max(1, effH);
    if (effH > effW) {
      h = longSide;
      w = Math.round(longSide * ratio);
    } else {
      w = longSide;
      h = Math.round(longSide / Math.max(0.1, ratio));
    }
  } else if (appState.aspect === '9:16') {
    w = Math.round((longSide * 9) / 16);
    h = longSide;
  } else if (appState.aspect === '4:5') {
    const base = Math.min(2160, Math.round(longSide * 0.75));
    w = Math.round((base * 4) / 5);
    h = base;
  } else if (appState.aspect === '1:1') {
    w = h = Math.min(2160, Math.min(w, h));
  } else {
    w = longSide;
    h = Math.round((longSide * 9) / 16);
  }
  w = Math.max(2, w - (w % 2));
  h = Math.max(2, h - (h % 2));

  appState.outputWidth = w;
  appState.outputHeight = h;
  appState.outputFps = fps;
  glEngine.resize(w, h);
  $('recBtnText').textContent = isRecording
    ? 'توقف ضبط'
    : isFinalizing
      ? 'در حال ذخیره...'
      : `ضبط ${Math.max(w, h) >= 3800 ? '4K' : Math.max(w, h) >= 2500 ? '2K' : '1080p'}`;
}

// ---------------------------------------------------------------------------
// WebRTC Receiver + Remote Control Channel
// ---------------------------------------------------------------------------
async function signalSend(type, payload = {}) {
  try {
    await fetch('/api/signal/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ room: ROOM, sender: 'studio', target: 'phone', type, payload }),
    });
  } catch (_) {}
}

function sendPhoneCommand(cmd) {
  if (dataChannel && dataChannel.readyState === 'open') {
    try { dataChannel.send(JSON.stringify(cmd)); return; } catch (_) {}
  }
  signalSend('control', cmd);
}

async function handlePhoneOffer(offerPayload) {
  const wasConnected = appState.sourceMode === 'phone';
  if (pc) {
    try { pc.close(); } catch (_) {}
    pc = null;
    dataChannel = null;
  }

  let answerSent = false;
  const queuedLocalIce = [];

  const currentPc = new RTCPeerConnection({ iceServers: [], bundlePolicy: 'max-bundle' });
  pc = currentPc;

  currentPc.ontrack = (ev) => {
    if (pc !== currentPc) return;
    // Ultra-low-latency WebRTC jitter buffer hints (<30ms decode-to-display!)
    if (ev.receiver) {
      try { ev.receiver.playoutDelayHint = 0.0; } catch (_) {}
      try { ev.receiver.jitterBufferTarget = 0; } catch (_) {}
      try { if (ev.receiver.track) ev.receiver.track.contentHint = 'motion'; } catch (_) {}
    }
    const stream = ev.streams[0] || new MediaStream([ev.track]);
    remoteVideo.disableRemotePlayback = true;
    remoteVideo.srcObject = stream;
    remoteVideo.muted = true;
    remoteVideo.playsInline = true;
    remoteVideo.play().catch(() => {});
    attachVideoFramePacer();
    videoFrameDirty = true;
    markDirty();
    appState.sourceMode = 'phone';
    lastAutoSrcKey = '';
    $('waitingStage').classList.add('hidden');
    $('liveBadge').className = 'status-pill online';
    $('liveBadgeText').textContent = 'متصل';
    $('phoneStatusLine').textContent = 'دوربین گوشی متصل است';
    if (!wasConnected) showToast('دوربین گوشی با موفقیت متصل شد');
  };

  currentPc.ondatachannel = (ev) => {
    if (pc !== currentPc) return;
    dataChannel = ev.channel;
    dataChannel.onopen = () => sendPhoneCommand({ action: 'request_meta' });
    dataChannel.onmessage = (m) => {
      try { handlePhoneDataMessage(JSON.parse(m.data)); } catch (_) {}
    };
  };

  currentPc.onicecandidate = (ev) => {
    if (pc !== currentPc || !ev.candidate) return;
    const json = ev.candidate.toJSON();
    if (!answerSent) queuedLocalIce.push(json);
    else signalSend('ice', json);
  };

  currentPc.onconnectionstatechange = () => {
    if (pc !== currentPc) return;
    const st = currentPc.connectionState;
    if (st === 'connecting') {
      $('liveBadge').className = 'status-pill demo';
      $('liveBadgeText').textContent = 'در حال اتصال...';
      $('phoneStatusLine').textContent = 'دریافت سیگنال گوشی — در حال برقراری تصویر';
    } else if (st === 'connected') {
      enforceZeroJitter(currentPc);
      $('liveBadge').className = 'status-pill online';
      $('liveBadgeText').textContent = 'متصل';
      $('phoneStatusLine').textContent = 'دوربین گوشی متصل و زنده است';
    } else if (st === 'failed') {
      $('liveBadge').className = 'status-pill offline';
      $('liveBadgeText').textContent = 'مسدود (VPN/فایروال)';
      $('phoneStatusLine').textContent = 'فیلترشکن گوشی را خاموش یا فایروال استودیو را بزنید';
      showToast('تصویر مسدود شد: فیلترشکن گوشی را خاموش کنید یا «تنظیم خودکار فایروال» را بزنید', 5500);
    } else if (st === 'disconnected') {
      $('liveBadge').className = 'status-pill offline';
      $('liveBadgeText').textContent = 'قطع شد';
      $('phoneStatusLine').textContent = 'اتصال گوشی قطع شد — در انتظار بازگشت';
    }
  };

  await currentPc.setRemoteDescription(new RTCSessionDescription(offerPayload));
  for (const cand of pendingRemoteIce) {
    try { await currentPc.addIceCandidate(new RTCIceCandidate(cand)); } catch (_) {}
  }
  pendingRemoteIce = [];

  const answer = await currentPc.createAnswer();
  await currentPc.setLocalDescription(answer);
  await signalSend('answer', { type: answer.type, sdp: answer.sdp });
  answerSent = true;
  for (const c of queuedLocalIce) {
    await signalSend('ice', c);
  }
}

function handlePhoneDataMessage(msg) {
  if (msg.kind === 'meta') {
    phoneMeta = msg;
    renderRemoteLenses(msg.cameras || [], msg.activeDeviceId);
    if (!hwDragging) {
      renderRemoteHwControls(msg.capabilities || {}, msg.isIOS, msg.torchOn, msg.settings || {}, Boolean(msg.manualFocusLocked));
    }
    $('phoneStatusLine').textContent = msg.isIOS ? 'آیفون متصل روی شبکه محلی' : 'اندروید متصل روی شبکه محلی';
    const realW = remoteVideo.videoWidth || msg.settings?.width;
    const realH = remoteVideo.videoHeight || msg.settings?.height;
    if (realW && realH) {
      $('statInRes').textContent = `${realW}×${realH} · ${Math.round(msg.settings?.frameRate || 24)}`;
      // Sync Studio output resolution automatically when phone switches between 1080p HD and 4K!
      const phoneLong = Math.max(realW, realH);
      const studioLong = Math.max(appState.outputWidth, appState.outputHeight);
      if (!isRecording && Math.abs(phoneLong - studioLong) >= 400) {
        syncStudioAndPhoneResolution(realW, realH, Math.round(msg.settings?.frameRate || 24), false);
      }
    }
  } else if (msg.kind === 'stats') {
    const realW = remoteVideo.videoWidth || msg.width;
    const realH = remoteVideo.videoHeight || msg.height;
    $('statInRes').textContent = `${realW}×${realH} · ${msg.fps}fps`;
    $('statBitrate').textContent = `${msg.mbps} Mbps`;
    if (typeof msg.encodeMs === 'number' && msg.encodeMs > 0) phoneTelemetryLatency.encodeMs = msg.encodeMs;
    if (typeof msg.packetSendMs === 'number' && msg.packetSendMs >= 0) phoneTelemetryLatency.packetSendMs = msg.packetSendMs;
    if (typeof msg.fps === 'number' && msg.fps > 5) phoneTelemetryLatency.fps = msg.fps;
  }
}

function renderRemoteLenses(cameras, activeId) {
  const grid = $('remoteLensGrid');
  grid.innerHTML = '';
  if (!cameras.length) {
    grid.innerHTML = '<div class="empty-hint">لنزی گزارش نشد.</div>';
    return;
  }
  for (const cam of cameras) {
    const btn = document.createElement('button');
    btn.className = 'lens-btn' + (cam.deviceId === activeId ? ' active' : '');
    btn.textContent = cam.short;
    btn.title = cam.label;
    btn.onclick = () => {
      sendPhoneCommand({ action: 'switch_camera', deviceId: cam.deviceId });
      showToast(`در حال تغییر به لنز ${cam.short}...`);
    };
    grid.appendChild(btn);
  }
}

function renderRemoteHwControls(caps, isIOS, torchOn, settings = {}, manualFocusLocked = false) {
  const wrap = $('remoteHwControls');
  wrap.innerHTML = '';
  let count = 0;

  if (caps.torch) {
    count++;
    const btn = document.createElement('button');
    btn.className = 'btn btn-secondary full' + (torchOn ? ' active' : '');
    btn.textContent = torchOn ? 'فلش گوشی: روشن' : 'فلش گوشی: خاموش';
    btn.onclick = () => sendPhoneCommand({ action: 'set_hw', key: 'torch', value: !torchOn });
    wrap.appendChild(btn);
  }

  // Explicit Hardware Manual Focus Lock vs Auto-Focus toggle (prevents Android/Samsung AF from fighting back!)
  if (caps.focusDistance || (Array.isArray(caps.focusMode) && caps.focusMode.includes('manual'))) {
    count++;
    const isManual = manualFocusLocked || settings.focusMode === 'manual';
    const row = document.createElement('div');
    row.className = 'grid-12';
    const btnAf = document.createElement('button');
    btnAf.className = 'btn btn-secondary btn-sm col-span-6' + (!isManual ? ' active' : '');
    btnAf.textContent = 'اتوفوکوس لنز (AF)';
    btnAf.onclick = () => {
      sendPhoneCommand({ action: 'set_focus_mode', mode: 'continuous' });
      showToast('فوکوس لنز گوشی روی حالت خودکار قرار گرفت');
    };
    const btnMf = document.createElement('button');
    btnMf.className = 'btn btn-secondary btn-sm col-span-6' + (isManual ? ' active' : '');
    btnMf.textContent = 'قفل فوکوس دستی (MF)';
    btnMf.onclick = () => {
      setFocusMode('manual', true);
      sendPhoneCommand({ action: 'set_focus_mode', mode: 'manual' });
      showToast('فوکوس لنز گوشی روی حالت دستی قفل شد');
    };
    row.appendChild(btnAf);
    row.appendChild(btnMf);
    wrap.appendChild(row);
  }

  const defs = [
    { key: 'focusDistance', label: 'فاصله فوکوس دستی (قفل MF)' },
    { key: 'zoom', label: 'زوم اپتیکال گوشی' },
    { key: 'exposureCompensation', label: 'نوردهی سخت‌افزاری' },
    { key: 'colorTemperature', label: 'دمای رنگ سخت‌افزاری' },
  ];
  for (const d of defs) {
    if (!caps[d.key]) continue;
    count++;
    const r = caps[d.key];
    const curVal = (typeof settings[d.key] === 'number' && !Number.isNaN(settings[d.key]))
      ? Math.max(r.min, Math.min(r.max, settings[d.key]))
      : r.min;
    const blk = document.createElement('div');
    blk.className = 'slider-field';
    blk.innerHTML = `<div class="slider-meta"><span>${d.label}</span><span class="val tabular" dir="ltr">${Number(curVal).toFixed(2)}</span></div>`;
    const inp = document.createElement('input');
    inp.type = 'range';
    inp.min = r.min;
    inp.max = r.max;
    inp.step = r.step || (r.max - r.min) / 50;
    inp.value = curVal;
    inp.addEventListener('pointerdown', () => { hwDragging = true; });
    const endDrag = () => { setTimeout(() => { hwDragging = false; }, 220); };
    inp.addEventListener('pointerup', endDrag);
    inp.addEventListener('pointercancel', endDrag);
    inp.oninput = () => {
      const val = Number(inp.value);
      blk.querySelector('.val').textContent = val.toFixed(2);
      if (d.key === 'focusDistance') {
        // Lock Studio into Manual Focus too so AI never fights user's manual focus!
        if (!appState.manualFocusLock) setFocusMode('manual', true);
      }
      sendPhoneCommand({ action: 'set_hw', key: d.key, value: val });
    };
    blk.appendChild(inp);
    wrap.appendChild(blk);
  }

  if (count === 0) {
    wrap.innerHTML = isIOS
      ? '<div class="empty-hint">آیفون ۱۳ پرو متصل است: اتوفوکوس تشخیص چهره اپل و تعویض لنزهای ۰.۵×، ۱× و ۳× فعال است. برای قفل فوکوس دستی از «انتخاب نقطه فوکوس روی تصویر» در تب کادر استفاده کنید.</div>'
      : '<div class="empty-hint">کنترل سخت‌افزاری اضافه روی این لنز گزارش نشد.</div>';
  }
}

async function startStudioSignalingPoll() {
  await signalSend('studio_ready', { ts: Date.now() });
  while (true) {
    try {
      const res = await fetch(
        `/api/signal/poll?room=${encodeURIComponent(ROOM)}&client=studio&since=${pollSeq}&timeout=12`,
        { cache: 'no-store' }
      );
      if (!res.ok) { await new Promise((r) => setTimeout(r, 1200)); continue; }
      const data = await res.json();
      if (typeof data.next_seq === 'number') pollSeq = data.next_seq;
      const msgs = data.messages || [];
      const hasOfferInBatch = msgs.some((m) => m.type === 'offer');
      for (const msg of msgs) {
        if (msg.type === 'offer' && msg.payload?.sdp) {
          await handlePhoneOffer(msg.payload);
        } else if (msg.type === 'ice' && msg.payload?.candidate) {
          if (pc && pc.remoteDescription) {
            try { await pc.addIceCandidate(new RTCIceCandidate(msg.payload)); } catch (_) {}
          } else {
            pendingRemoteIce.push(msg.payload);
          }
        } else if (msg.type === 'telemetry') {
          handlePhoneDataMessage(msg.payload || {});
        } else if (msg.type === 'peer_reset' && !hasOfferInBatch) {
          pendingRemoteIce = [];
          await signalSend('studio_ready', { ts: Date.now() });
        }
      }
    } catch (_) {
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
}

// ---------------------------------------------------------------------------
// Reference Shader Test Mode
// ---------------------------------------------------------------------------
function drawSyntheticDemoFrame(t) {
  const w = demoCanvas.width;
  const h = demoCanvas.height;
  const bg = demoCtx.createLinearGradient(0, 0, w, h);
  bg.addColorStop(0, '#141417');
  bg.addColorStop(0.5, '#1d1c21');
  bg.addColorStop(1, '#0d0d0f');
  demoCtx.fillStyle = bg;
  demoCtx.fillRect(0, 0, w, h);

  const l1x = w * 0.24 + Math.sin(t * 0.35) * 18;
  const l2x = w * 0.78 + Math.cos(t * 0.3) * 20;
  for (const [lx, ly, col] of [
    [l1x, h * 0.32, 'rgba(214, 168, 108, 0.34)'],
    [l2x, h * 0.38, 'rgba(164, 184, 204, 0.22)'],
  ]) {
    const g = demoCtx.createRadialGradient(lx, ly, 16, lx, ly, 290);
    g.addColorStop(0, col);
    g.addColorStop(1, 'rgba(0,0,0,0)');
    demoCtx.fillStyle = g;
    demoCtx.fillRect(0, 0, w, h);
  }

  const sx = w * 0.5 + Math.sin(t * 0.6) * 75;
  const sy = h * 0.45 + Math.cos(t * 0.45) * 14;
  demoCtx.fillStyle = '#1f2026';
  demoCtx.beginPath();
  demoCtx.ellipse(sx, sy + 320, 310, 210, 0, 0, Math.PI * 2);
  demoCtx.fill();

  const skin = demoCtx.createRadialGradient(sx - 35, sy - 42, 22, sx, sy, 175);
  skin.addColorStop(0, '#efd0b8');
  skin.addColorStop(0.65, '#c28e6e');
  skin.addColorStop(1, '#684634');
  demoCtx.fillStyle = skin;
  demoCtx.beginPath();
  demoCtx.ellipse(sx, sy, 140, 170, 0, 0, Math.PI * 2);
  demoCtx.fill();

  const swatches = ['#735244', '#c29682', '#627a9d', '#576c43', '#8580b1', '#67bdaa', '#d67e2c', '#505ba6', '#c15a63', '#f3f3f2', '#a0a0a0', '#343434'];
  const swW = 54;
  const startX = (w - swatches.length * swW) / 2;
  swatches.forEach((hex, idx) => {
    demoCtx.fillStyle = hex;
    demoCtx.fillRect(startX + idx * swW, h - 82, swW - 6, 32);
  });

  demoCtx.fillStyle = 'rgba(244, 244, 245, 0.52)';
  demoCtx.font = '500 22px Inter, Consolas, monospace';
  demoCtx.textAlign = 'center';
  demoCtx.fillText(`FARZIFY REFERENCE CHART · 4K SHADER · ${t.toFixed(1)}s`, w / 2, 54);
}

function startDemoMode() {
  appState.sourceMode = 'demo';
  $('waitingStage').classList.add('hidden');
  $('liveBadge').className = 'status-pill demo';
  $('liveBadgeText').textContent = 'حالت دمو';
  $('statInRes').textContent = '1080p Demo';
  $('phoneStatusLine').textContent = 'نمایشگر تست رنگ فعال است';
  showToast('حالت تست رنگ و شیدر فعال شد');
}

async function startLocalCamTest() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 1920 }, height: { ideal: 1080 } },
      audio: false,
    });
    remoteVideo.srcObject = stream;
    await remoteVideo.play();
    attachVideoFramePacer();
    videoFrameDirty = true;
    markDirty();
    appState.sourceMode = 'local';
    $('waitingStage').classList.add('hidden');
    $('liveBadge').className = 'status-pill demo';
    $('liveBadgeText').textContent = 'وب‌کم سیستم';
    const st = stream.getVideoTracks()[0].getSettings();
    $('statInRes').textContent = `${st.width}×${st.height}`;
    showToast('وب‌کم سیستم متصل شد');
  } catch (_) {
    showToast('وب‌کم محلی پیدا نشد — از تست دمو یا آیفون استفاده کنید');
  }
}

// ---------------------------------------------------------------------------
// Hardware Recording (Canvas GPU + Synced PC Mic -> FFmpeg NVENC/QSV)
// ---------------------------------------------------------------------------
function formatTimer(sec) {
  const s = Math.floor(sec);
  return `${String(Math.floor(s / 3600)).padStart(2, '0')}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

function pickBestRecorderMime() {
  // Prefer zero-latency hardware MediaFoundation H.264 WebM / Baseline MP4 over heavy B-frame High-Profile software encode!
  const candidates = [
    'video/webm;codecs=h264,opus',
    'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
    'video/webm;codecs=vp8,opus',
    'video/mp4;codecs=avc1.640033,mp4a.40.2',
    'video/webm;codecs=vp9,opus',
    'video/webm',
  ];
  for (const m of candidates) {
    if (window.MediaRecorder && MediaRecorder.isTypeSupported(m)) return m;
  }
  return '';
}

async function toggleRecording() {
  if (isFinalizing) {
    showToast('لطفاً صبر کنید تا ذخیره ویدیوی قبلی تمام شود');
    return;
  }
  if (isRecording) await stopRecording();
  else await startRecording();
}

function finishRecordingUiReset() {
  isFinalizing = false;
  $('recBtn').disabled = false;
  applyOutputCanvasResolution();
}

async function startRecording() {
  if (isRecording || isFinalizing) return;
  if (appState.sourceMode === 'none') {
    showToast('ابتدا گوشی را وصل کنید یا حالت تست شیدر را فعال کنید');
    return;
  }
  if (!audioEngine.enabled) {
    try { await initMicrophone(); } catch (_) {}
  }

  const fps = appState.outputFps;
  const bitrateMbps = Number($('recBitrateSlider').value) || 35;
  const mimeType = pickBestRecorderMime();
  const wsProto = location.protocol === 'https:' ? 'wss:' : 'ws:';

  try {
    recWs = new WebSocket(`${wsProto}//${location.host}/ws/record`);
    await new Promise((resolve, reject) => {
      recWs.onopen = resolve;
      recWs.onerror = () => reject(new Error('ارتباط با موتور ضبط برقرار نشد'));
    });
  } catch (err) {
    try { recWs?.close(); } catch (_) {}
    recWs = null;
    showToast(`خطا در شروع ضبط: ${err?.message || 'خطای اتصال داخلی'}`, 4500);
    return;
  }

  const resLabel = Math.max(appState.outputWidth, appState.outputHeight) >= 3800
    ? '4K' : Math.max(appState.outputWidth, appState.outputHeight) >= 2500 ? '2K' : '1080p';

  recWs.onmessage = (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      if (msg.event === 'progress') {
        $('monitorRecMb').textContent = `${(msg.mb_written || 0).toFixed(1)} MB`;
      } else if (msg.event === 'error') {
        showToast(`خطای ضبط: ${msg.error || 'مسیر ذخیره نامعتبر'}`, 5000);
        if (isRecording) stopRecording();
        finishRecordingUiReset();
      } else if (msg.event === 'finalizing') {
        showToast('در حال پردازش نهایی فایل ویدیو...', 4500);
      } else if (msg.event === 'finished') {
        if (msg.result?.ok) {
          showToast(`ویدیو ذخیره شد: ${msg.result.filename}`, 5000);
        } else {
          showToast(`خطا در ذخیره ویدیو: ${msg.result?.error || 'نامشخص'}`, 5000);
        }
        renderRecordingsList(msg.recordings || []);
        pollSystemTelemetry();
        finishRecordingUiReset();
        try { recWs?.close(); } catch (_) {}
        recWs = null;
      }
    } catch (_) {}
  };
  recWs.onclose = () => {
    if (isFinalizing) finishRecordingUiReset();
    recWs = null;
  };

  recWs.send(JSON.stringify({
    action: 'start',
    config: {
      fps,
      resolution_label: resLabel,
      container: $('containerSelect').value,
      encoder: $('encoderSelect').value,
      bitrate_mbps: bitrateMbps,
      cfr_master: $('cfrMasterCheck').checked,
      output_dir: $('recFolderInput').value.trim(),
      mime_type: mimeType,
    },
  }));

  try {
    // Use captureStream(0) + manual frame push right after glEngine.render() -> ZERO async GPU readback lag!
    const videoStream = renderCanvas.captureStream(0);
    const vTracks = videoStream.getVideoTracks();
    recVideoTrack = vTracks[0] && typeof vTracks[0].requestFrame === 'function' ? vTracks[0] : null;
    const fallbackStream = recVideoTrack ? videoStream : renderCanvas.captureStream(fps);
    const tracks = [...fallbackStream.getVideoTracks()];
    const micOut = audioEngine.getOutputStream();
    if (micOut) tracks.push(...micOut.getAudioTracks());

    const mrOpts = { videoBitsPerSecond: bitrateMbps * 1_000_000, audioBitsPerSecond: 320_000 };
    if (mimeType) mrOpts.mimeType = mimeType;

    mediaRecorder = new MediaRecorder(new MediaStream(tracks), mrOpts);
    mediaRecorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0 && recWs && recWs.readyState === WebSocket.OPEN) {
        // Send Blob directly over WebSocket without copying multi-MB ArrayBuffers on the JS main thread!
        recWs.send(ev.data);
      }
    };
    mediaRecorder.onstop = () => {
      recVideoTrack = null;
      if (recWs && recWs.readyState === WebSocket.OPEN) {
        recWs.send(JSON.stringify({ action: 'stop' }));
      } else {
        finishRecordingUiReset();
      }
    };

    lastRecFramePushMs = 0;
    mediaRecorder.start(250);
    isRecording = true;
    // Emit Video Frame #0 synchronously at t = 0.000s alongside Audio Sample #0 for dead-on lip-sync!
    renderCurrentFrame(performance.now(), true);
    if (recVideoTrack) {
      try { recVideoTrack.requestFrame(); } catch (_) {}
      lastRecFramePushMs = performance.now();
    }
    markDirty();
    recStartTs = performance.now();
    $('recBtn').classList.add('recording');
    $('recBtnText').textContent = 'توقف ضبط';
    $('monitorRecPill').classList.remove('hidden');
    sendPhoneCommand({ action: 'set_tally', recording: true, timer: '00:00' });

    recTimerInt = setInterval(() => {
      const tStr = formatTimer((performance.now() - recStartTs) / 1000);
      $('monitorRecTimer').textContent = tStr;
      sendPhoneCommand({ action: 'set_tally', recording: true, timer: tStr.slice(3) });
    }, 500);

    showToast(`ضبط با کیفیت ${resLabel} آغاز شد`);
  } catch (err) {
    isRecording = false;
    recVideoTrack = null;
    try { recWs?.close(); } catch (_) {}
    recWs = null;
    finishRecordingUiReset();
    showToast(`خطا در راه‌اندازی ضبط ویدیو: ${err?.message || 'کدک پشتیبانی نشد'}`, 4500);
  }
}

async function stopRecording() {
  if (!isRecording) return;
  isRecording = false;
  isFinalizing = true;
  recVideoTrack = null;
  clearInterval(recTimerInt);
  recTimerInt = null;
  $('recBtn').classList.remove('recording');
  $('recBtn').disabled = true;
  $('recBtnText').textContent = 'در حال ذخیره...';
  $('monitorRecPill').classList.add('hidden');
  sendPhoneCommand({ action: 'set_tally', recording: false });
  if (mediaRecorder && mediaRecorder.state !== 'inactive') {
    mediaRecorder.stop();
  } else {
    finishRecordingUiReset();
  }
}

function formatRecordingDisplay(filename) {
  // Turn "FarzifyCam_2027-01-01_01-07-32_1080p_24fps.mp4" -> badge "1080p 24" + clean title "01:07:32 · mp4"
  const m = filename.match(/^FarzifyCam_(\d{4}-\d{2}-\d{2})_(\d{2})-(\d{2})-(\d{2})_([^_]+)_(\d+)fps\.(\w+)$/i);
  if (m) {
    return {
      badge: `${m[5]} · ${m[6]}fps`,
      title: `${m[2]}:${m[3]}:${m[4]}`,
    };
  }
  return { badge: '', title: filename };
}

function renderRecordingsList(items) {
  const box = $('recordingsList');
  box.innerHTML = '';
  if (!items.length) {
    box.innerHTML = '<div class="empty-hint">هنوز ویدیویی ضبط نشده است.</div>';
    return;
  }
  for (const it of items) {
    const disp = formatRecordingDisplay(it.filename);
    const row = document.createElement('div');
    row.className = 'rec-item';
    row.innerHTML = `
      <div class="rec-item-info" title="${it.filename}">
        <div class="rec-item-top">
          ${disp.badge ? `<span class="rec-res-badge tabular">${disp.badge}</span>` : ''}
          <span class="rec-item-name tabular">${disp.title}</span>
        </div>
        <span class="rec-item-meta tabular" dir="ltr">${it.size_mb} MB · ${it.created_at.slice(0, 10)}</span>
      </div>
      <div class="rec-item-acts">
        <button class="rec-mini-btn act-play" title="پخش ویدیو">
          <svg class="ico ico-sm" viewBox="0 0 24 24"><polygon points="6 4 20 12 6 20 6 4"/></svg>
        </button>
        <button class="rec-mini-btn act-reveal" title="نمایش در پوشه">
          <svg class="ico ico-sm" viewBox="0 0 24 24"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>
        </button>
        <button class="rec-mini-btn danger act-del" title="حذف فایل">
          <svg class="ico ico-sm" viewBox="0 0 24 24"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/></svg>
        </button>
      </div>
    `;
    row.querySelector('.act-play').onclick = () => {
      const api = desktopApi();
      if (api?.play_recording) api.play_recording(it.filename);
      else fetch(`/api/recordings/play/${encodeURIComponent(it.filename)}`, { method: 'POST' });
    };
    row.querySelector('.act-reveal').onclick = () => {
      const api = desktopApi();
      if (api?.reveal_recording) api.reveal_recording(it.filename);
      else fetch(`/api/recordings/reveal/${encodeURIComponent(it.filename)}`, { method: 'POST' });
    };
    const delBtn = row.querySelector('.act-del');
    let delConfirmTimer = null;
    delBtn.onclick = async () => {
      if (!delBtn.classList.contains('confirm-del')) {
        delBtn.classList.add('confirm-del');
        delBtn.textContent = 'حذف؟';
        delBtn.title = 'برای حذف قطعی دوباره کلیک کنید';
        clearTimeout(delConfirmTimer);
        delConfirmTimer = setTimeout(() => {
          delBtn.classList.remove('confirm-del');
          delBtn.innerHTML = '<svg class="ico ico-sm" viewBox="0 0 24 24"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/></svg>';
          delBtn.title = 'حذف فایل';
        }, 3500);
        return;
      }
      clearTimeout(delConfirmTimer);
      await fetch(`/api/recordings/${encodeURIComponent(it.filename)}`, { method: 'DELETE' });
      const r = await (await fetch('/api/recordings')).json();
      renderRecordingsList(r.recordings || []);
      pollSystemTelemetry();
      showToast('فایل ضبط‌شده حذف شد');
    };
    box.appendChild(row);
  }
}

// ---------------------------------------------------------------------------
// OBS Virtual Camera Bridge
// ---------------------------------------------------------------------------
async function toggleVirtualCamera() {
  if (vcamActive) {
    vcamActive = false;
    try { vcamWs?.close(); } catch (_) {}
    vcamWs = null;
    await fetch('/api/vcam/stop', { method: 'POST' });
    $('vcamBtn').classList.remove('active');
    $('vcamBtnText').textContent = 'وب‌کم مجازی';
    showToast('وب‌کم مجازی متوقف شد');
    return;
  }

  const [dims, fpsStr] = $('vcamResSelect').value.split('@');
  const [w, h] = dims.split('x').map(Number);
  const fps = Number(fpsStr) || 30;
  vcamW = w; vcamH = h; vcamTargetFps = fps;
  vcamCanvas.width = w; vcamCanvas.height = h;

  const res = await fetch('/api/vcam/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ width: w, height: h, fps }),
  });
  const st = await res.json();
  if (!st.running) {
    showToast(`خطای وب‌کم مجازی: ${st.error || 'درایور OBS نصب نیست'}`, 4500);
    return;
  }

  const wsProto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  vcamWs = new WebSocket(`${wsProto}//${location.host}/ws/vcam`);
  vcamWs.onopen = () => {
    vcamActive = true;
    $('vcamBtn').classList.add('active');
    $('vcamBtnText').textContent = 'وب‌کم فعال';
    showToast('وب‌کم مجازی روی OBS Virtual Camera فعال شد', 3500);
  };
  vcamWs.onclose = () => {
    vcamActive = false;
    $('vcamBtn').classList.remove('active');
    $('vcamBtnText').textContent = 'وب‌کم مجازی';
  };
}

function pumpVirtualCameraFrame(nowMs) {
  if (!vcamActive || !vcamWs || vcamWs.readyState !== WebSocket.OPEN || vcamBusy) return;
  if (nowMs - vcamLastSentTs < 1000 / vcamTargetFps) return;
  vcamLastSentTs = nowMs;
  vcamBusy = true;

  vcamCtx.fillStyle = '#000';
  vcamCtx.fillRect(0, 0, vcamW, vcamH);
  const srcAspect = renderCanvas.width / renderCanvas.height;
  const dstAspect = vcamW / vcamH;
  let dw = vcamW, dh = vcamH, dx = 0, dy = 0;
  if (srcAspect > dstAspect) { dh = vcamW / srcAspect; dy = (vcamH - dh) / 2; }
  else { dw = vcamH * srcAspect; dx = (vcamW - dw) / 2; }
  vcamCtx.drawImage(renderCanvas, dx, dy, dw, dh);

  vcamCanvas.toBlob(async (blob) => {
    try {
      if (blob && vcamWs && vcamWs.readyState === WebSocket.OPEN) {
        vcamWs.send(await blob.arrayBuffer());
      }
    } catch (_) {}
    vcamBusy = false;
  }, 'image/jpeg', 0.86);
}

// ---------------------------------------------------------------------------
// Microphone & VU Meter
// ---------------------------------------------------------------------------
async function initMicrophone(deviceId = '') {
  const devs = await audioEngine.listDevices();
  const sel = $('micSelect');
  sel.innerHTML = '';
  for (const d of devs) {
    const opt = document.createElement('option');
    opt.value = d.deviceId;
    opt.textContent = d.label;
    sel.appendChild(opt);
  }
  if (!devs.length) return;
  const chosen = deviceId || audioEngine.pickRecommendedMic();
  sel.value = chosen;
  const started = await audioEngine.start(chosen);
  sel.value = started.deviceId;
  $('syncMsSlider').value = audioEngine.settings.syncOffsetMs;
  $('valSyncMs').textContent = `${audioEngine.settings.syncOffsetMs} ms`;
}

function updateAudioMeters() {
  const lv = audioEngine.getLevels();
  $('miniVuFill').style.width = `${lv.pct}%`;
  $('miniDbText').textContent = lv.rmsDb <= -58 ? '-∞' : `${lv.rmsDb}`;
  $('vuBarFill').style.width = `${lv.pct}%`;
  $('vuRmsText').textContent = `${lv.rmsDb} dB`;
  $('vuPeakText').textContent = lv.clipping ? 'CLIP 0 dB' : `Peak ${lv.peakDb} dB`;
  $('vuPeakText').style.color = lv.clipping ? '#d9383a' : '';
}

// ---------------------------------------------------------------------------
// Preview Overlays (NEVER Burned into Video!)
// ---------------------------------------------------------------------------
function drawPreviewOverlays(aiState) {
  if (CLEAN_MODE) return;
  const w = cachedCanvasW || Math.round(renderCanvas.getBoundingClientRect().width);
  const h = cachedCanvasH || Math.round(renderCanvas.getBoundingClientRect().height);
  if (!w || !h) return;

  if (overlayCanvas.width !== w || overlayCanvas.height !== h) {
    overlayCanvas.width = w;
    overlayCanvas.height = h;
    overlayCanvas.style.width = `${w}px`;
    overlayCanvas.style.height = `${h}px`;
  }

  overlayCtx.clearRect(0, 0, w, h);

  if (appState.showGrid) {
    overlayCtx.strokeStyle = 'rgba(244, 244, 245, 0.22)';
    overlayCtx.lineWidth = 1;
    overlayCtx.beginPath();
    overlayCtx.moveTo(w / 3, 0); overlayCtx.lineTo(w / 3, h);
    overlayCtx.moveTo((w * 2) / 3, 0); overlayCtx.lineTo((w * 2) / 3, h);
    overlayCtx.moveTo(0, h / 3); overlayCtx.lineTo(w, h / 3);
    overlayCtx.moveTo(0, (h * 2) / 3); overlayCtx.lineTo(w, (h * 2) / 3);
    overlayCtx.stroke();
  }

  if (appState.showSafe916 && w > h) {
    const sw = h * (9 / 16);
    const sx = (w - sw) / 2;
    overlayCtx.fillStyle = 'rgba(11, 11, 12, 0.48)';
    overlayCtx.fillRect(0, 0, sx, h);
    overlayCtx.fillRect(sx + sw, 0, sx, h);
    overlayCtx.strokeStyle = 'rgba(201, 169, 110, 0.78)';
    overlayCtx.lineWidth = 1.5;
    overlayCtx.setLineDash([5, 4]);
    overlayCtx.strokeRect(sx, 1, sw, h - 2);
    overlayCtx.setLineDash([]);
    overlayCtx.save();
    overlayCtx.direction = 'ltr';
    overlayCtx.fillStyle = 'rgba(201, 169, 110, 0.9)';
    overlayCtx.font = '600 10.5px Inter, sans-serif';
    overlayCtx.fillText('9:16 REELS', sx + 10, 18);
    overlayCtx.restore();
  }

  // Focus Lock HUD Badge + Manual Click-to-Focus Leica Reticle
  if (appState.manualFocusPoint) {
    const fx = Math.round(appState.manualFocusPoint.screenX * w);
    const fy = Math.round(appState.manualFocusPoint.screenY * h);
    const r = 24;
    const arm = 8;
    overlayCtx.save();
    overlayCtx.strokeStyle = 'rgba(201, 169, 110, 0.94)';
    overlayCtx.lineWidth = 1.75;
    overlayCtx.beginPath();
    // 4 clean Leica-style corner brackets
    overlayCtx.moveTo(fx - r, fy - r + arm); overlayCtx.lineTo(fx - r, fy - r); overlayCtx.lineTo(fx - r + arm, fy - r);
    overlayCtx.moveTo(fx + r - arm, fy - r); overlayCtx.lineTo(fx + r, fy - r); overlayCtx.lineTo(fx + r, fy - r + arm);
    overlayCtx.moveTo(fx - r, fy + r - arm); overlayCtx.lineTo(fx - r, fy + r); overlayCtx.lineTo(fx - r + arm, fy + r);
    overlayCtx.moveTo(fx + r - arm, fy + r); overlayCtx.lineTo(fx + r, fy + r); overlayCtx.lineTo(fx + r, fy + r - arm);
    overlayCtx.stroke();
    overlayCtx.fillStyle = 'rgba(201, 169, 110, 0.9)';
    overlayCtx.fillRect(fx - 1.5, fy - 1.5, 3, 3);
    overlayCtx.restore();
  }

  if (appState.showFaceBox) {
    let badgeText = '';
    let accent = false;
    if (appState.manualFocusPoint) {
      badgeText = 'قفل فوکوس دستی (MF)';
      accent = true;
    } else if (aiState?.handActive) {
      badgeText = appState.handZoomEnabled ? 'زوم و فوکوس روی دست' : 'قفل فوکوس روی دست / محصول';
      accent = true;
    } else if (appState.autoFrameEnabled && aiState?.faceBox) {
      badgeText = `قفل چهره · ${FRAME_MODE_LABELS[appState.frameStyle] || 'هوشمند'}`;
    }
    if (badgeText) {
      overlayCtx.save();
      overlayCtx.direction = 'rtl';
      overlayCtx.font = '600 11px Vazirmatn, sans-serif';
      const tw = overlayCtx.measureText(badgeText).width + 24;
      overlayCtx.fillStyle = 'rgba(17, 17, 19, 0.84)';
      overlayCtx.fillRect(14, 14, tw, 26);
      overlayCtx.strokeStyle = accent ? 'rgba(201, 169, 110, 0.85)' : 'rgba(244, 244, 245, 0.22)';
      overlayCtx.lineWidth = 1;
      overlayCtx.strokeRect(14, 14, tw, 26);
      overlayCtx.fillStyle = accent ? '#c9a96e' : '#f4f4f5';
      overlayCtx.textAlign = 'center';
      overlayCtx.fillText(badgeText, 14 + tw / 2, 31);
      overlayCtx.restore();
    }
  }

  if (appState.compareEnabled) {
    const x = Math.round(w * appState.compareSplit);
    overlayCtx.save();
    overlayCtx.direction = 'ltr';
    overlayCtx.textAlign = 'center';
    overlayCtx.strokeStyle = 'rgba(244, 244, 245, 0.72)';
    overlayCtx.lineWidth = 1.5;
    overlayCtx.beginPath();
    overlayCtx.moveTo(x, 0);
    overlayCtx.lineTo(x, h);
    overlayCtx.stroke();

    const y = h - 78;
    overlayCtx.fillStyle = 'rgba(17, 17, 19, 0.86)';
    overlayCtx.fillRect(x - 68, y, 58, 22);
    overlayCtx.fillRect(x + 10, y, 68, 22);
    overlayCtx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
    overlayCtx.lineWidth = 1;
    overlayCtx.strokeRect(x - 68, y, 58, 22);
    overlayCtx.strokeRect(x + 10, y, 68, 22);
    overlayCtx.fillStyle = '#a1a1aa';
    overlayCtx.font = '600 10.5px Vazirmatn, sans-serif';
    overlayCtx.fillText('خام', x - 39, y + 14.5);
    overlayCtx.fillStyle = '#c9a96e';
    overlayCtx.fillText('سینمایی', x + 44, y + 14.5);
    overlayCtx.restore();
  }
}

let histCounter = 0;
function updateHistogram() {
  if (!appState.showHist || CLEAN_MODE) return;
  histCounter = (histCounter + 1) % 6;
  if (histCounter !== 0) return;

  histSampleCtx.drawImage(renderCanvas, 0, 0, 160, 90);
  const img = histSampleCtx.getImageData(0, 0, 160, 90).data;
  const rBins = new Uint32Array(64);
  const gBins = new Uint32Array(64);
  const bBins = new Uint32Array(64);
  let maxV = 1;
  for (let i = 0; i < img.length; i += 4) {
    if (++rBins[img[i] >> 2] > maxV) maxV = rBins[img[i] >> 2];
    if (++gBins[img[i + 1] >> 2] > maxV) maxV = gBins[img[i + 1] >> 2];
    if (++bBins[img[i + 2] >> 2] > maxV) maxV = bBins[img[i + 2] >> 2];
  }

  const W = histCanvas.width;
  const H = histCanvas.height;
  histCtx.clearRect(0, 0, W, H);
  histCtx.globalCompositeOperation = 'lighter';
  const drawCh = (bins, col) => {
    histCtx.fillStyle = col;
    histCtx.beginPath();
    histCtx.moveTo(0, H);
    for (let i = 0; i < 64; i++) {
      histCtx.lineTo((i / 63) * W, H - (bins[i] / maxV) * (H - 6));
    }
    histCtx.lineTo(W, H);
    histCtx.closePath();
    histCtx.fill();
  };
  drawCh(rBins, 'rgba(217, 78, 78, 0.45)');
  drawCh(gBins, 'rgba(110, 184, 134, 0.45)');
  drawCh(bBins, 'rgba(130, 162, 198, 0.45)');
  histCtx.globalCompositeOperation = 'source-over';
}

// ---------------------------------------------------------------------------
// Main Render Loop (Video-Frame-Paced — Zero Wasted 144Hz 4K GPU Work!)
// ---------------------------------------------------------------------------
let lastRenderedAiOut = null;

function renderCurrentFrame(nowMs, forceRender = false, fromVideoFrame = false) {
  const timeSec = nowMs * 0.001;

  let videoSource = null;
  if (appState.sourceMode === 'phone' || appState.sourceMode === 'local') {
    if (remoteVideo.readyState >= 2 && remoteVideo.videoWidth > 0) videoSource = remoteVideo;
  } else if (appState.sourceMode === 'demo') {
    drawSyntheticDemoFrame(timeSec);
    videoSource = demoCanvas;
    sceneDirty = true;
  }
  if (!videoSource) return;

  const rvfcSupported = typeof remoteVideo.requestVideoFrameCallback === 'function';
  // Keepalive frame during recording ONLY if >110ms passed without a new real camera frame (prevents stutter!)
  const recKeepalive = isRecording && recVideoTrack && !fromVideoFrame && (
    appState.sourceMode === 'demo'
      ? (nowMs - lastRecFramePushMs >= (1000 / Math.max(1, appState.outputFps)) - 3)
      : (nowMs - lastRecFramePushMs >= 110)
  );
  const shouldRender = forceRender || fromVideoFrame || !rvfcSupported || videoFrameDirty || sceneDirty || Boolean(glideTween) || recKeepalive;
  if (!shouldRender) return;

  const hadNewVideoFrame = fromVideoFrame || videoFrameDirty || !rvfcSupported;
  videoFrameDirty = false;
  sceneDirty = false;

  const needMask = appState.bokehSource === 'software' && (appState.bokehStrength > 0.005 || appState.bgDim > 0.005);
  const needHand = !appState.manualFocusLock && (appState.handFocusEnabled || appState.handZoomEnabled);
  const needAi = appState.autoFrameEnabled || needMask || needHand || Boolean(appState.manualFocusPoint);
  const isSpeakingNow = audioEngine.enabled && !audioEngine.muted && audioEngine.getLevels().rmsDb > -39;
  let aiOut = lastRenderedAiOut;

  if (needAi && videoSource === remoteVideo) {
    if (!aiEngine.ready && !aiEngine.loading) aiEngine.init();
    if (hadNewVideoFrame || appState.manualFocusPoint) {
      aiOut = aiEngine.processFrame(
        remoteVideo,
        {
          autoFrameEnabled: appState.autoFrameEnabled,
          frameStyle: appState.frameStyle,
          headroom: appState.headroom,
          smoothSpeed: appState.smoothSpeed,
          deadzone: appState.deadzone,
          rot90: appState.rot90,
          flipY: appState.flipY,
          manualFocusLock: appState.manualFocusLock,
          manualFocusPoint: appState.manualFocusPoint,
          hardwareBokeh: appState.bokehSource === 'hardware',
          speakZoomEnabled: appState.speakZoomEnabled,
          isSpeaking: isSpeakingNow,
          handFocusEnabled: appState.handFocusEnabled,
          handZoomEnabled: appState.handZoomEnabled,
          needMask,
        },
        nowMs
      );
      lastRenderedAiOut = aiOut;
      if (aiOut.mask) glEngine.updateMask(aiOut.mask.data, aiOut.mask.width, aiOut.mask.height);
      if (aiOut.autoFrame && !glideTween && !appState.manualFocusLock) {
        appState.zoom = aiOut.autoFrame.zoom;
        appState.panX = aiOut.autoFrame.panX;
        appState.panY = aiOut.autoFrame.panY;
        if (Math.abs(parseFloat($('zoomSlider').value) - appState.zoom) > 0.02) {
          syncFrameSlidersUI();
        }
      }
    }
  } else {
    lastRenderedAiOut = null;
    aiOut = null;
    if (!needMask) glEngine.clearMask();
  }

  // Automatically adapt canvas orientation to phone (portrait vs landscape) ONLY when aspect='auto'
  const srcW = videoSource.videoWidth || videoSource.width || 1920;
  const srcH = videoSource.videoHeight || videoSource.height || 1080;
  if (appState.aspect === 'auto' && !isRecording) {
    const key = `${srcW}x${srcH}x${appState.rot90}`;
    if (key !== lastAutoSrcKey) {
      lastAutoSrcKey = key;
      applyOutputCanvasResolution(srcW, srcH);
    }
  }

  // Smart Orientation Assist Banner: notify cleanly if user wants 16:9 Landscape while phone sensor is still vertical!
  if (!CLEAN_MODE && $('orientAssistBanner')) {
    const swapped = (appState.rot90 % 180) !== 0;
    const effPortrait = swapped ? (srcW > srcH) : (srcH > srcW);
    const showAssist = appState.sourceMode === 'phone' && appState.aspect === '16:9' && effPortrait && !appState.fitContain;
    $('orientAssistBanner').classList.toggle('hidden', !showAssist);
  }

  const effectiveFocusZone = appState.manualFocusPoint || aiOut?.focusZone;
  const effectiveRackFocus = appState.manualFocusPoint ? 1.0 : (aiOut?.rackFocus ?? 0.0);

  glEngine.render(
    videoSource,
    {
      zoom: appState.zoom,
      panX: appState.panX,
      panY: appState.panY,
      rotation: appState.rot90 + appState.rotation,
      mirrorX: appState.mirrorX,
      flipY: appState.flipY,
      fitContain: appState.fitContain,
      bokehStrength: appState.bokehStrength,
      bokehFeather: appState.bokehFeather,
      bgDim: appState.bgDim,
      micProtect: appState.micProtect,
      faceZone: aiOut?.faceBox,
      focusZone: effectiveFocusZone,
      rackFocus: effectiveRackFocus,
      ...appState.grade,
      compareSplit: appState.compareEnabled ? appState.compareSplit : 0.0,
    },
    timeSec
  );

  // Push EVERY real camera frame 1:1 into MediaRecorder immediately after GPU render (zero stutter / zero dropped frames!)
  if (isRecording && recVideoTrack) {
    const pushNow = fromVideoFrame || recKeepalive || (!rvfcSupported && (nowMs - lastRecFramePushMs >= (1000 / Math.max(1, appState.outputFps)) - 4));
    if (pushNow) {
      try { recVideoTrack.requestFrame(); } catch (_) {}
      lastRecFramePushMs = nowMs;
    }
  }

  pumpVirtualCameraFrame(nowMs);
  drawPreviewOverlays(aiOut);
  updateHistogram();
}

function renderLoop(nowMs) {
  requestAnimationFrame(renderLoop);

  if (glideTween) {
    const t = Math.min(1, (nowMs - glideTween.startTs) / glideTween.duration);
    const ease = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
    appState.zoom = glideTween.from.zoom + (glideTween.to.zoom - glideTween.from.zoom) * ease;
    appState.panX = glideTween.from.panX + (glideTween.to.panX - glideTween.from.panX) * ease;
    appState.panY = glideTween.from.panY + (glideTween.to.panY - glideTween.from.panY) * ease;
    appState.rotation = glideTween.from.rotation + (glideTween.to.rotation - glideTween.from.rotation) * ease;
    syncFrameSlidersUI();
    if (t >= 1) glideTween = null;
  }

  // Throttle VU meter DOM updates to 20Hz instead of 144Hz
  if (nowMs - lastVuTs >= 50) {
    lastVuTs = nowMs;
    updateAudioMeters();
  }

  renderCurrentFrame(nowMs, false);
}

// ---------------------------------------------------------------------------
// Interactive Viewport Drag / Zoom / Compare
// ---------------------------------------------------------------------------
let draggingCanvas = false, draggingCompare = false;
let dragStartX = 0, dragStartY = 0, startPanX = 0, startPanY = 0;

function screenClickToSrcUV(relX, relY) {
  let px = relX - 0.5;
  let py = relY - 0.5;
  if (appState.mirrorX) px = -px;
  if (appState.flipY) py = -py;
  const srcW = remoteVideo.videoWidth || demoCanvas.width || 1920;
  const srcH = remoteVideo.videoHeight || demoCanvas.height || 1080;
  const srcAspect = srcW / Math.max(1, srcH);
  const dstAspect = appState.outputWidth / Math.max(1, appState.outputHeight);
  const z = Math.max(1.0, appState.zoom);
  const rad = ((appState.rot90 + appState.rotation) * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  let qx = (px * dstAspect) / z;
  let qy = py / z;
  const rx = qx * c - qy * s;
  const ry = qx * s + qy * c;
  const rotW = Math.abs(c) * dstAspect + Math.abs(s);
  const rotH = Math.abs(s) * dstAspect + Math.abs(c);
  const k = appState.fitContain
    ? Math.max(srcAspect / rotW, 1.0 / rotH)
    : Math.min(srcAspect / rotW, 1.0 / rotH);
  const u = Math.max(0.05, Math.min(0.95, (rx * k) / srcAspect + 0.5 + appState.panX));
  const v = Math.max(0.05, Math.min(0.95, (ry * k) + 0.5 + appState.panY));
  return { cx: u, cy: v };
}

renderCanvas.addEventListener('mousedown', (e) => {
  const rect = renderCanvas.getBoundingClientRect();
  const relX = (e.clientX - rect.left) / rect.width;
  const relY = (e.clientY - rect.top) / rect.height;
  if (appState.compareEnabled && Math.abs(relX - appState.compareSplit) < 0.06) {
    draggingCompare = true;
    return;
  }
  // Tap-to-Focus Point Lock (via Tap Focus button OR Alt+Click anywhere on monitor!)
  if (appState.tapFocusPicking || e.altKey) {
    const uv = screenClickToSrcUV(relX, relY);
    appState.tapFocusPicking = false;
    if (preTapBokehSource === null) preTapBokehSource = appState.bokehSource;
    appState.manualFocusPoint = { cx: uv.cx, cy: uv.cy, rx: 0.22, ry: 0.22, screenX: relX, screenY: relY };
    if (appState.bokehStrength < 0.35) {
      appState.bokehSource = 'software';
      appState.bokehStrength = 0.55;
      syncBokehAndHandUI();
    }
    setFocusMode('manual', true);
    showToast('فوکوس سینمایی روی نقطه انتخابی قفل شد (دستی)');
    markDirty();
    return;
  }
  disableAutoForManual();
  draggingCanvas = true;
  dragStartX = e.clientX;
  dragStartY = e.clientY;
  startPanX = appState.panX;
  startPanY = appState.panY;
});

window.addEventListener('mousemove', (e) => {
  if (draggingCompare) {
    const rect = renderCanvas.getBoundingClientRect();
    appState.compareSplit = Math.max(0.05, Math.min(0.95, (e.clientX - rect.left) / rect.width));
    markDirty();
    return;
  }
  if (!draggingCanvas) return;
  const rect = renderCanvas.getBoundingClientRect();
  const dx = (e.clientX - dragStartX) / rect.width;
  const dy = (e.clientY - dragStartY) / rect.height;
  const dir = appState.mirrorX ? 1 : -1;
  appState.panX = Math.max(-0.45, Math.min(0.45, startPanX + dx * dir));
  appState.panY = Math.max(-0.45, Math.min(0.45, startPanY - dy));
  syncFrameSlidersUI();
});

window.addEventListener('mouseup', () => { draggingCanvas = false; draggingCompare = false; });

renderCanvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  disableAutoForManual();
  appState.zoom = Math.max(1.0, Math.min(3.0, Number((appState.zoom + (e.deltaY < 0 ? 0.06 : -0.06)).toFixed(2))));
  syncFrameSlidersUI();
}, { passive: false });

// ---------------------------------------------------------------------------
// Wire All Controls
// ---------------------------------------------------------------------------
function wireEvents() {
  document.querySelectorAll('.insp-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.insp-tab').forEach((b) => b.classList.remove('active'));
      document.querySelectorAll('.tab-pane').forEach((p) => p.classList.remove('active'));
      btn.classList.add('active');
      $(`tab-${btn.dataset.tab}`).classList.add('active');
    });
  });

  // iPhone Pro Camera Modes
  document.querySelectorAll('#iphoneModesGrid .mode-tile').forEach((btn) => {
    btn.addEventListener('click', () => applyCameraMode(btn.dataset.cmode));
  });
  $('quickCinematicBtn').onclick = () => {
    const isCinActive = appState.cameraMode === 'cinematic' && $('quickCinematicBtn').classList.contains('active');
    applyCameraMode(isCinActive ? 'standard' : 'cinematic');
  };

  // 1-Click Landscape / Reels / Post / Square / Auto format bar in Bottom Dock
  document.querySelectorAll('#aspectDockBar [data-aspect]').forEach((btn) => {
    btn.addEventListener('click', () => setOutputAspect(btn.dataset.aspect));
  });

  // Smart Body / Face Framing Buttons (both Dock & Inspector stay synced!)
  document.querySelectorAll('[data-fmode]').forEach((btn) => {
    btn.addEventListener('click', () => selectSmartFrameMode(btn.dataset.fmode));
  });

  // 3-Way Focus Mode Segmented Control (Face AF / Hand AF / Strict Manual Lock MF)
  document.querySelectorAll('#focusModeSeg [data-focusmode]').forEach((btn) => {
    btn.addEventListener('click', () => setFocusMode(btn.dataset.focusmode));
  });
  if ($('tapFocusBtn')) {
    $('tapFocusBtn').onclick = () => {
      appState.tapFocusPicking = !appState.tapFocusPicking;
      syncFocusModeUI();
      if (appState.tapFocusPicking) showToast('روی هر نقطه از تصویر کلیک کنید تا فوکوس همانجا قفل شود');
    };
  }
  if ($('clearFocusPtBtn')) {
    $('clearFocusPtBtn').onclick = () => {
      appState.tapFocusPicking = false;
      appState.manualFocusPoint = null;
      if (preTapBokehSource === 'hardware') {
        setBokehSource('hardware', true);
      }
      preTapBokehSource = null;
      syncFocusModeUI();
      markDirty();
      showToast('نقطه فوکوس دستی حذف شد');
    };
  }
  if ($('orientAssistRotBtn')) {
    $('orientAssistRotBtn').onclick = () => {
      appState.rot90 = (appState.rot90 + 90) % 360;
      lastAutoSrcKey = '';
      syncFrameSlidersUI();
      showToast(`تصویر ${appState.rot90}° چرخانده شد (لنداسکیپ کامل)`);
    };
  }
  if ($('orientAssistFitBtn')) {
    $('orientAssistFitBtn').onclick = () => {
      appState.fitContain = true;
      syncFrameSlidersUI();
      showToast('نمایش کامل سنسور بدون برش فعال شد');
    };
  }

  // Hand / Product Showcase Quick Toggle + Inspector Switches
  const setHandMode = async (focusOn, zoomOn) => {
    if (focusOn || zoomOn) {
      appState.manualFocusLock = false;
      appState.manualFocusPoint = null;
      appState.tapFocusPicking = false;
    }
    appState.handFocusEnabled = focusOn;
    appState.handZoomEnabled = zoomOn;
    syncBokehAndHandUI();
    syncFocusModeUI();
    markDirty();
    if (focusOn || zoomOn) {
      showToast('تشخیص دست و محصول فعال شد — دستتان را جلوی دوربین بیاورید');
      await aiEngine.ensureHandModel();
    } else {
      showToast('فوکوس روی دست غیرفعال شد');
    }
  };
  $('quickHandFocusBtn').onclick = () => {
    const turningOn = !(appState.handFocusEnabled || appState.handZoomEnabled);
    setHandMode(turningOn, turningOn);
  };
  $('handFocusToggle').onchange = () => setHandMode($('handFocusToggle').checked, appState.handZoomEnabled);
  $('handZoomToggle').onchange = () => setHandMode(appState.handFocusEnabled, $('handZoomToggle').checked);

  const setDrawerOpen = (open) => {
    $('inspectorPanel').classList.toggle('open', open);
    $('inspectorDrawerBtn').classList.toggle('active', open);
    if ($('drawerBackdrop')) $('drawerBackdrop').classList.toggle('hidden', !open);
  };
  $('inspectorDrawerBtn').onclick = () => setDrawerOpen(!$('inspectorPanel').classList.contains('open'));
  if ($('drawerBackdrop')) $('drawerBackdrop').onclick = () => setDrawerOpen(false);
  window.addEventListener('resize', () => {
    if (window.innerWidth > 940 && $('inspectorPanel').classList.contains('open')) {
      setDrawerOpen(false);
    }
  });

  // 1-Click Copy URL on Waiting Stage & Pairing Modal pills
  ['stageUrlText', 'modalCamUrl', 'modalSetupUrl'].forEach((id) => {
    const el = $(id);
    if (!el) return;
    el.addEventListener('click', async () => {
      const txt = (el.textContent || '').trim();
      if (!txt || txt === '...') return;
      try {
        await navigator.clipboard.writeText(txt);
        showToast('آدرس اتصال کپی شد');
      } catch (_) {}
    });
  });

  $('qrModeDirect').onclick = () => { stageQrMode = 'direct'; updateStageQrMode(); };
  $('qrModeSetup').onclick = () => { stageQrMode = 'setup'; updateStageQrMode(); };
  $('demoModeBtn').onclick = startDemoMode;
  $('localCamTestBtn').onclick = startLocalCamTest;

  $('pairModalBtn').onclick = async () => { await fetchServerState(); $('pairModal').classList.remove('hidden'); };
  $('closePairModalBtn').onclick = () => $('pairModal').classList.add('hidden');
  $('pairModal').addEventListener('click', (e) => { if (e.target === $('pairModal')) $('pairModal').classList.add('hidden'); });
  $('nicSelect').onchange = () => fetchServerState($('nicSelect').value);
  $('firewallSetupBtn').onclick = () => {
    const api = desktopApi();
    if (api?.run_firewall_setup) {
      api.run_firewall_setup();
      showToast('پنجره مجوز فایروال ویندوز باز شد');
    }
  };

  $('outputPresetSelect').onchange = () => {
    const val = $('outputPresetSelect').value;
    const [dims, fpsStr] = val.split('@');
    const [pw, ph] = dims.split('x').map(Number);
    const pfps = Number(fpsStr) || 24;
    const isReels = val.startsWith('1080x1920') || val.startsWith('2160x3840');
    const targetOri = isReels ? 'portrait' : 'landscape';
    setOutputAspect(isReels ? '9:16' : '16:9', { notifyPhone: false, silent: true });
    // Single atomic command updates both phone orientation AND sensor resolution without overlapping getUserMedia!
    syncStudioAndPhoneResolution(pw, ph, pfps, true, targetOri);
    showToast(`رزولوشن گوشی و خروجی روی ${Math.max(pw, ph) >= 3800 ? '4K' : Math.max(pw, ph) >= 2500 ? '2K' : '1080p HD'} · ${pfps}fps تنظیم شد`);
  };

  $('compareBtn').onclick = () => {
    appState.compareEnabled = !appState.compareEnabled;
    $('compareBtn').classList.toggle('active', appState.compareEnabled);
    markDirty();
  };

  $('snapshotBtn').onclick = () => {
    // Render one fresh frame synchronously since preserveDrawingBuffer is false for zero-lag GPU swap
    renderCurrentFrame(performance.now(), true);
    const a = document.createElement('a');
    a.href = renderCanvas.toDataURL('image/png');
    a.download = `FarzifyCam_${Date.now()}.png`;
    a.click();
    showToast(`عکس فوری (${appState.outputWidth}×${appState.outputHeight}) ذخیره شد`);
  };

  $('vcamBtn').onclick = toggleVirtualCamera;
  $('recBtn').onclick = toggleRecording;

  $('phoneBitrateSlider').oninput = () => { $('valPhoneBitrate').textContent = `${$('phoneBitrateSlider').value} Mbps`; };
  $('applyPhoneFmtBtn').onclick = () => {
    const [w, h] = $('phoneResSelect').value.split('x').map(Number);
    const fps = Number($('phoneFpsSelect').value);
    syncStudioAndPhoneResolution(w, h, fps, true);
    showToast(`گوشی و ضبط روی ${Math.max(w, h) >= 3800 ? '4K' : Math.max(w, h) >= 2500 ? '2K' : '1080p HD'} · ${fps}fps تنظیم شد`);
  };
  $('renegotiateBtn').onclick = () => { sendPhoneCommand({ action: 'renegotiate' }); showToast('درخواست اتصال مجدد ارسال شد'); };

  $('sendPrompterBtn').onclick = () => {
    sendPhoneCommand({ action: 'set_prompter', enabled: true, text: $('prompterInput').value });
    showToast('تله‌پرامپتر روی گوشی فعال شد');
  };
  $('clearPrompterBtn').onclick = () => sendPhoneCommand({ action: 'set_prompter', enabled: false, text: '' });
  $('copyObsUrlBtn').onclick = async () => {
    await navigator.clipboard.writeText($('obsCleanUrlBox').textContent);
    showToast('آدرس خروجی تمیز برای OBS کپی شد');
  };

  const setAutoFrame = async (on) => {
    if (on) {
      appState.manualFocusLock = false;
      appState.manualFocusPoint = null;
      appState.tapFocusPicking = false;
      appState.handFocusEnabled = true;
      appState.handZoomEnabled = true;
    } else {
      appState.handZoomEnabled = false;
    }
    appState.autoFrameEnabled = on;
    $('autoFrameToggle').checked = on;
    $('quickAutoFrameBtn').classList.toggle('active', on);
    syncBokehAndHandUI();
    syncFocusModeUI();
    markDirty();
    if (on) {
      if (appState.frameStyle === 'wide') appState.frameStyle = 'upper_body';
      aiEngine.resetTracking(appState.zoom, appState.panX, appState.panY);
      showToast('فوکوس خودکار فعال شد (ردیابی چهره + زوم خودکار روی دست)');
      await aiEngine.init();
      aiEngine.ensureHandModel();
    }
  };
  $('autoFrameToggle').onchange = () => setAutoFrame($('autoFrameToggle').checked);
  $('quickAutoFrameBtn').onclick = () => setAutoFrame(!appState.autoFrameEnabled);
  if ($('speakZoomToggle')) {
    $('speakZoomToggle').onchange = () => {
      appState.speakZoomEnabled = $('speakZoomToggle').checked;
      showToast(appState.speakZoomEnabled ? 'زوم سینمایی نرم هنگام صحبت فعال شد' : 'زوم هنگام صحبت خاموش شد');
    };
  }
  $('headroomSlider').oninput = () => { appState.headroom = parseFloat($('headroomSlider').value); $('valHeadroom').textContent = `${Math.round(appState.headroom * 100)}%`; };
  $('smoothSlider').oninput = () => { appState.smoothSpeed = parseFloat($('smoothSlider').value); $('valSmooth').textContent = appState.smoothSpeed.toFixed(3); };
  $('deadzoneSlider').oninput = () => { appState.deadzone = parseFloat($('deadzoneSlider').value); $('valDeadzone').textContent = `${(appState.deadzone * 100).toFixed(1)}%`; };
  $('showFaceBoxCheck').onchange = () => { appState.showFaceBox = $('showFaceBoxCheck').checked; };

  $('aspectSelect').onchange = () => setOutputAspect($('aspectSelect').value);
  $('zoomSlider').oninput = () => { disableAutoForManual(); appState.zoom = parseFloat($('zoomSlider').value); syncFrameSlidersUI(); };
  $('panXSlider').oninput = () => { disableAutoForManual(); appState.panX = parseFloat($('panXSlider').value); syncFrameSlidersUI(); };
  $('panYSlider').oninput = () => { disableAutoForManual(); appState.panY = parseFloat($('panYSlider').value); syncFrameSlidersUI(); };
  $('rotSlider').oninput = () => { disableAutoForManual(); appState.rotation = parseFloat($('rotSlider').value); syncFrameSlidersUI(); };
  $('fitContainBtn').onclick = () => {
    appState.fitContain = !appState.fitContain;
    syncFrameSlidersUI();
    showToast(appState.fitContain ? 'نمایش کامل سنسور (بدون برش)' : 'پر کردن کامل کادر خروجی');
  };
  const stepRotate90 = () => {
    appState.rot90 = (appState.rot90 + 90) % 360;
    lastAutoSrcKey = '';
    if (appState.aspect === 'auto' && !isRecording) applyOutputCanvasResolution();
    syncFrameSlidersUI();
  };
  $('rot90Btn').onclick = stepRotate90;
  if ($('quickRot90Btn')) $('quickRot90Btn').onclick = stepRotate90;
  $('mirrorXBtn').onclick = () => { appState.mirrorX = !appState.mirrorX; syncFrameSlidersUI(); saveStateSoon(); };
  $('flipYBtn').onclick = () => { appState.flipY = !appState.flipY; syncFrameSlidersUI(); };
  $('resetFrameBtn').onclick = () => {
    disableAutoForManual();
    appState.zoom = 1.0; appState.panX = 0; appState.panY = 0; appState.rotation = 0; appState.rot90 = 0; appState.fitContain = false;
    lastAutoSrcKey = '';
    if (appState.aspect === 'auto' && !isRecording) applyOutputCanvasResolution();
    document.querySelectorAll('[data-fmode]').forEach((el) => el.classList.toggle('active', el.dataset.fmode === 'wide'));
    syncFrameSlidersUI();
  };
  document.querySelectorAll('.save-preset-btn').forEach((b) => { b.onclick = () => saveManualSlot(Number(b.dataset.slot)); });

  $('lutSelect').onchange = () => { activateLutById($('lutSelect').value); saveStateSoon(); };
  $('lutIntensitySlider').oninput = () => {
    appState.grade.lutIntensity = parseFloat($('lutIntensitySlider').value);
    $('valLutInt').textContent = `${Math.round(appState.grade.lutIntensity * 100)}%`;
    markDirty();
    saveStateSoon();
  };
  $('toggleLutBtn').onclick = () => {
    if (!appState.grade.lutId) return;
    appState.grade.lutEnabled = !appState.grade.lutEnabled;
    markDirty();
    showToast(appState.grade.lutEnabled ? 'فیلتر لوت فعال شد' : 'فیلتر لوت خاموش شد');
  };
  $('importLutBtn').onclick = async () => {
    const api = desktopApi();
    if (api && typeof api.pick_lut_file === 'function') {
      const res = await api.pick_lut_file();
      if (res?.ok && res.lut) {
        await refreshLutList();
        await activateLutById(res.lut.id);
        showToast(`فایل لوت «${res.lut.name}» اضافه شد`);
      } else if (res?.error) showToast(res.error);
      return;
    }
    $('lutFileInput').click();
  };
  $('lutFileInput').onchange = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const fd = new FormData();
    fd.append('file', file);
    const data = await (await fetch('/api/luts/upload', { method: 'POST', body: fd })).json();
    if (data.ok && data.lut) {
      await refreshLutList();
      await activateLutById(data.lut.id);
      showToast(`فایل لوت «${data.lut.name}» اضافه شد`);
    }
    e.target.value = '';
  };
  $('resetColorBtn').onclick = () => applyCinemaPreset('natural_raw');

  // Bokeh Source Switcher (Hardware iPhone 13 Pro LiDAR Portrait vs Optional Software GPU)
  document.querySelectorAll('#bokehSourceSeg [data-bsource]').forEach((btn) => {
    btn.addEventListener('click', () => setBokehSource(btn.dataset.bsource));
  });
  if ($('sendIosPortraitTipBtn')) {
    $('sendIosPortraitTipBtn').onclick = () => {
      sendPhoneCommand({ action: 'show_ios_portrait_tip' });
      showToast('راهنمای روشن‌کردن Portrait سخت‌افزاری روی صفحه آیفون نمایش داده شد');
    };
  }

  // Bokeh
  const onBokehChange = async () => {
    if (appState.bokehStrength > 0.01 || appState.bgDim > 0.01) {
      appState.bokehSource = 'software';
    }
    syncBokehAndHandUI();
    markDirty();
    if ((appState.bokehStrength > 0.02 || appState.bgDim > 0.02) && !aiEngine.ready && !aiEngine.loading) {
      showToast('بارگذاری موتور عمق میدان...');
      await aiEngine.init();
    }
  };
  $('bokehSlider').oninput = () => { appState.bokehStrength = parseFloat($('bokehSlider').value); onBokehChange(); };
  $('featherSlider').oninput = () => { appState.bokehFeather = parseFloat($('featherSlider').value); onBokehChange(); };
  $('bgDimSlider').oninput = () => { appState.bgDim = parseFloat($('bgDimSlider').value); onBokehChange(); };
  if ($('micProtectCheck')) {
    $('micProtectCheck').onchange = () => {
      appState.micProtect = $('micProtectCheck').checked;
      markDirty();
      showToast(appState.micProtect ? 'محافظت وضوح میکروفون و اشیای نزدیک فعال شد' : 'بوکه روی کل پس‌زمینه اعمال می‌شود');
    };
  }
  $('bokehSubtleBtn').onclick = () => { appState.bokehSource = 'software'; appState.bokehStrength = 0.44; appState.bgDim = 0.12; appState.micProtect = true; onBokehChange(); };
  $('bokehOffBtn').onclick = () => { setBokehSource('hardware', true); showToast('بوکه نرم‌افزاری خاموش شد (حالت سخت‌افزاری آیفون)'); };

  $('quickGridBtn').onclick = () => { appState.showGrid = !appState.showGrid; $('quickGridBtn').classList.toggle('active', appState.showGrid); markDirty(); };
  $('quickSafe916Btn').onclick = () => { appState.showSafe916 = !appState.showSafe916; $('quickSafe916Btn').classList.toggle('active', appState.showSafe916); markDirty(); };
  $('quickHistBtn').onclick = () => {
    appState.showHist = !appState.showHist;
    $('quickHistBtn').classList.toggle('active', appState.showHist);
    histCanvas.classList.toggle('hidden', !appState.showHist);
    markDirty();
  };
  $('quickOledBtn').onclick = () => {
    appState.phoneOledDim = !appState.phoneOledDim;
    $('quickOledBtn').classList.toggle('active', appState.phoneOledDim);
    sendPhoneCommand({ action: 'set_oled', enabled: appState.phoneOledDim });
  };

  $('refreshMicBtn').onclick = () => initMicrophone();
  $('micSelect').onchange = () => initMicrophone($('micSelect').value);
  $('micGainSlider').oninput = () => {
    const db = parseFloat($('micGainSlider').value);
    $('valMicGain').textContent = `${db >= 0 ? '+' : ''}${db.toFixed(1)} dB`;
    audioEngine.applySettings({ gainDb: db });
  };
  $('autoLipSyncCheck').checked = appState.autoLipSync;
  $('autoLipSyncCheck').onchange = () => {
    appState.autoLipSync = $('autoLipSyncCheck').checked;
    if (appState.autoLipSync && smoothedVideoLatencyMs > 0 && !isRecording) {
      const ms = Math.round(smoothedVideoLatencyMs / 5) * 5;
      audioEngine.applySettings({ syncOffsetMs: ms });
      $('syncMsSlider').value = ms;
      $('valSyncMs').textContent = `${ms} ms`;
    }
    saveStateSoon();
    showToast(appState.autoLipSync ? 'همگام‌سازی خودکار صدا و تصویر فعال شد' : 'تنظیم دستی تاخیر صدا فعال شد');
  };
  $('syncMsSlider').oninput = () => {
    const ms = Number($('syncMsSlider').value);
    if (appState.autoLipSync) {
      appState.autoLipSync = false;
      $('autoLipSyncCheck').checked = false;
    }
    $('valSyncMs').textContent = `${ms} ms`;
    audioEngine.applySettings({ syncOffsetMs: ms });
    saveStateSoon();
  };
  $('hpFilterCheck').onchange = () => audioEngine.applySettings({ highPass: $('hpFilterCheck').checked });
  $('broadcastVoiceCheck').onchange = () => audioEngine.applySettings({ broadcastVoice: $('broadcastVoiceCheck').checked });
  $('monitorMicCheck').onchange = () => audioEngine.setMonitoring($('monitorMicCheck').checked);

  const toggleMute = () => {
    const next = !audioEngine.muted;
    audioEngine.setMuted(next);
    $('miniMuteBtn').classList.toggle('muted', next);
    $('micMuteBtn').textContent = next ? 'وصل صدا' : 'بی‌صدا';
  };
  $('miniMuteBtn').onclick = toggleMute;
  $('micMuteBtn').onclick = toggleMute;

  $('clapSyncBtn').onclick = async () => {
    showToast('روی بوق سوم جلوی دوربین یک دست بزنید', 2800);
    for (let i = 3; i >= 1; i--) {
      audioEngine.playSyncBeep(i === 1 ? 1400 : 750, i === 1 ? 90 : 55);
      if (i === 1) {
        $('clapFlash').classList.remove('hidden');
        setTimeout(() => $('clapFlash').classList.add('hidden'), 140);
      }
      await new Promise((r) => setTimeout(r, 700));
    }
  };

  $('recBitrateSlider').oninput = () => { $('valRecBitrate').textContent = `${$('recBitrateSlider').value} Mbps`; };

  const applyFolderPath = async (folder) => {
    try {
      const res = await fetch('/api/recordings/folder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ folder }),
      });
      const d = await res.json();
      if (d.ok) {
        $('recFolderInput').value = d.output_dir;
        renderRecordingsList(d.recordings || []);
        pollSystemTelemetry();
        showToast('پوشه ذخیره تغییر یافت');
      } else {
        showToast(d.error || 'امکان دسترسی به این پوشه وجود ندارد', 4000);
      }
    } catch (_) {
      showToast('خطا در تغییر پوشه ذخیره', 3500);
    }
  };

  $('browseFolderBtn').onclick = async () => {
    const api = desktopApi();
    if (api && typeof api.pick_recordings_folder === 'function') {
      const res = await api.pick_recordings_folder();
      if (res?.ok) {
        $('recFolderInput').value = res.output_dir;
        renderRecordingsList(res.recordings || []);
        pollSystemTelemetry();
        showToast(`پوشه ذخیره انتخاب شد`);
      }
      return;
    }
    await applyFolderPath($('recFolderInput').value.trim());
  };
  $('recFolderInput').addEventListener('change', () => applyFolderPath($('recFolderInput').value.trim()));
  if ($('useFRecordsBtn')) $('useFRecordsBtn').onclick = () => applyFolderPath('F:\\Records');
  $('openFolderBtn').onclick = () => {
    const api = desktopApi();
    if (api?.open_recordings_folder) api.open_recordings_folder();
    else fetch('/api/recordings/open-folder', { method: 'POST' });
  };

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (!$('pairModal').classList.contains('hidden')) $('pairModal').classList.add('hidden');
      if ($('inspectorPanel').classList.contains('open')) setDrawerOpen(false);
      if (appState.tapFocusPicking) { appState.tapFocusPicking = false; syncFocusModeUI(); }
      return;
    }
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
    if (['1', '2', '3', '4'].includes(e.key)) recallManualSlot(Number(e.key));
    else if (e.key === ' ') { e.preventDefault(); $('quickAutoFrameBtn').click(); }
    else if (e.key.toLowerCase() === 'r') toggleRecording();
    else if (e.key.toLowerCase() === 'c') $('compareBtn').click();
    else if (e.key.toLowerCase() === 'g') $('quickGridBtn').click();
    else if (e.key === 'F11') { e.preventDefault(); desktopApi()?.win_toggle_fullscreen?.(); }
  });
}

async function bootstrap() {
  wireNativeDesktopControls();
  window.addEventListener('pywebviewready', () => {
    wireNativeDesktopControls();
    pollSystemTelemetry();
  });

  const hadSaved = await loadSavedState();
  buildColorUI();
  syncFrameSlidersUI();
  syncBokehAndHandUI();
  syncFocusModeUI();
  applyOutputCanvasResolution();
  wireEvents();

  await fetchServerState();
  await refreshLutList();

  if (!hadSaved) {
    await applyCinemaPreset('camo_warm');
  } else {
    syncColorSlidersFromState();
    if (appState.grade.lutId) await activateLutById(appState.grade.lutId);
  }

  initMicrophone().catch(() => {});
  pollSystemTelemetry();
  setInterval(pollSystemTelemetry, 4000);
  setInterval(pollWebRtcLipSync, 1000);

  startStudioSignalingPoll();
  requestAnimationFrame(renderLoop);
}

bootstrap();
