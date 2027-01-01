/**
 * Farzify Cam Studio — Pro Cinema Offline AI Engine v3
 * 1) 478-Point 3D FaceLandmarker + Eye-Line Gimbal Tracker (holds lock up to ±70° turned head!)
 *    with Critically-Damped Apple Center-Stage / DJI Gimbal Physics & 2-Tier Comfort Deadzone
 * 2) Square 256x256 Selfie Segmentation (razor-sharp in BOTH Landscape 16:9 AND Portrait 9:16 Reels)
 *    with Temporal EMA Smoothing + Upper-Body Silhouette Centroid Hold (Zero Hunting / Zero Snaps!)
 * 3) Hand / Product Showcase Cinematic Rack-Focus & Smart Hand Zoom
 */

const MEDIAPIPE_BASE = '/static/vendor/mediapipe';

export const FRAMING_MODES = {
  face: {
    // Tight cinematic portrait — eye-line locked on upper third
    targetFaceH: 0.36,
    defaultHeadroom: 0.08,
    minZ: 1.32,
    maxZ: 2.40,
  },
  upper_body: {
    // Spacious full upper-body + both shoulders + mic cleanly inside frame while tracking!
    targetFaceH: 0.20,
    defaultHeadroom: 0.15,
    minZ: 1.04,
    maxZ: 1.72,
  },
  half_body: {
    // Full torso + desk gestures + wide room feel
    targetFaceH: 0.15,
    defaultHeadroom: 0.18,
    minZ: 1.00,
    maxZ: 1.38,
  },
  wide: {
    targetFaceH: 0.0,
    defaultHeadroom: 0.0,
    minZ: 1.0,
    maxZ: 1.0,
  },
};

export class StudioAIEngine {
  constructor() {
    this.vision = null;
    this.faceLandmarker = null;
    this.faceDetector = null;
    this.segmenter = null;
    this.handLandmarker = null;
    this.loading = false;
    this.handLoading = false;
    this.ready = false;
    this.handReady = false;
    this.error = null;

    // Critically-Damped Gimbal State (Zero micro-jitter & zero wandering!)
    this.targetZoom = 1.0;
    this.targetPanX = 0.0;
    this.targetPanY = 0.0;
    this.curZoom = 1.0;
    this.curPanX = 0.0;
    this.curPanY = 0.0;
    this.velZoom = 0.0;
    this.velPanX = 0.0;
    this.velPanY = 0.0;

    // Face + Eye-line + Body Centroid Lock Memory
    this.lastFaceBox = null;      // { x, y, w, h, eyeX, eyeY }
    this.lastFaceSeenAt = 0;
    this.lastBodyCentroid = null; // { cx, cy } from segmentation silhouette
    this.lastFrameTs = 0;

    // Voice-Triggered Cinematic Push-In state (lossless 4K sensor zoom while speaking!)
    this.speakBoost = 0.0; // smoothly ramps 0.0 -> 0.20 while speaking
    this._speakStartAt = 0;
    this._speakLastAt = 0;

    // Hand / Product Showcase Rack-Focus State
    this.handActive = false;
    this.handBox = null;
    this.smoothFocusZone = { cx: 0.5, cy: 0.5, rx: 0.25, ry: 0.25 };
    this.rackFocusAmount = 0.0;
    this._handFirstSeenAt = 0;
    this._handLastSeenAt = 0;
    this._prevHandCenter = null;

    // Throttling & temporal mask buffers
    this._lastFaceTs = 0;
    this._lastSegTs = 0;
    this._lastHandTs = 0;
    this._prevMask = null;
    this._outMask = null;
    this._lastVideoTime = -1;

    // Crisp 512px offscreen canvas: 3x sharper face/eye tracking at room distance, 60x lighter than 4K!
    this._aiCanvas = document.createElement('canvas');
    this._aiCanvas.width = 512;
    this._aiCanvas.height = 288;
    this._aiCtx = this._aiCanvas.getContext('2d', { alpha: false, desynchronized: true });
    this._aiFrameDrawnAt = -1;
  }

