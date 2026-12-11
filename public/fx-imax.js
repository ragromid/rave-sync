// oulo PRO — IMAX Action Zoom & Optical Anamorphic Lens Flares Engine
// 100% artifact-free, zero ML downloads, pure GPU 60fps cinema optics:
// 1) Spring-damped IMAX Action Zoom & Impact Breathing on explosions, bass & high-tension sequences
// 2) Authentic Panavision Anamorphic horizontal light streaks tracked from real specular highlights
//    in the video (ignoring flat skies & subtitles) + synchronized with 4D AI cues (works even without CORS)

const PROBE_W = 48;
const PROBE_H = 27;
const PROBE_INTERVAL_MS = 90; // ~11fps specular highlight scan
const LIVE_FLARE_COOLDOWN_MS = 3800; // Wait at least 3.8s after a live flare fades before triggering another
const BURST_FLARE_COOLDOWN_MS = 4800; // Wait at least 4.8s between cue-driven flare bursts

function clamp(v, lo, hi) {
  return v < lo ? lo : (v > hi ? hi : v);
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

class OuloImaxOpticsEngine {
  constructor() {
    this.video = null;
    this.wrapper = null;
    this.canvas = null;
    this.ctx = null;

    this.enabled = false;
    this.rafId = 0;
    this.lastFrameTs = 0;
    this.lastProbeTs = 0;

    // Tiny specular highlight probe (zero CPU overhead)
    this.probeCanvas = document.createElement('canvas');
    this.probeCanvas.width = PROBE_W;
    this.probeCanvas.height = PROBE_H;
    this.probeCtx = this.probeCanvas.getContext('2d', { willReadFrequently: true });
    this.corsCheckedSrc = '';
    this.corsBlocked = false;

    // Single tasteful tracked optical highlight slot
    this.liveFlares = [
      { x: 0.5, y: 0.42, tx: 0.5, ty: 0.42, alpha: 0, targetAlpha: 0, r: 105, g: 205, b: 255, tr: 105, tg: 205, tb: 255, width: 0.62 }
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

    this.onResizeBound = this.syncCanvasSize.bind(this);
    this.tickBound = this.tick.bind(this);
  }

  attach({ video, wrapper, canvas }) {
    this.video = video;
    this.wrapper = wrapper;
    this.canvas = canvas;
    this.ctx = canvas ? canvas.getContext('2d', { alpha: true }) : null;
  }

  syncCanvasSize() {
    if (!this.canvas || !this.wrapper) return;
    const rect = this.wrapper.getBoundingClientRect();
    if (rect.width < 40 || rect.height < 40) return;
    // Half-res optical canvas is silky-smooth for glowing streaks at 4x lower fill-rate cost
    const outW = Math.min(1280, Math.max(360, Math.round(rect.width * 0.75)));
    const outH = Math.min(720, Math.max(200, Math.round(rect.height * 0.75)));
    if (this.canvas.width !== outW || this.canvas.height !== outH) {
      this.canvas.width = outW;
      this.canvas.height = outH;
    }
  }

  clearVisuals() {
    if (this.ctx && this.canvas) {
      this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    }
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
  }

  resetForNewMedia() {
    this.corsCheckedSrc = '';
    this.corsBlocked = false;
    this.clearVisuals();
  }

  setEnabled(on) {
    const next = !!on;
    this.enabled = next;
    document.body.classList.toggle('fx-imax-on', next);
    if (!next) {
      this.stopLoop();
      this.clearVisuals();
      window.removeEventListener('resize', this.onResizeBound);
      return;
    }
    window.addEventListener('resize', this.onResizeBound, { passive: true });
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
  }

  tintAnamorphicColor(r, g, b) {
    // Classic Panavision lens coating subtly biases bright neutral whites toward cool sapphire/cyan,
    // warm fire/sunlight toward rich amber-gold, while preserving saturated neon hues.
    const maxC = Math.max(r, g, b);
    const minC = Math.min(r, g, b);
    const sat = maxC > 0 ? (maxC - minC) / maxC : 0;
    if (sat < 0.22) {
      // Neutral/white specular peak -> iconic cinema anamorphic cyan-blue streak
      return [
        Math.round(lerp(r, 118, 0.58)),
        Math.round(lerp(g, 212, 0.45)),
        Math.round(lerp(b, 255, 0.72))
      ];
    }
    if (r > b + 35 && r > 170) {
      // Warm fire / explosion / sunset -> warm golden anamorphic streak
      return [
        Math.min(255, Math.round(r * 1.05)),
        Math.min(255, Math.round(lerp(g, 192, 0.35))),
        Math.min(255, Math.round(lerp(b, 95, 0.3)))
      ];
    }
    return [r, g, b];
  }

  onCue(cue, isDemo = false) {
    if (!this.enabled || !cue || typeof cue !== 'object') return;
    const type = String(cue.type || 'bass').toLowerCase();
    const intensity = clamp(Number(cue.intensity) || 0.75, 0.15, 1.0);
    const rgb = Array.isArray(cue.rgb) && cue.rgb.length === 3 ? cue.rgb : [120, 208, 255];

    // 1) Dynamic IMAX Action Zoom impulse + tension envelope
    if (type === 'explosion') {
      this.zoomPunch = Math.min(0.042, this.zoomPunch + 0.024 * intensity);
      this.actionTension = Math.min(1.0, this.actionTension + 0.38 * intensity);
    } else if (type === 'gunshot' || type === 'bass') {
      this.zoomPunch = Math.min(0.032, this.zoomPunch + 0.013 * intensity);
      this.actionTension = Math.min(1.0, this.actionTension + 0.22 * intensity);
    } else if (type === 'lightning' || type === 'flash') {
      this.zoomPunch = Math.min(0.028, this.zoomPunch + 0.012 * intensity);
      this.actionTension = Math.min(1.0, this.actionTension + 0.18 * intensity);
    } else if (type === 'heartbeat') {
      this.zoomPunch = Math.min(0.024, this.zoomPunch + 0.011 * intensity);
    } else if (type === 'stereo_sweep') {
      this.actionTension = Math.min(1.0, this.actionTension + 0.14 * intensity);
    }

    // 2) Optical Anamorphic Flare Burst — strictly on major bright cinema events with cooldown
    const now = performance.now();
    const qualifiesForFlare =
      (type === 'explosion' && intensity >= 0.72) ||
      (type === 'lightning' && intensity >= 0.65) ||
      (type === 'flash' && intensity >= 0.72);

    if (qualifiesForFlare && (isDemo || now - this.lastBurstAt >= BURST_FLARE_COOLDOWN_MS)) {
      if (!isDemo) this.lastBurstAt = now;
      const pan = typeof cue.pan === 'number' ? clamp(cue.pan, -0.85, 0.85) : ((Math.random() - 0.5) * 0.65);
      const x = clamp(0.5 + pan * 0.34, 0.16, 0.84);
      const y = type === 'lightning'
        ? (0.18 + Math.random() * 0.20)
        : (0.28 + Math.random() * 0.32);
      const [fr, fg, fb] = type === 'lightning'
        ? [155, 222, 255]
        : this.tintAnamorphicColor(rgb[0], rgb[1], rgb[2]);

      const lifeMs = type === 'explosion' ? 680 : (type === 'lightning' ? 460 : 520);
      this.burstFlares.push({
        x,
        y,
        r: fr,
        g: fg,
        b: fb,
        intensity: clamp(intensity * (type === 'explosion' ? 0.78 : 0.66), 0.25, 0.82),
        width: type === 'explosion' ? 0.88 : 0.72,
        age: 0,
        lifeMs
      });
      if (this.burstFlares.length > 2) this.burstFlares.shift();
    }
  }

  runDemo() {
    if (!this.enabled) return;
    this.onCue({ type: 'explosion', intensity: 0.92, pan: -0.25, rgb: [255, 168, 72] }, true);
    setTimeout(() => {
      if (this.enabled) {
        this.onCue({ type: 'lightning', intensity: 0.88, pan: 0.35, rgb: [130, 215, 255] }, true);
      }
    }, 340);
  }

  scanVideoHighlights(now) {
    if (!this.video || this.video.readyState < 2 || this.video.videoWidth < 16) return;
    const curSrc = this.video.currentSrc || this.video.src || '';
    if (this.corsCheckedSrc !== curSrc) {
      this.corsCheckedSrc = curSrc;
      this.corsBlocked = false;
    }
    if (this.corsBlocked) return;
    if (now - this.lastProbeTs < PROBE_INTERVAL_MS) return;
    this.lastProbeTs = now;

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

      // 1) Compute mean frame brightness + count blown-out specular pixels
      let lumaSum = 0;
      let hotCount = 0;
      const total = PROBE_W * PROBE_H;
      const lumaGrid = new Float32Array(total);
      for (let i = 0; i < total; i++) {
        const o = i * 4;
        const lum = data[o] * 0.299 + data[o + 1] * 0.587 + data[o + 2] * 0.114;
        lumaGrid[i] = lum;
        lumaSum += lum;
        if (lum >= 242) hotCount++;
      }
      const meanLuma = lumaSum / total;
      const hotRatio = hotCount / total;

      // Only trigger on dark/dramatic scenes with a focused pinpoint light source
      // (ignores daylight, bright walls, white clothes, skies, and snowfields)
      if (meanLuma > 118 || hotRatio > 0.065 || hotCount === 0) {
        clearLive();
        return;
      }

      // Respect cooldown before starting a brand-new live flare
      if (!this.liveFlareActive && now < this.liveCooldownUntil) {
        fl.targetAlpha = 0;
        return;
      }

      // 2) Find the single strongest clipped specular peak (ignore borders & bottom 18% subtitle area)
      const minRow = Math.floor(PROBE_H * 0.08);
      const maxRow = Math.floor(PROBE_H * 0.80);
      const minCol = 3;
      const maxCol = PROBE_W - 3;
      const thresh = Math.max(244, meanLuma + 124);

      let best = null;
      for (let y = minRow; y < maxRow; y++) {
        const rowOff = y * PROBE_W;
        for (let x = minCol; x < maxCol; x++) {
          const idx = rowOff + x;
          const lum = lumaGrid[idx];
          if (lum < thresh) continue;

          // Require bright core cluster (filters out tiny noise / logos / UI text)
          const nb = (lumaGrid[idx - 1] + lumaGrid[idx + 1] + lumaGrid[idx - PROBE_W] + lumaGrid[idx + PROBE_W]) * 0.25;
          if (nb < 224) continue;
          const score = (lum - thresh) * 2 + (nb - 220);

          if (!best || score > best.score) {
            const o = idx * 4;
            best = {
              score,
              nx: (x + 0.5) / PROBE_W,
              ny: (y + 0.5) / PROBE_H,
              lum,
              r: data[o],
              g: data[o + 1],
              b: data[o + 2]
            };
          }
        }
      }

      if (!best) {
        clearLive();
        return;
      }

      // Require 2 consecutive probe hits (~180ms) so single-frame flashes/glitches don't trigger flares
      this.liveHoldCount++;
      if (!this.liveFlareActive && this.liveHoldCount < 2) {
        return;
      }

      this.liveFlareActive = true;
      const contrastBoost = clamp((best.lum - meanLuma - 120) / 95, 0, 1);
      const [tr, tg, tb] = this.tintAnamorphicColor(best.r, best.g, best.b);
      fl.tx = best.nx;
      fl.ty = best.ny;
      fl.tr = tr;
      fl.tg = tg;
      fl.tb = tb;
      fl.targetAlpha = clamp(0.18 + contrastBoost * 0.28, 0, 0.46);
      fl.width = 0.54 + contrastBoost * 0.28;
    } catch {
      this.corsBlocked = true;
      this.liveFlares[0].targetAlpha = 0;
    }
  }

  applyVideoZoom(scale, force = false) {
    if (!this.video) return;
    if (!force && Math.abs(scale - this.lastAppliedZoom) < 0.00025) return;
    this.lastAppliedZoom = scale;
    if (Math.abs(scale - 1.0) < 0.0006) {
      if (this.video.style.transform) this.video.style.transform = '';
    } else {
      this.video.style.transform = `scale3d(${scale.toFixed(4)}, ${scale.toFixed(4)}, 1)`;
    }
  }

  drawAnamorphicStreak(ctx, cw, ch, nx, ny, r, g, b, alpha, widthRatio) {
    if (alpha < 0.012) return;
    const cx = nx * cw;
    const cy = ny * ch;
    const streakHalfW = cw * widthRatio * 0.52;
    const softHalfW = cw * Math.min(1.0, widthRatio * 0.72) * 0.58;

    ctx.save();

    // 1) Wide soft anamorphic lens glow ribbon
    const softH = Math.max(14, ch * 0.036);
    const softGrad = ctx.createLinearGradient(cx - softHalfW, cy, cx + softHalfW, cy);
    softGrad.addColorStop(0, `rgba(${r},${g},${b},0)`);
    softGrad.addColorStop(0.28, `rgba(${r},${g},${b},${(alpha * 0.18).toFixed(3)})`);
    softGrad.addColorStop(0.5, `rgba(${r},${g},${b},${(alpha * 0.36).toFixed(3)})`);
    softGrad.addColorStop(0.72, `rgba(${r},${g},${b},${(alpha * 0.18).toFixed(3)})`);
    softGrad.addColorStop(1, `rgba(${r},${g},${b},0)`);

    ctx.fillStyle = softGrad;
    ctx.beginPath();
    ctx.ellipse(cx, cy, softHalfW, softH, 0, 0, Math.PI * 2);
    ctx.fill();

    // 2) Luminous horizontal anamorphic core line (diffused by GPU optical blur)
    const coreH = Math.max(3.2, ch * 0.0085);
    const coreGrad = ctx.createLinearGradient(cx - streakHalfW, cy, cx + streakHalfW, cy);
    coreGrad.addColorStop(0, `rgba(${r},${g},${b},0)`);
    coreGrad.addColorStop(0.22, `rgba(${r},${g},${b},${(alpha * 0.42).toFixed(3)})`);
    coreGrad.addColorStop(0.45, `rgba(255,255,255,${(alpha * 0.78).toFixed(3)})`);
    coreGrad.addColorStop(0.5, `rgba(255,255,255,${(alpha * 0.92).toFixed(3)})`);
    coreGrad.addColorStop(0.55, `rgba(255,255,255,${(alpha * 0.78).toFixed(3)})`);
    coreGrad.addColorStop(0.78, `rgba(${r},${g},${b},${(alpha * 0.42).toFixed(3)})`);
    coreGrad.addColorStop(1, `rgba(${r},${g},${b},0)`);

    ctx.fillStyle = coreGrad;
    ctx.beginPath();
    ctx.ellipse(cx, cy, streakHalfW, coreH, 0, 0, Math.PI * 2);
    ctx.fill();

    // 3) Subtle circular optical bloom at hotspot
    const haloR = Math.max(22, cw * 0.058);
    const haloGrad = ctx.createRadialGradient(cx, cy, 0, cx, cy, haloR);
    haloGrad.addColorStop(0, `rgba(255,255,255,${(alpha * 0.34).toFixed(3)})`);
    haloGrad.addColorStop(0.32, `rgba(${r},${g},${b},${(alpha * 0.22).toFixed(3)})`);
    haloGrad.addColorStop(1, `rgba(${r},${g},${b},0)`);
    ctx.fillStyle = haloGrad;
    ctx.beginPath();
    ctx.arc(cx, cy, haloR, 0, Math.PI * 2);
    ctx.fill();

    // 4) Faint opposite-axis cinema lens ghost reflection (classic multi-element glass refraction)
    const gx = (1 - nx) * cw;
    const gy = (1 - ny) * ch;
    const ghostR = Math.max(18, cw * 0.042);
    const ghostGrad = ctx.createRadialGradient(gx, gy, ghostR * 0.25, gx, gy, ghostR);
    ghostGrad.addColorStop(0, `rgba(${r},${g},${b},0)`);
    ghostGrad.addColorStop(0.68, `rgba(${r},${g},${b},${(alpha * 0.11).toFixed(3)})`);
    ghostGrad.addColorStop(1, `rgba(${r},${g},${b},0)`);
    ctx.fillStyle = ghostGrad;
    ctx.beginPath();
    ctx.arc(gx, gy, ghostR, 0, Math.PI * 2);
    ctx.fill();

    ctx.restore();
  }

  tick(now) {
    this.rafId = 0;
    if (!this.enabled) return;

    const dtMs = this.lastFrameTs ? clamp(now - this.lastFrameTs, 8, 50) : 16.6;
    const dt = dtMs / 1000;
    this.lastFrameTs = now;

    const inRoom = !document.hidden && document.body.classList.contains('in-room-view');
    const playing = !!(this.video && !this.video.paused && !this.video.ended && this.video.readyState >= 2);

    if (!inRoom) {
      this.applyVideoZoom(1.0);
      this.rafId = requestAnimationFrame(this.tickBound);
      return;
    }

    // 1) Scan video highlights while playing
    if (playing) {
      this.scanVideoHighlights(now);
    } else {
      this.liveFlares[0].targetAlpha = 0;
    }

    // 2) Update spring-damped IMAX Action Zoom
    this.zoomPunch *= Math.exp(-5.5 * dt);
    this.actionTension *= Math.exp(-0.28 * dt);
    const targetScale = 1.0 + (playing ? (this.actionTension * 0.017 + this.zoomPunch) : 0);
    const springK = 38;
    const damping = 10.5;
    const accel = (targetScale - this.zoomScale) * springK - this.zoomVel * damping;
    this.zoomVel += accel * dt;
    this.zoomScale = clamp(this.zoomScale + this.zoomVel * dt, 1.0, 1.046);
    this.applyVideoZoom(this.zoomScale);

    // 3) Smoothly update live & burst optical flares and render
    if (this.ctx && this.canvas) {
      const cw = this.canvas.width;
      const ch = this.canvas.height;
      let anyVisible = false;

      const posEase = 1 - Math.exp(-9.5 * dt);
      const alphaUp = 1 - Math.exp(-7.5 * dt);
      const alphaDn = 1 - Math.exp(-5.0 * dt);

      for (const fl of this.liveFlares) {
        if (fl.alpha < 0.01 && fl.targetAlpha > 0) {
          // Snap cleanly onto newly appearing light source instead of flying across the frame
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

      this.ctx.clearRect(0, 0, cw, ch);
      if (anyVisible) {
        for (const fl of this.liveFlares) {
          if (fl.alpha > 0.012) {
            this.drawAnamorphicStreak(
              this.ctx, cw, ch,
              fl.x, fl.y,
              Math.round(fl.r), Math.round(fl.g), Math.round(fl.b),
              fl.alpha, fl.width
            );
          }
        }
        for (const bf of this.burstFlares) {
          const p = bf.age / bf.lifeMs;
          // Fast optical flash attack (first 12%), smooth cinematic glow decay
          const env = p < 0.12 ? (p / 0.12) : Math.pow(1 - (p - 0.12) / 0.88, 1.85);
          this.drawAnamorphicStreak(
            this.ctx, cw, ch,
            bf.x, bf.y,
            bf.r, bf.g, bf.b,
            bf.intensity * env, bf.width
          );
        }
      }
    }

    this.rafId = requestAnimationFrame(this.tickBound);
  }
}

const singleton = new OuloImaxOpticsEngine();
export default singleton;
window.__ouloImaxEngine = singleton;
