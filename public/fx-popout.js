// oulo PRO — Real-Time IMAX Split-Depth 3D Engine (v2)
// True 1:1 pixel-aligned character occlusion over crisp cinema matte bars:
// - ZERO double-vision / ghosting inside the movie (middle ~78% is 100% untouched native video)
// - Auto-detects baked-in 2.39:1 letterbox bars so the Split-Depth frame always sits over live content
// - Motion-adaptive EMA + instant scene-cut reset + soft sub-pixel edge erosion (no halo/flicker)
// - Frame-locked via requestVideoFrameCallback for zero drift between video and 3D breakout

const VISION_BUNDLE_URL = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/vision_bundle.mjs';
const VISION_WASM_DIR = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm';
const MODEL_ASSET_URL = '/ai-models/selfie_segmenter_landscape.tflite';

const MIN_FRAME_INTERVAL_MS = 32; // Up to ~30fps frame-locked to video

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
    this.vfcId = 0;
    this.lastRunAt = 0;
    this.lastSegTs = 0;
    this.lastVideoTime = -1;
    this.lastToast = null;

    // Mask & cutout buffers
    this.maskCanvas = document.createElement('canvas');
    this.maskCtx = this.maskCanvas.getContext('2d', { willReadFrequently: false });
    this.maskImgData = null;
    this.emaMask = null;
    this.maskW = 0;
    this.maskH = 0;

    this.cutCanvas = document.createElement('canvas');
    this.cutCtx = this.cutCanvas.getContext('2d', { alpha: true });

    // Small luma probe canvas for CORS check + baked-in letterbox auto-detection
    this.probeCanvas = document.createElement('canvas');
    this.probeCanvas.width = 32;
    this.probeCanvas.height = 36;
    this.probeCtx = this.probeCanvas.getContext('2d', { willReadFrequently: true });
    this.corsCheckedSrc = '';
    this.lastLetterboxScanAt = 0;
    this.bakedTopRatio = 0;
    this.bakedBottomRatio = 0;
    this.appliedTopBarPx = -1;
    this.appliedBotBarPx = -1;

    // Independent smooth opacities for top & bottom bar breakouts
    this.topOpacity = 0;
    this.botOpacity = 0;

    this.onResizeBound = this.onResize.bind(this);
    this.onRafTickBound = this.onRafTick.bind(this);
    this.onVideoFrameBound = this.onVideoFrame.bind(this);
  }

  attach({ video, wrapper, canvas, frameEl, showToast }) {
    this.video = video;
    this.wrapper = wrapper;
    this.canvas = canvas;
    this.frameEl = frameEl;
    this.ctx = canvas ? canvas.getContext('2d', { alpha: true }) : null;
    this.lastToast = typeof showToast === 'function' ? showToast : null;
  }

  onResize() {
    this.syncCanvasSize();
    this.updateCinemaBarsLayout(true);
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
    // Exact 1:1 overlay on playerWrapper — crisp HD resolution up to 1920x1080
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    const outW = Math.min(1920, Math.round(rect.width * dpr));
    const outH = Math.min(1080, Math.round(rect.height * dpr));
    if (this.canvas.width !== outW || this.canvas.height !== outH) {
      this.canvas.width = outW;
      this.canvas.height = outH;
    }
  }

  checkCorsAndScanLetterbox(now) {
    if (!this.video || this.video.readyState < 2 || this.video.videoWidth < 16) return false;
    const curSrc = this.video.currentSrc || this.video.src || '';
    const needCors = this.corsCheckedSrc !== curSrc;
    const needScan = needCors || (now - this.lastLetterboxScanAt > 2200);
    if (!needScan) return !this.corsBlocked;

    if (needCors) {
      this.corsCheckedSrc = curSrc;
      this.corsBlocked = false;
    }

    try {
      const pw = this.probeCanvas.width;
      const ph = this.probeCanvas.height;
      this.probeCtx.drawImage(this.video, 0, 0, pw, ph);
      const data = this.probeCtx.getImageData(0, 0, pw, ph).data;
      this.lastLetterboxScanAt = now;

      // Measure baked-in black letterbox bars (only update if frame itself isn't totally black)
      let totalLuma = 0;
      const rowLuma = new Float32Array(ph);
      for (let y = 0; y < ph; y++) {
        let sum = 0;
        const rowOff = y * pw * 4;
        for (let x = 2; x < pw - 2; x++) {
          const o = rowOff + x * 4;
          sum += data[o] * 0.299 + data[o + 1] * 0.587 + data[o + 2] * 0.114;
        }
        const avg = sum / (pw - 4);
        rowLuma[y] = avg;
        totalLuma += avg;
      }

      // Skip letterbox update during fade-to-black scenes
      if (totalLuma / ph > 18) {
        let topRows = 0;
        const maxBarRows = Math.floor(ph * 0.22);
        while (topRows < maxBarRows && rowLuma[topRows] < 14) topRows++;
        let botRows = 0;
        while (botRows < maxBarRows && rowLuma[ph - 1 - botRows] < 14) botRows++;

        const detectedTop = topRows / ph;
        const detectedBot = botRows / ph;
        // Smoothly adopt detected letterbox bars to avoid jitter
        this.bakedTopRatio = this.bakedTopRatio * 0.6 + detectedTop * 0.4;
        this.bakedBottomRatio = this.bakedBottomRatio * 0.6 + detectedBot * 0.4;
        this.updateCinemaBarsLayout(false);
      }
      return true;
    } catch {
      this.corsBlocked = true;
      if (needCors) {
        this.lastToast?.('3D Выход из кадра недоступен для этого источника (CORS)');
      }
      return false;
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

  computeCinemaBarMetrics(box) {
    if (!box) return null;
    const activeTop = Math.max(0, box.y + this.bakedTopRatio * box.h);
    const activeBot = Math.min(box.wrH, box.y + (1 - this.bakedBottomRatio) * box.h);
    const activeH = Math.max(box.wrH * 0.55, activeBot - activeTop);

    // Place crisp IMAX Split-Depth matte bars over the top ~11.5% & bottom ~10% of the active picture
    // (slightly slimmer inset if the movie already has baked-in cinemascope bars)
    const hasBaked = this.bakedTopRatio > 0.045 || this.bakedBottomRatio > 0.045;
    const topInset = hasBaked ? 0.088 : 0.115;
    const botInset = hasBaked ? 0.078 : 0.10;

    const topBarPx = Math.min(box.wrH * 0.24, activeTop + activeH * topInset);
    const botBarY = Math.max(box.wrH * 0.76, activeBot - activeH * botInset);
    const botBarPx = Math.max(0, box.wrH - botBarY);

    return {
      topBarPx,
      botBarY,
      botBarPx
    };
  }

  updateCinemaBarsLayout(force) {
    if (!this.frameEl) return;
    const box = this.computeVideoBoxInWrapper();
    if (!box) return;
    const bars = this.computeCinemaBarMetrics(box);
    if (!bars) return;
    const t = Math.round(bars.topBarPx);
    const b = Math.round(bars.botBarPx);
    if (force || Math.abs(t - this.appliedTopBarPx) >= 2 || Math.abs(b - this.appliedBotBarPx) >= 2) {
      this.appliedTopBarPx = t;
      this.appliedBotBarPx = b;
      this.frameEl.style.setProperty('--imax-top-bar', `${t}px`);
      this.frameEl.style.setProperty('--imax-bot-bar', `${b}px`);
    }
  }

  clearVisuals() {
    if (this.ctx && this.canvas) {
      this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    }
    this.topOpacity = 0;
    this.botOpacity = 0;
    this.emaMask = null;
    this.frameEl?.classList.remove('has-subject');
  }

  resetForNewMedia() {
    this.corsCheckedSrc = '';
    this.corsBlocked = false;
    this.lastVideoTime = -1;
    this.lastLetterboxScanAt = 0;
    this.bakedTopRatio = 0;
    this.bakedBottomRatio = 0;
    this.appliedTopBarPx = -1;
    this.appliedBotBarPx = -1;
    this.clearVisuals();
    this.updateCinemaBarsLayout(true);
  }

  async setEnabled(on) {
    const next = !!on;
    this.enabled = next;
    document.body.classList.toggle('fx-popout-on', next);
    if (!next) {
      this.stopLoop();
      this.clearVisuals();
      window.removeEventListener('resize', this.onResizeBound);
      return true;
    }
    window.addEventListener('resize', this.onResizeBound, { passive: true });
    this.syncCanvasSize();
    this.updateCinemaBarsLayout(true);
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

  scheduleNextFrame() {
    if (!this.enabled || !this.ready) return;
    if (this.video && typeof this.video.requestVideoFrameCallback === 'function') {
      if (!this.vfcId) {
        this.vfcId = this.video.requestVideoFrameCallback(this.onVideoFrameBound);
      }
    } else if (!this.rafId) {
      this.rafId = requestAnimationFrame(this.onRafTickBound);
    }
  }

  startLoop() {
    if (!this.enabled || !this.ready) return;
    this.syncCanvasSize();
    this.updateCinemaBarsLayout(true);
    this.lastRunAt = 0;
    this.scheduleNextFrame();
  }

  stopLoop() {
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
    if (this.vfcId && this.video && typeof this.video.cancelVideoFrameCallback === 'function') {
      try { this.video.cancelVideoFrameCallback(this.vfcId); } catch {}
      this.vfcId = 0;
    }
  }

  onVideoFrame(now) {
    this.vfcId = 0;
    this.processFrame(now);
    this.scheduleNextFrame();
  }

  onRafTick(now) {
    this.rafId = 0;
    this.processFrame(now);
    this.scheduleNextFrame();
  }

  processFrame(now) {
    if (!this.enabled || !this.ready) return;

    if (document.hidden || !document.body.classList.contains('in-room-view') || !this.video || this.video.readyState < 2 || this.video.videoWidth < 16) {
      return;
    }

    if (this.video.paused || this.video.ended) {
      return;
    }

    if (now - this.lastRunAt < MIN_FRAME_INTERVAL_MS) {
      return;
    }
    this.lastRunAt = now;

    if (!this.checkCorsAndScanLetterbox(now)) {
      this.clearVisuals();
      return;
    }

    const vt = this.video.currentTime;
    if (vt === this.lastVideoTime) {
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
  }

  processSegmentationResult(result) {
    if (!result || !result.confidenceMasks || result.confidenceMasks.length === 0) return;
    const mask = result.confidenceMasks.length > 1 ? result.confidenceMasks[1] : result.confidenceMasks[0];
    if (!mask) return;

    const mw = mask.width;
    const mh = mask.height;
    const raw = mask.getAsFloat32Array();
    const total = mw * mh;
    if (!raw || raw.length < total || total <= 0) return;

    const box = this.computeVideoBoxInWrapper();
    if (!box) return;
    const bars = this.computeCinemaBarMetrics(box);
    if (!bars) return;
    this.updateCinemaBarsLayout(false);

    let isNew = false;
    if (this.maskW !== mw || this.maskH !== mh || !this.emaMask) {
      this.maskW = mw;
      this.maskH = mh;
      this.maskCanvas.width = mw;
      this.maskCanvas.height = mh;
      this.maskImgData = this.maskCtx.createImageData(mw, mh);
      this.emaMask = new Float32Array(total);
      for (let i = 0; i < total; i++) this.emaMask[i] = raw[i];
      isNew = true;
    }

    const ema = this.emaMask;

    // 1) Scene-cut detection + motion-adaptive EMA (zero smearing on fast cuts, zero edge jitter on steady shots)
    let isSceneCut = isNew;
    if (!isNew) {
      let diffSum = 0;
      let samples = 0;
      for (let i = 0; i < total; i += 8) {
        diffSum += Math.abs(raw[i] - ema[i]);
        samples++;
      }
      const meanDiff = samples > 0 ? diffSum / samples : 0;
      if (meanDiff > 0.135) {
        isSceneCut = true;
        for (let i = 0; i < total; i++) ema[i] = raw[i];
      } else {
        for (let i = 0; i < total; i++) {
          const r = raw[i];
          const prev = ema[i];
          const d = Math.abs(r - prev);
          const blend = d > 0.24 ? 0.84 : (d > 0.09 ? 0.56 : 0.24);
          ema[i] = prev + (r - prev) * blend;
        }
      }
    }

    // 2) Map wrapper bar boundaries into video-mask rows [0..mh]
    const topBarVidY = Math.max(0, Math.min(1, (bars.topBarPx - box.y) / Math.max(1, box.h)));
    const botBarVidY = Math.max(0, Math.min(1, (bars.botBarY - box.y) / Math.max(1, box.h)));
    const bakedTopRow = Math.floor(this.bakedTopRatio * mh);
    const bakedBotRow = Math.ceil((1 - this.bakedBottomRatio) * mh);

    const topBarRowEnd = Math.max(bakedTopRow + 2, Math.min(mh - 2, Math.round(topBarVidY * mh)));
    const topSeamRowEnd = Math.min(mh - 1, topBarRowEnd + Math.max(4, Math.round(mh * 0.09)));

    const botBarRowStart = Math.min(bakedBotRow - 2, Math.max(2, Math.round(botBarVidY * mh)));
    const botSeamRowStart = Math.max(0, botBarRowStart - Math.max(4, Math.round(mh * 0.09)));

    // 3) Soft sub-pixel erosion + tight cinema sigmoid (removes bright background halo over black bars)
    const pixels = this.maskImgData.data;
    let topBarFg = 0;
    let topBarTotal = 0;
    let topSeamFg = 0;
    let topSeamTotal = 0;

    let botBarFg = 0;
    let botBarTotal = 0;
    let botSeamFg = 0;
    let botSeamTotal = 0;

    for (let y = 0; y < mh; y++) {
      const rowOff = y * mw;
      const inTopBar = y >= bakedTopRow && y < topBarRowEnd;
      const inTopSeam = y >= topBarRowEnd && y < topSeamRowEnd;
      const inBotBar = y >= botBarRowStart && y < bakedBotRow;
      const inBotSeam = y >= botSeamRowStart && y < botBarRowStart;

      for (let x = 0; x < mw; x++) {
        const i = rowOff + x;
        let v = ema[i];
        if (x > 0 && x < mw - 1 && y > 0 && y < mh - 1) {
          const l = ema[i - 1];
          const r = ema[i + 1];
          const u = ema[i - mw];
          const d = ema[i + mw];
          const avg = (v * 2 + l + r + u + d) / 6;
          const minN = Math.min(v, l, r, u, d);
          // Sub-pixel erosion shaves 1px bright fringe so character sits cleanly on black cinema bar
          v = avg * 0.62 + minN * 0.38;
        }

        const a = smoothstep(0.46, 0.78, v);
        const isFg = a > 0.55;

        if (inTopBar) {
          topBarTotal++;
          if (isFg) topBarFg++;
        } else if (inTopSeam) {
          topSeamTotal++;
          if (isFg) topSeamFg++;
        }

        if (inBotBar) {
          botBarTotal++;
          if (isFg) botBarFg++;
        } else if (inBotSeam) {
          botSeamTotal++;
          if (isFg) botSeamFg++;
        }

        const p4 = i * 4;
        pixels[p4] = 255;
        pixels[p4 + 1] = 255;
        pixels[p4 + 2] = 255;
        pixels[p4 + 3] = Math.round(a * 255);
      }
    }

    // 4) Strict breakout gating: character must cross the bar cleanly AND leave black bar visible on the sides
    const topBarRatio = topBarTotal > 0 ? topBarFg / topBarTotal : 0;
    const topSeamRatio = topSeamTotal > 0 ? topSeamFg / topSeamTotal : 0;
    const botBarRatio = botBarTotal > 0 ? botBarFg / botBarTotal : 0;
    const botSeamRatio = botSeamTotal > 0 ? botSeamFg / botSeamTotal : 0;

    const topActive = topBarRatio >= 0.012 && topBarRatio <= 0.62 && topSeamRatio >= 0.032;
    const botActive = botBarRatio >= 0.015 && botBarRatio <= 0.66 && botSeamRatio >= 0.035;

    if (isSceneCut) {
      this.topOpacity = topActive ? 0.65 : 0;
      this.botOpacity = botActive ? 0.65 : 0;
    } else {
      const topTarget = topActive ? 1.0 : 0.0;
      const botTarget = botActive ? 1.0 : 0.0;
      this.topOpacity += (topTarget - this.topOpacity) * (topActive ? 0.30 : 0.22);
      this.botOpacity += (botTarget - this.botOpacity) * (botActive ? 0.30 : 0.22);
    }

    const anyBreakout = this.topOpacity > 0.06 || this.botOpacity > 0.06;
    this.frameEl?.classList.toggle('has-subject', anyBreakout);

    if (!anyBreakout) {
      this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
      return;
    }

    this.maskCtx.putImageData(this.maskImgData, 0, 0);
    this.renderSplitDepthComposite(box, bars);
  }

  renderSplitDepthComposite(box, bars) {
    if (!this.ctx || !this.canvas || !this.video) return;

    this.syncCanvasSize();
    const cw = this.canvas.width;
    const ch = this.canvas.height;
    const ctx = this.ctx;

    // 1) Crisp HD foreground cutout (native aspect ratio, slight 1.2px edge anti-alias)
    const targetCutW = Math.min(1280, Math.max(480, Math.round(box.w)));
    const targetCutH = Math.max(240, Math.round(targetCutW * (this.video.videoHeight / Math.max(1, this.video.videoWidth))));
    if (this.cutCanvas.width !== targetCutW || this.cutCanvas.height !== targetCutH) {
      this.cutCanvas.width = targetCutW;
      this.cutCanvas.height = targetCutH;
    }

    const cCtx = this.cutCtx;
    cCtx.save();
    cCtx.globalCompositeOperation = 'source-over';
    cCtx.clearRect(0, 0, targetCutW, targetCutH);
    cCtx.filter = 'blur(1.1px)';
    cCtx.drawImage(this.maskCanvas, 0, 0, targetCutW, targetCutH);
    cCtx.filter = 'none';
    cCtx.globalCompositeOperation = 'source-in';
    cCtx.drawImage(this.video, 0, 0, targetCutW, targetCutH);
    cCtx.restore();

    // 2) Exact 1:1 mapping into playerWrapper canvas (ZERO scale offset = ZERO double-vision!)
    const scaleX = cw / box.wrW;
    const scaleY = ch / box.wrH;
    const drawX = box.x * scaleX;
    const drawY = box.y * scaleY;
    const drawW = box.w * scaleX;
    const drawH = box.h * scaleY;

    ctx.clearRect(0, 0, cw, ch);
    ctx.save();
    ctx.shadowColor = 'rgba(0, 0, 0, 0.88)';
    ctx.shadowBlur = Math.round(18 * scaleX);
    ctx.shadowOffsetX = 0;
    ctx.shadowOffsetY = Math.round(4 * scaleY);
    ctx.drawImage(this.cutCanvas, drawX, drawY, drawW, drawH);
    ctx.restore();

    // 3) Restrict composite STRICTLY to the top & bottom cinema bar zones (with 6px soft seam feather)
    //    Middle ~78% becomes alpha=0 -> 100% pure untouched native <video>, zero halo/blur inside frame!
    const topEnd = Math.max(0.01, Math.min(0.45, (bars.topBarPx + 2) / box.wrH));
    const botStart = Math.max(0.55, Math.min(0.99, (bars.botBarY - 2) / box.wrH));
    const feather = Math.max(0.006, 7 / box.wrH);

    const topFadeEnd = Math.min(0.48, topEnd + feather);
    const botFadeStart = Math.max(0.52, botStart - feather);

    const topA = Math.min(1, Math.max(0, this.topOpacity));
    const botA = Math.min(1, Math.max(0, this.botOpacity));

    ctx.save();
    ctx.globalCompositeOperation = 'destination-in';
    const g = ctx.createLinearGradient(0, 0, 0, ch);
    g.addColorStop(0, `rgba(0,0,0,${topA.toFixed(3)})`);
    g.addColorStop(topEnd, `rgba(0,0,0,${topA.toFixed(3)})`);
    g.addColorStop(topFadeEnd, 'rgba(0,0,0,0)');
    g.addColorStop(botFadeStart, 'rgba(0,0,0,0)');
    g.addColorStop(botStart, `rgba(0,0,0,${botA.toFixed(3)})`);
    g.addColorStop(1, `rgba(0,0,0,${botA.toFixed(3)})`);
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, cw, ch);
    ctx.restore();
  }
}

const singleton = new Oulo3DPopoutEngine();
export default singleton;
window.__ouloPopoutEngine = singleton;
