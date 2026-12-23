// oulo PRO — Hardware WebGL IMAX Action Zoom & Multi-Optics Cinema Lens Flares Engine
// 100% artifact-free, zero ML downloads, pure GPU 60fps procedural cinema optics:
// 1) Spring-damped IMAX Action Zoom & Impact Breathing composed cleanly with --lb-zoom
// 2) 5 organic cinema lens flare archetypes rendered in a single-pass WebGL fragment shader
//    (anamorphic chromatic sheath, 6/8-blade iris starburst, diagonal streak, vintage Cooke/Zeiss
//    halo arc, Black Pro-Mist film halation) + SDF hexagonal/ring/disc axis-tracked bokeh ghosts
//    + Interleaved Gradient Noise anti-banding dither — zero CSS blur(8px) overhead, zero per-frame GC!

const PROBE_W = 48;
const PROBE_H = 27;
const PROBE_TOTAL = PROBE_W * PROBE_H;
const PROBE_INTERVAL_MS = 220; // ~4.5fps specular highlight & wind scan (cuts GPU->CPU readbacks by 60%)
const LIVE_FLARE_COOLDOWN_MS = 1800;
const BURST_FLARE_COOLDOWN_MS = 2200;
const MAX_GHOSTS = 5;

const FLARE_STYLES = ['anamorphic', 'starburst', 'diagonal', 'halo_ring', 'promist'];
const STYLE_INDEX = {
  anamorphic: 0,
  starburst: 1,
  diagonal: 2,
  halo_ring: 3,
  promist: 4
};
const SHAPE_INDEX = {
  hex: 0,
  ring: 1,
  disc: 2
};

const VERT_SRC = `
attribute vec2 aPos;
varying vec2 vUv;
void main() {
  vUv = aPos * 0.5 + 0.5;
  gl_Position = vec4(aPos, 0.0, 1.0);
}
`;

const FRAG_SRC = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif

varying vec2 vUv;

uniform vec2 uRes;
uniform vec2 uCenter;      // (nx, ny) top-left normalized [0..1]
uniform vec3 uColor;       // (r, g, b) [0..1]
uniform vec4 uParams0;     // (alpha, widthRatio, scale, styleIdx)
uniform vec4 uParams1;     // (tilt, rayCount, rayRot, rayAsym)
uniform vec4 uParams2;     // (chromaSplit, flareAspect, ringRadius, ringSpan)
uniform float uAxisAng;
uniform vec4 uGhostPos[5]; // (gx, gy, radius, ghostAlpha)
uniform vec4 uGhostMeta[5];// (shapeId, hueShift255, aspect, active)

float safeAtan(float y, float x) {
  return atan(y, abs(x) < 1e-5 ? 1e-5 : x);
}

vec3 shiftCol(vec3 c, float d255) {
  float d = d255 / 255.0;
  return clamp(vec3(c.r + d, c.g + d * 0.35, c.b - d * 0.85), 0.0, 1.0);
}

vec2 rot2(vec2 p, float a) {
  float c = cos(a);
  float s = sin(a);
  return vec2(p.x * c + p.y * s, -p.x * s + p.y * c);
}

// Exact signed distance to a regular hexagon of circumradius r
float sdHexagon(vec2 p, float r) {
  const vec3 k = vec3(-0.866025404, 0.5, 0.577350269);
  p = abs(p);
  p -= 2.0 * min(dot(k.xy, p), 0.0) * k.xy;
  p -= vec2(clamp(p.x, -k.z * r, k.z * r), r);
  return length(p) * sign(p.y);
}

// Interleaved Gradient Noise for banding-free cinema halation
float ign(vec2 xy) {
  return fract(52.9829189 * fract(dot(xy, vec2(0.06711056, 0.00583715))));
}

