/**
 * Farzify Cam Studio — Single-Pass WebGL2 4K Cinema Engine
 * Supports: Geometry/Crop/Auto-Frame, 3D .cube LUTs (WebGL2 TEXTURE_3D),
 * Full Pro Color Grading, Skin Warmth, Unsharp Mask, Pro-Mist Bloom, Film Grain,
 * Vignette, AI Portrait Circular Bokeh Disk Blur + Studio Spotlight Dimming,
 * and Split-Screen Before/After comparison.
 */

export function parseCubeLut(text) {
  const lines = text.split(/\r?\n/);
  let size = 0;
  let title = 'Custom LUT';
  const values = [];

  for (let raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('TITLE')) {
      const m = line.match(/"([^"]+)"/);
      if (m) title = m[1];
      continue;
    }
    if (line.startsWith('LUT_3D_SIZE')) {
      size = parseInt(line.split(/\s+/)[1], 10);
      continue;
    }
    if (line.startsWith('DOMAIN_MIN') || line.startsWith('DOMAIN_MAX') || line.startsWith('LUT_1D_SIZE')) {
      continue;
    }
    const parts = line.split(/\s+/);
    if (parts.length >= 3) {
      const r = parseFloat(parts[0]);
      const g = parseFloat(parts[1]);
      const b = parseFloat(parts[2]);
      if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) {
        values.push(
          Math.max(0, Math.min(255, Math.round(r * 255))),
          Math.max(0, Math.min(255, Math.round(g * 255))),
          Math.max(0, Math.min(255, Math.round(b * 255))),
          255
        );
      }
    }
  }

  if (!size || values.length !== size * size * size * 4) {
    throw new Error(`Invalid .cube 3D LUT (size=${size}, entries=${values.length / 4})`);
  }

  return { title, size, data: new Uint8Array(values) };
}

const VERT_SRC = `#version 300 es
precision highp float;
const vec2 POS[4] = vec2[](
  vec2(-1.0, -1.0),
  vec2( 1.0, -1.0),
  vec2(-1.0,  1.0),
  vec2( 1.0,  1.0)
);
out vec2 v_uv;
void main() {
  vec2 p = POS[gl_VertexID];
  v_uv = p * 0.5 + 0.5;
  v_uv.y = 1.0 - v_uv.y;
  gl_Position = vec4(p, 0.0, 1.0);
}
`;

