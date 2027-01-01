/**
 * Farzify Cam Studio — PC Pro Microphone Capture, Broadcast DSP & Millisecond Lip-Sync Engine
 * Captures USB / XLR studio PC microphones in pure 48kHz quality (no muddy browser AEC/AGC),
 * adds toggleable Broadcast Voice chain + exact DelayNode lip-sync offset for wireless iPhone video.
 */

export class StudioAudioEngine {
  constructor() {
    this.ctx = null;
    this.rawStream = null;
    this.sourceNode = null;
    this.gainNode = null;
    this.hpFilter = null;
    this.warmEq = null;
    this.presenceEq = null;
    this.compressor = null;
    this.delayNode = null;
    this.analyser = null;
    this.destNode = null;
    this.monitorGain = null;

    this.devices = [];
    this.activeDeviceId = '';
    this.activeLabel = '';
    this.enabled = false;
    this.muted = false;
    this.monitoring = false;

    this.settings = {
      gainDb: 0,
      syncOffsetMs: 40, // Tuned for ultra-low-latency LAN WebRTC pipeline
      highPass: true,
      broadcastVoice: false,
      browserDenoise: false, // OFF by default to protect pro XLR/USB mic fidelity!
    };

    this._meterData = new Float32Array(512);
    this._peakHold = -60;
    this._peakDecayTs = 0;
  }

  async listDevices() {
    try {
      // Request brief permission if labels are empty
      let devs = await navigator.mediaDevices.enumerateDevices();
      let inputs = devs.filter((d) => d.kind === 'audioinput');
      if (inputs.length && !inputs[0].label) {
        const tmp = await navigator.mediaDevices.getUserMedia({ audio: true });
        tmp.getTracks().forEach((t) => t.stop());
        devs = await navigator.mediaDevices.enumerateDevices();
        inputs = devs.filter((d) => d.kind === 'audioinput');
      }
      this.devices = inputs.map((d) => ({
        deviceId: d.deviceId,
        label: d.label || `Microphone (${d.deviceId.slice(0, 6)})`,
      }));
      return this.devices;
    } catch (err) {
      console.warn('Audio device list failed:', err);
      return [];
    }
  }

  pickRecommendedMic() {
    if (!this.devices.length) return '';
    // Prefer pro broadcast/USB mics (e.g. Q9-1, Shure, Rode, Focusrite, Yeti, HyperX) over generic virtual cams
    const proKeywords = ['q9', 'samson', 'shure', 'rode', 'focusrite', 'scarlett', 'audient', 'blue', 'yeti', 'fifine', 'hyperx', 'elgato', 'wave', 'usb'];
    for (const kw of proKeywords) {
      const hit = this.devices.find((d) => d.label.toLowerCase().includes(kw) && d.deviceId !== 'default');
      if (hit) return hit.deviceId;
    }
    const nonDefault = this.devices.find((d) => d.deviceId !== 'default' && d.deviceId !== 'communications');
    return (nonDefault || this.devices[0]).deviceId;
  }