  _prepareAiInput(videoEl, nowMs) {
    if (this._aiFrameDrawnAt === nowMs) return this._aiCanvas;
    const vw = videoEl.videoWidth || 1920;
    const vh = videoEl.videoHeight || 1080;
    const targetLong = 512;
    let cw, ch;
    if (vw >= vh) {
      cw = targetLong;
      ch = Math.max(2, Math.round((targetLong * vh) / vw) & ~1);
    } else {
      ch = targetLong;
      cw = Math.max(2, Math.round((targetLong * vw) / vh) & ~1);
    }
    if (this._aiCanvas.width !== cw || this._aiCanvas.height !== ch) {
      this._aiCanvas.width = cw;
      this._aiCanvas.height = ch;
    }
    this._aiCtx.drawImage(videoEl, 0, 0, cw, ch);
    this._aiFrameDrawnAt = nowMs;
    return this._aiCanvas;
  }

  async init() {
    if (this.ready || this.loading) return this.ready;
    this.loading = true;
    try {
      const mp = await import(`${MEDIAPIPE_BASE}/vision_bundle.mjs`);
      const { FilesetResolver, FaceLandmarker, FaceDetector, ImageSegmenter } = mp;
      this.vision = await FilesetResolver.forVisionTasks(`${MEDIAPIPE_BASE}/wasm`);

      // Primary Pro Face Tracker: 478-point 3D FaceLandmarker (tracks profile turns & exact iris eye-line!)
      try {
        this.faceLandmarker = await this._createWithFallback(FaceLandmarker, {
          modelAssetPath: `${MEDIAPIPE_BASE}/models/face_landmarker.task`,
          runningMode: 'VIDEO',
          numFaces: 1,
          minFaceDetectionConfidence: 0.35,
          minFacePresenceConfidence: 0.35,
          minTrackingConfidence: 0.35,
          outputFaceBlendshapes: false,
          outputFacialTransformationMatrixes: false,
        });
      } catch (e) {
        console.warn('FaceLandmarker fallback to BlazeFace:', e);
      }

      // Secondary wide fallback detector if FaceLandmarker doesn't see a distant face
      try {
        this.faceDetector = await this._createWithFallback(FaceDetector, {
          modelAssetPath: `${MEDIAPIPE_BASE}/models/blaze_face_short_range.tflite`,
          runningMode: 'VIDEO',
          minDetectionConfidence: 0.35,
        });
      } catch (_) {}

      // Square 256x256 Selfie Segmenter — works crisply in BOTH Landscape 16:9 AND Portrait 9:16 Reels!
      try {
        this.segmenter = await this._createWithFallback(ImageSegmenter, {
          modelAssetPath: `${MEDIAPIPE_BASE}/models/selfie_segmenter.tflite`,
          runningMode: 'VIDEO',
          outputCategoryMask: false,
          outputConfidenceMasks: true,
        });
      } catch (_) {
        this.segmenter = await this._createWithFallback(ImageSegmenter, {
          modelAssetPath: `${MEDIAPIPE_BASE}/models/selfie_segmenter_landscape.tflite`,
          runningMode: 'VIDEO',
          outputCategoryMask: false,
          outputConfidenceMasks: true,
        });
      }

      this.ready = true;
      this.error = null;
      return true;
    } catch (err) {
      this.error = err?.message || String(err);
      console.warn('StudioAIEngine init warning:', err);
      return false;
    } finally {
      this.loading = false;
    }
  }

  async ensureHandModel() {
    if (this.handReady || this.handLoading) return this.handReady;
    if (!this.ready) await this.init();
    if (!this.vision) return false;
    this.handLoading = true;
    try {
      const mp = await import(`${MEDIAPIPE_BASE}/vision_bundle.mjs`);
      const { HandLandmarker } = mp;
      this.handLandmarker = await this._createWithFallback(HandLandmarker, {
        modelAssetPath: `${MEDIAPIPE_BASE}/models/hand_landmarker.task`,
        runningMode: 'VIDEO',
        numHands: 2,
        minHandDetectionConfidence: 0.52,
        minHandPresenceConfidence: 0.48,
        minTrackingConfidence: 0.48,
      });
      this.handReady = true;
      return true;
    } catch (err) {
      console.warn('HandLandmarker load warning:', err);
      return false;
    } finally {
      this.handLoading = false;
    }
  }

