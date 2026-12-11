// oulo PRO — Real-Time 3D Character Pop-Out Engine (MediaPipe GPU ImageSegmenter + Split-Depth Frame Break)
// Lazy-loaded ES module: zero overhead until a PRO user enables "3D Выход из кадра".

const VISION_BUNDLE_URL = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/vision_bundle.mjs';
const VISION_WASM_DIR = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm';
const MODEL_ASSET_URL = '/ai-models/selfie_segmenter_landscape.tflite';

const TARGET_FPS = 24;
const FRAME_INTERVAL_MS = 1000 / TARGET_FPS;
const POPOUT_SCALE = 1.055; // Slight forward Z-scale so character rises cleanly above top/side edges
const ANCHOR_Y = 0.88;      // Keep lower torso anchored to video bottom while head/shoulders break top frame

function smoothstep(edge0, edge1, x) {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

class Oulo3DPopoutEngine {
  constructor() {
    this.video = null;
    this.wrapper = null;
    this.canvas = null;
    this.ctx = null;
    this.frameEl = null;

    this.enabled = false;
    this.loading = false;
    this.ready = false;
    this.corsBlocked = false;
    this.segmenter = null;
    this.rafId = 0;
    this.lastRunAt = 0;
    this.lastSegTs = 0;
    this.lastVideoTime = -1;
    this.lastToast = null;

    // Scratch buffers
    this.maskCanvas = document.createElement('canvas');
    this.maskCtx = this.maskCanvas.getContext('2d', { willReadFrequently: false });
    this.maskImgData = null;
    this.emaMask = null;
    this.maskW = 0;
    this.maskH = 0;

    this.cutCanvas = document.createElement('canvas');
    this.cutCtx = this.cutCanvas.getContext('2d', { alpha: true });

    this.corsProbeCanvas = document.createElement('canvas');
    this.corsProbeCanvas.width = 4;
    this.corsProbeCanvas.height = 4;
    this.corsProbeCtx = this.corsProbeCanvas.getContext('2d', { willReadFrequently: true });
    this.corsCheckedSrc = '';

    // Smooth presence & subtle parallax state
    this.subjectOpacity = 0;
    this.hasSubject = false;
    this.parallaxX = 0;
    this.parallaxY = 0;
    this.targetParallaxX = 0;
    this.targetParallaxY = 0;
    this.onPointerMoveBound = this.onPointerMove.bind(this);
    this.onResizeBound = this.syncCanvasSize.bind(this);
    this.tickBound = this.tick.bind(this);
  }

  attach({ video, wrapper, canvas, frameEl, showToast }) {
    this.video = video;
    this.wrapper = wrapper;
    this.canvas = canvas;
    this.frameEl = frameEl;
    this.ctx = canvas ? canvas.getContext('2d', { alpha: true }) : null;
    this.lastToast = typeof showToast === 'function' ? showToast : null;
  }

  onPointerMove(e) {
    if (!this.enabled || !this.wrapper) return;
    const r = this.wrapper.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return;
    const nx = ((e.clientX - r.left) / r.width) * 2 - 1;
    const ny = ((e.clientY - r.top) / r.height) * 2 - 1;
    this.targetParallaxX = Math.max(-1, Math.min(1, nx)) * -5;
    this.targetParallaxY = Math.max(-1, Math.min(1, ny)) * -3;
  }

  async ensureModelLoaded() {
    if (this.ready && this.segmenter) return true;
    if (this.loading) return false;
    this.loading = true;
    try {
      const mod = await import(VISION_BUNDLE_URL);
      const FilesetResolver = mod.FilesetResolver || mod.default?.FilesetResolver;
      const ImageSegmenter = mod.ImageSegmenter || mod.default?.ImageSegmenter;
      if (!FilesetResolver || !ImageSegmenter) {
        throw new Error('MediaPipe ImageSegmenter unavailable');
      }
      const vision = await FilesetResolver.forVisionTasks(VISION_WASM_DIR);
      try {
        this.segmenter = await ImageSegmenter.createFromOptions(vision, {
          baseOptions: {
            modelAssetPath: MODEL_ASSET_URL,
            delegate: 'GPU'
          },
          runningMode: 'VIDEO',
          outputCategoryMask: false,
          outputConfidenceMasks: true
        });
      } catch {
        // Fallback cleanly to WASM CPU if WebGL delegate fails
        this.segmenter = await ImageSegmenter.createFromOptions(vision, {
          baseOptions: {
            modelAssetPath: MODEL_ASSET_URL,
            delegate: 'CPU'
          },
          runningMode: 'VIDEO',
          outputCategoryMask: false,
          outputConfidenceMasks: true
        });
      }
      this.ready = true;
      return true;
    } catch (err) {
      console.warn('[3D PopOut] Model init failed:', err);
      this.lastToast?.('Не удалось загрузить 3D AI-модель (проверьте WebGL / сеть)');
      return false;
    } finally {
      this.loading = false;
    }
  }

  syncCanvasSize() {
    if (!this.canvas || !this.wrapper) return;
    const rect = this.wrapper.getBoundingClientRect();
    if (rect.width < 40 || rect.height < 40) return;
    // Canvas extends 8% above top, 4% on left/right, 4% below so characters break cleanly into Ambilight
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    const outW = Math.min(1440, Math.round(rect.width * 1.08 * dpr));
    const outH = Math.min(900, Math.round(rect.height * 1.12 * dpr));
    if (this.canvas.width !== outW || this.canvas.height !== outH) {
      this.canvas.width = outW;
      this.canvas.height = outH;
    }
  }

  checkCorsReadable() {
    if (!this.video || this.video.readyState < 2 || this.video.videoWidth < 16) return false;
    const curSrc = this.video.currentSrc || this.video.src || '';
    if (this.corsCheckedSrc === curSrc) return !this.corsBlocked;
    this.corsCheckedSrc = curSrc;
    this.corsBlocked = false;
    try {
      this.corsProbeCtx.clearRect(0, 0, 4, 4);
      this.corsProbeCtx.drawImage(this.video, 0, 0, 4, 4);
      this.corsProbeCtx.getImageData(0, 0, 1, 1);
      return true;
    } catch {
      this.corsBlocked = true;
      this.lastToast?.('3D Выход из кадра недоступен для этого источника (CORS)');
      return false;
    }
  }

  clearVisuals() {
    if (this.ctx && this.canvas) {
      this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    }
    this.subjectOpacity = 0;
    this.hasSubject = false;
    this.emaMask = null;
    this.frameEl?.classList.remove('has-subject');
  }

  resetForNewMedia() {
    this.corsCheckedSrc = '';
    this.corsBlocked = false;
    this.lastVideoTime = -1;
    this.clearVisuals();
  }

  async setEnabled(on) {
    const next = !!on;
    this.enabled = next;
    document.body.classList.toggle('fx-popout-on', next);
    if (!next) {
      this.stopLoop();
      this.clearVisuals();
      window.removeEventListener('pointermove', this.onPointerMoveBound);
      window.removeEventListener('resize', this.onResizeBound);
      return true;
    }
    window.addEventListener('pointermove', this.onPointerMoveBound, { passive: true });
    window.addEventListener('resize', this.onResizeBound, { passive: true });
    this.syncCanvasSize();
    const ok = await this.ensureModelLoaded();
    if (!ok || !this.enabled) {
      if (!ok) {
        this.enabled = false;
        document.body.classList.remove('fx-popout-on');
      }
      return false;
    }
    this.startLoop();
    return true;
  }

  startLoop() {
    if (!this.enabled || !this.ready || this.rafId) return;
    this.syncCanvasSize();
    this.lastRunAt = 0;
    this.rafId = requestAnimationFrame(this.tickBound);
  }

  stopLoop() {
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
  }

  computeVideoBoxInWrapper() {
    if (!this.wrapper || !this.video) return null;
    const wr = this.wrapper.getBoundingClientRect();
    const vw = this.video.videoWidth || 16;
    const vh = this.video.videoHeight || 9;
    if (wr.width < 40 || wr.height < 40) return null;

    const fit = window.getComputedStyle ? window.getComputedStyle(this.video).objectFit : '';
    const isCover = fit === 'cover' || this.wrapper.classList.contains('letterbox-cropped');
    const vidAr = vw / vh;
    const boxAr = wr.width / wr.height;
    let drawW = wr.width;
    let drawH = wr.height;
    if (isCover) {
      if (vidAr > boxAr) {
        drawH = wr.height;
        drawW = drawH * vidAr;
      } else {
        drawW = wr.width;
        drawH = drawW / vidAr;
      }
    } else {
      if (vidAr > boxAr) {
        drawW = wr.width;
        drawH = drawW / vidAr;
      } else {
        drawH = wr.height;
        drawW = drawH * vidAr;
      }
    }
    return {
      wrW: wr.width,
      wrH: wr.height,
      x: (wr.width - drawW) * 0.5,
      y: (wr.height - drawH) * 0.5,
      w: drawW,
      h: drawH
    };
  }

  processSegmentationResult(result) {
    if (!result || !result.confidenceMasks || result.confidenceMasks.length === 0) return;
    // Handle both 1-channel (index 0 = person) and 2-channel (index 0 = bg, index 1 = person) models
    const mask = result.confidenceMasks.length > 1 ? result.confidenceMasks[1] : result.confidenceMasks[0];
    if (!mask) return;

    const mw = mask.width;
    const mh = mask.height;
    const raw = mask.getAsFloat32Array();
    const total = mw * mh;
    if (!raw || raw.length < total || total <= 0) return;

    if (this.maskW !== mw || this.maskH !== mh || !this.emaMask) {
      this.maskW = mw;
      this.maskH = mh;
      this.maskCanvas.width = mw;
      this.maskCanvas.height = mh;
      this.maskImgData = this.maskCtx.createImageData(mw, mh);
      this.emaMask = new Float32Array(total);
      for (let i = 0; i < total; i++) this.emaMask[i] = raw[i];
    }

    const ema = this.emaMask;
    const pixels = this.maskImgData.data;
    const alphaBlend = 0.44;
    let fgCount = 0;
    let upperFgCount = 0;
    const upperLimit = Math.floor(mh * 0.45) * mw;

    for (let i = 0; i < total; i++) {
      const v = ema[i] + (raw[i] - ema[i]) * alphaBlend;
      ema[i] = v;
      const a = smoothstep(0.38, 0.72, v);
      if (a > 0.45) {
        fgCount++;
        if (i < upperLimit) upperFgCount++;
      }
      const p4 = i * 4;
      pixels[p4] = 255;
      pixels[p4 + 1] = 255;
      pixels[p4 + 2] = 255;
      pixels[p4 + 3] = Math.round(a * 255);
    }

    const fgRatio = fgCount / total;
    const hasMeaningfulSubject = fgRatio >= 0.032 && fgRatio <= 0.70 && upperFgCount >= 24;
    const targetOp = hasMeaningfulSubject ? 1.0 : 0.0;
    this.subjectOpacity += (targetOp - this.subjectOpacity) * (hasMeaningfulSubject ? 0.22 : 0.16);

    if (this.hasSubject !== (this.subjectOpacity > 0.12)) {
      this.hasSubject = this.subjectOpacity > 0.12;
      this.frameEl?.classList.toggle('has-subject', this.hasSubject);
    }

    if (this.subjectOpacity < 0.02) {
      this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
      return;
    }

    this.maskCtx.putImageData(this.maskImgData, 0, 0);
    this.renderPopoutComposite();
  }

  renderPopoutComposite() {
    if (!this.ctx || !this.canvas || !this.video) return;
    const box = this.computeVideoBoxInWrapper();
    if (!box) return;

    this.syncCanvasSize();
    const cw = this.canvas.width;
    const ch = this.canvas.height;
    const ctx = this.ctx;

    // 1) Build crisp HD foreground cutout in cutCanvas
    const targetCutW = Math.min(960, Math.max(320, Math.round(box.w)));
    const targetCutH = Math.max(180, Math.round(targetCutW * (this.video.videoHeight / Math.max(1, this.video.videoWidth))));
    if (this.cutCanvas.width !== targetCutW || this.cutCanvas.height !== targetCutH) {
      this.cutCanvas.width = targetCutW;
      this.cutCanvas.height = targetCutH;
    }

    const cCtx = this.cutCtx;
    cCtx.save();
    cCtx.globalCompositeOperation = 'source-over';
    cCtx.clearRect(0, 0, targetCutW, targetCutH);
    cCtx.filter = 'blur(1.4px)';
    cCtx.drawImage(this.maskCanvas, 0, 0, targetCutW, targetCutH);
    cCtx.filter = 'none';

    cCtx.globalCompositeOperation = 'source-in';
    cCtx.drawImage(this.video, 0, 0, targetCutW, targetCutH);

    // Soft bottom edge fade (last 6%) so lower torso melts seamlessly into the original video
    cCtx.globalCompositeOperation = 'destination-in';
    const bGrad = cCtx.createLinearGradient(0, targetCutH * 0.91, 0, targetCutH);
    bGrad.addColorStop(0, 'rgba(0,0,0,1)');
    bGrad.addColorStop(1, 'rgba(0,0,0,0)');
    cCtx.fillStyle = bGrad;
    cCtx.fillRect(0, 0, targetCutW, targetCutH);
    cCtx.restore();

    // 2) Smooth parallax decay
    this.parallaxX += (this.targetParallaxX - this.parallaxX) * 0.1;
    this.parallaxY += (this.targetParallaxY - this.parallaxY) * 0.1;
    this.targetParallaxX *= 0.96;
    this.targetParallaxY *= 0.96;

    // 3) Map wrapper coords into extended popout canvas (css: left:-4%, top:-8%, width:108%, height:112%)
    const scaleX = cw / (box.wrW * 1.08);
    const scaleY = ch / (box.wrH * 1.12);
    const padLeft = box.wrW * 0.04 * scaleX;
    const padTop = box.wrH * 0.08 * scaleY;

    const baseX = padLeft + box.x * scaleX;
    const baseY = padTop + box.y * scaleY;
    const baseW = box.w * scaleX;
    const baseH = box.h * scaleY;

    const popW = baseW * POPOUT_SCALE;
    const popH = baseH * POPOUT_SCALE;
    const popX = baseX - (popW - baseW) * 0.5 + this.parallaxX * scaleX;
    const popY = baseY - (popH - baseH) * ANCHOR_Y + this.parallaxY * scaleY;

    ctx.clearRect(0, 0, cw, ch);
    ctx.save();
    ctx.globalAlpha = Math.min(1, Math.max(0, this.subjectOpacity));
    ctx.shadowColor = 'rgba(0, 0, 0, 0.56)';
    ctx.shadowBlur = Math.round(22 * scaleX);
    ctx.shadowOffsetX = Math.round(this.parallaxX * -0.4 * scaleX);
    ctx.shadowOffsetY = Math.round(8 * scaleY);
    ctx.drawImage(this.cutCanvas, popX, popY, popW, popH);
    ctx.restore();
  }

  tick(now) {
    this.rafId = 0;
    if (!this.enabled || !this.ready) return;

    if (document.hidden || !document.body.classList.contains('in-room-view') || !this.video || this.video.readyState < 2 || this.video.videoWidth < 16) {
      this.rafId = requestAnimationFrame(this.tickBound);
      return;
    }

    if (this.video.paused || this.video.ended) {
      // Keep current paused cutout rendered cleanly without burning GPU
      this.rafId = requestAnimationFrame(this.tickBound);
      return;
    }

    if (now - this.lastRunAt < FRAME_INTERVAL_MS) {
      this.rafId = requestAnimationFrame(this.tickBound);
      return;
    }
    this.lastRunAt = now;

    if (!this.checkCorsReadable()) {
      this.clearVisuals();
      this.rafId = requestAnimationFrame(this.tickBound);
      return;
    }

    const vt = this.video.currentTime;
    if (vt === this.lastVideoTime) {
      this.rafId = requestAnimationFrame(this.tickBound);
      return;
    }
    this.lastVideoTime = vt;

    try {
      let segTs = Math.round(now);
      if (segTs <= this.lastSegTs) segTs = this.lastSegTs + 1;
      this.lastSegTs = segTs;
      this.segmenter.segmentForVideo(this.video, segTs, (result) => {
        try {
          this.processSegmentationResult(result);
        } finally {
          try { result?.close?.(); } catch {}
        }
      });
    } catch (err) {
      console.warn('[3D PopOut] Frame segmentation error:', err);
    }

    this.rafId = requestAnimationFrame(this.tickBound);
  }
}

const singleton = new Oulo3DPopoutEngine();
export default singleton;
window.__ouloPopoutEngine = singleton;
