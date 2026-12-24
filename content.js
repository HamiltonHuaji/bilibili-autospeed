/**
 * BiliCinema Auto — Bilibili Player Content Script
 * Integrates seamlessly with Bilibili's HTML5 / bwp-video player controls,
 * SVG shadow-lift filter, Web Audio non-intrusive analyser, HUD pill, and in-player quick panel.
 */
(function () {
  'use strict';

  if (window.__biliCinemaInjected) return;
  window.__biliCinemaInjected = true;

  const { DEFAULT_CONFIG, PRESETS, BiliCinemaEngine, clamp } = window.BiliCinema;
  const STORAGE_KEY = 'biliCinemaConfig_v1';
  const SVG_FILTER_ID = 'bili-cinema-gamma-filter';

  class BiliCinemaController {
    constructor() {
      this.config = Object.assign({}, DEFAULT_CONFIG);
      this.engine = new BiliCinemaEngine(this.config);

      // DOM refs
      this.video = null;
      this.drawSource = null; // <video> or <canvas> inside <bwp-video>
      this.filterTarget = null;
      this.playerContainer = null;
      this.svgEl = null;
      this.feFuncR = null;
      this.feFuncG = null;
      this.feFuncB = null;

      // Analysis canvas (64x36 — tiny, <0.2ms per sample)
      this.canvas = document.createElement('canvas');
      this.canvas.width = this.engine.width;
      this.canvas.height = this.engine.height;
      this.ctx = this.canvas.getContext('2d', { willReadFrequently: true });

      // Non-intrusive Web Audio analyser (via captureStream — never hijacks native audio)
      this.audioCtx = null;
      this.audioSource = null;
      this.analyser = null;
      this.audioTimeBuf = null;
      this.audioFreqBuf = null;
      this.prevAudioMag = null;
      this.audioSilentStreak = 0;
      this.audioAttachedVideo = null;
      this.audioDisabledForVideo = false;
      this.audioRetryCount = 0;
      this.lastAudioTryAt = 0;

      // Speed override / Bilibili native control coexistence
      this.lastSetRate = null;
      this.lastSetRateAt = 0;
      this.manualSpeedOverride = false;
      this.manualRate = 1.0;
      this.rightArrowHeld = false;
      this.rightArrowTimer = null;
      this.compareOriginal = false;

      // Applied filter cache to avoid pointless style mutations
      this.lastFilterStr = '';
      this.lastGammaExponent = 1.0;

      // Loop & lifecycle
      this.loopTimer = null;
      this.lastUrl = location.href;
      this.hudEl = null;
      this.panelEl = null;
      this.ctrlBtnEl = null;
      this.panelOpen = false;
      this.toastTimer = null;

      this.init();
    }

    async init() {
      await this.loadConfig();
      this.ensureSvgFilter();
      this.bindGlobalEvents();
      this.bindChromeMessages();
      this.startDomObserver();
      this.attachToPlayer();
      this.scheduleNextTick(300);
    }

    loadConfig() {
      return new Promise((resolve) => {
        try {
          if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.sync) {
            chrome.storage.sync.get([STORAGE_KEY], (res) => {
              if (res && res[STORAGE_KEY]) {
                this.config = Object.assign({}, DEFAULT_CONFIG, res[STORAGE_KEY]);
                this.engine.updateConfig(this.config);
              }
              resolve();
            });
            return;
          }
        } catch (_) {}
        resolve();
      });
    }

    saveConfig(partial) {
      this.config = Object.assign({}, this.config, partial);
      this.engine.updateConfig(this.config);
      try {
        if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.sync) {
          chrome.storage.sync.set({ [STORAGE_KEY]: this.config });
        }
      } catch (_) {}
      this.onConfigChanged(partial);
    }

    onConfigChanged(partial) {
      if (!this.config.enabled || !this.config.autoBrightness) {
        this.clearVideoFilter();
      } else if (this.video && this.video.paused && this.engine.frameCount > 0) {
        // Live preview brightness slider changes even while video is paused
        const m = this.engine.metrics;
        const target = this.engine.computeBrightnessTarget(m.meanY, m.p50Y, m.p90Y, m.p95Y, m.darkRatio);
        this.engine.curGamma = target.gamma;
        this.engine.curBrightness = target.brightness;
        this.engine.curContrast = target.contrast;
        this.engine.curSaturate = target.saturate;
        m.gamma = Math.round(target.gamma * 1000) / 1000;
        m.brightness = Math.round(target.brightness * 1000) / 1000;
        m.contrast = Math.round(target.contrast * 1000) / 1000;
        m.saturate = Math.round(target.saturate * 1000) / 1000;
        this.applyBrightnessFilter(m);
      }
      if (partial && (partial.autoSpeed === true || partial.enabled === true || partial.dialogueSpeed !== undefined || partial.actionSpeed !== undefined)) {
        this.manualSpeedOverride = false;
      }
      if (!this.config.enabled || !this.config.autoSpeed) {
        if (this.video && !this.manualSpeedOverride && Math.abs(this.video.playbackRate - 1.0) > 0.02) {
          this.applyPlaybackRate(1.0);
        }
      }
      this.syncPanelControls();
      this.updateHud();
    }

    ensureSvgFilter() {
      if (this.svgEl && document.contains(this.svgEl)) return;
      const NS = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(NS, 'svg');
      svg.setAttribute('id', 'bili-cinema-svg-defs');
      svg.setAttribute('aria-hidden', 'true');
      svg.style.cssText = 'position:fixed;width:0;height:0;pointer-events:none;opacity:0;z-index:-1;';

      const defs = document.createElementNS(NS, 'defs');
      const filter = document.createElementNS(NS, 'filter');
      filter.setAttribute('id', SVG_FILTER_ID);
      filter.setAttribute('color-interpolation-filters', 'sRGB');

      const transfer = document.createElementNS(NS, 'feComponentTransfer');
      const mkFunc = (tag) => {
        const el = document.createElementNS(NS, tag);
        el.setAttribute('type', 'gamma');
        el.setAttribute('amplitude', '1');
        el.setAttribute('exponent', '1');
        el.setAttribute('offset', '0');
        return el;
      };
      this.feFuncR = mkFunc('feFuncR');
      this.feFuncG = mkFunc('feFuncG');
      this.feFuncB = mkFunc('feFuncB');
      transfer.appendChild(this.feFuncR);
      transfer.appendChild(this.feFuncG);
      transfer.appendChild(this.feFuncB);
      filter.appendChild(transfer);
      defs.appendChild(filter);
      svg.appendChild(defs);
      (document.body || document.documentElement).appendChild(svg);
      this.svgEl = svg;
    }

    findVideoAndContainer() {
      const container =
        document.querySelector('.bpx-player-container') ||
        document.querySelector('#bilibili-player') ||
        document.querySelector('.bilibili-player-area');

      const wrap =
        document.querySelector('.bpx-player-video-wrap') ||
        (container && container.querySelector('.bpx-player-video-wrap'));

      let video =
        (wrap && wrap.querySelector('video')) ||
        (wrap && wrap.querySelector('bwp-video')) ||
        document.querySelector('video');

      let drawSource = video;
      if (video && video.tagName && video.tagName.toLowerCase() === 'bwp-video') {
        const innerCanvas = video.querySelector('canvas') || (wrap && wrap.querySelector('canvas'));
        if (innerCanvas) drawSource = innerCanvas;
      }

      const filterTarget = wrap || video;
      const hostContainer = container || (video && video.parentElement) || document.body;
      return { video, drawSource, filterTarget, hostContainer };
    }

    attachToPlayer() {
      const { video, drawSource, filterTarget, hostContainer } = this.findVideoAndContainer();
      if (!video) return false;

      if (video !== this.video) {
        this.detachVideoListeners();
        this.video = video;
        this.drawSource = drawSource;
        this.filterTarget = filterTarget;
        this.playerContainer = hostContainer;
        this.audioDisabledForVideo = false;
        this.audioSilentStreak = 0;
        this.audioRetryCount = 0;
        this.lastAudioTryAt = 0;
        this.manualSpeedOverride = false;
        this.engine.reset();
        this.bindVideoListeners(video);
        this.lastFilterStr = '';
      } else {
        this.drawSource = drawSource;
        this.filterTarget = filterTarget;
        this.playerContainer = hostContainer;
      }

      this.ensureSvgFilter();
      this.ensureHud();
      this.ensureControlBarButton();
      return true;
    }

    bindVideoListeners(video) {
      this._onRateChange = () => {
        if (!this.video || this.rightArrowHeld) return;
        const now = Date.now();
        const r = this.video.playbackRate;
        if (this.lastSetRate !== null && (now - this.lastSetRateAt) < 400 && Math.abs(r - this.lastSetRate) < 0.04) {
          return; // Our own programmatic speed update
        }
        if (this.config.enabled && this.config.autoSpeed) {
          this.manualSpeedOverride = true;
          this.manualRate = Math.round(r * 100) / 100;
          this.showToast(`检测到手动调速 ${this.manualRate}×，自动倍速已暂挂`);
          this.updateHud();
        }
      };

      this._onSeeked = () => {
        this.engine.onSeekOrPartChange();
      };

      this._onLoadedMetadata = () => {
        this.engine.onSeekOrPartChange();
        this.manualSpeedOverride = false;
      };

      this._onPlay = () => {
        if (this.audioCtx && this.audioCtx.state === 'suspended') {
          this.audioCtx.resume().catch(() => {});
        }
      };

      video.addEventListener('ratechange', this._onRateChange);
      video.addEventListener('seeked', this._onSeeked);
      video.addEventListener('loadedmetadata', this._onLoadedMetadata);
      video.addEventListener('play', this._onPlay);
    }

    detachVideoListeners() {
      if (!this.video) return;
      if (this._onRateChange) this.video.removeEventListener('ratechange', this._onRateChange);
      if (this._onSeeked) this.video.removeEventListener('seeked', this._onSeeked);
      if (this._onLoadedMetadata) this.video.removeEventListener('loadedmetadata', this._onLoadedMetadata);
      if (this._onPlay) this.video.removeEventListener('play', this._onPlay);
      this.cleanupAudio();
    }

    cleanupAudio() {
      try {
        if (this.audioSource) this.audioSource.disconnect();
        if (this.analyser) this.analyser.disconnect();
        if (this.audioCtx) this.audioCtx.close();
      } catch (_) {}
      this.audioCtx = null;
      this.audioSource = null;
      this.analyser = null;
      this.prevAudioMag = null;
      this.audioAttachedVideo = null;
    }

    ensureAudioAnalyser() {
      if (!this.config.useAudio || !this.video || this.audioDisabledForVideo) return false;
      if (this.video.muted || this.video.volume === 0) return false;
      if (this.analyser && this.audioAttachedVideo === this.video) return true;
      const now = Date.now();
      if (now - this.lastAudioTryAt < 3000) return false;
      this.lastAudioTryAt = now;
      if (++this.audioRetryCount > 5) {
        this.audioDisabledForVideo = true;
        return false;
      }

      try {
        const capFn = this.video.captureStream || this.video.mozCaptureStream;
        if (typeof capFn !== 'function') {
          this.audioDisabledForVideo = true;
          return false;
        }
        const stream = capFn.call(this.video);
        const audioTracks = stream ? stream.getAudioTracks() : [];
        if (!audioTracks || audioTracks.length === 0) {
          // Track may appear right after playback starts; don't permanently disable yet
          return false;
        }
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) {
          this.audioDisabledForVideo = true;
          return false;
        }
        this.cleanupAudio();
        const audioOnlyStream = new MediaStream(audioTracks);
        this.audioCtx = new AudioCtx();
        this.audioSource = this.audioCtx.createMediaStreamSource(audioOnlyStream);
        this.analyser = this.audioCtx.createAnalyser();
        this.analyser.fftSize = 1024;
        this.analyser.smoothingTimeConstant = 0.2;
        // Intentionally NOT connected to destination — zero interference with Bilibili audio!
        this.audioSource.connect(this.analyser);
        this.audioTimeBuf = new Float32Array(this.analyser.fftSize);
        this.audioFreqBuf = new Float32Array(this.analyser.frequencyBinCount);
        this.prevAudioMag = null;
        this.audioAttachedVideo = this.video;
        return true;
      } catch (_) {
        this.audioDisabledForVideo = true;
        return false;
      }
    }

    sampleAudio() {
      if (!this.ensureAudioAnalyser() || !this.analyser) {
        return { rms: 0, flux: 0, active: false };
      }
      if (this.audioCtx && this.audioCtx.state === 'suspended') {
        this.audioCtx.resume().catch(() => {});
        return { rms: 0, flux: 0, active: false };
      }

      this.analyser.getFloatTimeDomainData(this.audioTimeBuf);
      let sumSq = 0;
      for (let i = 0; i < this.audioTimeBuf.length; i++) {
        const s = this.audioTimeBuf[i];
        sumSq += s * s;
      }
      // Normalize out Bilibili's player volume slider (captureStream scales audio by video.volume)
      const volScale = Math.max(0.08, (this.video && typeof this.video.volume === 'number') ? this.video.volume : 1.0);
      const rms = Math.sqrt(sumSq / this.audioTimeBuf.length) / volScale;

      if (rms < 1e-5) {
        this.audioSilentStreak++;
        if (this.audioSilentStreak > 24) {
          return { rms: 0, flux: 0, active: false };
        }
      } else {
        this.audioSilentStreak = 0;
      }

      this.analyser.getFloatFrequencyData(this.audioFreqBuf);
      const bins = this.audioFreqBuf.length;
      const curMag = new Float32Array(bins);
      let fluxSum = 0;
      for (let k = 0; k < bins; k++) {
        const db = this.audioFreqBuf[k];
        const mag = db > -110 ? Math.pow(10, db / 20) / volScale : 0;
        curMag[k] = mag;
        if (this.prevAudioMag) {
          const diff = mag - this.prevAudioMag[k];
          if (diff > 0) fluxSum += diff;
        }
      }
      this.prevAudioMag = curMag;
      // Scale Web Audio fftSize=1024 positive flux to match calibrated 0.02..0.25 range
      const flux = (fluxSum / bins) * 420.0;
      return { rms, flux, active: true };
    }

    applyBrightnessFilter(metrics) {
      if (!this.filterTarget) return;
      if (!this.config.enabled || !this.config.autoBrightness || this.compareOriginal) {
        this.clearVideoFilter();
        return;
      }

      const g = metrics.gamma;
      const b = metrics.brightness;
      const c = metrics.contrast;
      const s = metrics.saturate;

      // Skip filter altogether on bright daylight scenes (zero compositor cost!)
      if (g <= 1.015 && b <= 1.015 && c <= 1.015 && s <= 1.015) {
        this.clearVideoFilter();
        return;
      }

      const parts = [];
      if (this.config.brightnessMode === 'cinema' && g > 1.015 && this.feFuncR) {
        const exp = Math.round((1.0 / g) * 1000) / 1000;
        if (Math.abs(exp - this.lastGammaExponent) > 0.005) {
          const expStr = exp.toFixed(3);
          this.feFuncR.setAttribute('exponent', expStr);
          this.feFuncG.setAttribute('exponent', expStr);
          this.feFuncB.setAttribute('exponent', expStr);
          this.lastGammaExponent = exp;
        }
        parts.push(`url(#${SVG_FILTER_ID})`);
      }

      if (b > 1.01) parts.push(`brightness(${b.toFixed(3)})`);
      if (c > 1.01) parts.push(`contrast(${c.toFixed(3)})`);
      if (s > 1.01) parts.push(`saturate(${s.toFixed(3)})`);

      const filterStr = parts.join(' ');
      if (filterStr !== this.lastFilterStr) {
        this.filterTarget.style.filter = filterStr;
        this.lastFilterStr = filterStr;
      }
    }

    clearVideoFilter() {
      if (this.filterTarget && this.lastFilterStr !== '') {
        this.filterTarget.style.filter = '';
        this.lastFilterStr = '';
      }
    }

    applyPlaybackRate(rate) {
      if (!this.video) return;
      const clamped = clamp(Math.round(rate * 20) / 20, 0.25, 4.0);
      if (Math.abs(this.video.playbackRate - clamped) < 0.025) return;
      this.lastSetRate = clamped;
      this.lastSetRateAt = Date.now();
      try {
        this.video.playbackRate = clamped;
        this.video.defaultPlaybackRate = clamped;
      } catch (_) {}
    }

    tick() {
      // Detect SPA navigation or part change (?p=1 -> ?p=2)
      if (location.href !== this.lastUrl) {
        this.lastUrl = location.href;
        this.manualSpeedOverride = false;
        this.engine.onSeekOrPartChange();
      }

      if (!this.video || !document.contains(this.video)) {
        this.attachToPlayer();
      } else if (!this.ctrlBtnEl || !document.contains(this.ctrlBtnEl)) {
        this.ensureControlBarButton();
      }

      if (!this.video || !this.config.enabled) {
        this.clearVideoFilter();
        this.updateHud();
        this.scheduleNextTick(500);
        return;
      }

      if (this.video.paused || this.video.ended || (this.video.readyState !== undefined && this.video.readyState < 2)) {
        this.updateHud();
        this.scheduleNextTick(350);
        return;
      }

      // Draw video frame into 64x36 offscreen canvas (raw decoded pixels — unaffected by CSS filters!)
      let rgba = null;
      try {
        const src = this.drawSource || this.video;
        const sw = src.videoWidth || src.width || 0;
        const sh = src.videoHeight || src.height || 0;
        if (sw > 0 && sh > 0) {
          this.ctx.drawImage(src, 0, 0, this.canvas.width, this.canvas.height);
          rgba = this.ctx.getImageData(0, 0, this.canvas.width, this.canvas.height).data;
        }
      } catch (_) {
        // Cross-origin fallback (rare on Bilibili MSE blob streams)
        rgba = null;
      }

      if (rgba) {
        const audioSample = this.sampleAudio();
        const metrics = this.engine.processFrame(
          rgba,
          this.video.currentTime || 0,
          audioSample,
          this.video.playbackRate || 1.0
        );

        this.applyBrightnessFilter(metrics);

        if (this.config.autoSpeed && !this.manualSpeedOverride && !this.rightArrowHeld) {
          this.applyPlaybackRate(metrics.curSpeed);
        }
      }

      this.updateHud();

      // Dynamic interval so sampling stays ~4 Hz in MEDIA time (e.g., ~150ms wall-clock at 1.65x)
      const rate = (this.video && this.video.playbackRate) || 1.0;
      const nextMs = clamp(Math.round(250 / Math.max(rate, 0.5)), 90, 260);
      this.scheduleNextTick(nextMs);
    }

    scheduleNextTick(ms) {
      if (this.loopTimer) clearTimeout(this.loopTimer);
      this.loopTimer = setTimeout(() => this.tick(), ms);
    }

    // ==================== In-Player UI (HUD + Control Bar Button + Quick Popover) ====================

    ensureHud() {
      if (!this.playerContainer) return;
      if (this.hudEl && this.playerContainer.contains(this.hudEl)) return;

      const hud = document.createElement('div');
      hud.className = 'bili-cinema-hud';
      hud.innerHTML = `
        <span class="bc-dot"></span>
        <span class="bc-scene">待机</span>
        <span class="bc-sep">·</span>
        <span class="bc-speed">1.00×</span>
        <span class="bc-sep bc-b-sep">·</span>
        <span class="bc-bright">亮度正常</span>
        <span class="bc-resume" style="display:none;">恢复自动</span>
      `;
      hud.title = 'BiliCinema Auto (点击切换快速面板 · Alt+C 原画对比 · Alt+H 隐藏)';
      hud.addEventListener('click', (e) => {
        e.stopPropagation();
        if (e.target && e.target.classList.contains('bc-resume')) {
          this.manualSpeedOverride = false;
          this.showToast('已恢复自动倍速');
          this.updateHud();
          return;
        }
        this.togglePanel(undefined, hud);
      });

      this.playerContainer.appendChild(hud);
      this.hudEl = hud;
      this.ensurePanel();
    }

    ensureControlBarButton() {
      const rightBar = document.querySelector('.bpx-player-control-bottom-right');
      if (!rightBar) return;
      if (this.ctrlBtnEl && rightBar.contains(this.ctrlBtnEl)) return;

      const btn = document.createElement('div');
      btn.className = 'bpx-player-ctrl-btn bili-cinema-ctrl-btn';
      btn.setAttribute('role', 'button');
      btn.setAttribute('aria-label', 'BiliCinema 自动调亮与智能变速');
      btn.innerHTML = `<span class="bc-ctrl-label">智影</span>`;
      btn.title = 'BiliCinema Auto — 自动调亮 & 智能变速 (Alt+A 开关)';
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.togglePanel(undefined, btn);
      });

      // Insert right beside Bilibili's own playback rate / quality controls
      const rateBtn = rightBar.querySelector('.bpx-player-ctrl-playbackrate');
      if (rateBtn && rateBtn.parentElement === rightBar) {
        rightBar.insertBefore(btn, rateBtn);
      } else {
        rightBar.prepend(btn);
      }
      this.ctrlBtnEl = btn;
    }

    getPanelHost() {
      return document.fullscreenElement || document.webkitFullscreenElement || document.body || document.documentElement;
    }

    ensurePanel() {
      const host = this.getPanelHost();
      if (!host) return;
      if (this.panelEl) {
        if (this.panelEl.parentElement !== host) {
          host.appendChild(this.panelEl);
        }
        return;
      }

      const panel = document.createElement('div');
      panel.className = 'bili-cinema-panel';
      panel.style.display = 'none';
      panel.innerHTML = `
        <div class="bc-panel-header">
          <div class="bc-panel-title">BiliCinema 智影</div>
          <div class="bc-panel-actions">
            <button type="button" class="bc-mini-btn" data-act="compare" title="按住或点击对比原画 (Alt+C)">原画对比</button>
            <button type="button" class="bc-mini-btn bc-close" data-act="close">×</button>
          </div>
        </div>
        <div class="bc-panel-toggles">
          <label class="bc-chip"><input type="checkbox" data-key="enabled"> 总开关</label>
          <label class="bc-chip"><input type="checkbox" data-key="autoBrightness"> 自动调亮</label>
          <label class="bc-chip"><input type="checkbox" data-key="autoSpeed"> 智能变速</label>
          <label class="bc-chip"><input type="checkbox" data-key="showHud"> 悬浮胶囊</label>
        </div>
        <div class="bc-panel-row">
          <span>场景预设</span>
          <select data-act="preset">
            <option value="">自定义参数</option>
            ${Object.entries(PRESETS).map(([k, v]) => `<option value="${k}">${v.label}</option>`).join('')}
          </select>
        </div>
        <div class="bc-panel-grid">
          <div class="bc-panel-row">
            <span>文戏倍速 <strong data-val="dialogueSpeed">1.65×</strong></span>
            <input type="range" min="1.2" max="2.5" step="0.05" data-key="dialogueSpeed">
          </div>
          <div class="bc-panel-row">
            <span>动作戏倍速 <strong data-val="actionSpeed">1.00×</strong></span>
            <input type="range" min="0.75" max="1.25" step="0.05" data-key="actionSpeed">
          </div>
          <div class="bc-panel-row">
            <span>目标亮度 <strong data-val="targetLuma">84</strong></span>
            <input type="range" min="50" max="115" step="2" data-key="targetLuma">
          </div>
          <div class="bc-panel-row">
            <span>暗部上限 <strong data-val="maxGamma">1.65</strong></span>
            <input type="range" min="1.1" max="2.0" step="0.05" data-key="maxGamma">
          </div>
        </div>
        <div class="bc-panel-grid">
          <div class="bc-panel-row">
            <span>调亮模式</span>
            <select data-key="brightnessMode">
              <option value="cinema">影院暗部提亮</option>
              <option value="native">纯亮度 (B站风格)</option>
            </select>
          </div>
          <div class="bc-panel-row">
            <span>动作灵敏度</span>
            <select data-key="sensitivity">
              <option value="low">低（更稳）</option>
              <option value="normal">标准（推荐）</option>
              <option value="high">高（更敏感）</option>
            </select>
          </div>
        </div>
        <div class="bc-panel-meter">
          <div class="bc-meter-head">
            <span>动作活跃度</span>
            <span class="bc-meter-text">0% · 纯视觉</span>
          </div>
          <div class="bc-meter-track"><div class="bc-meter-fill"></div></div>
          <div class="bc-meter-sub">原画亮度 Y: 0 · Gamma 1.00 · 亮度 100%</div>
        </div>
        <div class="bc-panel-hint">Alt+A 开关 · Alt+B 亮度 · Alt+S 倍速 · Alt+C 原画对比 · Alt+H 胶囊</div>
      `;

      panel.addEventListener('click', (e) => e.stopPropagation());
      panel.addEventListener('mousedown', (e) => e.stopPropagation());
      panel.addEventListener('keydown', (e) => e.stopPropagation());

      panel.querySelector('[data-act="close"]').addEventListener('click', () => this.togglePanel(false));
      const cmpBtn = panel.querySelector('[data-act="compare"]');
      cmpBtn.addEventListener('click', () => {
        this.compareOriginal = !this.compareOriginal;
        cmpBtn.classList.toggle('is-active', this.compareOriginal);
        this.applyBrightnessFilter(this.engine.metrics);
        this.updateHud();
      });

      panel.querySelector('[data-act="preset"]').addEventListener('change', (e) => {
        const key = e.target.value;
        if (key && PRESETS[key]) {
          const { label, ...vals } = PRESETS[key];
          this.saveConfig(vals);
          this.showToast(`已切换预设：${label}`);
        }
      });

      panel.querySelectorAll('input[data-key], select[data-key]').forEach((el) => {
        el.addEventListener('input', () => {
          const key = el.dataset.key;
          let val;
          if (el.type === 'checkbox') val = el.checked;
          else if (el.type === 'range') val = parseFloat(el.value);
          else val = el.value;
          this.saveConfig({ [key]: val });
        });
      });

      host.appendChild(panel);
      this.panelEl = panel;
      this.syncPanelControls();
    }

    positionPanel(anchorEl) {
      if (!this.panelEl || !this.panelOpen) return;
      const margin = 12;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const anchor = anchorEl || this.lastPanelAnchor || this.ctrlBtnEl || this.hudEl;
      const panelRect = this.panelEl.getBoundingClientRect();
      const pw = panelRect.width || 332;
      const ph = panelRect.height || 360;

      let left = vw - pw - margin;
      let top = vh - ph - 64;

      if (anchor && document.contains(anchor)) {
        const r = anchor.getBoundingClientRect();
        if (r.width > 0 || r.height > 0) {
          left = r.right - pw;
          const spaceAbove = r.top - margin;
          const spaceBelow = vh - r.bottom - margin;
          if (spaceAbove >= ph + 10 || spaceAbove >= spaceBelow) {
            top = r.top - ph - 10;
          } else {
            top = r.bottom + 10;
          }
        }
      }

      left = clamp(left, margin, Math.max(margin, vw - pw - margin));
      top = clamp(top, margin, Math.max(margin, vh - ph - margin));

      this.panelEl.style.left = `${Math.round(left)}px`;
      this.panelEl.style.top = `${Math.round(top)}px`;
    }

    togglePanel(force, anchorEl) {
      this.ensurePanel();
      if (!this.panelEl) return;
      this.panelOpen = typeof force === 'boolean' ? force : !this.panelOpen;
      if (anchorEl) this.lastPanelAnchor = anchorEl;
      this.panelEl.style.display = this.panelOpen ? 'block' : 'none';
      if (this.panelOpen) {
        this.syncPanelControls();
        this.positionPanel(anchorEl);
      }
    }

    syncPanelControls() {
      if (!this.panelEl) return;
      this.panelEl.querySelectorAll('input[data-key], select[data-key]').forEach((el) => {
        const key = el.dataset.key;
        const val = this.config[key];
        if (el.type === 'checkbox') el.checked = Boolean(val);
        else el.value = String(val);
      });
      const setVal = (k, txt) => {
        const el = this.panelEl.querySelector(`[data-val="${k}"]`);
        if (el) el.textContent = txt;
      };
      setVal('dialogueSpeed', `${Number(this.config.dialogueSpeed).toFixed(2)}×`);
      setVal('actionSpeed', `${Number(this.config.actionSpeed).toFixed(2)}×`);
      setVal('targetLuma', `${Math.round(this.config.targetLuma)}`);
      setVal('maxGamma', `${Number(this.config.maxGamma).toFixed(2)}`);
    }

    updateHud() {
      const m = this.engine.metrics;
      if (this.ctrlBtnEl) {
        this.ctrlBtnEl.classList.toggle('is-active', this.config.enabled);
        this.ctrlBtnEl.classList.toggle('is-action', this.config.enabled && this.config.autoSpeed && m.sceneState === 'action' && !this.manualSpeedOverride);
      }

      if (this.hudEl) {
        this.hudEl.style.display = (this.config.showHud && this.config.enabled) ? 'inline-flex' : 'none';
        const dot = this.hudEl.querySelector('.bc-dot');
        const sceneEl = this.hudEl.querySelector('.bc-scene');
        const speedEl = this.hudEl.querySelector('.bc-speed');
        const brightEl = this.hudEl.querySelector('.bc-bright');
        const resumeEl = this.hudEl.querySelector('.bc-resume');

        const isAction = m.sceneState === 'action';
        dot.className = 'bc-dot ' + (this.manualSpeedOverride ? 'is-manual' : (isAction ? 'is-action' : 'is-dialogue'));

        if (!this.config.autoSpeed) {
          sceneEl.textContent = '定速';
          speedEl.textContent = `${(this.video ? this.video.playbackRate : 1).toFixed(2)}×`;
          resumeEl.style.display = 'none';
        } else if (this.manualSpeedOverride) {
          sceneEl.textContent = '手动';
          speedEl.textContent = `${this.manualRate.toFixed(2)}×`;
          resumeEl.style.display = 'inline';
        } else {
          sceneEl.textContent = isAction ? '动作' : '文戏';
          speedEl.textContent = `${m.curSpeed.toFixed(2)}×`;
          resumeEl.style.display = 'none';
        }

        if (this.compareOriginal) {
          brightEl.textContent = '原画对比';
        } else if (!this.config.autoBrightness) {
          brightEl.textContent = '亮度关';
        } else if (m.gamma <= 1.02 && m.brightness <= 1.02) {
          brightEl.textContent = '亮度正常';
        } else if (this.config.brightnessMode === 'native') {
          brightEl.textContent = `亮度 ${Math.round(m.brightness * 100)}%`;
        } else {
          const pct = Math.round(((m.gamma - 1) * 75 + (m.brightness - 1) * 100));
          brightEl.textContent = `暗部+${pct}%`;
        }
      }

      if (this.panelEl && this.panelOpen) {
        const pct = Math.round(clamp(m.actionScore * 100, 0, 100));
        const fill = this.panelEl.querySelector('.bc-meter-fill');
        const text = this.panelEl.querySelector('.bc-meter-text');
        const sub = this.panelEl.querySelector('.bc-meter-sub');
        if (fill) {
          fill.style.width = `${pct}%`;
          fill.classList.toggle('is-action', m.sceneState === 'action');
        }
        if (text) {
          text.textContent = `${pct}% · ${m.sceneState === 'action' ? '动作戏' : '文戏'} · ${m.audioActive ? '音视融合' : '纯视觉'}`;
        }
        if (sub) {
          sub.textContent = `原画 Y=${m.meanY} (中位 ${m.p50Y}) · γ=${m.gamma.toFixed(2)} · 亮度 ${Math.round(m.brightness * 100)}% · 切镜 ${m.cutsPer10s}/10s`;
        }
      }
    }

    showToast(msg) {
      if (!this.playerContainer) return;
      let toast = this.playerContainer.querySelector('.bili-cinema-toast');
      if (!toast) {
        toast = document.createElement('div');
        toast.className = 'bili-cinema-toast';
        this.playerContainer.appendChild(toast);
      }
      toast.textContent = msg;
      toast.classList.add('is-show');
      if (this.toastTimer) clearTimeout(this.toastTimer);
      this.toastTimer = setTimeout(() => toast.classList.remove('is-show'), 2200);
    }

    // ==================== Global Events & Popup Messaging ====================

    bindGlobalEvents() {
      // Reparent panel cleanly when entering/exiting fullscreen & keep clamped inside viewport
      const onViewportChange = () => {
        if (this.panelEl) {
          this.ensurePanel();
          if (this.panelOpen) this.positionPanel();
        }
      };
      document.addEventListener('fullscreenchange', onViewportChange);
      document.addEventListener('webkitfullscreenchange', onViewportChange);
      window.addEventListener('resize', onViewportChange, { passive: true });
      window.addEventListener('scroll', onViewportChange, { passive: true });

      // Close quick panel when clicking outside it
      document.addEventListener('mousedown', (e) => {
        if (!this.panelOpen || !this.panelEl) return;
        const t = e.target;
        if (this.panelEl.contains(t)) return;
        if (this.ctrlBtnEl && this.ctrlBtnEl.contains(t)) return;
        if (this.hudEl && this.hudEl.contains(t)) return;
        this.togglePanel(false);
      }, true);

      // Respect Bilibili's native long-press Right-Arrow (2x/3x speed)
      window.addEventListener('keydown', (e) => {
        if (e.target && /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) return;

        if (e.key === 'ArrowRight') {
          if (e.repeat) {
            this.rightArrowHeld = true;
          } else if (!this.rightArrowTimer) {
            this.rightArrowTimer = setTimeout(() => {
              this.rightArrowHeld = true;
            }, 220);
          }
          return;
        }

        if (!e.altKey || e.ctrlKey || e.metaKey) return;
        const k = e.key.toLowerCase();
        if (k === 'a') {
          e.preventDefault();
          this.saveConfig({ enabled: !this.config.enabled });
          this.showToast(this.config.enabled ? 'BiliCinema 已开启' : 'BiliCinema 已关闭');
        } else if (k === 'b') {
          e.preventDefault();
          this.saveConfig({ autoBrightness: !this.config.autoBrightness });
          this.showToast(this.config.autoBrightness ? '自动调亮：开' : '自动调亮：关');
        } else if (k === 's') {
          e.preventDefault();
          if (this.manualSpeedOverride) {
            this.manualSpeedOverride = false;
            this.showToast('已恢复自动倍速');
            this.updateHud();
          } else {
            this.saveConfig({ autoSpeed: !this.config.autoSpeed });
            this.showToast(this.config.autoSpeed ? '智能变速：开' : '智能变速：关');
          }
        } else if (k === 'h') {
          e.preventDefault();
          this.saveConfig({ showHud: !this.config.showHud });
        } else if (k === 'c') {
          e.preventDefault();
          if (!this.compareOriginal) {
            this.compareOriginal = true;
            this.applyBrightnessFilter(this.engine.metrics);
            this.updateHud();
          }
        }
      }, true);

      window.addEventListener('keyup', (e) => {
        if (e.key === 'ArrowRight') {
          if (this.rightArrowTimer) {
            clearTimeout(this.rightArrowTimer);
            this.rightArrowTimer = null;
          }
          if (this.rightArrowHeld) {
            this.rightArrowHeld = false;
            // Restore engine speed gently after long-press release
            setTimeout(() => {
              if (!this.manualSpeedOverride && this.config.enabled && this.config.autoSpeed) {
                this.applyPlaybackRate(this.engine.metrics.curSpeed);
              }
            }, 120);
          }
        }
        if (e.key.toLowerCase() === 'c' && this.compareOriginal) {
          this.compareOriginal = false;
          this.applyBrightnessFilter(this.engine.metrics);
          this.updateHud();
        }
      }, true);

      // Sync config if changed in popup or another tab
      try {
        if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.onChanged) {
          chrome.storage.onChanged.addListener((changes, area) => {
            if (area === 'sync' && changes[STORAGE_KEY] && changes[STORAGE_KEY].newValue) {
              this.config = Object.assign({}, DEFAULT_CONFIG, changes[STORAGE_KEY].newValue);
              this.engine.updateConfig(this.config);
              this.onConfigChanged(changes[STORAGE_KEY].newValue);
            }
          });
        }
      } catch (_) {}
    }

    bindChromeMessages() {
      try {
        if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.onMessage) return;
        chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
          if (!msg || !msg.type) return;
          if (msg.type === 'GET_STATUS') {
            sendResponse({
              ok: true,
              hasVideo: Boolean(this.video),
              config: this.config,
              metrics: this.engine.metrics,
              manualSpeedOverride: this.manualSpeedOverride,
              manualRate: this.manualRate,
              compareOriginal: this.compareOriginal,
              playbackRate: this.video ? this.video.playbackRate : 1.0
            });
            return true;
          }
          if (msg.type === 'UPDATE_CONFIG') {
            this.saveConfig(msg.payload || {});
            sendResponse({ ok: true, config: this.config });
            return true;
          }
          if (msg.type === 'RESUME_AUTO_SPEED') {
            this.manualSpeedOverride = false;
            this.updateHud();
            sendResponse({ ok: true });
            return true;
          }
          if (msg.type === 'TOGGLE_COMPARE') {
            this.compareOriginal = Boolean(msg.value);
            this.applyBrightnessFilter(this.engine.metrics);
            this.updateHud();
            sendResponse({ ok: true, compareOriginal: this.compareOriginal });
            return true;
          }
        });
      } catch (_) {}
    }

    startDomObserver() {
      const obs = new MutationObserver(() => {
        if (!this.video || !document.contains(this.video) || !this.ctrlBtnEl || !document.contains(this.ctrlBtnEl)) {
          this.attachToPlayer();
        }
      });
      obs.observe(document.documentElement, { childList: true, subtree: true });
    }
  }

  window.__biliCinemaController = new BiliCinemaController();
})();