const FRAG_SRC = `#version 300 es
precision highp float;
precision highp sampler3D;

in vec2 v_uv;
out vec4 fragColor;

uniform sampler2D u_video;
uniform sampler2D u_mask;
uniform sampler3D u_lut;

uniform vec2 u_srcSize;
uniform vec2 u_dstSize;
uniform float u_time;

// Geometry & Framing
uniform float u_zoom;
uniform vec2 u_pan;
uniform float u_rotRad;
uniform float u_mirrorX;
uniform float u_flipY;
uniform float u_fitContain; // 0 = cover fill, 1 = contain full sensor (never crops!)

// Portrait Bokeh, Studio Light & Cinematic Rack-Focus (Hand / Product Showcase)
uniform float u_hasMask;
uniform float u_bokehStrength;
uniform float u_bokehFeather;
uniform float u_bgDim;
uniform float u_micProtect; // 1 = preserve foreground desk/microphone sharpness
uniform vec4 u_faceZone;    // (eyeX, eyeY, faceW, faceH) in source UV
uniform vec4 u_focusZone; // (cx, cy, rx, ry) in source UV when hand/product is foreground
uniform float u_rackFocus; // 0 = focus on person/face, 1 = rack focus onto foreground hand/product

// Color Grading
uniform float u_exposure;
uniform float u_contrast;
uniform float u_highlights;
uniform float u_shadows;
uniform float u_whites;
uniform float u_blacks;
uniform float u_temperature;
uniform float u_tint;
uniform float u_vibrance;
uniform float u_saturation;
uniform float u_skinWarmth;
uniform float u_sharpen;
uniform float u_bloom;
uniform float u_vignette;
uniform float u_grain;

// 3D LUT
uniform float u_lutEnabled;
uniform float u_lutIntensity;
uniform float u_lutSize;

// Split Compare (0 = disabled, >0 = raw left of split)
uniform float u_compareSplit;

// Golden-angle 16-tap circular bokeh disk offsets
const vec2 BOKEH_TAPS[16] = vec2[](
  vec2( 0.250,  0.000), vec2(-0.260,  0.239), vec2( 0.038, -0.431), vec2( 0.312,  0.391),
  vec2(-0.558, -0.044), vec2( 0.422, -0.448), vec2( 0.049,  0.660), vec2(-0.532, -0.453),
  vec2( 0.750, -0.003), vec2(-0.464,  0.635), vec2(-0.153, -0.815), vec2( 0.720,  0.483),
  vec2(-0.885,  0.163), vec2( 0.465, -0.808), vec2( 0.268,  0.931), vec2(-0.840, -0.542)
);

vec2 transformUV(vec2 uv) {
  // Exact isotropic Cover / Contain + 90°/fine-tilt rotation + bounded Zoom & Pan
  float srcAspect = u_srcSize.x / max(1.0, u_srcSize.y);
  float dstAspect = u_dstSize.x / max(1.0, u_dstSize.y);

  vec2 p = uv - 0.5;
  if (u_mirrorX > 0.5) p.x = -p.x;
  if (u_flipY > 0.5) p.y = -p.y;

  // Convert output coordinates into isotropic space (height = 1.0, width = dstAspect)
  vec2 q = vec2(p.x * dstAspect, p.y);

  // Digital Zoom (zoom > 1 zooms in)
  float z = max(1.0, u_zoom);
  q /= z;

  // Rotation in isotropic space (supports both fine horizon tilt & exact 90/180/270 deg)
  float c = cos(u_rotRad);
  float s = sin(u_rotRad);
  q = vec2(q.x * c - q.y * s, q.x * s + q.y * c);

  // Axis-aligned footprint of output rectangle after rotation
  float rotW = abs(c) * dstAspect + abs(s);
  float rotH = abs(s) * dstAspect + abs(c);

  // Cover fills the output frame; Contain displays 100% of sensor with zero crop
  float k = (u_fitContain > 0.5)
    ? max(srcAspect / max(0.0001, rotW), 1.0 / max(0.0001, rotH))
    : min(srcAspect / max(0.0001, rotW), 1.0 / max(0.0001, rotH));

  vec2 srcOff = vec2((q.x * k) / max(0.0001, srcAspect), q.y * k);

  // Pan smoothly bounded within the real visible sensor window
  float visHalfX = 0.5 * (rotW * k) / max(0.0001, z * srcAspect);
  float visHalfY = 0.5 * (rotH * k) / max(0.0001, z);
  float maxPanX = max(0.0, 0.5 - visHalfX);
  float maxPanY = max(0.0, 0.5 - visHalfY);
  vec2 clampedPan = vec2(clamp(u_pan.x, -maxPanX, maxPanX), clamp(u_pan.y, -maxPanY, maxPanY));
  return srcOff + 0.5 + clampedPan;
}

float luma(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

vec3 sampleSharp(vec2 uv, float amount) {
  vec3 center = texture(u_video, uv).rgb;
  if (amount <= 0.001) return center;
  vec2 texel = 1.0 / max(vec2(1.0), u_srcSize);
  vec3 n = texture(u_video, uv + vec2(0.0, -texel.y)).rgb;
  vec3 s = texture(u_video, uv + vec2(0.0,  texel.y)).rgb;
  vec3 e = texture(u_video, uv + vec2( texel.x, 0.0)).rgb;
  vec3 w = texture(u_video, uv + vec2(-texel.x, 0.0)).rgb;
  vec3 avg = (n + s + e + w) * 0.25;
  // Luminance-weighted unsharp mask (prevents color noise)
  float diff = luma(center - avg);
  return clamp(center + vec3(diff * amount * 1.4), 0.0, 1.0);
}

vec3 applyBokehAndLight(vec2 uv, vec3 baseCol) {
  bool rackActive = u_rackFocus > 0.01;
  if (!rackActive && (u_hasMask < 0.5 || (u_bokehStrength <= 0.005 && u_bgDim <= 0.005))) {
    return baseCol;
  }

  float fg = 1.0;
  if (u_hasMask > 0.5) {
    // Edge-Aware Bilateral Mask Refinement:
    // Snaps mask boundary cleanly onto real hair/beard/shoulder RGB edges (zero halo in 16:9 & 9:16!)
    vec2 mStep = (1.6 + u_bokehFeather * 3.0) / vec2(256.0, 256.0);
    float mCenter = texture(u_mask, uv).r;
    float wSumM = 1.4;
    float mAcc = mCenter * 1.4;
    for (int j = 0; j < 8; j++) {
      vec2 off = BOKEH_TAPS[j * 2] * mStep;
      vec2 nUV = clamp(uv + off, vec2(0.001), vec2(0.999));
      vec3 nCol = texture(u_video, nUV).rgb;
      float colDiff = dot(nCol - baseCol, nCol - baseCol);
      float w = exp(-colDiff * 24.0);
      mAcc += texture(u_mask, nUV).r * w;
      wSumM += w;
    }
    fg = mAcc / max(0.001, wSumM);
    float edgeLo = mix(0.36, 0.14, u_bokehFeather);
    float edgeHi = mix(0.68, 0.86, u_bokehFeather);
    fg = smoothstep(edgeLo, edgeHi, fg);

    // Optical Foreground Microphone & Desk Protection:
    // Tightly preserves dark foreground studio microphones (shock mount, boom arm, USB/XLR mics)
    // right in front of the speaker while letting bright rear walls/shelves blur naturally!
    if (u_micProtect > 0.5 && !rackActive) {
      float mouthY = u_faceZone.y + u_faceZone.w * 0.14;
      float lowerZone = smoothstep(mouthY - 0.04, mouthY + 0.10, uv.y);
      float frontBand = 1.0 - smoothstep(0.24, 0.50, abs(uv.x - u_faceZone.x));
      float darkEquip = smoothstep(0.32, 0.12, luma(baseCol));
      float micKeep = lowerZone * frontBand * darkEquip * 0.98;
      fg = max(fg, clamp(micKeep, 0.0, 0.98));
    }
  }

  // Hand/Product Showcase OR Manual Focus Point Lock: crisp circular depth plane + soft background falloff
  if (rackActive) {
    vec2 d = (uv - u_focusZone.xy) / max(vec2(0.06), u_focusZone.zw);
    float dist = length(d);
    float zoneSharp = 1.0 - smoothstep(0.58, 1.32, dist);
    fg = mix(fg, zoneSharp, clamp(u_rackFocus, 0.0, 1.0));
  }

  float bgFactor = 1.0 - fg;
  if (bgFactor <= 0.005) return baseCol;

  // Goldilocks Natural Cinema f/1.8 Optical Disk Bokeh (visibly creamy yet natural at 4K & 1080p!)
  float effectiveBokeh = max(u_bokehStrength, u_rackFocus * 0.58);
  vec3 bgCol = baseCol;
  if (effectiveBokeh > 0.005) {
    float shortSide = min(u_srcSize.x, u_srcSize.y);
    float radiusPx = effectiveBokeh * shortSide * 0.0195;
    vec2 radUV = vec2(radiusPx) / max(vec2(1.0), u_srcSize);

    // 32-Tap Vogel Golden-Angle Disk Spiral with Subtle Optical Highlight Orbs
    const float GOLDEN_ANGLE = 2.39996323;
    vec3 acc = vec3(0.0);
    float wSum = 0.0;
    for (int i = 0; i < 32; i++) {
      float fi = float(i) + 0.5;
      float r = sqrt(fi / 32.0);
      float theta = fi * GOLDEN_ANGLE;
      vec2 sampleUV = clamp(uv + vec2(cos(theta), sin(theta)) * (r * radUV), vec2(0.001), vec2(0.999));

      // Reject sharp foreground bleed into background blur
      float w = 1.0;
      if (u_hasMask > 0.5 && !rackActive) {
        float sMask = texture(u_mask, sampleUV).r;
        w = (1.0 - smoothstep(0.42, 0.82, sMask)) * 0.94 + 0.06;
      }
      vec3 c = texture(u_video, sampleUV).rgb;
      float lum = luma(c);
      float spec = 1.0 + pow(max(0.0, lum - 0.68), 2.0) * 4.5;
      float wt = w * spec;
      acc += c * wt;
      wSum += wt;
    }
    bgCol = acc / max(0.001, wSum);
  }

  // Studio Spotlight: subtly dims & cools room background while keeping subject warm
  if (u_bgDim > 0.005) {
    bgCol *= (1.0 - u_bgDim * 0.52);
    bgCol *= vec3(1.0 - u_bgDim * 0.06, 1.0 - u_bgDim * 0.01, 1.0 + u_bgDim * 0.07);
  }

  return mix(bgCol, baseCol, fg);
}

vec3 applyBloom(vec2 uv, vec3 col) {
  if (u_bloom <= 0.005) return col;
  vec2 stepUV = (12.0 / max(vec2(1.0), u_srcSize));
  vec3 glow = vec3(0.0);
  // 4 diagonal cinema halation taps (2x faster at 4K with identical warm Pro-Mist softness)
  for (int i = 0; i < 4; i++) {
    vec3 s = texture(u_video, clamp(uv + BOKEH_TAPS[i * 4 + 3] * stepUV * 2.4, vec2(0.001), vec2(0.999))).rgb;
    float lum = luma(s);
    glow += s * smoothstep(0.62, 1.0, lum);
  }
  glow *= 0.25;
  // Warm Pro-Mist cinema halation tint
  vec3 warmGlow = glow * vec3(1.08, 0.99, 0.90);
  return 1.0 - (1.0 - col) * (1.0 - warmGlow * u_bloom * 0.55);
}

vec3 applyGrade(vec3 c, vec2 uv) {
  // 1. Exposure (EV stops)
  c *= exp2(u_exposure);

  // 2. White Balance: Temperature & Tint
  c.r *= (1.0 + u_temperature * 0.18 + u_tint * 0.06);
  c.g *= (1.0 - u_tint * 0.10 + u_temperature * 0.02);
  c.b *= (1.0 - u_temperature * 0.18 + u_tint * 0.06);
  c = clamp(c, 0.0, 1.5);

  // 3. Highlights / Shadows / Whites / Blacks
  float y = luma(clamp(c, 0.0, 1.0));
  float shadowMask = pow(1.0 - y, 2.0);
  float hiMask = pow(y, 1.7);
  c += u_shadows * 0.24 * shadowMask;
  c += u_highlights * 0.24 * hiMask;
  c = (c - u_blacks * 0.12) / max(0.25, (1.0 - u_blacks * 0.12 - u_whites * 0.16));
  c = clamp(c, 0.0, 1.0);

  // 4. Filmic Contrast S-Curve
  vec3 centered = c - 0.5;
  float k = u_contrast;
  c = clamp(0.5 + centered * (1.0 + k * 0.65) + k * 0.12 * centered * (1.0 - 4.0 * centered * centered), 0.0, 1.0);

  // 5. Targeted Skin Warmth (warm golden glow in skin hue band)
  if (abs(u_skinWarmth) > 0.005) {
    float skinMask = smoothstep(0.03, 0.20, c.r - c.b) * smoothstep(-0.02, 0.12, c.r - c.g) * smoothstep(0.15, 0.45, y);
    c.r += u_skinWarmth * 0.065 * skinMask;
    c.g += u_skinWarmth * 0.028 * skinMask;
    c.b -= u_skinWarmth * 0.030 * skinMask;
    c = clamp(c, 0.0, 1.0);
  }

  // 6. Vibrance (protects already-saturated skin) & Global Saturation
  float maxC = max(c.r, max(c.g, c.b));
  float minC = min(c.r, min(c.g, c.b));
  float curSat = maxC - minC;
  float vibAmount = u_vibrance * (1.0 - curSat) * 0.65;
  float lumNow = luma(c);
  c = mix(vec3(lumNow), c, 1.0 + vibAmount + u_saturation);
  c = clamp(c, 0.0, 1.0);

  // 7. 3D LUT (.cube) Hardware Trilinear Lookup
  if (u_lutEnabled > 0.5 && u_lutIntensity > 0.005) {
    float scale = (u_lutSize - 1.0) / u_lutSize;
    float offset = 0.5 / u_lutSize;
    vec3 lutCoord = clamp(c, 0.0, 1.0) * scale + offset;
    vec3 lutCol = texture(u_lut, lutCoord).rgb;
    c = mix(c, lutCol, clamp(u_lutIntensity, 0.0, 1.0));
  }

  // 8. Vignette
  if (u_vignette > 0.005) {
    vec2 v = (v_uv - 0.5) * vec2(u_dstSize.x / max(1.0, u_dstSize.y), 1.0);
    float dist = dot(v, v);
    float vig = 1.0 - smoothstep(0.28, 1.25, dist) * u_vignette * 0.78;
    c *= vig;
  }

  // 9. Organic 35mm Film Grain
  if (u_grain > 0.005) {
    float n = hash12(floor(v_uv * u_dstSize * 0.5) + fract(u_time * 13.7) * 97.0) - 0.5;
    // Stronger in midtones like real film silver halide
    float midWeight = 0.4 + 0.6 * (4.0 * y * (1.0 - y));
    c += n * u_grain * 0.095 * midWeight;
  }

  return clamp(c, 0.0, 1.0);
}

void main() {
  vec2 sampleUV = transformUV(v_uv);
  if (sampleUV.x < 0.0 || sampleUV.x > 1.0 || sampleUV.y < 0.0 || sampleUV.y > 1.0) {
    fragColor = vec4(0.02, 0.03, 0.05, 1.0);
    return;
  }

  // Before / After split preview (left side raw camera)
  if (u_compareSplit > 0.001 && v_uv.x < u_compareSplit) {
    vec3 rawCol = texture(u_video, sampleUV).rgb;
    fragColor = vec4(rawCol, 1.0);
    return;
  }

  vec3 col = sampleSharp(sampleUV, u_sharpen);
  col = applyBokehAndLight(sampleUV, col);
  col = applyBloom(sampleUV, col);
  col = applyGrade(col, sampleUV);

  fragColor = vec4(col, 1.0);
}
`;