  async _createWithFallback(TaskClass, opts) {
    const { modelAssetPath, ...rest } = opts;
    try {
      return await TaskClass.createFromOptions(this.vision, {
        baseOptions: { modelAssetPath, delegate: 'GPU' },
        ...rest,
      });
    } catch (_) {
      return await TaskClass.createFromOptions(this.vision, {
        baseOptions: { modelAssetPath, delegate: 'CPU' },
        ...rest,
      });
    }
  }

  resetTracking(zoom = 1.0, panX = 0.0, panY = 0.0) {
    this.curZoom = this.targetZoom = zoom;
    this.curPanX = this.targetPanX = panX;
    this.curPanY = this.targetPanY = panY;
    this.velZoom = 0;
    this.velPanX = 0;
    this.velPanY = 0;
  }

  _nextTimestamp(nowMs) {
    const ts = Math.max(Math.floor(nowMs), this._lastVideoTime + 1);
    this._lastVideoTime = ts;
    return ts;
  }

  /** Critically-damped spring step (smooth DJI gimbal feel: silky ease-in, zero overshoot, zero jitter) */
  _damp(current, target, vel, omega, dt) {
    const f = 1.0 + 2.0 * dt * omega;
    const oo = omega * omega;
    const hoo = dt * oo;
    const hhoo = dt * hoo;
    const detInv = 1.0 / (f + hhoo);
    const detX = f * current + dt * vel + hhoo * target;
    const detV = vel + hoo * (target - current);
    return [detX * detInv, detV * detInv];
  }

  /** Convert target headroom offset in viewer space into raw source UV pan offset (respects rot90!) */
  _viewerHeadroomToSrcOffset(headroomBias, rot90Deg, flipY) {
    // In viewer screen coords, shifting eye-line upward by headroomBias means shifting source window UP (-Y)
    const vy = flipY ? headroomBias : -headroomBias;
    const r = ((rot90Deg || 0) % 360 + 360) % 360;
    if (r === 90) return { dx: vy, dy: 0 };
    if (r === 180) return { dx: 0, dy: -vy };
    if (r === 270) return { dx: -vy, dy: 0 };
    return { dx: 0, dy: vy };
  }

