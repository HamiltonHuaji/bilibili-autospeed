/**
 * BiliCinema Auto — Real-time Adaptive Brightness (Shadow Lift) & Action/Dialogue Speed Engine
 *
 * Calibrated on BV1GBUpzxE21 (《雷1》正片 4K HDR, 10 representative segments covering:
 *  - Ultra-dark action (Jotunheim fight, meanY~10)
 *  - Rain night action (S.H.I.E.L.D. fight, meanY~31)
 *  - Bright daylight action -> dialogue transition (Destroyer battle, meanY~83)
 *  - Ultra-dark dialogue with camera pan (Night bar dialogue, meanY~14-20)
 *  - Backlit palace dialogue (Asgard Odin, meanY~40-92, p50~30)
 *  - Pure black title cards / fades (Marvel Studios card, meanY<4, p95<8)
 */
(function (root) {
  'use strict';

  const DEFAULT_CONFIG = {
    enabled: true,
    autoBrightness: true,
    autoSpeed: true,
    useAudio: true,
    showHud: true,
    hudCompact: false,

    // Brightness parameters (calibrated for dark Western movies watched on Asian/lit-room displays)
    brightnessMode: 'cinema', // 'cinema' (Gamma shadow-lift + brightness) | 'native' (pure CSS brightness)
    targetLuma: 84,           // Target effective luma (0-255); scenes brighter than this stay untouched
    brightnessStrength: 1.0,  // User multiplier (0.4 - 1.5)
    maxGamma: 1.65,           // Max shadow-lift gamma (1.0 - 2.0; exponent = 1 / gamma)
    maxBrightness: 1.45,      // Max linear brightness multiplier (1.0 - 1.8)
    maxNativeBrightness: 1.85,// Max brightness in 'native' pure-brightness mode

    // Speed parameters (Action = 1.0x, Dialogue = 1.5x - 2.0x)
    actionSpeed: 1.0,         // Speed during action scenes (0.75 - 1.25)
    dialogueSpeed: 1.65,      // Speed during dialogue / calm scenes (1.2 - 2.5)
    sensitivity: 'normal',    // 'low' | 'normal' | 'high'
    calmHoldSec: 5.5,         // Media seconds of sustained calm before ramping back up to dialogue speed
    actionAttackSec: 0.75,    // Media seconds of action signal before dropping to 1.0x
    smoothSpeedRamp: true     // Smoothly ramp playbackRate instead of instant jump
  };

  const PRESETS = {
    western_dark: {
      label: '欧美暗黑大片（默认 · 雷神1校准）',
      brightnessMode: 'cinema',
      targetLuma: 84,
      brightnessStrength: 1.0,
      maxGamma: 1.65,
      maxBrightness: 1.45,
      actionSpeed: 1.0,
      dialogueSpeed: 1.65,
      sensitivity: 'normal',
      calmHoldSec: 5.5
    },
    ultra_bright: {
      label: '强力暗部提亮（极暗夜戏/白天看片）',
      brightnessMode: 'cinema',
      targetLuma: 98,
      brightnessStrength: 1.2,
      maxGamma: 1.82,
      maxBrightness: 1.58,
      actionSpeed: 1.0,
      dialogueSpeed: 1.65,
      sensitivity: 'normal',
      calmHoldSec: 5.5
    },
    gentle_natural: {
      label: '温和自然（轻度提亮 · 1.5x 文戏）',
      brightnessMode: 'cinema',
      targetLuma: 72,
      brightnessStrength: 0.8,
      maxGamma: 1.40,
      maxBrightness: 1.25,
      actionSpeed: 1.0,
      dialogueSpeed: 1.5,
      sensitivity: 'normal',
      calmHoldSec: 6.0
    },
    fast_binge: {
      label: '高效刷片（文戏 2.0x · 动作 1.0x）',
      brightnessMode: 'cinema',
      targetLuma: 84,
      brightnessStrength: 1.0,
      maxGamma: 1.65,
      maxBrightness: 1.45,
      actionSpeed: 1.0,
      dialogueSpeed: 2.0,
      sensitivity: 'normal',
      calmHoldSec: 4.5
    }
  };

  const SENSITIVITY_MAP = {
    low:    { enter: 0.54, exit: 0.40 },
    normal: { enter: 0.46, exit: 0.34 },
    high:   { enter: 0.38, exit: 0.27 }
  };

  // Precomputed perceptual-luma LUT: lifts dark-scene motion contrast while suppressing 0..3 compression floor
  const LUMA_LUT = new Float32Array(256);
  for (let y = 0; y < 256; y++) {
    LUMA_LUT[y] = y <= 3 ? 0 : 255 * Math.pow((y - 3) / 252, 0.45);
  }

  function clamp(v, lo, hi) {
    return v < lo ? lo : (v > hi ? hi : v);
  }

  function smoothstep(x, edge0, edge1) {
    if (edge1 === edge0) return x < edge0 ? 0 : 1;
    const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
    return t * t * (3 - 2 * t);
  }

  function percentileFromHist(hist, total, p) {
    const target = total * p;
    let acc = 0;
    for (let i = 0; i < 256; i++) {
      acc += hist[i];
      if (acc >= target) return i;
    }
    return 255;
  }

  /**
   * Core real-time signal analysis & state-machine engine.
   * Pure computation — no DOM dependencies so it can be unit-tested or run in any environment.
   */
  class BiliCinemaEngine {
    constructor(config = {}) {
      this.config = Object.assign({}, DEFAULT_CONFIG, config);
      this.width = 64;
      this.height = 36;
      this.reset();
    }

    updateConfig(partial) {
      const prevAutoSpeed = this.config.autoSpeed;
      this.config = Object.assign({}, this.config, partial);
      if (partial.dialogueSpeed !== undefined && this.sceneState === 'dialogue') {
        this.targetSpeed = this.config.dialogueSpeed;
      }
      if (partial.actionSpeed !== undefined && this.sceneState === 'action') {
        this.targetSpeed = this.config.actionSpeed;
      }
      if (!prevAutoSpeed && this.config.autoSpeed) {
        this.targetSpeed = this.sceneState === 'action' ? this.config.actionSpeed : this.config.dialogueSpeed;
      }
    }

    reset() {
      // Letterbox ROI [top, bottom) in analysis canvas rows
      this.roiTop = 0;
      this.roiBottom = this.height;
      this.frameCount = 0;

      // Temporal frame memory
      this.prevMediaTime = null;
      this.prevPerceptual = null;
      this.prevRoiRows = 0;
      this.prevHist16 = null;
      this.cutTimes = [];

      // Smoothed feature EMAs
      this.motionEma = 0;
      this.activePxEma = 0;
      this.audioRmsEma = 0;
      this.audioFluxEma = 0;
      this.actionScore = 0;

      // Brightness filter state
      this.curGamma = 1.0;
      this.curBrightness = 1.0;
      this.curContrast = 1.0;
      this.curSaturate = 1.0;

      // Speed state machine
      this.sceneState = 'dialogue'; // 'dialogue' | 'action'
      this.actionTimer = 0;
      this.calmTimer = 0;
      this.targetSpeed = this.config.dialogueSpeed;
      this.curSpeed = this.config.dialogueSpeed;

      // Last frame metrics for HUD / popup telemetry
      this.metrics = {
        meanY: 0,
        p50Y: 0,
        p90Y: 0,
        p95Y: 0,
        darkRatio: 0,
        motionMad: 0,
        activePx: 0,
        cutsPer10s: 0,
        rmsDb: -60,
        audioFlux: 0,
        audioActive: false,
        actionScore: 0,
        sceneState: 'dialogue',
        gamma: 1.0,
        brightness: 1.0,
        contrast: 1.0,
        saturate: 1.0,
        targetSpeed: this.config.dialogueSpeed,
        curSpeed: this.config.dialogueSpeed,
        roiTop: 0,
        roiBottom: this.height
      };
    }

    onSeekOrPartChange() {
      // Clear temporal buffers without resetting letterbox or brightness abruptly
      this.prevMediaTime = null;
      this.prevPerceptual = null;
      this.prevHist16 = null;
      this.cutTimes = [];
      this.actionTimer = 0;
      this.calmTimer = 0;
    }

    /**
     * Compute target brightness parameters from active-ROI luminance stats.
     */
    computeBrightnessTarget(meanY, p50Y, p90Y, p95Y, darkRatio) {
      const cfg = this.config;
      // Fade-to-black & pure-black title-card guard:
      // Marvel black logo has meanY ~ 1-3, p95 ~ 0.1-5 -> suppressed to 0.
      // Ultra-dark movie scenes (Jotunheim Sif) have meanY ~ 6+, p95 ~ 13+ -> full boost.
      const notBlack = smoothstep(p95Y, 5.5, 13.0) * smoothstep(meanY, 2.5, 5.2);

      const effY = 0.50 * meanY + 0.50 * p50Y;
      if (effY >= cfg.targetLuma || notBlack <= 0.01) {
        return { gamma: 1.0, brightness: 1.0, contrast: 1.0, saturate: 1.0 };
      }

      const deficit = clamp((cfg.targetLuma - effY) / cfg.targetLuma, 0, 1);
      const darkPush = 1.0 + 0.16 * smoothstep(darkRatio, 0.68, 0.95);
      const d = clamp(deficit * darkPush * cfg.brightnessStrength, 0, 1) * notBlack;

      if (cfg.brightnessMode === 'native') {
        // Pure CSS brightness mode (mirrors Bilibili's built-in brightness slider behavior)
        const headroomCap = clamp(220.0 / Math.max(p90Y, 1.0), 1.0, cfg.maxNativeBrightness);
        const rawBright = 1.0 + (cfg.maxNativeBrightness - 1.0) * Math.pow(d, 0.9);
        const brightness = Math.min(rawBright, headroomCap);
        const contrast = 1.0 + 0.04 * d;
        return { gamma: 1.0, brightness, contrast, saturate: 1.0 };
      }

      // Default 'cinema' mode: Shadow-lift Gamma + Highlight-protected Linear Brightness
      const gamma = 1.0 + (cfg.maxGamma - 1.0) * Math.pow(d, 0.85);
      const p90AfterGamma = 255.0 * Math.pow(clamp(p90Y, 1.0, 255.0) / 255.0, 1.0 / gamma);
      const headroomCap = clamp(215.0 / Math.max(p90AfterGamma, 1.0), 1.0, cfg.maxBrightness);
      const rawBright = 1.0 + (cfg.maxBrightness - 1.0) * Math.pow(d, 1.05);
      const brightness = Math.min(rawBright, headroomCap);
      const contrast = 1.0 + 0.06 * d;
      const saturate = 1.0 + 0.10 * d;
      return { gamma, brightness, contrast, saturate };
    }

    /**
     * Detect horizontal letterbox black bars (e.g. 2.39:1 cinemascope in 16:9).
     */
    updateLetterbox(lumaFrame) {
      const W = this.width;
      const H = this.height;
      let frameSum = 0;
      for (let i = 0; i < lumaFrame.length; i++) frameSum += lumaFrame[i];
      if (frameSum / lumaFrame.length < 6.5) return; // Don't re-detect on black fades

      const maxBar = Math.floor(H * 0.20);
      const rowMean = new Float32Array(H);
      const rowP90 = new Float32Array(H);
      const rowScratch = new Float32Array(W);

      for (let r = 0; r < H; r++) {
        let sum = 0;
        const off = r * W;
        for (let c = 0; c < W; c++) {
          const v = lumaFrame[off + c];
          sum += v;
          rowScratch[c] = v;
        }
        rowMean[r] = sum / W;
        rowScratch.sort();
        rowP90[r] = rowScratch[Math.floor(W * 0.90)];
      }

      let tBar = 0;
      while (tBar < maxBar && rowMean[tBar] < 13 && rowP90[tBar] < 20) tBar++;
      let bBar = H;
      while ((H - bBar) < maxBar && rowMean[bBar - 1] < 13 && rowP90[bBar - 1] < 20) bBar--;

      if (bBar - tBar >= Math.floor(H * 0.55)) {
        this.roiTop = tBar;
        this.roiBottom = bBar;
      }
    }

    /**
     * Process one RGBA frame sampled from the video (width=64, height=36) at given mediaTime.
     *
     * @param {Uint8ClampedArray|Uint8Array} rgba - W*H*4 RGBA buffer
     * @param {number} mediaTime - video.currentTime in seconds
     * @param {object|null} audioSample - { rms: number (0..1), flux: number (>=0), active: boolean }
     * @param {number} currentVideoRate - actual video.playbackRate (used for smooth ramp step)
     * @returns {object} updated metrics & target controls
     */
    processFrame(rgba, mediaTime, audioSample, currentVideoRate) {
      const W = this.width;
      const H = this.height;
      const totalPx = W * H;

      // Determine media-time delta
      let dtMedia = 0.25;
      let isSeek = false;
      if (this.prevMediaTime !== null) {
        dtMedia = mediaTime - this.prevMediaTime;
        if (dtMedia <= 0.03) {
          // Video paused / buffering / duplicate sample: don't advance state machine
          return this.metrics;
        }
        if (dtMedia > 2.2) {
          // Seek or part jump detected
          isSeek = true;
          this.onSeekOrPartChange();
          dtMedia = 0.25;
        }
      }
      this.prevMediaTime = mediaTime;
      this.frameCount++;

      // 1. Convert RGBA -> Rec.709 luminance (0..255)
      const luma = new Uint8Array(totalPx);
      for (let i = 0, p = 0; i < totalPx; i++, p += 4) {
        const y = 0.2126 * rgba[p] + 0.7152 * rgba[p + 1] + 0.0722 * rgba[p + 2];
        luma[i] = y < 0 ? 0 : (y > 255 ? 255 : (y + 0.5) | 0);
      }

      // Periodically refresh letterbox bounds (~every 2s of media time)
      if (this.frameCount === 1 || this.frameCount % 8 === 0) {
        this.updateLetterbox(luma);
      }

      const rTop = this.roiTop;
      const rBot = this.roiBottom;
      const roiRows = Math.max(1, rBot - rTop);
      const roiPx = roiRows * W;
      // Exclude bottom 15% of active ROI for subtitle-free highlight measurement
      const noSubRows = Math.max(1, Math.floor(roiRows * 0.85));
      const noSubBot = rTop + noSubRows;
      const noSubPx = noSubRows * W;

      // 2. Luminance histogram & active-ROI statistics + perceptual-luma projection
      const hist256 = new Uint32Array(256);
      const histNoSub256 = new Uint32Array(256);
      const hist16 = new Float32Array(16);
      const perceptual = new Float32Array(roiPx);

      let sumY = 0;
      let darkCount = 0;
      let idx = 0;
      for (let r = rTop; r < rBot; r++) {
        const rowOff = r * W;
        const inNoSub = r < noSubBot;
        for (let c = 0; c < W; c++) {
          const y = luma[rowOff + c];
          sumY += y;
          if (y < 45) darkCount++;
          hist256[y]++;
          if (inNoSub) histNoSub256[y]++;

          const L = LUMA_LUT[y];
          perceptual[idx++] = L;
          const bin = Math.min(15, (L * 0.0625) | 0);
          hist16[bin]++;
        }
      }
      for (let b = 0; b < 16; b++) hist16[b] /= roiPx;

      const meanY = sumY / roiPx;
      const p50Y = percentileFromHist(hist256, roiPx, 0.50);
      const p90Y = percentileFromHist(histNoSub256, noSubPx, 0.90);
      const p95Y = percentileFromHist(histNoSub256, noSubPx, 0.95);
      const darkRatio = darkCount / roiPx;

      // 3. Brightness Controller with asymmetric EMA (faster dim on bright cuts, gentle brighten on dark cuts)
      if (this.config.autoBrightness && this.config.enabled) {
        const target = this.computeBrightnessTarget(meanY, p50Y, p90Y, p95Y, darkRatio);
        const tauB = target.gamma < this.curGamma ? 0.75 : 1.80;
        const alphaB = 1.0 - Math.exp(-dtMedia / tauB);
        this.curGamma += (target.gamma - this.curGamma) * alphaB;
        this.curBrightness += (target.brightness - this.curBrightness) * alphaB;
        this.curContrast += (target.contrast - this.curContrast) * alphaB;
        this.curSaturate += (target.saturate - this.curSaturate) * alphaB;
      } else {
        this.curGamma = 1.0;
        this.curBrightness = 1.0;
        this.curContrast = 1.0;
        this.curSaturate = 1.0;
      }

      // 4. Visual Motion & Shot-Cut Detection (media-time normalized!)
      let instMad = 0;
      let instActPx = 0;
      if (!isSeek && this.prevPerceptual && this.prevRoiRows === roiRows) {
        let diffSum = 0;
        let activeCount = 0;
        // Scale motion threshold slightly for dtMedia deviations from canonical 0.25s step
        const timeNorm = Math.pow(clamp(dtMedia / 0.25, 0.35, 3.0), 0.65);
        const pxThresh = 18.0 * timeNorm;
        for (let i = 0; i < roiPx; i++) {
          const d = Math.abs(perceptual[i] - this.prevPerceptual[i]);
          diffSum += d;
          if (d > pxThresh) activeCount++;
        }
        instMad = (diffSum / roiPx) / timeNorm;
        instActPx = activeCount / roiPx;

        // Histogram L1 distance (0..1)
        let hDist = 0;
        for (let b = 0; b < 16; b++) {
          hDist += Math.abs(hist16[b] - this.prevHist16[b]);
        }
        hDist *= 0.5;

        // Shot cut detection in perceptual-luma space
        if ((hDist > 0.22 && instMad > 18.0) || (instMad > 34.0 && hDist > 0.14)) {
          this.cutTimes.push(mediaTime);
        }
      }
      this.prevPerceptual = perceptual;
      this.prevRoiRows = roiRows;
      this.prevHist16 = hist16;

      // Rolling 8s media-time cut window
      while (this.cutTimes.length > 0 && (mediaTime - this.cutTimes[0]) > 8.0) {
        this.cutTimes.shift();
      }
      const cutsPer10s = this.cutTimes.length * (10.0 / 8.0);

      // 5. Audio Auxiliary Features (optional; falls back cleanly to visual-only if inactive)
      const audioActive = Boolean(this.config.useAudio && audioSample && audioSample.active);
      const aFast = 1.0 - Math.exp(-dtMedia / 1.5);
      this.motionEma += (instMad - this.motionEma) * aFast;
      this.activePxEma += (instActPx - this.activePxEma) * aFast;

      if (audioActive) {
        this.audioRmsEma += (audioSample.rms - this.audioRmsEma) * aFast;
        this.audioFluxEma += (audioSample.flux - this.audioFluxEma) * aFast;
      }

      // 6. Action Score Fusion (calibrated on BV1GBUpzxE21)
      const mScore = smoothstep(this.motionEma, 10.0, 28.0);
      const pScore = smoothstep(this.activePxEma, 0.16, 0.42);
      const vMotion = 0.55 * mScore + 0.45 * pScore;
      const cScore = smoothstep(cutsPer10s, 3.0, 9.0);

      let rmsDb = -60;
      let actionScore = 0;
      if (audioActive) {
        rmsDb = 20.0 * Math.log10(this.audioRmsEma + 1e-6);
        const aRms = smoothstep(rmsDb, -25.0, -17.5);
        const aFlx = smoothstep(this.audioFluxEma, 0.065, 0.16);
        const aScore = 0.5 * aRms + 0.5 * aFlx;
        // Corroborate motion with cut rate OR audio energy so slow quiet camera pans in bars stay Dialogue!
        const corroborated = vMotion * (0.45 + 0.55 * Math.max(cScore, aScore));
        actionScore = Math.max(corroborated, 0.40 * vMotion + 0.30 * cScore + 0.30 * aScore);
      } else {
        actionScore = 0.55 * vMotion + 0.45 * cScore;
      }
      this.actionScore = actionScore;

      // 7. Hysteresis State Machine (Fast attack into 1.0x action, slow hold release back to dialogue speed)
      const sens = SENSITIVITY_MAP[this.config.sensitivity] || SENSITIVITY_MAP.normal;
      if (this.sceneState === 'dialogue') {
        if (actionScore >= sens.enter) {
          this.actionTimer += dtMedia;
          if (this.actionTimer >= this.config.actionAttackSec) {
            this.sceneState = 'action';
            this.calmTimer = 0;
          }
        } else {
          this.actionTimer = Math.max(0, this.actionTimer - dtMedia * 1.5);
        }
      } else {
        if (actionScore <= sens.exit) {
          this.calmTimer += dtMedia;
          if (this.calmTimer >= this.config.calmHoldSec) {
            this.sceneState = 'dialogue';
            this.actionTimer = 0;
          }
        } else {
          this.calmTimer = Math.max(0, this.calmTimer - dtMedia * 2.0);
        }
      }

      // 8. Speed Target & Smooth Ramp
      this.targetSpeed = this.sceneState === 'action'
        ? this.config.actionSpeed
        : this.config.dialogueSpeed;

      if (typeof currentVideoRate === 'number' && !isNaN(currentVideoRate) && Math.abs(currentVideoRate - this.curSpeed) > 0.35) {
        this.curSpeed = currentVideoRate;
      }

      if (this.config.smoothSpeedRamp) {
        const tauS = this.targetSpeed < this.curSpeed ? 0.40 : 1.15;
        this.curSpeed += (this.targetSpeed - this.curSpeed) * (1.0 - Math.exp(-dtMedia / tauS));
        if (Math.abs(this.targetSpeed - this.curSpeed) < 0.03) {
          this.curSpeed = this.targetSpeed;
        }
      } else {
        this.curSpeed = this.targetSpeed;
      }
      // Quantize to clean 0.05x steps so Bilibili's rate UI stays crisp and avoids tiny ratechange spam
      const quantizedSpeed = Math.round(this.curSpeed * 20) / 20;

      this.metrics = {
        meanY: Math.round(meanY * 10) / 10,
        p50Y: Math.round(p50Y * 10) / 10,
        p90Y: Math.round(p90Y * 10) / 10,
        p95Y: Math.round(p95Y * 10) / 10,
        darkRatio: Math.round(darkRatio * 100) / 100,
        motionMad: Math.round(this.motionEma * 10) / 10,
        activePx: Math.round(this.activePxEma * 1000) / 1000,
        cutsPer10s: Math.round(cutsPer10s * 10) / 10,
        rmsDb: Math.round(rmsDb * 10) / 10,
        audioFlux: Math.round(this.audioFluxEma * 1000) / 1000,
        audioActive,
        actionScore: Math.round(actionScore * 1000) / 1000,
        sceneState: this.sceneState,
        gamma: Math.round(this.curGamma * 1000) / 1000,
        brightness: Math.round(this.curBrightness * 1000) / 1000,
        contrast: Math.round(this.curContrast * 1000) / 1000,
        saturate: Math.round(this.curSaturate * 1000) / 1000,
        targetSpeed: this.targetSpeed,
        curSpeed: quantizedSpeed,
        roiTop: rTop,
        roiBottom: rBot
      };
      return this.metrics;
    }
  }

  const exported = {
    DEFAULT_CONFIG,
    PRESETS,
    SENSITIVITY_MAP,
    BiliCinemaEngine,
    clamp,
    smoothstep
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exported;
  }
  if (root) {
    root.BiliCinema = exported;
  }
})(typeof window !== 'undefined' ? window : globalThis);