  async start(deviceId = '') {
    this.stop();
    const targetId = deviceId || this.activeDeviceId || this.pickRecommendedMic();

    const audioConstraints = {
      deviceId: targetId ? { ideal: targetId } : undefined,
      channelCount: { ideal: 2 },
      sampleRate: { ideal: 48000 },
      sampleSize: { ideal: 24 },
      echoCancellation: this.settings.browserDenoise,
      noiseSuppression: this.settings.browserDenoise,
      autoGainControl: this.settings.browserDenoise,
    };

    this.rawStream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints, video: false });
    const track = this.rawStream.getAudioTracks()[0];
    this.activeDeviceId = track?.getSettings()?.deviceId || targetId;
    this.activeLabel = track?.label || 'PC Microphone';

    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    this.ctx = new AudioCtx({ sampleRate: 48000, latencyHint: 'interactive' });
    if (this.ctx.state === 'suspended') {
      await this.ctx.resume();
    }

    this.sourceNode = this.ctx.createMediaStreamSource(this.rawStream);

    this.gainNode = this.ctx.createGain();
    this.hpFilter = this.ctx.createBiquadFilter();
    this.hpFilter.type = 'highpass';
    this.hpFilter.frequency.value = 80;
    this.hpFilter.Q.value = 0.707;

    this.warmEq = this.ctx.createBiquadFilter();
    this.warmEq.type = 'lowshelf';
    this.warmEq.frequency.value = 180;

    this.presenceEq = this.ctx.createBiquadFilter();
    this.presenceEq.type = 'peaking';
    this.presenceEq.frequency.value = 3400;
    this.presenceEq.Q.value = 1.1;

    this.compressor = this.ctx.createDynamicsCompressor();
    this.compressor.threshold.value = -16;
    this.compressor.knee.value = 12;
    this.compressor.ratio.value = 3.5;
    this.compressor.attack.value = 0.006;
    this.compressor.release.value = 0.14;

    // Sample-accurate lip-sync delay node (up to 1.0 second)
    this.delayNode = this.ctx.createDelay(1.0);

    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 512;
    this.analyser.smoothingTimeConstant = 0.65;

    this.destNode = this.ctx.createMediaStreamDestination();
    this.monitorGain = this.ctx.createGain();
    this.monitorGain.gain.value = 0;

    // Chain: Source -> Gain -> HPF -> WarmEQ -> PresenceEQ -> Compressor -> Delay -> Analyser -> RecorderDest
    this.sourceNode.connect(this.gainNode);
    this.gainNode.connect(this.hpFilter);
    this.hpFilter.connect(this.warmEq);
    this.warmEq.connect(this.presenceEq);
    this.presenceEq.connect(this.compressor);
    this.compressor.connect(this.delayNode);
    this.delayNode.connect(this.analyser);
    this.analyser.connect(this.destNode);

    // Optional headphone monitor (always muted unless user explicitly enables!)
    this.analyser.connect(this.monitorGain);
    this.monitorGain.connect(this.ctx.destination);

    this.enabled = true;
    this.applySettings();
    return { deviceId: this.activeDeviceId, label: this.activeLabel };
  }

  applySettings(partial = null) {
    if (partial) Object.assign(this.settings, partial);
    if (!this.ctx || !this.enabled) return;

    const now = this.ctx.currentTime;
    const linGain = this.muted ? 0 : Math.pow(10, (this.settings.gainDb || 0) / 20);
    this.gainNode.gain.setTargetAtTime(linGain, now, 0.015);

    this.hpFilter.frequency.setTargetAtTime(this.settings.highPass ? 80 : 10, now, 0.02);
    this.warmEq.gain.setTargetAtTime(this.settings.broadcastVoice ? 2.8 : 0.0, now, 0.02);
    this.presenceEq.gain.setTargetAtTime(this.settings.broadcastVoice ? 2.2 : 0.0, now, 0.02);
    this.compressor.ratio.setTargetAtTime(this.settings.broadcastVoice ? 3.5 : 1.0, now, 0.02);

    const delaySec = Math.max(0, Math.min(0.95, (this.settings.syncOffsetMs || 0) / 1000));
    this.delayNode.delayTime.setTargetAtTime(delaySec, now, 0.02);

    this.monitorGain.gain.setTargetAtTime(this.monitoring ? 0.85 : 0.0, now, 0.02);
  }

  setMuted(muted) {
    this.muted = Boolean(muted);
    this.applySettings();
  }

  setMonitoring(on) {
    this.monitoring = Boolean(on);
    this.applySettings();
  }

  getOutputStream() {
    return this.destNode ? this.destNode.stream : null;
  }

  getLevels() {
    if (!this.analyser || !this.enabled) {
      return { rmsDb: -60, peakDb: -60, pct: 0, clipping: false };
    }
    this.analyser.getFloatTimeDomainData(this._meterData);
    let sum = 0;
    let peak = 0;
    for (let i = 0; i < this._meterData.length; i++) {
      const s = Math.abs(this._meterData[i]);
      sum += s * s;
      if (s > peak) peak = s;
    }
    const rms = Math.sqrt(sum / this._meterData.length);
    const rmsDb = Math.max(-60, 20 * Math.log10(Math.max(1e-5, rms)));
    const peakDb = Math.max(-60, 20 * Math.log10(Math.max(1e-5, peak)));

    const now = performance.now();
    if (peakDb > this._peakHold || now - this._peakDecayTs > 1200) {
      this._peakHold = peakDb;
      this._peakDecayTs = now;
    }
    const pct = Math.max(0, Math.min(100, ((rmsDb + 54) / 54) * 100));
    return {
      rmsDb: Math.round(rmsDb),
      peakDb: Math.round(this._peakHold),
      pct,
      clipping: peak >= 0.98,
    };
  }

  /** Play a crisp 1kHz sync beep through speakers so user can clap on cue during sync check */
  playSyncBeep(freq = 1000, durationMs = 70) {
    try {
      const ctx = this.ctx || new (window.AudioContext || window.webkitAudioContext)();
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      g.gain.setValueAtTime(0.28, ctx.currentTime);
      g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + durationMs / 1000);
      osc.connect(g);
      g.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + durationMs / 1000);
    } catch (_) {}
  }

  stop() {
    this.enabled = false;
    if (this.rawStream) {
      this.rawStream.getTracks().forEach((t) => t.stop());
      this.rawStream = null;
    }
    if (this.ctx) {
      this.ctx.close().catch(() => {});
      this.ctx = null;
    }
    this.destNode = null;
    this.analyser = null;
  }
}