  /**
   * Process current video frame for:
   *  - Pro 478-Point Face + Eye-Line Gimbal Auto-Framing
   *  - Hand / Product Showcase Rack-Focus & Smart Hand Zoom
   *  - Square 256x256 Portrait Selfie Segmentation Mask + Body Centroid
   */
  processFrame(videoEl, opts, nowMs) {
    const dt = this.lastFrameTs > 0 ? Math.min(0.08, Math.max(0.008, (nowMs - this.lastFrameTs) / 1000)) : 0.041;
    this.lastFrameTs = nowMs;

    const out = {
      faceBox: this.lastFaceBox,
      handBox: this.handActive ? this.handBox : null,
      handActive: this.handActive,
      focusZone: this.smoothFocusZone,
      rackFocus: this.rackFocusAmount,
      mask: null,
      autoFrame: null,
    };

    if (!this.ready || !videoEl || videoEl.readyState < 2 || !videoEl.videoWidth) {
      return out;
    }

    const manualLocked = Boolean(opts.manualFocusLock);
    const wantHand = !manualLocked && Boolean(opts.handFocusEnabled || opts.handZoomEnabled);
    const wantAutoFrame = !manualLocked && Boolean(opts.autoFrameEnabled);

    // 1. Hand / Product Showcase Detection (~12 Hz when enabled)
    if (wantHand) {
      if (!this.handReady && !this.handLoading) {
        this.ensureHandModel();
      }
      if (this.handReady && this.handLandmarker && nowMs - this._lastHandTs >= 80) {
        this._lastHandTs = nowMs;
        try {
          const aiInput = this._prepareAiInput(videoEl, nowMs);
          const hRes = this.handLandmarker.detectForVideo(aiInput, this._nextTimestamp(nowMs));
          let bestHand = null;
          let bestSpan = 0;

          const face = this.lastFaceBox;
          // Showcase Zone Rule: ONLY trigger when hand/item is purposefully raised CLOSE TO THE LENS
          // in the upper/center presentation zone — NEVER when resting on mouse/keyboard or gesturing at chest!
          const maxShowcaseY = face ? Math.min(0.60, face.y + face.h * 1.45) : 0.58;
          const minShowcaseSpan = face ? Math.max(0.24, face.h * 1.28) : 0.26;

          for (const lmList of hRes?.landmarks || []) {
            if (!lmList || !lmList.length) continue;
            let minX = 1, maxX = 0, minY = 1, maxY = 0;
            for (const pt of lmList) {
              if (pt.x < minX) minX = pt.x;
              if (pt.x > maxX) maxX = pt.x;
              if (pt.y < minY) minY = pt.y;
              if (pt.y > maxY) maxY = pt.y;
            }
            const bw = maxX - minX;
            const bh = maxY - minY;
            const span = Math.max(bw, bh);
            const cx = (minX + maxX) * 0.5;
            const cy = (minY + maxY) * 0.5;

            // Must be raised up into lens presentation zone, close to camera, & near center (not mouse/desk!)
            const isCloseEnough = span >= minShowcaseSpan;
            const isRaisedUp = cy <= maxShowcaseY && minY < 0.50;
            const isCentered = cx >= 0.12 && cx <= 0.88;
            if (isCloseEnough && isRaisedUp && isCentered && span > bestSpan) {
              bestSpan = span;
              bestHand = {
                x: minX,
                y: minY,
                w: bw,
                h: bh,
                cx,
                cy,
                // Generous focus plane so both fingers AND an item held in the hand stay razor-sharp!
                rx: Math.max(0.18, bw * 1.15),
                ry: Math.max(0.20, bh * 1.15),
              };
            }
          }

          if (bestHand) {
            // Steadiness check: normal talking hand gestures move rapidly; presenting an item holds steady!
            const moveDist = this._prevHandCenter
              ? Math.hypot(bestHand.cx - this._prevHandCenter.cx, bestHand.cy - this._prevHandCenter.cy)
              : 0;
            this._prevHandCenter = { cx: bestHand.cx, cy: bestHand.cy };

            if (!this.handActive && moveDist > 0.065) {
              // Fast waving gesture while speaking -> reset hold timer so camera stays on face!
              this._handFirstSeenAt = nowMs;
            } else if (this._handFirstSeenAt === 0) {
              this._handFirstSeenAt = nowMs;
            }
            this._handLastSeenAt = nowMs;
            this.handBox = bestHand;

            // Deliberate 340ms steady hold in front of lens locks showcase zoom/focus!
            if (nowMs - this._handFirstSeenAt >= 340) {
              this.handActive = true;
            }
          } else {
            this._prevHandCenter = null;
            // Fast 280ms return back to face the instant hand/item is lowered!
            if (this.handActive && nowMs - this._handLastSeenAt > 280) {
              this.handActive = false;
              this.handBox = null;
              this._handFirstSeenAt = 0;
            } else if (!this.handActive && nowMs - this._handLastSeenAt > 180) {
              this._handFirstSeenAt = 0;
            }
          }
        } catch (_) {}
      }
    } else {
      this.handActive = false;
      this.handBox = null;
      this._handFirstSeenAt = 0;
    }

    // Rack-Focus interpolation: Manual Focus Point takes priority; in Hardware Bokeh mode skip fake 2D blur!
    if (opts.manualFocusPoint) {
      this.rackFocusAmount += (1.0 - this.rackFocusAmount) * 0.25;
      this.smoothFocusZone.cx = opts.manualFocusPoint.cx;
      this.smoothFocusZone.cy = opts.manualFocusPoint.cy;
      this.smoothFocusZone.rx = opts.manualFocusPoint.rx ?? 0.22;
      this.smoothFocusZone.ry = opts.manualFocusPoint.ry ?? 0.22;
    } else if (opts.hardwareBokeh) {
      // Let iPhone 13 Pro's native LiDAR hardware depth engine handle rack-focus optically — ZERO artificial blur!
      this.rackFocusAmount = 0.0;
    } else {
      const targetRack = (!manualLocked && this.handActive && opts.handFocusEnabled) ? 1.0 : 0.0;
      this.rackFocusAmount += (targetRack - this.rackFocusAmount) * 0.14;
      if (this.rackFocusAmount < 0.004) this.rackFocusAmount = 0.0;
      if (this.handBox) {
        this.smoothFocusZone.cx += (this.handBox.cx - this.smoothFocusZone.cx) * 0.22;
        this.smoothFocusZone.cy += (this.handBox.cy - this.smoothFocusZone.cy) * 0.22;
        this.smoothFocusZone.rx += (this.handBox.rx - this.smoothFocusZone.rx) * 0.18;
        this.smoothFocusZone.ry += (this.handBox.ry - this.smoothFocusZone.ry) * 0.18;
      }
    }
    out.focusZone = this.smoothFocusZone;
    out.rackFocus = this.rackFocusAmount;

    // 2. Pro 478-Point FaceLandmarker Tracking (~16 Hz on 512px crisp input)
    // Also keeps face reference updated whenever bokeh micProtect OR hand showcase is active!
    if ((wantAutoFrame || opts.needMask || wantHand) && nowMs - this._lastFaceTs >= 60) {
      this._lastFaceTs = nowMs;
      let detected = null;
      const aiInput = this._prepareAiInput(videoEl, nowMs);

      if (this.faceLandmarker) {
        try {
          const lmRes = this.faceLandmarker.detectForVideo(aiInput, this._nextTimestamp(nowMs));
          const lms = lmRes?.faceLandmarks?.[0];
          if (lms && lms.length >= 264) {
            let minX = 1, maxX = 0, minY = 1, maxY = 0;
            // Sample every 4th landmark for exact tight face bounding box (fast & accurate)
            for (let i = 0; i < lms.length; i += 4) {
              const p = lms[i];
              if (p.x < minX) minX = p.x;
              if (p.x > maxX) maxX = p.x;
              if (p.y < minY) minY = p.y;
              if (p.y > maxY) maxY = p.y;
            }
            // Exact eye-line midpoint from outer/inner eye corners (#33, #133, #362, #263)
            const eyeX = (lms[33].x + lms[133].x + lms[362].x + lms[263].x) * 0.25;
            const eyeY = (lms[33].y + lms[133].y + lms[362].y + lms[263].y) * 0.25;
            detected = {
              x: minX,
              y: minY,
              w: Math.max(0.03, maxX - minX),
              h: Math.max(0.04, maxY - minY),
              eyeX,
              eyeY,
            };
          }
        } catch (_) {}
      }

      // Fallback to BlazeFace if FaceLandmarker missed a very small/far face
      if (!detected && this.faceDetector) {
        try {
          const res = this.faceDetector.detectForVideo(aiInput, this._nextTimestamp(nowMs));
          if (res?.detections?.length > 0) {
            let best = res.detections[0];
            let bestArea = 0;
            for (const d of res.detections) {
              const b = d.boundingBox;
              const area = (b?.width || 0) * (b?.height || 0);
              if (area > bestArea) { bestArea = area; best = d; }
            }
            const bb = best.boundingBox;
            const vw = aiInput.width;
            const vh = aiInput.height;
            const fx = bb.originX / vw;
            const fy = bb.originY / vh;
            const fw = bb.width / vw;
            const fh = bb.height / vh;
            detected = { x: fx, y: fy, w: fw, h: fh, eyeX: fx + fw * 0.5, eyeY: fy + fh * 0.40 };
          }
        } catch (_) {}
      }

      if (detected) {
        // Gentle input EMA filter removes raw landmark detection shimmer before gimbal deadzone
        if (this.lastFaceBox && nowMs - this.lastFaceSeenAt < 1200) {
          const a = 0.35;
          this.lastFaceBox = {
            x: this.lastFaceBox.x + (detected.x - this.lastFaceBox.x) * a,
            y: this.lastFaceBox.y + (detected.y - this.lastFaceBox.y) * a,
            w: this.lastFaceBox.w + (detected.w - this.lastFaceBox.w) * a,
            h: this.lastFaceBox.h + (detected.h - this.lastFaceBox.h) * a,
            eyeX: this.lastFaceBox.eyeX + (detected.eyeX - this.lastFaceBox.eyeX) * a,
            eyeY: this.lastFaceBox.eyeY + (detected.eyeY - this.lastFaceBox.eyeY) * a,
          };
        } else {
          this.lastFaceBox = detected;
        }
        this.lastFaceSeenAt = nowMs;
      } else if (nowMs - this.lastFaceSeenAt > 7500) {
        // Hold locked position for 7.5s on turned head — NEVER abruptly snap back!
        this.lastFaceBox = null;
      }
    }

    // 3. Square 256x256 Portrait Segmentation (~16 Hz when bokeh, dim, or body-fallback tracking needed)
    const needSeg = Boolean(opts.needMask || (wantAutoFrame && !this.lastFaceBox));
    if (needSeg && this.segmenter && nowMs - this._lastSegTs >= 58) {
      this._lastSegTs = nowMs;
      try {
        const aiInput = this._prepareAiInput(videoEl, nowMs);
        const segRes = this.segmenter.segmentForVideo(aiInput, this._nextTimestamp(nowMs));
        const masks = segRes?.confidenceMasks;
        if (masks && masks.length > 0) {
          const fgMask = masks.length >= 2 ? masks[1] : masks[0];
          const w = fgMask.width;
          const h = fgMask.height;
          const floatData = fgMask.getAsFloat32Array();
          const len = w * h;
          if (!this._prevMask || this._prevMask.length !== len) {
            this._prevMask = new Float32Array(len);
            this._outMask = new Uint8Array(len);
            this._prevMask.set(floatData);
          }

          // Adaptive temporal EMA (fast response on rapid motion, rock-solid stillness on edges)
          let sumX = 0, sumY = 0, fgCount = 0;
          for (let i = 0; i < len; i++) {
            const raw = floatData[i];
            const prev = this._prevMask[i];
            const delta = Math.abs(raw - prev);
            const alpha = delta > 0.22 ? 0.62 : 0.34;
            const v = prev + (raw - prev) * alpha;
            this._prevMask[i] = v;
            this._outMask[i] = v <= 0 ? 0 : v >= 1 ? 255 : (v * 255) | 0;
            // Sample upper-half body centroid every 8th pixel for zero-cost body-hold fallback
            if ((i & 7) === 0 && v > 0.65) {
              const py = (i / w) | 0;
              if (py < (h * 0.65)) {
                sumX += (i - py * w) / w;
                sumY += py / h;
                fgCount++;
              }
            }
          }
          if (fgCount > 30) {
            this.lastBodyCentroid = { cx: sumX / fgCount, cy: sumY / fgCount };
          }
          if (opts.needMask) {
            out.mask = { data: this._outMask, width: w, height: h };
          }
        }
        segRes?.close?.();
      } catch (_) {}
    }

    // 4. Compute Critically-Damped Gimbal Target (Priority: Foreground Hand Full Zoom -> Face Eye-Line + Speak Push-In -> Body Hold)
    const runFraming = Boolean(wantAutoFrame || (!manualLocked && this.handActive && opts.handZoomEnabled));
    const handZooming = Boolean(!manualLocked && this.handActive && opts.handZoomEnabled && this.handBox);

    // Voice-Triggered Cinematic Push-In (smooth lossless 4K zoom-in when speaker talks on PC mic!)
    if (wantAutoFrame && opts.speakZoomEnabled && !handZooming) {
      if (opts.isSpeaking) {
        if (this._speakStartAt === 0) this._speakStartAt = nowMs;
        this._speakLastAt = nowMs;
      } else if (nowMs - this._speakLastAt > 2100) {
        this._speakStartAt = 0;
      }
      const speakEngaged = this._speakStartAt > 0 && (nowMs - this._speakStartAt >= 260) && (nowMs - this._speakLastAt <= 2100);
      const targetBoost = speakEngaged ? 0.18 : 0.0;
      this.speakBoost += (targetBoost - this.speakBoost) * (speakEngaged ? 0.06 : 0.035);
    } else {
      this.speakBoost *= 0.90;
      if (this.speakBoost < 0.002) this.speakBoost = 0.0;
    }

    if (runFraming) {
      // Comfort deadzone (default ~4.2% pan -> rock-solid while talking naturally!)
      const dz = Math.max(0.025, (opts.deadzone ?? 0.025) * 1.65);

      if (handZooming) {
        // Sony ZV-E10 Product Showcase: full close-up zoom onto raised hand / held item!
        const handSpan = Math.max(this.handBox.w, this.handBox.h);
        const desiredZ = Math.max(1.85, Math.min(2.75, 0.62 / Math.max(0.18, handSpan)));
        const handFocusY = Math.max(0.08, this.handBox.cy - this.handBox.h * 0.08);
        this.targetZoom = desiredZ;
        this.targetPanX = this.handBox.cx - 0.5;
        this.targetPanY = handFocusY - 0.5;
      } else if (wantAutoFrame) {
        const modeKey = opts.frameStyle || 'upper_body';
        const cfg = FRAMING_MODES[modeKey] || FRAMING_MODES.upper_body;

        if (modeKey === 'wide') {
          this.targetZoom = 1.0 + this.speakBoost;
          this.targetPanX = 0.0;
          this.targetPanY = 0.0;
        } else if (this.lastFaceBox) {
          const box = this.lastFaceBox;
          const rot90 = opts.rot90 || 0;
          const faceSpan = (rot90 % 180) !== 0 ? box.w : box.h;
          const baseZ = Math.max(cfg.minZ, Math.min(cfg.maxZ, cfg.targetFaceH / Math.max(0.075, faceSpan)));
          const desiredZ = Math.min(cfg.maxZ + 0.25, baseZ + this.speakBoost);
          const headroomBias = typeof opts.headroom === 'number' ? opts.headroom : cfg.defaultHeadroom;
          const hrOff = this._viewerHeadroomToSrcOffset(headroomBias, rot90, opts.flipY);

          const desiredPanX = (box.eyeX - 0.5) - hrOff.dx;
          const desiredPanY = (box.eyeY - 0.5) - hrOff.dy;

          // 2-tier hysteresis deadzone: hold rock-steady inside comfort zone, glide smoothly outside!
          const errX = desiredPanX - this.targetPanX;
          const errY = desiredPanY - this.targetPanY;
          const errZ = desiredZ - this.targetZoom;
          if (Math.abs(errX) > dz) this.targetPanX += errX - Math.sign(errX) * (dz * 0.55);
          if (Math.abs(errY) > dz) this.targetPanY += errY - Math.sign(errY) * (dz * 0.55);
          if (Math.abs(errZ) > Math.max(0.10, dz * 3.0)) {
            this.targetZoom += errZ - Math.sign(errZ) * 0.06;
          }
        } else if (this.lastBodyCentroid) {
          // Turned completely away: gently hold on upper-body silhouette instead of hunting!
          const errX = (this.lastBodyCentroid.cx - 0.5) - this.targetPanX;
          if (Math.abs(errX) > dz * 1.8) this.targetPanX += errX * 0.25;
        }
        // Notice: if neither face nor body is seen, we HOLD current zoom/pan calmly (zero erratic jumping!)
      }

      // Convert user smoothSpeed slider (0.02..0.18) into critically-damped gimbal frequency omega
      // Slightly snappier zoom-in when showing a hand/product, silky cinema return to face!
      const smooth = Math.max(0.02, Math.min(0.18, opts.smoothSpeed ?? 0.07));
      const baseOmega = 1.6 + smooth * 30.0;
      const omega = handZooming ? baseOmega * 1.45 : baseOmega;
      [this.curZoom, this.velZoom] = this._damp(this.curZoom, this.targetZoom, this.velZoom, handZooming ? omega * 1.15 : omega * 0.85, dt);
      [this.curPanX, this.velPanX] = this._damp(this.curPanX, this.targetPanX, this.velPanX, omega, dt);
      [this.curPanY, this.velPanY] = this._damp(this.curPanY, this.targetPanY, this.velPanY, omega, dt);

      out.autoFrame = { zoom: this.curZoom, panX: this.curPanX, panY: this.curPanY };
    }

    out.faceBox = this.lastFaceBox;
    return out;
  }
}
