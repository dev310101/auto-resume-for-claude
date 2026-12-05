/* Options page: every control saves immediately to chrome.storage.local. */
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  let settings = CAR.sanitizeSettings(null);
  let savedTimer = null;

  function flashSaved() {
    $('saved').textContent = 'Saved';
    clearTimeout(savedTimer);
    savedTimer = setTimeout(() => ($('saved').textContent = ''), 1800);
  }

  async function save(patch) {
    settings = await CAR.storage.setSettings(patch);
    CAR.applyTheme(settings.theme);
    flashSaved();
  }

  function fill() {
    $('prompt').value = settings.prompt;
    $('count').textContent = settings.prompt.length + ' / ' + CAR.BOUNDS.promptMaxLength;
    $('delay').value = settings.safetyDelaySec;
    $('attempts').value = settings.maxAttempts;
    for (const k of ['autoRetry', 'scheduleOnLoad', 'notifyOnDetect', 'notifyBeforeResume', 'notifyAfterResume']) $(k).checked = settings[k];
    for (const r of document.querySelectorAll('input[name="theme"]')) r.checked = r.value === settings.theme;
    CAR.applyTheme(settings.theme);
  }

  async function renderLog() {
    const list = await CAR.storage.getLog();
    $('log').textContent = list.length
      ? list.map((x) => new Date(x.t).toLocaleString() + '  ' + x.e).join('\n')
      : 'Nothing logged yet.';
  }

  function bindNumber(id, key, bounds) {
    $(id).addEventListener('change', async (e) => {
      const n = Math.round(Number(e.target.value));
      const v = Number.isFinite(n) ? Math.min(bounds[1], Math.max(bounds[0], n)) : settings[key];
      e.target.value = v;
      await save({ [key]: v });
    });
  }

  async function init() {
    settings = await CAR.storage.getSettings();
    fill();
    renderLog();

    let promptTimer = null;
    $('prompt').addEventListener('input', (e) => {
      const text = e.target.value;
      $('count').textContent = text.length + ' / ' + CAR.BOUNDS.promptMaxLength;
      const empty = !text.trim();
      $('promptError').hidden = !empty;
      clearTimeout(promptTimer);
      if (!empty) promptTimer = setTimeout(() => save({ prompt: text }), 500);
    });
    $('defaultPrompt').addEventListener('click', async () => {
      $('promptError').hidden = true;
      await save({ prompt: CAR.DEFAULT_PROMPT });
      fill();
    });
    bindNumber('delay', 'safetyDelaySec', CAR.BOUNDS.safetyDelaySec);
    bindNumber('attempts', 'maxAttempts', CAR.BOUNDS.maxAttempts);
    for (const k of ['autoRetry', 'scheduleOnLoad', 'notifyOnDetect', 'notifyBeforeResume', 'notifyAfterResume']) {
      $(k).addEventListener('change', (e) => save({ [k]: e.target.checked }));
    }
    for (const r of document.querySelectorAll('input[name="theme"]')) {
      r.addEventListener('change', (e) => e.target.checked && save({ theme: e.target.value }));
    }
    $('clearLog').addEventListener('click', async () => {
      await CAR.storage.clearLog();
      renderLog();
    });
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if (changes[CAR.STORAGE_KEYS.log]) renderLog();
    });
  }
  init();
})();
