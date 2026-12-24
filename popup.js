(function () {
  'use strict';

  const { DEFAULT_CONFIG, PRESETS } = window.BiliCinema;
  const STORAGE_KEY = 'biliCinemaConfig_v1';

  let config = Object.assign({}, DEFAULT_CONFIG);
  let activeTabId = null;
  let compareState = false;

  const enabledEl = document.getElementById('enabled');
  const presetSelect = document.getElementById('presetSelect');
  const liveBadge = document.getElementById('liveBadge');
  const liveMetrics = document.getElementById('liveMetrics');
  const scoreWrap = document.getElementById('scoreWrap');
  const compareBtn = document.getElementById('compareBtn');
  const resumeBtn = document.getElementById('resumeBtn');
  const resetBtn = document.getElementById('resetBtn');

  function populatePresets() {
    presetSelect.innerHTML = '<option value="">自定义参数</option>';
    for (const [key, val] of Object.entries(PRESETS)) {
      const opt = document.createElement('option');
      opt.value = key;
      opt.textContent = val.label;
      presetSelect.appendChild(opt);
    }
  }

  function renderConfig() {
    enabledEl.checked = Boolean(config.enabled);
    document.querySelectorAll('input[data-key], select[data-key]').forEach((el) => {
      const key = el.dataset.key;
      const val = config[key];
      if (el.type === 'checkbox') el.checked = Boolean(val);
      else el.value = String(val);
    });

    const setVal = (key, txt) => {
      const el = document.querySelector(`[data-val="${key}"]`);
      if (el) el.textContent = txt;
    };
    setVal('targetLuma', `${Math.round(config.targetLuma)}`);
    setVal('brightnessStrength', `${Math.round(config.brightnessStrength * 100)}%`);
    setVal('maxGamma', `${Number(config.maxGamma).toFixed(2)}`);
    setVal('maxBrightness', `${Math.round(config.maxBrightness * 100)}%`);
    setVal('dialogueSpeed', `${Number(config.dialogueSpeed).toFixed(2)}×`);
    setVal('actionSpeed', `${Number(config.actionSpeed).toFixed(2)}×`);
    setVal('calmHoldSec', `${Number(config.calmHoldSec).toFixed(1)}s`);
  }

  function saveAndPush(partial) {
    config = Object.assign({}, config, partial);
    renderConfig();
    if (chrome.storage && chrome.storage.sync) {
      chrome.storage.sync.set({ [STORAGE_KEY]: config });
    }
    if (activeTabId !== null) {
      chrome.tabs.sendMessage(activeTabId, { type: 'UPDATE_CONFIG', payload: partial }, () => {
        void chrome.runtime.lastError;
      });
    }
  }

  function pollLiveStatus() {
    if (activeTabId === null) return;
    chrome.tabs.sendMessage(activeTabId, { type: 'GET_STATUS' }, (resp) => {
      if (chrome.runtime.lastError || !resp || !resp.ok || !resp.hasVideo) {
        liveBadge.textContent = '当前标签页不是 B 站播放页';
        liveBadge.className = 'live-badge';
        liveMetrics.style.display = 'none';
        scoreWrap.style.display = 'none';
        compareBtn.style.display = 'none';
        resumeBtn.style.display = 'none';
        return;
      }

      const m = resp.metrics;
      compareState = Boolean(resp.compareOriginal);
      compareBtn.style.display = 'inline-block';
      compareBtn.classList.toggle('is-active', compareState);
      compareBtn.textContent = compareState ? '退出对比' : '原画对比';
      resumeBtn.style.display = resp.manualSpeedOverride ? 'inline-block' : 'none';

      liveMetrics.style.display = 'grid';
      scoreWrap.style.display = 'block';

      if (!resp.config.enabled) {
        liveBadge.textContent = '插件已关闭';
        liveBadge.className = 'live-badge';
      } else if (resp.manualSpeedOverride) {
        liveBadge.textContent = `手动倍速 ${Number(resp.manualRate).toFixed(2)}×（自动倍速暂挂）`;
        liveBadge.className = 'live-badge is-manual';
      } else if (m.sceneState === 'action') {
        liveBadge.textContent = '动作戏识别中 · 正常原速';
        liveBadge.className = 'live-badge is-action';
      } else {
        liveBadge.textContent = '文戏识别中 · 智能加速';
        liveBadge.className = 'live-badge is-dialogue';
      }

      document.getElementById('mSpeed').textContent = `${Number(resp.playbackRate || m.curSpeed).toFixed(2)}×`;
      document.getElementById('mLuma').textContent = `Y=${m.meanY}`;
      document.getElementById('mGamma').textContent = m.gamma.toFixed(2);
      document.getElementById('mBright').textContent = `${Math.round(m.brightness * 100)}%`;

      const pct = Math.min(100, Math.max(0, Math.round(m.actionScore * 100)));
      const fill = document.getElementById('mScoreFill');
      fill.style.width = `${pct}%`;
      fill.classList.toggle('is-action', m.sceneState === 'action');
      document.getElementById('mScoreText').textContent =
        `${pct}% · ${m.audioActive ? '音视融合' : '纯视觉'} · 切镜 ${m.cutsPer10s}/10s`;
    });
  }

  function init() {
    populatePresets();

    chrome.storage.sync.get([STORAGE_KEY], (res) => {
      if (res && res[STORAGE_KEY]) {
        config = Object.assign({}, DEFAULT_CONFIG, res[STORAGE_KEY]);
      }
      renderConfig();
    });

    enabledEl.addEventListener('change', () => {
      saveAndPush({ enabled: enabledEl.checked });
    });

    presetSelect.addEventListener('change', () => {
      const k = presetSelect.value;
      if (k && PRESETS[k]) {
        const { label, ...vals } = PRESETS[k];
        saveAndPush(vals);
      }
    });

    document.querySelectorAll('input[data-key], select[data-key]').forEach((el) => {
      el.addEventListener('input', () => {
        const key = el.dataset.key;
        let val;
        if (el.type === 'checkbox') val = el.checked;
        else if (el.type === 'range') val = parseFloat(el.value);
        else val = el.value;
        presetSelect.value = '';
        saveAndPush({ [key]: val });
      });
    });

    compareBtn.addEventListener('click', () => {
      if (activeTabId === null) return;
      compareState = !compareState;
      chrome.tabs.sendMessage(activeTabId, { type: 'TOGGLE_COMPARE', value: compareState }, () => {
        void chrome.runtime.lastError;
        pollLiveStatus();
      });
    });

    resumeBtn.addEventListener('click', () => {
      if (activeTabId === null) return;
      chrome.tabs.sendMessage(activeTabId, { type: 'RESUME_AUTO_SPEED' }, () => {
        void chrome.runtime.lastError;
        pollLiveStatus();
      });
    });

    resetBtn.addEventListener('click', () => {
      presetSelect.value = 'western_dark';
      saveAndPush(Object.assign({}, DEFAULT_CONFIG));
    });

    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      if (tabs && tabs[0] && tabs[0].id !== undefined) {
        activeTabId = tabs[0].id;
        pollLiveStatus();
        setInterval(pollLiveStatus, 500);
      }
    });
  }

  init();
})();