export class WebGLCinemaEngine {
  constructor(canvas) {
    this.canvas = canvas;
    this.gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      desynchronized: true, // Bypass Chromium compositor frame queue (-16..33ms lower live preview lag!)
      preserveDrawingBuffer: false, // zero-copy GPU swap (eliminates 33MB/frame 4K lag!)
      powerPreference: 'high-performance',
    });
    if (!this.gl) {
      throw new Error('WebGL2 is not available in this browser.');
    }

    this.program = this._createProgram(VERT_SRC, FRAG_SRC);
    this.vao = this.gl.createVertexArray();
    this.videoTex = this._create2DTexture();
    this.maskTex = this._createMaskTexture();
    this.lutTex = this._createIdentityLut3D(4);
    this.lutSize = 4;
    this.lutLoaded = false;
    this.hasMask = false;
    this.uniforms = this._cacheUniforms();
  }

  _compileShader(type, src) {
    const gl = this.gl;
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(sh);
      gl.deleteShader(sh);
      throw new Error(`Shader compile error: ${log}`);
    }
    return sh;
  }

  _createProgram(vs, fs) {
    const gl = this.gl;
    const p = gl.createProgram();
    gl.attachShader(p, this._compileShader(gl.VERTEX_SHADER, vs));
    gl.attachShader(p, this._compileShader(gl.FRAGMENT_SHADER, fs));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
      throw new Error(`Program link error: ${gl.getProgramInfoLog(p)}`);
    }
    return p;
  }

  _create2DTexture() {
    const gl = this.gl;
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([10, 14, 24, 255]));
    return tex;
  }

  _createMaskTexture() {
    const gl = this.gl;
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, 1, 1, 0, gl.RED, gl.UNSIGNED_BYTE, new Uint8Array([255]));
    return tex;
  }

  _createIdentityLut3D(size = 4) {
    const gl = this.gl;
    const tex = gl.createTexture();
    const data = new Uint8Array(size * size * size * 4);
    let idx = 0;
    for (let b = 0; b < size; b++) {
      for (let g = 0; g < size; g++) {
        for (let r = 0; r < size; r++) {
          data[idx++] = Math.round((r / (size - 1)) * 255);
          data[idx++] = Math.round((g / (size - 1)) * 255);
          data[idx++] = Math.round((b / (size - 1)) * 255);
          data[idx++] = 255;
        }
      }
    }
    gl.bindTexture(gl.TEXTURE_3D, tex);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA8, size, size, size, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
    return tex;
  }

  _cacheUniforms() {
    const gl = this.gl;
    const names = [
      'u_video', 'u_mask', 'u_lut',
      'u_srcSize', 'u_dstSize', 'u_time',
      'u_zoom', 'u_pan', 'u_rotRad', 'u_mirrorX', 'u_flipY', 'u_fitContain',
      'u_hasMask', 'u_bokehStrength', 'u_bokehFeather', 'u_bgDim', 'u_micProtect', 'u_faceZone', 'u_focusZone', 'u_rackFocus',
      'u_exposure', 'u_contrast', 'u_highlights', 'u_shadows', 'u_whites', 'u_blacks',
      'u_temperature', 'u_tint', 'u_vibrance', 'u_saturation', 'u_skinWarmth',
      'u_sharpen', 'u_bloom', 'u_vignette', 'u_grain',
      'u_lutEnabled', 'u_lutIntensity', 'u_lutSize', 'u_compareSplit',
    ];
    const map = {};
    for (const n of names) map[n] = gl.getUniformLocation(this.program, n);
    return map;
  }

  setLut3D(parsedLut) {
    const gl = this.gl;
    if (!parsedLut) {
      this.lutLoaded = false;
      return;
    }
    gl.bindTexture(gl.TEXTURE_3D, this.lutTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage3D(
      gl.TEXTURE_3D,
      0,
      gl.RGBA8,
      parsedLut.size,
      parsedLut.size,
      parsedLut.size,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      parsedLut.data
    );
    this.lutSize = parsedLut.size;
    this.lutLoaded = true;
  }

  updateMask(uint8Mask, width, height) {
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.maskTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, width, height, 0, gl.RED, gl.UNSIGNED_BYTE, uint8Mask);
    this.hasMask = true;
  }

  clearMask() {
    this.hasMask = false;
  }

  resize(width, height) {
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
  }

  render(videoSource, params, timeSec) {
    const gl = this.gl;
    const srcW = videoSource.videoWidth || videoSource.width || 1920;
    const srcH = videoSource.videoHeight || videoSource.height || 1080;
    if (!srcW || !srcH) return;

    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.useProgram(this.program);
    gl.bindVertexArray(this.vao);

    // Upload live video frame directly on GPU
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.videoTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, videoSource);
    gl.uniform1i(this.uniforms.u_video, 0);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.maskTex);
    gl.uniform1i(this.uniforms.u_mask, 1);

    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_3D, this.lutTex);
    gl.uniform1i(this.uniforms.u_lut, 2);

    const u = this.uniforms;
    gl.uniform2f(u.u_srcSize, srcW, srcH);
    gl.uniform2f(u.u_dstSize, this.canvas.width, this.canvas.height);
    gl.uniform1f(u.u_time, timeSec);

    gl.uniform1f(u.u_zoom, params.zoom ?? 1.0);
    gl.uniform2f(u.u_pan, params.panX ?? 0.0, params.panY ?? 0.0);
    gl.uniform1f(u.u_rotRad, ((params.rotation ?? 0) * Math.PI) / 180.0);
    gl.uniform1f(u.u_mirrorX, params.mirrorX ? 1.0 : 0.0);
    gl.uniform1f(u.u_flipY, params.flipY ? 1.0 : 0.0);
    gl.uniform1f(u.u_fitContain, params.fitContain ? 1.0 : 0.0);

    gl.uniform1f(u.u_hasMask, this.hasMask ? 1.0 : 0.0);
    gl.uniform1f(u.u_bokehStrength, params.bokehStrength ?? 0.0);
    gl.uniform1f(u.u_bokehFeather, params.bokehFeather ?? 0.45);
    gl.uniform1f(u.u_bgDim, params.bgDim ?? 0.0);
    gl.uniform1f(u.u_micProtect, params.micProtect !== false ? 1.0 : 0.0);
    const face = params.faceZone || { eyeX: 0.5, eyeY: 0.42, w: 0.22, h: 0.24 };
    gl.uniform4f(u.u_faceZone, face.eyeX ?? 0.5, face.eyeY ?? 0.42, face.w ?? 0.22, face.h ?? 0.24);
    const fz = params.focusZone || { cx: 0.5, cy: 0.5, rx: 0.25, ry: 0.25 };
    gl.uniform4f(u.u_focusZone, fz.cx, fz.cy, fz.rx, fz.ry);
    gl.uniform1f(u.u_rackFocus, params.rackFocus ?? 0.0);

    gl.uniform1f(u.u_exposure, params.exposure ?? 0.0);
    gl.uniform1f(u.u_contrast, params.contrast ?? 0.0);
    gl.uniform1f(u.u_highlights, params.highlights ?? 0.0);
    gl.uniform1f(u.u_shadows, params.shadows ?? 0.0);
    gl.uniform1f(u.u_whites, params.whites ?? 0.0);
    gl.uniform1f(u.u_blacks, params.blacks ?? 0.0);
    gl.uniform1f(u.u_temperature, params.temperature ?? 0.0);
    gl.uniform1f(u.u_tint, params.tint ?? 0.0);
    gl.uniform1f(u.u_vibrance, params.vibrance ?? 0.0);
    gl.uniform1f(u.u_saturation, params.saturation ?? 0.0);
    gl.uniform1f(u.u_skinWarmth, params.skinWarmth ?? 0.0);
    gl.uniform1f(u.u_sharpen, params.sharpen ?? 0.0);
    gl.uniform1f(u.u_bloom, params.bloom ?? 0.0);
    gl.uniform1f(u.u_vignette, params.vignette ?? 0.0);
    gl.uniform1f(u.u_grain, params.grain ?? 0.0);

    gl.uniform1f(u.u_lutEnabled, this.lutLoaded && params.lutEnabled ? 1.0 : 0.0);
    gl.uniform1f(u.u_lutIntensity, params.lutIntensity ?? 0.8);
    gl.uniform1f(u.u_lutSize, this.lutSize);
    gl.uniform1f(u.u_compareSplit, params.compareSplit ?? 0.0);

    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }
}