void main() {
  float alpha = uParams0.x;
  if (alpha < 0.004) {
    gl_FragColor = vec4(0.0);
    return;
  }

  float widthRatio = uParams0.y;
  float scale = uParams0.z;
  float style = uParams0.w;

  float tilt = uParams1.x;
  float rayCount = uParams1.y;
  float rayRot = uParams1.z;
  float rayAsym = uParams1.w;

  float chromaSplit = uParams2.x;
  float flareAspect = uParams2.y;
  float ringRadius = uParams2.z;
  float ringSpan = uParams2.w;

  // Convert bottom-left WebGL vUv to top-left normalized video UV
  vec2 uv = vec2(vUv.x, 1.0 - vUv.y);
  float aspect = uRes.x / max(uRes.y, 1.0);
  vec2 p = (uv - uCenter) * vec2(aspect, 1.0);

  vec3 col = vec3(0.0);

  // ================= 1) PRIMARY LENS FLARE ARCHETYPE =================
  if (style < 0.5 || (style > 1.5 && style < 2.5)) {
    // Style 0: Anamorphic streak | Style 2: Diagonal optical streak
    float ang = style > 1.5
      ? (safeAtan(0.5 - uCenter.y, (0.5 - uCenter.x) * aspect) * 0.35 + tilt)
      : tilt;
    vec2 q = rot2(p, ang);

    float halfW = aspect * clamp(widthRatio, 0.32, 0.96) * 0.52;
    float softW = halfW * 1.24;
    float softH = max(0.024, 0.044 * scale);
    float split = aspect * chromaSplit * scale * 0.55;

    // Rich chromatic aberration dispersion sheath (cool-shifted & warm-shifted cinema glass)
    vec3 coolCol = shiftCol(uColor, -34.0);
    vec3 warmCol = shiftCol(uColor, 24.0);
    float sy = exp(-(q.y * q.y) / (2.0 * softH * softH));
    float sxL = exp(-pow(max(abs(q.x + split) / max(softW, 0.001), 1e-5), 1.55) * 2.8);
    float sxM = exp(-pow(max(abs(q.x) / max(softW, 0.001), 1e-5), 1.55) * 2.8);
    float sxR = exp(-pow(max(abs(q.x - split) / max(softW, 0.001), 1e-5), 1.55) * 2.8);
    col += (coolCol * sxL * 0.30 + uColor * sxM * 0.34 + warmCol * sxR * 0.20) * sy * alpha;

    // Core optical ribbon + white-hot specular center
    float coreH = max(0.010, 0.018 * scale);
    float cy = exp(-(q.y * q.y) / (2.0 * coreH * coreH));
    float cx = exp(-pow(max(abs(q.x) / max(halfW, 0.001), 1e-5), 1.42) * 3.1);
    float cHotX = exp(-pow(max(abs(q.x) / max(halfW * 0.18, 0.001), 1e-5), 1.85) * 2.0);
    float cHotY = exp(-(q.y * q.y) / (2.0 * coreH * coreH * 0.45));
    col += uColor * (cx * cy * 0.82 * alpha);
    col += vec3(1.0) * (cHotX * cHotY * 1.05 * alpha);
  } else if (style < 1.5) {
    // Style 1: 6- or 8-blade cinema iris diffraction starburst
    float maxRay = max(0.14, aspect * 0.28 * scale * clamp(widthRatio, 0.62, 1.15));
    float halfN = rayCount > 7.0 ? 4.0 : 3.0;
    float stepAng = 3.14159265 / halfN;

    for (int i = 0; i < 4; i++) {
      float fi = float(i);
      if (fi >= halfN) break;
      float ang = rayRot + fi * stepAng;
      bool isMain = mod(fi, 2.0) < 0.5;
      float len = isMain ? maxRay : maxRay * rayAsym;
      float thick = max(0.009, (isMain ? 0.019 : 0.0135) * scale);

      vec2 q = rot2(p, ang);
      float rx = exp(-pow(max(abs(q.x) / max(len, 0.001), 1e-5), 1.40) * 3.0);
      float ry = exp(-(q.y * q.y) / (2.0 * thick * thick));
      float coreX = exp(-pow(max(abs(q.x) / max(len * 0.24, 0.001), 1e-5), 1.9) * 2.2);
      col += uColor * (rx * ry * 0.72 * alpha);
      col += vec3(1.0) * (coreX * ry * 0.78 * alpha);
    }
  } else if (style < 3.5) {
    // Style 3: Vintage cinema lens veiling halo arc + inner spectral dispersion arc
    float ringR = max(0.13, aspect * ringRadius * scale);
    float angToCenter = safeAtan(0.5 - uCenter.y, (0.5 - uCenter.x) * aspect);
    float rLen = length(p);
    float pAng = safeAtan(p.y, p.x);
    float dAng = safeAtan(sin(pAng - angToCenter), cos(pAng - angToCenter));

    // Primary outer veiling arc
    float bandW = max(0.018, 0.030 * scale);
    float rEnv = exp(-pow((rLen - ringR) / bandW, 2.0));
    float aEnv = smoothstep(ringSpan * 0.65, ringSpan * 0.16, abs(dAng));
    vec3 outerCol = shiftCol(uColor, 26.0);
    col += outerCol * (rEnv * aEnv * 0.64 * alpha);

    // Spectral edge fringe on the outer arc
    float rFringe = exp(-pow((rLen - ringR * 1.038) / (bandW * 0.78), 2.0));
    col += shiftCol(uColor, -38.0) * (rFringe * aEnv * 0.24 * alpha);

    // Secondary inner spectral arc
    float innerBandW = max(0.012, 0.020 * scale);
    float rIn = exp(-pow((rLen - ringR * 0.84) / innerBandW, 2.0));
    float aIn = smoothstep(ringSpan * 0.48, ringSpan * 0.12, abs(dAng));
    col += shiftCol(uColor, -32.0) * (rIn * aIn * 0.44 * alpha);
  } else {
    // Style 4: Black Pro-Mist soft asymmetric volumetric film halation
    vec2 q = rot2(p, tilt * 2.5);
    float rx = max(0.14, aspect * 0.18 * scale * flareAspect);
    float ry = max(0.11, 0.19 * scale / max(flareAspect, 0.25));
    float ed = length(vec2(q.x / rx, q.y / ry));

    float core = exp(-ed * ed * 6.2);
    float mid = exp(-ed * ed * 2.15);
    float veil = exp(-ed * 1.85) * smoothstep(2.5, 0.2, ed);
    col += vec3(1.0) * (core * 0.62 * alpha);
    col += uColor * ((mid * 0.54 + veil * 0.24) * alpha);
  }

  // ================= 2) CENTRAL OPTICAL SPECULAR BLOOM =================
  float haloR = max(0.055, aspect * 0.074 * scale);
  float dCenter = length(p) / haloR;
  float hCore = exp(-dCenter * dCenter * 4.8);
  float hMid = exp(-dCenter * dCenter * 1.50);
  col += vec3(1.0) * (hCore * 0.48 * alpha);
  col += uColor * (hMid * 0.36 * alpha);

  // ================= 3) AXIS-TRACKED CINEMA BOKEH GHOSTS =================
  for (int i = 0; i < 5; i++) {
    float gAlpha = uGhostPos[i].w;
    if (gAlpha <= 0.002 || uGhostMeta[i].w < 0.5) continue;

    vec2 gPos = uGhostPos[i].xy;
    float gRad = max(0.022, aspect * uGhostPos[i].z * scale);
    float gShape = uGhostMeta[i].x;
    float gHue = uGhostMeta[i].y;
    float gAspect = max(uGhostMeta[i].z, 0.35);

    vec2 gp = (uv - gPos) * vec2(aspect, 1.0);
    // Quick bounding reject for distant ghosts
    if (dot(gp, gp) > gRad * gRad * 9.0) continue;

    vec2 gq = rot2(gp, uAxisAng);
    gq.x /= gAspect;
    vec3 gCol = shiftCol(uColor, gHue);

    if (gShape < 0.5) {
      // Hexagonal aperture bokeh with soft optical defocus rim caustic
      vec2 hq = rot2(gq, rayRot);
      float sd = sdHexagon(hq, gRad * 0.86);
      float soft = max(0.010, gRad * 0.26);
      float fill = smoothstep(soft, -soft * 0.45, sd);
      float rim = exp(-pow((sd + gRad * 0.10) / max(gRad * 0.22, 0.006), 2.0));
      col += gCol * ((fill * 0.52 + rim * 0.45) * gAlpha);
    } else if (gShape < 1.5) {
      // Hollow optical bokeh ring
      float gd = length(gq) / gRad;
      float ring = exp(-pow((gd - 0.74) / 0.24, 2.0));
      col += gCol * (ring * 0.92 * gAlpha);
    } else {
      // Soft lens ghost disc
      float gd = length(gq) / gRad;
      float disc = exp(-gd * gd * 2.65);
      col += gCol * (disc * 0.88 * gAlpha);
    }
  }

  // ================= 4) CINEMA SATURATION LIFT (1.28) & IGN ANTI-BANDING =================
  float peak = max(col.r, max(col.g, col.b));
  if (peak > 0.0015) {
    float lum = dot(col, vec3(0.2126, 0.7152, 0.0722));
    col = max(vec3(0.0), mix(vec3(lum), col, 1.28));
    // Soft filmic shoulder to prevent harsh RGB channel clipping on bright overlaps
    col = col / (1.0 + col * 0.18);
    // Interleaved Gradient Noise dither (±0.65 / 255) — eliminates 8-bit flare banding
    float dither = (ign(gl_FragCoord.xy) - 0.5) * (1.3 / 255.0);
    col = clamp(col + dither, 0.0, 1.0);
  } else {
    col = vec3(0.0);
  }

  float outA = clamp(max(col.r, max(col.g, col.b)), 0.0, 1.0);
  gl_FragColor = vec4(col, outA);
}
`;

function clamp(v, lo, hi) {
  return v < lo ? lo : (v > hi ? hi : v);
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function rand(lo, hi) {
  return lo + Math.random() * (hi - lo);
}

class OuloImaxOpticsEngine {
  constructor() {
    this.video = null;
    this.wrapper = null;
    this.canvas = null;
    this.ctx = null;

    // Hardware WebGL state
    this.gl = null;
    this.glProgram = null;
    this.glBuf = null;
    this.glLoc = null;
    this.glContextLost = false;
    this.renderBackend = 'none'; // 'webgl' | '2d' | 'none'

    // Pre-allocated uniform upload arrays (zero per-frame GC!)
    this.ghostPosArr = new Float32Array(MAX_GHOSTS * 4);
    this.ghostMetaArr = new Float32Array(MAX_GHOSTS * 4);

    this.enabled = false;
    this.rafId = 0;
    this.idleTimer = 0;
    this.canvasDirty = false;
    this.lastFrameTs = 0;
    this.lastProbeTs = 0;
    this.lastStyle = '';

    // Tiny specular highlight & optical-flow probe with pre-allocated reusable buffers
    this.probeCanvas = document.createElement('canvas');
    this.probeCanvas.width = PROBE_W;
    this.probeCanvas.height = PROBE_H;
    this.probeCtx = this.probeCanvas.getContext('2d', { willReadFrequently: true });
    this.lumaGrid = new Float32Array(PROBE_TOTAL);
    this.prevLumaGrid = new Float32Array(PROBE_TOTAL);
    this.hasPrevLuma = false;
    this.windPayload = { vx: 0, vy: 0, strength: 0, rgb: [196, 224, 248] };

    this.corsCheckedSrc = '';
    this.corsBlocked = false;
    this.lastProbedVideoTime = -1;
    this.windHoldCount = 0;
    this.windSmoothVx = 0;
    this.windSmoothVy = 0;
    this.windSmoothStrength = 0;
    this.windActiveCallback = null;
    this.opticsEnabled = false;
    this.windEnabled = false;

    // Single tasteful tracked optical highlight slot with per-appearance organic DNA
    this.liveFlares = [
      {
        x: 0.5, y: 0.42, tx: 0.5, ty: 0.42,
        alpha: 0, targetAlpha: 0,
        r: 105, g: 205, b: 255, tr: 105, tg: 205, tb: 255,
        width: 0.62,
        dna: this.createFlareDna('anamorphic')
      }
    ];
    this.liveHoldCount = 0;
    this.liveFlareActive = false;
    this.liveCooldownUntil = 0;
    this.lastBurstAt = 0;

    // Event-driven 4D flare bursts (works even on CORS-blocked streams)
    this.burstFlares = [];

    // Dynamic IMAX Action Zoom spring state
    this.zoomScale = 1.0;
    this.zoomVel = 0;
    this.zoomPunch = 0;
    this.actionTension = 0;
    this.lastAppliedZoom = 1.0;
    this.zoomingActive = false;

    this.onResizeBound = this.syncCanvasSize.bind(this);
    this.tickBound = this.tick.bind(this);
    this.onContextLostBound = (e) => {
      e.preventDefault();
      this.glContextLost = true;
    };
    this.onContextRestoredBound = () => {
      this.glContextLost = false;
      if (this.canvas) this.initWebGL(this.canvas);
    };
  }

  getBackend() {
    return this.renderBackend;
  }

  compileShader(gl, type, src) {
    const sh = gl.createShader(type);
    if (!sh) return null;
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      console.warn('[IMAX WebGL] Shader compile error:', gl.getShaderInfoLog(sh));
      gl.deleteShader(sh);
      return null;
    }
    return sh;
  }

  initWebGL(canvas) {
    if (!canvas) return false;
    try {
      const attrs = {
        alpha: true,
        antialias: false,
        depth: false,
        stencil: false,
        premultipliedAlpha: true,
        preserveDrawingBuffer: false,
        powerPreference: 'high-performance'
      };
      const gl = canvas.getContext('webgl2', attrs)
        || canvas.getContext('webgl', attrs)
        || canvas.getContext('experimental-webgl', attrs);
      if (!gl) return false;

      const vs = this.compileShader(gl, gl.VERTEX_SHADER, VERT_SRC);
      const fs = this.compileShader(gl, gl.FRAGMENT_SHADER, FRAG_SRC);
      if (!vs || !fs) {
        if (vs) gl.deleteShader(vs);
        if (fs) gl.deleteShader(fs);
        return false;
      }

      const prog = gl.createProgram();
      gl.attachShader(prog, vs);
      gl.attachShader(prog, fs);
      gl.linkProgram(prog);
      gl.deleteShader(vs);
      gl.deleteShader(fs);

      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        console.warn('[IMAX WebGL] Program link error:', gl.getProgramInfoLog(prog));
        gl.deleteProgram(prog);
        return false;
      }

      // Single static fullscreen triangle — zero per-frame geometry uploads!
      const buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);

      const aPos = gl.getAttribLocation(prog, 'aPos');
      gl.useProgram(prog);
      gl.enableVertexAttribArray(aPos);
      gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);

      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.CULL_FACE);
      gl.enable(gl.BLEND);
      // Additive optical light blending between multiple simultaneous flares
      gl.blendFunc(gl.ONE, gl.ONE);
      gl.clearColor(0, 0, 0, 0);

      this.gl = gl;
      this.glProgram = prog;
      this.glBuf = buf;
      this.glLoc = {
        aPos,
        uRes: gl.getUniformLocation(prog, 'uRes'),
        uCenter: gl.getUniformLocation(prog, 'uCenter'),
        uColor: gl.getUniformLocation(prog, 'uColor'),
        uParams0: gl.getUniformLocation(prog, 'uParams0'),
        uParams1: gl.getUniformLocation(prog, 'uParams1'),
        uParams2: gl.getUniformLocation(prog, 'uParams2'),
        uAxisAng: gl.getUniformLocation(prog, 'uAxisAng'),
        uGhostPos: gl.getUniformLocation(prog, 'uGhostPos[0]'),
        uGhostMeta: gl.getUniformLocation(prog, 'uGhostMeta[0]')
      };
      this.renderBackend = 'webgl';
      canvas.classList.remove('fx-imax-2d-fallback');
      canvas.classList.add('fx-imax-webgl');
      return true;
    } catch (err) {
      console.warn('[IMAX WebGL] Init fallback to 2D:', err);
      return false;
    }
  }

  pickNextStyle(preferredPool = null) {
    const pool = Array.isArray(preferredPool) && preferredPool.length ? preferredPool : FLARE_STYLES;
    const filtered = pool.length > 1 ? pool.filter(s => s !== this.lastStyle) : pool;
    const chosen = filtered[Math.floor(Math.random() * filtered.length)] || 'anamorphic';
    this.lastStyle = chosen;
    return chosen;
  }

  createFlareDna(style = null) {
    const st = style || this.pickNextStyle();
    const ghostCount = st === 'halo_ring' ? Math.floor(rand(3, 6)) : Math.floor(rand(2, 5));
    const ghosts = [];
    for (let i = 0; i < Math.min(MAX_GHOSTS, ghostCount); i++) {
      // Position along optical lens axis: negative = opposite side of center, positive = same side
      const axisT = rand(-1.15, 0.45);
      ghosts.push({
        t: Math.abs(axisT) < 0.16 ? (axisT < 0 ? -0.35 : 0.35) : axisT,
        radius: rand(0.022, 0.068),
        alpha: rand(0.18, 0.38),
        shape: Math.random() < 0.45 ? 'hex' : (Math.random() < 0.5 ? 'ring' : 'disc'),
        hueShift: Math.floor(rand(-32, 36)),
        aspect: rand(0.74, 1.38)
      });
    }
    return {
      style: st,
      scale: rand(0.84, 1.44),
      tilt: st === 'diagonal'
        ? (Math.random() < 0.5 ? 1 : -1) * rand(0.18, 0.62)
        : rand(-0.075, 0.075),
      rayCount: Math.random() < 0.5 ? 6 : 8,
      rayRot: rand(0, Math.PI / 3),
      rayAsym: rand(0.42, 0.72),
      chromaSplit: rand(0.008, 0.026),
      aspect: rand(0.74, 1.48),
      shimmerPhase: rand(0, Math.PI * 2),
      shimmerFreq: rand(2.2, 4.8),
      ringRadius: rand(0.14, 0.30),
      ringSpan: rand(0.95, 1.85),
      ghosts
    };
  }

  attach({ video, wrapper, canvas, onVisualWind }) {
    if (this.canvas && this.canvas !== canvas) {
      this.canvas.removeEventListener('webglcontextlost', this.onContextLostBound);
      this.canvas.removeEventListener('webglcontextrestored', this.onContextRestoredBound);
    }
    this.video = video;
    this.wrapper = wrapper;
    this.canvas = canvas;
    this.windActiveCallback = typeof onVisualWind === 'function' ? onVisualWind : null;

    this.gl = null;
    this.ctx = null;
    this.renderBackend = 'none';

    if (canvas) {
      canvas.addEventListener('webglcontextlost', this.onContextLostBound, false);
      canvas.addEventListener('webglcontextrestored', this.onContextRestoredBound, false);
      if (!this.initWebGL(canvas)) {
        this.ctx = canvas.getContext('2d', { alpha: true });
        if (this.ctx) {
          this.renderBackend = '2d';
          canvas.classList.remove('fx-imax-webgl');
          canvas.classList.add('fx-imax-2d-fallback');
        }
      }
    }
  }

  syncCanvasSize() {
    if (!this.canvas || !this.wrapper) return;
    const rect = this.wrapper.getBoundingClientRect();
    if (rect.width < 40 || rect.height < 40) return;
    const qp = typeof window !== 'undefined' ? window.__ouloQualityProfile : null;
    const maxW = (qp && qp.imaxMaxW) || 640;
    const maxH = (qp && qp.imaxMaxH) || 360;
    // WebGL shader renders at crisp higher scale with near-zero GPU cost; 2D stays compact
    const scaleFactor = this.renderBackend === 'webgl' ? 0.72 : 0.45;
    const outW = Math.min(maxW, Math.max(320, Math.round(rect.width * scaleFactor)));
    const outH = Math.min(maxH, Math.max(180, Math.round(rect.height * scaleFactor)));
    if (this.canvas.width !== outW || this.canvas.height !== outH) {
      this.canvas.width = outW;
      this.canvas.height = outH;
      if (this.gl && !this.glContextLost) {
        this.gl.viewport(0, 0, outW, outH);
      }
    }
  }

  clearCanvasSurface() {
    if (!this.canvas) return;
    if (this.gl && !this.glContextLost) {
      this.gl.viewport(0, 0, this.canvas.width, this.canvas.height);
      this.gl.clear(this.gl.COLOR_BUFFER_BIT);
    } else if (this.ctx) {
      this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    }
    this.canvas.style.visibility = 'hidden';
    this.canvasDirty = false;
  }

  clearVisuals() {
    this.clearCanvasSurface();
    this.burstFlares.length = 0;
    this.liveHoldCount = 0;
    this.liveFlareActive = false;
    this.liveCooldownUntil = 0;
    this.lastBurstAt = 0;
    for (const f of this.liveFlares) {
      f.alpha = 0;
      f.targetAlpha = 0;
    }
    this.zoomScale = 1.0;
    this.zoomVel = 0;
    this.zoomPunch = 0;
    this.actionTension = 0;
    this.applyVideoZoom(1.0, true);
    this.hasPrevLuma = false;
    this.windHoldCount = 0;
    this.windSmoothVx = 0;
    this.windSmoothVy = 0;
    this.windSmoothStrength = 0;
    this.emitWind(0, 0, 0, 196, 224, 248);
  }

  emitWind(vx, vy, strength, r, g, b) {
    if (!this.windActiveCallback) return;
    const p = this.windPayload;
    p.vx = vx;
    p.vy = vy;
    p.strength = strength;
    p.rgb[0] = r;
    p.rgb[1] = g;
    p.rgb[2] = b;
    this.windActiveCallback(p);
  }

  resetForNewMedia() {
    this.corsCheckedSrc = '';
    this.corsBlocked = false;
    this.lastProbedVideoTime = -1;
    this.clearVisuals();
  }

  setEnabled(opticsOn, windOn = this.windEnabled) {
    if (document.body && document.body.classList.contains('tv-mode')) {
      opticsOn = false;
      windOn = false;
    }
    this.opticsEnabled = !!opticsOn;
    this.windEnabled = !!windOn;
    const next = this.opticsEnabled || this.windEnabled;
    this.enabled = next;
    document.body.classList.toggle('fx-imax-on', this.opticsEnabled);
    if (!this.opticsEnabled) {
      this.clearCanvasSurface();
      this.burstFlares.length = 0;
      this.liveFlares[0].alpha = 0;
      this.liveFlares[0].targetAlpha = 0;
      this.zoomScale = 1.0;
      this.zoomVel = 0;
      this.zoomPunch = 0;
      this.actionTension = 0;
      this.applyVideoZoom(1.0, true);
    }
    if (!this.windEnabled) {
      this.hasPrevLuma = false;
      this.windHoldCount = 0;
      this.windSmoothVx = 0;
      this.windSmoothVy = 0;
      this.windSmoothStrength = 0;
      this.emitWind(0, 0, 0, 196, 224, 248);
    }
    if (!next) {
      this.stopLoop();
      this.clearVisuals();
      window.removeEventListener('resize', this.onResizeBound);
      window.removeEventListener('oulo:perf-tier-change', this.onResizeBound);
      return;
    }
    window.addEventListener('resize', this.onResizeBound, { passive: true });
    window.addEventListener('oulo:perf-tier-change', this.onResizeBound, { passive: true });
    this.syncCanvasSize();
    this.startLoop();
  }

  startLoop() {
    if (!this.enabled || this.rafId) return;
    this.lastFrameTs = 0;
    this.rafId = requestAnimationFrame(this.tickBound);
  }

  stopLoop() {
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = 0;
    }
  }

  tintAnamorphicColor(r, g, b) {
    const maxC = Math.max(r, g, b);
    const minC = Math.min(r, g, b);
    const sat = maxC > 0 ? (maxC - minC) / maxC : 0;
    if (sat < 0.22) {
      const warmChance = Math.random() < 0.28;
      if (warmChance) {
        return [
          Math.round(lerp(r, 255, 0.5)),
          Math.round(lerp(g, 218, 0.42)),
          Math.round(lerp(b, 162, 0.45))
        ];
      }
      return [
        Math.round(lerp(r, 118, 0.58)),
        Math.round(lerp(g, 212, 0.45)),
        Math.round(lerp(b, 255, 0.72))
      ];
    }
    if (r > b + 35 && r > 170) {
      return [
        Math.min(255, Math.round(r * 1.05)),
        Math.min(255, Math.round(lerp(g, 192, 0.35))),
        Math.min(255, Math.round(lerp(b, 95, 0.3)))
      ];
    }
    return [r, g, b];
  }

  shiftRgb(r, g, b, delta) {
    return [
      clamp(Math.round(r + delta), 0, 255),
      clamp(Math.round(g + delta * 0.35), 0, 255),
      clamp(Math.round(b - delta * 0.85), 0, 255)
    ];
  }

  onCue(cue, isDemo = false) {
    if (!this.opticsEnabled || !cue || typeof cue !== 'object') return;
    const type = String(cue.type || 'bass').toLowerCase();
    const intensity = clamp(Number(cue.intensity) || 0.75, 0.15, 1.0);
    const rgb = Array.isArray(cue.rgb) && cue.rgb.length === 3 ? cue.rgb : [120, 208, 255];

    // 1) Dynamic IMAX Action Zoom impulse + tension envelope (expressive cinema breathing)
    if (type === 'explosion') {
      this.zoomPunch = Math.min(0.068, this.zoomPunch + 0.038 * intensity);
      this.actionTension = Math.min(1.0, this.actionTension + 0.48 * intensity);
    } else if (type === 'gunshot' || type === 'bass') {
      this.zoomPunch = Math.min(0.048, this.zoomPunch + 0.022 * intensity);
      this.actionTension = Math.min(1.0, this.actionTension + 0.28 * intensity);
    } else if (type === 'lightning' || type === 'flash') {
      this.zoomPunch = Math.min(0.044, this.zoomPunch + 0.020 * intensity);
      this.actionTension = Math.min(1.0, this.actionTension + 0.24 * intensity);
    } else if (type === 'heartbeat') {
      this.zoomPunch = Math.min(0.036, this.zoomPunch + 0.018 * intensity);
    } else if (type === 'stereo_sweep') {
      this.actionTension = Math.min(1.0, this.actionTension + 0.18 * intensity);
    }

    // 2) Optical Cinema Flare Burst — on bright impacts & heavy drops with smooth organic variety
    const now = performance.now();
    const qualifiesForFlare =
      (type === 'explosion' && intensity >= 0.55) ||
      (type === 'lightning' && intensity >= 0.50) ||
      (type === 'flash' && intensity >= 0.55) ||
      (type === 'gunshot' && intensity >= 0.65) ||
      (type === 'bass' && intensity >= 0.72);

    if (qualifiesForFlare && (isDemo || now - this.lastBurstAt >= BURST_FLARE_COOLDOWN_MS)) {
      if (!isDemo) this.lastBurstAt = now;
      const pan = typeof cue.pan === 'number' ? clamp(cue.pan, -0.85, 0.85) : rand(-0.68, 0.68);
      const x = clamp(0.5 + pan * 0.35 + rand(-0.07, 0.07), 0.14, 0.86);
      const y = type === 'lightning' ? rand(0.15, 0.36) : rand(0.24, 0.62);
      const [fr, fg, fb] = type === 'lightning'
        ? [155, 222, 255]
        : this.tintAnamorphicColor(rgb[0], rgb[1], rgb[2]);

      const pool = type === 'explosion'
        ? ['promist', 'starburst', 'halo_ring', 'anamorphic']
        : type === 'lightning'
          ? ['diagonal', 'starburst', 'anamorphic']
          : FLARE_STYLES;

      const lifeMs = Math.round(rand(680, 1120) * (type === 'explosion' ? 1.15 : 1.0));
      this.burstFlares.push({
        x,
        y,
        r: fr,
        g: fg,
        b: fb,
        intensity: clamp(intensity * rand(0.54, 0.74), 0.36, 0.68),
        width: rand(0.60, 0.88),
        age: 0,
        lifeMs,
        dna: this.createFlareDna(this.pickNextStyle(pool))
      });
      if (this.burstFlares.length > 2) this.burstFlares.shift();

      // Wake loop immediately if paused/idle (e.g. demo mode!)
      if (this.idleTimer) {
        clearTimeout(this.idleTimer);
        this.idleTimer = 0;
        if (this.enabled && !this.rafId) this.rafId = requestAnimationFrame(this.tickBound);
      }
    }
  }

  runDemo() {
    if (!this.opticsEnabled) return;
    this.onCue({ type: 'explosion', intensity: 0.92, pan: rand(-0.55, 0.1), rgb: [255, 168, 72] }, true);
    setTimeout(() => {
      if (this.opticsEnabled) {
        this.onCue({ type: 'lightning', intensity: 0.88, pan: rand(0.1, 0.55), rgb: [130, 215, 255] }, true);
      }
    }, 360);
  }

  estimateOpticalWind(lumaGrid, data) {
    if (!this.windEnabled || !this.windActiveCallback) {
      this.hasPrevLuma = false;
      return;
    }
    const prev = this.prevLumaGrid;
    if (!this.hasPrevLuma) {
      prev.set(lumaGrid);
      this.hasPrevLuma = true;
      return;
    }

    // 1) Measure frame-to-frame motion (reject static shots & hard montage cuts)
    const minY = 3;
    const maxY = PROBE_H - 4;
    const minX = 4;
    const maxX = PROBE_W - 4;
    let diffSum = 0;
    let samples = 0;
    let activeCells = 0;

    for (let y = minY; y < maxY; y += 2) {
      const ro = y * PROBE_W;
      for (let x = minX; x < maxX; x += 2) {
        const d = Math.abs(lumaGrid[ro + x] - prev[ro + x]);
        diffSum += d;
        if (d > 6.5) activeCells++;
        samples++;
      }
    }
    const mad = samples > 0 ? diffSum / samples : 0;
    const activeRatio = samples > 0 ? activeCells / samples : 0;

    // Scene cut (sudden global jump) or still frame -> decay wind smoothly without false gust
    if (mad > 32 || mad < 2.1) {
      prev.set(lumaGrid);
      this.windHoldCount = 0;
      this.windSmoothStrength *= 0.84;
      if (this.windSmoothStrength < 0.03) this.windSmoothStrength = 0;
      this.emitWind(this.windSmoothVx, this.windSmoothVy, this.windSmoothStrength, 204, 224, 245);
      return;
    }

    // 2) Fast 2D shift-correlation optical flow across dx in [-3..+3], dy in [-1..+1]
    //    Reuses diffSum as sad0 directly (eliminates a redundant full grid pass!)
    const sad0 = diffSum;
    let bestDx = 0;
    let bestDy = 0;
    let bestSad = sad0;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -3; dx <= 3; dx++) {
        if (dx === 0 && dy === 0) continue;
        let sad = 0;
        for (let y = minY; y < maxY; y += 2) {
          const roCur = y * PROBE_W;
          const roPrev = (y - dy) * PROBE_W;
          for (let x = minX; x < maxX; x += 2) {
            sad += Math.abs(lumaGrid[roCur + x] - prev[roPrev + (x - dx)]);
          }
          if (sad >= bestSad) break; // Early exit branch pruning!
        }
        if (sad < bestSad) {
          bestSad = sad;
          bestDx = dx;
          bestDy = dy;
        }
      }
    }

    prev.set(lumaGrid);

    const coherence = sad0 > 1 ? (sad0 - bestSad) / sad0 : 0;
    const hasDirectionalFlow = bestDx !== 0 && coherence >= 0.11 && mad >= 2.5;
    const hasTurbulentGust = !hasDirectionalFlow && activeRatio >= 0.48 && mad >= 6.0 && mad <= 26;

    let targetStrength = 0;
    let targetVx = this.windSmoothVx || 1;
    let targetVy = 0;

    if (hasDirectionalFlow) {
      this.windHoldCount = Math.min(8, this.windHoldCount + 1);
      if (this.windHoldCount >= 1) {
        targetVx = clamp(bestDx / 2.0, -1.45, 1.45);
        targetVy = clamp(bestDy * 0.35, -0.45, 0.45);
        const speedNorm = clamp((Math.abs(bestDx) / 2.6) * 0.68 + coherence * 0.85 + (mad / 18) * 0.38, 0, 1);
        targetStrength = clamp(speedNorm, 0.32, 1.0);
      }
    } else if (hasTurbulentGust) {
      this.windHoldCount = Math.min(6, this.windHoldCount + 1);
      if (this.windHoldCount >= 2) {
        targetVx = this.windSmoothVx >= 0 ? 0.92 : -0.92;
        targetVy = 0.08;
        targetStrength = clamp((mad - 5.2) / 14, 0.28, 0.78);
      }
    } else {
      this.windHoldCount = Math.max(0, this.windHoldCount - 1);
    }

    // 3) Sample soft airy scene color from frame perimeter
    let rSum = 0;
    let gSum = 0;
    let bSum = 0;
    let cCount = 0;
    for (let y = 2; y < PROBE_H - 2; y += 3) {
      for (let x = 2; x < PROBE_W - 2; x += 6) {
        const o = (y * PROBE_W + x) * 4;
        rSum += data[o];
        gSum += data[o + 1];
        bSum += data[o + 2];
        cCount++;
      }
    }
    const avgR = cCount ? rSum / cCount : 170;
    const avgG = cCount ? gSum / cCount : 195;
    const avgB = cCount ? bSum / cCount : 220;

    const easeUp = targetStrength > this.windSmoothStrength ? 0.34 : 0.14;
    this.windSmoothStrength = lerp(this.windSmoothStrength, targetStrength, easeUp);
    if (targetStrength > 0.05) {
      this.windSmoothVx = lerp(this.windSmoothVx, targetVx, 0.28);
      this.windSmoothVy = lerp(this.windSmoothVy, targetVy, 0.25);
    }
    if (this.windSmoothStrength < 0.025) this.windSmoothStrength = 0;

    this.emitWind(
      this.windSmoothVx,
      this.windSmoothVy,
      this.windSmoothStrength,
      Math.round(lerp(avgR, 224, 0.58)),
      Math.round(lerp(avgG, 234, 0.58)),
      Math.round(lerp(avgB, 248, 0.58))
    );
  }

  scanVideoHighlights(now) {
    if (!this.video || this.video.readyState < 2 || this.video.videoWidth < 16) return;
    const curSrc = this.video.currentSrc || this.video.src || '';
    if (this.corsCheckedSrc !== curSrc) {
      this.corsCheckedSrc = curSrc;
      this.corsBlocked = false;
    }
    if (this.corsBlocked) return;
    const probeMs = (typeof window !== 'undefined' && window.__ouloQualityProfile && window.__ouloQualityProfile.imaxProbeMs) || PROBE_INTERVAL_MS;
    if (now - this.lastProbeTs < probeMs) return;
    const curVidTime = this.video.currentTime || 0;
    if (Math.abs(curVidTime - this.lastProbedVideoTime) < 0.002) return;
    this.lastProbeTs = now;
    this.lastProbedVideoTime = curVidTime;

    try {
      this.probeCtx.drawImage(this.video, 0, 0, PROBE_W, PROBE_H);
      const data = this.probeCtx.getImageData(0, 0, PROBE_W, PROBE_H).data;

      const fl = this.liveFlares[0];
      const clearLive = () => {
        this.liveHoldCount = 0;
        if (this.liveFlareActive) {
          this.liveFlareActive = false;
          this.liveCooldownUntil = now + LIVE_FLARE_COOLDOWN_MS;
        }
        fl.targetAlpha = 0;
      };

      // 1) Reuse pre-allocated lumaGrid (zero per-tick GC allocations!)
      let lumaSum = 0;
      let hotCount = 0;
      const lumaGrid = this.lumaGrid;
      for (let i = 0; i < PROBE_TOTAL; i++) {
        const o = i * 4;
        const lum = data[o] * 0.299 + data[o + 1] * 0.587 + data[o + 2] * 0.114;
        lumaGrid[i] = lum;
        lumaSum += lum;
        if (lum >= 228) hotCount++;
      }

      // Feed real-time optical flow wind detector from the exact same frame buffer
      this.estimateOpticalWind(lumaGrid, data);

      if (!this.opticsEnabled) {
        clearLive();
        return;
      }
      const meanLuma = lumaSum / PROBE_TOTAL;
      const hotRatio = hotCount / PROBE_TOTAL;

      if (meanLuma > 148 || hotRatio > 0.11 || hotCount === 0) {
        clearLive();
        return;
      }

      if (!this.liveFlareActive && now < this.liveCooldownUntil) {
        fl.targetAlpha = 0;
        return;
      }

      // 2) Find the single strongest specular peak (ignore borders & bottom 20% subtitles)
      const minRow = Math.floor(PROBE_H * 0.08);
      const maxRow = Math.floor(PROBE_H * 0.80);
      const minCol = 3;
      const maxCol = PROBE_W - 3;
      const thresh = Math.max(228, meanLuma + 96);

      let bestScore = -1;
      let bestX = 0;
      let bestY = 0;
      let bestLum = 0;
      let bestIdx = 0;

      for (let y = minRow; y < maxRow; y++) {
        const rowOff = y * PROBE_W;
        for (let x = minCol; x < maxCol; x++) {
          const idx = rowOff + x;
          const lum = lumaGrid[idx];
          if (lum < thresh) continue;

          const nb = (lumaGrid[idx - 1] + lumaGrid[idx + 1] + lumaGrid[idx - PROBE_W] + lumaGrid[idx + PROBE_W]) * 0.25;
          if (nb < 204) continue;
          const score = (lum - thresh) * 2 + (nb - 200);

          if (score > bestScore) {
            bestScore = score;
            bestX = x;
            bestY = y;
            bestLum = lum;
            bestIdx = idx;
          }
        }
      }

      if (bestScore < 0) {
        clearLive();
        return;
      }

      this.liveHoldCount++;
      if (!this.liveFlareActive && this.liveHoldCount < 1) {
        return;
      }

      if (!this.liveFlareActive) {
        fl.dna = this.createFlareDna(this.pickNextStyle());
        this.liveFlareActive = true;
      }

      const o = bestIdx * 4;
      const contrastBoost = clamp((bestLum - meanLuma - 92) / 95, 0, 1);
      const [tr, tg, tb] = this.tintAnamorphicColor(data[o], data[o + 1], data[o + 2]);
      fl.tx = (bestX + 0.5) / PROBE_W;
      fl.ty = (bestY + 0.5) / PROBE_H;
      fl.tr = tr;
      fl.tg = tg;
      fl.tb = tb;
      fl.targetAlpha = clamp(0.26 + contrastBoost * 0.30, 0.24, 0.58);
      fl.width = (0.58 + contrastBoost * 0.30) * fl.dna.scale;
    } catch {
      this.corsBlocked = true;
      this.liveFlares[0].targetAlpha = 0;
    }
  }

  applyVideoZoom(scale, force = false) {
    if (!this.video) return;
    if (!force && Math.abs(scale - this.lastAppliedZoom) < 0.00025) return;
    this.lastAppliedZoom = scale;
    const isZooming = Math.abs(scale - 1.0) >= 0.0006;
    if (!isZooming) {
      if (this.zoomingActive || force) {
        this.video.style.removeProperty('--imax-zoom');
        this.video.classList.remove('fx-imax-zooming');
        this.zoomingActive = false;
      }
    } else {
      if (!this.zoomingActive) {
        this.video.classList.add('fx-imax-zooming');
        this.zoomingActive = true;
      }
      this.video.style.setProperty('--imax-zoom', scale.toFixed(4));
    }
  }

  // ================= HARDWARE WEBGL PROCEDURAL FLARE PASS =================
  drawOpticalFlareWebGL(cw, ch, nx, ny, r, g, b, baseAlpha, widthRatio, dna, nowSec) {
    const gl = this.gl;
    const loc = this.glLoc;
    if (!gl || !loc || this.glContextLost) return;

    const shimmer = 1 + Math.sin(nowSec * dna.shimmerFreq + dna.shimmerPhase) * 0.07;
    const alpha = clamp(baseAlpha * shimmer, 0, 0.72);
    if (alpha < 0.012) return;

    const styleIdx = STYLE_INDEX[dna.style] ?? 0;
    const dx = nx - 0.5;
    const dy = ny - 0.5;
    const axisAng = Math.atan2(dy, dx);

    const gPos = this.ghostPosArr;
    const gMeta = this.ghostMetaArr;
    const ghosts = dna.ghosts || [];
    for (let i = 0; i < MAX_GHOSTS; i++) {
      const o = i * 4;
      if (i < ghosts.length) {
        const gh = ghosts[i];
        const ga = alpha * gh.alpha;
        gPos[o] = 0.5 + dx * gh.t;
        gPos[o + 1] = 0.5 + dy * gh.t;
        gPos[o + 2] = gh.radius;
        gPos[o + 3] = ga >= 0.006 ? ga : 0;

        gMeta[o] = SHAPE_INDEX[gh.shape] ?? 2;
        gMeta[o + 1] = gh.hueShift;
        gMeta[o + 2] = gh.aspect;
        gMeta[o + 3] = ga >= 0.006 ? 1 : 0;
      } else {
        gPos[o + 3] = 0;
        gMeta[o + 3] = 0;
      }
    }

    gl.uniform2f(loc.uRes, cw, ch);
    gl.uniform2f(loc.uCenter, nx, ny);
    gl.uniform3f(loc.uColor, r / 255, g / 255, b / 255);
    gl.uniform4f(loc.uParams0, alpha, widthRatio, dna.scale, styleIdx);
    gl.uniform4f(loc.uParams1, dna.tilt, dna.rayCount, dna.rayRot, dna.rayAsym);
    gl.uniform4f(loc.uParams2, dna.chromaSplit, dna.aspect, dna.ringRadius, dna.ringSpan);
    gl.uniform1f(loc.uAxisAng, axisAng);
    gl.uniform4fv(loc.uGhostPos, gPos);
    gl.uniform4fv(loc.uGhostMeta, gMeta);

    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  // ================= 2D FALLBACK (ONLY IF WEBGL UNAVAILABLE) =================
  drawHexPath(ctx, cx, cy, r, rot) {
    ctx.beginPath();
    for (let i = 0; i < 6; i++) {
      const a = rot + (i * Math.PI) / 3;
      const px = cx + Math.cos(a) * r;
      const py = cy + Math.sin(a) * r;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.closePath();
  }

  drawAxisGhosts2D(ctx, cw, ch, nx, ny, r, g, b, alpha, dna) {
    if (!dna.ghosts || !dna.ghosts.length) return;
    const dx = nx - 0.5;
    const dy = ny - 0.5;
    const axisAng = Math.atan2(dy, dx);

    for (const gh of dna.ghosts) {
      const gx = (0.5 + dx * gh.t) * cw;
      const gy = (0.5 + dy * gh.t) * ch;
      if (gx < -80 || gx > cw + 80 || gy < -80 || gy > ch + 80) continue;

      const rad = Math.max(10, cw * gh.radius * dna.scale);
      const ga = alpha * gh.alpha;
      if (ga < 0.01) continue;
      const [gr, gg, gb] = this.shiftRgb(r, g, b, gh.hueShift);

      ctx.save();
      ctx.translate(gx, gy);
      ctx.rotate(axisAng);
      ctx.scale(gh.aspect, 1);

      if (gh.shape === 'hex') {
        const grad = ctx.createRadialGradient(0, 0, rad * 0.1, 0, 0, rad);
        grad.addColorStop(0, `rgba(${gr},${gg},${gb},${(ga * 0.55).toFixed(3)})`);
        grad.addColorStop(0.75, `rgba(${gr},${gg},${gb},${(ga * 0.85).toFixed(3)})`);
        grad.addColorStop(1, `rgba(${gr},${gg},${gb},0)`);
        ctx.fillStyle = grad;
        this.drawHexPath(ctx, 0, 0, rad, dna.rayRot);
        ctx.fill();
      } else if (gh.shape === 'ring') {
        const grad = ctx.createRadialGradient(0, 0, rad * 0.35, 0, 0, rad);
        grad.addColorStop(0, `rgba(${gr},${gg},${gb},0)`);
        grad.addColorStop(0.72, `rgba(${gr},${gg},${gb},${(ga * 0.9).toFixed(3)})`);
        grad.addColorStop(1, `rgba(${gr},${gg},${gb},0)`);
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(0, 0, rad, 0, Math.PI * 2);
        ctx.fill();
      } else {
        const grad = ctx.createRadialGradient(0, 0, 0, 0, 0, rad);
        grad.addColorStop(0, `rgba(${gr},${gg},${gb},${(ga * 0.9).toFixed(3)})`);
        grad.addColorStop(0.55, `rgba(${gr},${gg},${gb},${(ga * 0.35).toFixed(3)})`);
        grad.addColorStop(1, `rgba(${gr},${gg},${gb},0)`);
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(0, 0, rad, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }
  }

  drawOpticalFlare2D(ctx, cw, ch, nx, ny, r, g, b, baseAlpha, widthRatio, dna, nowSec) {
    const shimmer = 1 + Math.sin(nowSec * dna.shimmerFreq + dna.shimmerPhase) * 0.07;
    const alpha = clamp(baseAlpha * shimmer, 0, 0.72);
    if (alpha < 0.012) return;

    const cx = nx * cw;
    const cy = ny * ch;
    const scale = dna.scale;
    const style = dna.style;

    ctx.save();

    if (style === 'anamorphic' || style === 'diagonal') {
      const halfW = cw * clamp(widthRatio, 0.32, 0.96) * 0.52;
      const softHalfW = halfW * 1.18;
      const tilt = style === 'diagonal'
        ? Math.atan2(0.5 - ny, 0.5 - nx) * 0.35 + dna.tilt
        : dna.tilt;

      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(tilt);

      const splitPx = cw * dna.chromaSplit * scale;
      const [cr, cg, cb] = this.shiftRgb(r, g, b, -26);
      const softH = Math.max(12, ch * 0.032 * scale);

      const softGrad = ctx.createLinearGradient(-softHalfW, 0, softHalfW, 0);
      softGrad.addColorStop(0, `rgba(${cr},${cg},${cb},0)`);
      softGrad.addColorStop(0.28, `rgba(${cr},${cg},${cb},${(alpha * 0.16).toFixed(3)})`);
      softGrad.addColorStop(0.5, `rgba(${r},${g},${b},${(alpha * 0.34).toFixed(3)})`);
      softGrad.addColorStop(0.72, `rgba(${r},${g},${b},${(alpha * 0.16).toFixed(3)})`);
      softGrad.addColorStop(1, `rgba(${r},${g},${b},0)`);
      ctx.fillStyle = softGrad;
      ctx.beginPath();
      ctx.ellipse(splitPx * 0.4, 0, softHalfW, softH, 0, 0, Math.PI * 2);
      ctx.fill();

      const coreH = Math.max(2.6, ch * 0.0078 * scale);
      const coreGrad = ctx.createLinearGradient(-halfW, 0, halfW, 0);
      coreGrad.addColorStop(0, `rgba(${r},${g},${b},0)`);
      coreGrad.addColorStop(0.24, `rgba(${r},${g},${b},${(alpha * 0.42).toFixed(3)})`);
      coreGrad.addColorStop(0.47, `rgba(255,255,255,${(alpha * 0.78).toFixed(3)})`);
      coreGrad.addColorStop(0.5, `rgba(255,255,255,${(alpha * 0.90).toFixed(3)})`);
      coreGrad.addColorStop(0.53, `rgba(255,255,255,${(alpha * 0.78).toFixed(3)})`);
      coreGrad.addColorStop(0.76, `rgba(${r},${g},${b},${(alpha * 0.42).toFixed(3)})`);
      coreGrad.addColorStop(1, `rgba(${r},${g},${b},0)`);
      ctx.fillStyle = coreGrad;
      ctx.beginPath();
      ctx.ellipse(0, 0, halfW, coreH, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    } else if (style === 'starburst') {
      const maxRay = Math.max(46, cw * 0.22 * scale * clamp(widthRatio, 0.55, 1.1));
      ctx.save();
      ctx.translate(cx, cy);
      for (let i = 0; i < dna.rayCount; i++) {
        const ang = dna.rayRot + (i * Math.PI) / (dna.rayCount / 2);
        const len = i % 2 === 0 ? maxRay : maxRay * dna.rayAsym;
        const thick = Math.max(2.2, ch * (i % 2 === 0 ? 0.0095 : 0.0065) * scale);

        ctx.save();
        ctx.rotate(ang);
        const rg = ctx.createLinearGradient(-len, 0, len, 0);
        rg.addColorStop(0, `rgba(${r},${g},${b},0)`);
        rg.addColorStop(0.32, `rgba(${r},${g},${b},${(alpha * 0.34).toFixed(3)})`);
        rg.addColorStop(0.5, `rgba(255,255,255,${(alpha * 0.85).toFixed(3)})`);
        rg.addColorStop(0.68, `rgba(${r},${g},${b},${(alpha * 0.34).toFixed(3)})`);
        rg.addColorStop(1, `rgba(${r},${g},${b},0)`);
        ctx.fillStyle = rg;
        ctx.beginPath();
        ctx.ellipse(0, 0, len, thick, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }
      ctx.restore();
    } else if (style === 'halo_ring') {
      const ringR = Math.max(60, cw * dna.ringRadius * scale);
      const angToCenter = Math.atan2(ch * 0.5 - cy, cw * 0.5 - cx);
      const [rr, rg, rb] = this.shiftRgb(r, g, b, 24);

      ctx.save();
      ctx.strokeStyle = `rgba(${rr},${rg},${rb},${(alpha * 0.36).toFixed(3)})`;
      ctx.lineWidth = Math.max(4, ch * 0.014 * scale);
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.arc(cx, cy, ringR, angToCenter - dna.ringSpan * 0.5, angToCenter + dna.ringSpan * 0.5);
      ctx.stroke();

      const [ir, ig, ib] = this.shiftRgb(r, g, b, -30);
      ctx.strokeStyle = `rgba(${ir},${ig},${ib},${(alpha * 0.24).toFixed(3)})`;
      ctx.lineWidth = Math.max(2.5, ch * 0.008 * scale);
      ctx.beginPath();
      ctx.arc(cx, cy, ringR * 0.84, angToCenter - dna.ringSpan * 0.38, angToCenter + dna.ringSpan * 0.38);
      ctx.stroke();
      ctx.restore();
    } else if (style === 'promist') {
      const rx = Math.max(55, cw * 0.14 * scale * dna.aspect);
      const ry = Math.max(40, ch * 0.15 * scale / dna.aspect);
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(dna.tilt * 2.5);
      ctx.scale(1, ry / rx);
      const pg = ctx.createRadialGradient(0, 0, 0, 0, 0, rx);
      pg.addColorStop(0, `rgba(255,255,255,${(alpha * 0.42).toFixed(3)})`);
      pg.addColorStop(0.28, `rgba(${r},${g},${b},${(alpha * 0.34).toFixed(3)})`);
      pg.addColorStop(0.65, `rgba(${r},${g},${b},${(alpha * 0.12).toFixed(3)})`);
      pg.addColorStop(1, `rgba(${r},${g},${b},0)`);
      ctx.fillStyle = pg;
      ctx.beginPath();
      ctx.arc(0, 0, rx, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    const haloR = Math.max(18, cw * 0.052 * scale);
    const haloGrad = ctx.createRadialGradient(cx, cy, 0, cx, cy, haloR);
    haloGrad.addColorStop(0, `rgba(255,255,255,${(alpha * 0.34).toFixed(3)})`);
    haloGrad.addColorStop(0.34, `rgba(${r},${g},${b},${(alpha * 0.22).toFixed(3)})`);
    haloGrad.addColorStop(1, `rgba(${r},${g},${b},0)`);
    ctx.fillStyle = haloGrad;
    ctx.beginPath();
    ctx.arc(cx, cy, haloR, 0, Math.PI * 2);
    ctx.fill();

    this.drawAxisGhosts2D(ctx, cw, ch, nx, ny, r, g, b, alpha, dna);
    ctx.restore();
  }

  renderFrame(cw, ch, nowSec) {
    if (this.gl && !this.glContextLost) {
      const gl = this.gl;
      gl.viewport(0, 0, cw, ch);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.useProgram(this.glProgram);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.glBuf);
      gl.vertexAttribPointer(this.glLoc.aPos, 2, gl.FLOAT, false, 0, 0);

      for (const fl of this.liveFlares) {
        if (fl.alpha > 0.012) {
          this.drawOpticalFlareWebGL(
            cw, ch, fl.x, fl.y,
            fl.r, fl.g, fl.b,
            fl.alpha, fl.width, fl.dna, nowSec
          );
        }
      }
      for (const bf of this.burstFlares) {
        const p = bf.age / bf.lifeMs;
        const env = p < 0.12 ? (p / 0.12) : Math.pow(1 - (p - 0.12) / 0.88, 1.85);
        this.drawOpticalFlareWebGL(
          cw, ch, bf.x, bf.y,
          bf.r, bf.g, bf.b,
          bf.intensity * env, bf.width, bf.dna, nowSec
        );
      }
      return;
    }

    if (this.ctx) {
      this.ctx.clearRect(0, 0, cw, ch);
      for (const fl of this.liveFlares) {
        if (fl.alpha > 0.012) {
          this.drawOpticalFlare2D(
            this.ctx, cw, ch, fl.x, fl.y,
            Math.round(fl.r), Math.round(fl.g), Math.round(fl.b),
            fl.alpha, fl.width, fl.dna, nowSec
          );
        }
      }
      for (const bf of this.burstFlares) {
        const p = bf.age / bf.lifeMs;
        const env = p < 0.12 ? (p / 0.12) : Math.pow(1 - (p - 0.12) / 0.88, 1.85);
        this.drawOpticalFlare2D(
          this.ctx, cw, ch, bf.x, bf.y,
          bf.r, bf.g, bf.b,
          bf.intensity * env, bf.width, bf.dna, nowSec
        );
      }
    }
  }

  tick(now) {
    this.rafId = 0;
    if (!this.enabled) return;

    const inRoom = !document.hidden && document.body.classList.contains('in-room-view');
    const playing = !!(this.video && !this.video.paused && !this.video.ended && this.video.readyState >= 2);

    if (!inRoom) {
      this.applyVideoZoom(1.0);
      if (this.canvasDirty) {
        this.clearCanvasSurface();
      }
      this.idleTimer = setTimeout(() => {
        this.idleTimer = 0;
        if (this.enabled && !this.rafId) this.rafId = requestAnimationFrame(this.tickBound);
      }, 450);
      return;
    }

    const qp = typeof window !== 'undefined' ? window.__ouloQualityProfile : null;
    const frameInterval = (qp && qp.imaxFrameMs) || 28;
    if (this.lastFrameTs && (now - this.lastFrameTs) < frameInterval) {
      this.rafId = requestAnimationFrame(this.tickBound);
      return;
    }

    const dtMs = this.lastFrameTs ? clamp(now - this.lastFrameTs, 8, 50) : 16.6;
    const dt = dtMs / 1000;
    const nowSec = now * 0.001;
    this.lastFrameTs = now;

    if (playing) {
      this.scanVideoHighlights(now);
    } else {
      this.liveFlares[0].targetAlpha = 0;
      if (this.windSmoothStrength > 0) {
        this.windSmoothStrength = 0;
        this.emitWind(0, 0, 0, 196, 224, 248);
      }
    }

    if (!this.opticsEnabled) {
      this.idleTimer = setTimeout(() => {
        this.idleTimer = 0;
        if (this.enabled && !this.rafId) this.rafId = requestAnimationFrame(this.tickBound);
      }, playing ? PROBE_INTERVAL_MS : 400);
      return;
    }

    // Spring-damped IMAX Action Zoom (tangible cinema push-in on impacts & high tension)
    this.zoomPunch *= Math.exp(-3.4 * dt);
    this.actionTension *= Math.exp(-0.24 * dt);
    const targetScale = 1.0 + (playing ? (this.actionTension * 0.026 + this.zoomPunch) : 0);
    const springK = 36;
    const damping = 9.2;
    const accel = (targetScale - this.zoomScale) * springK - this.zoomVel * damping;
    this.zoomVel += accel * dt;
    this.zoomScale = clamp(this.zoomScale + this.zoomVel * dt, 1.0, 1.072);
    this.applyVideoZoom(this.zoomScale);

    // Smoothly update live & burst optical flares and render ONLY when visible!
    let anyVisible = false;
    const hasSurface = !!(this.canvas && ((this.gl && !this.glContextLost) || this.ctx));
    if (hasSurface) {
      const cw = this.canvas.width;
      const ch = this.canvas.height;

      const posEase = 1 - Math.exp(-9.5 * dt);
      const alphaUp = 1 - Math.exp(-7.5 * dt);
      const alphaDn = 1 - Math.exp(-5.0 * dt);

      for (const fl of this.liveFlares) {
        if (fl.alpha < 0.01 && fl.targetAlpha > 0) {
          fl.x = fl.tx;
          fl.y = fl.ty;
          fl.r = fl.tr;
          fl.g = fl.tg;
          fl.b = fl.tb;
        } else {
          fl.x = lerp(fl.x, fl.tx, posEase);
          fl.y = lerp(fl.y, fl.ty, posEase);
          fl.r = lerp(fl.r, fl.tr, posEase);
          fl.g = lerp(fl.g, fl.tg, posEase);
          fl.b = lerp(fl.b, fl.tb, posEase);
        }
        const k = fl.targetAlpha > fl.alpha ? alphaUp : alphaDn;
        fl.alpha = lerp(fl.alpha, fl.targetAlpha, k);
        if (fl.alpha > 0.012) anyVisible = true;
      }

      for (let i = this.burstFlares.length - 1; i >= 0; i--) {
        const bf = this.burstFlares[i];
        bf.age += dtMs;
        if (bf.age >= bf.lifeMs) {
          this.burstFlares.splice(i, 1);
        } else {
          anyVisible = true;
        }
      }

      if (anyVisible) {
        if (!this.canvasDirty) {
          this.canvas.style.visibility = 'visible';
          this.canvasDirty = true;
        }
        this.renderFrame(cw, ch, nowSec);
      } else if (this.canvasDirty) {
        this.clearCanvasSurface();
      }
    }

    const zoomSettled = Math.abs(this.zoomScale - 1.0) < 0.0005 && Math.abs(this.zoomVel) < 0.0005;
    if (!playing && !anyVisible && zoomSettled) {
      this.idleTimer = setTimeout(() => {
        this.idleTimer = 0;
        if (this.enabled && !this.rafId) this.rafId = requestAnimationFrame(this.tickBound);
      }, 350);
      return;
    }

    this.rafId = requestAnimationFrame(this.tickBound);
  }
}

const singleton = new OuloImaxOpticsEngine();
export default singleton;
window.__ouloImaxEngine = singleton;
