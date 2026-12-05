/* Popup: renders the persisted state and sends user commands to the background worker.
 * The countdown is computed from stored timestamps every second, never from a running timer, so closing and
 * reopening the popup (or restarting the browser) always shows the correct remaining time. */
(function () {
  'use strict';
  const { PHASE, MSG, REASON_TEXT, fmt } = CAR;
  const $ = (id) => document.getElementById(id);
  const RING = 339.292;

  let state = CAR.machine.initialState();
  let settings = CAR.sanitizeSettings(null);
  let claudeTab = null; // { id, path } for the active tab if it is a Claude tab

  const ERRORS = {
    'wrong-conversation': 'Open the conversation that was scheduled, then try again.',
    'no-claude-tab': 'Open a claude.ai conversation tab first.',
    'no-content-script': 'Reload the Claude tab once so the extension can attach to it.',
    'ambiguous-meridiem': 'Add am or pm, for example 3:45pm.',
    'no-time-found': 'Could not read a time. Try 3:45pm or in 45 minutes.',
    'invalid-time': 'That time is not valid.',
    'too-far': 'That is more than 8 days away.',
    'unsupported-timezone': 'That time uses a different time zone than this browser.',
    'missing-time': 'Add a time of day.',
    empty: 'Enter a reset time first.'
  };

  const pathOf = (url) => {
    try {
      const u = new URL(url);
      return CAR.ALLOWED_ORIGINS.includes(u.origin) ? u.pathname.replace(/\/+$/, '') || '/' : null;
    } catch (_) {
      return null;
    }
  };

  function notice(text, kind) {
    const el = $('notice');
    if (!text) {
      el.hidden = true;
      return;
    }
    el.textContent = text;
    el.className = 'notice' + (kind ? ' ' + kind : '');
    el.hidden = false;
  }

  const send = async (msg) => {
    try {
      return (await chrome.runtime.sendMessage(msg)) || { ok: false, error: 'no-response' };
    } catch (e) {
      return { ok: false, error: 'no-response' };
    }
  };

  async function findClaudeTab() {
    try {
      const [t] = await chrome.tabs.query({ active: true, currentWindow: true });
      const p = t && t.url ? pathOf(t.url) : null;
      claudeTab = p ? { id: t.id, path: p } : null;
    } catch (_) {
      claudeTab = null;
    }
  }

  function view() {
    const s = state.schedule;
    const now = Date.now();
    const v = { phase: PHASE.IDLE, title: '', sub: '', word: '', label: '', facts: [] };
    if (!settings.enabled) {
      Object.assign(v, { title: 'Auto-Resume is off', sub: 'Turn it on to watch Claude.ai for session limits.', word: 'Off' });
      return v;
    }
    switch (state.phase) {
      case PHASE.WAITING:
        v.phase = PHASE.WAITING;
        v.title = 'Waiting for reset';
        v.sub = 'Session limit detected.';
        if (s && s.tabLost) v.sub = 'Session limit detected. The tab was closed; reopen the conversation to keep this schedule.';
        break;
      case PHASE.RESUMING:
        Object.assign(v, { phase: PHASE.RESUMING, title: 'Attempting to resume', sub: 'Typing and submitting the continuation prompt.', word: 'Sending' });
        break;
      case PHASE.VERIFYING:
        Object.assign(v, { phase: PHASE.VERIFYING, title: 'Prompt submitted', sub: 'Waiting for Claude to start responding.', word: 'Sent' });
        break;
      case PHASE.RESUMED:
        Object.assign(v, {
          phase: PHASE.RESUMED,
          title: 'Successfully resumed',
          sub: state.last ? 'Last resumed at ' + fmt.clockSeconds(state.last.at) + '.' : 'Claude is responding.',
          word: 'Done'
        });
        break;
      case PHASE.ATTENTION:
        Object.assign(v, {
          phase: PHASE.ATTENTION,
          title: 'Needs your attention',
          sub: (state.last && REASON_TEXT[state.last.reason]) || 'Check your Claude tab.',
          word: 'Check'
        });
        break;
      default:
        if (!settings.monitoring) Object.assign(v, { title: 'Monitoring paused', sub: 'Press Start monitoring to watch for session limits.', word: 'Paused' });
        else {
          Object.assign(v, { title: 'Monitoring Claude.ai', sub: 'No active session limit detected.', word: 'Ready' });
          if (state.last && state.last.kind === 'cancelled') v.sub = REASON_TEXT[state.last.reason] || 'Cancelled.';
        }
    }
    if (s && state.phase !== PHASE.IDLE && state.phase !== PHASE.RESUMED) {
      if (!s.manual) v.facts.push(['Reset time', fmt.clock(s.resetAt)]);
      if (state.phase === PHASE.WAITING) v.facts.push(['Resumes at', fmt.clockSeconds(CAR.machine.fireAt(s, settings))]);
      if (!s.manual) v.facts.push(['Attempt', Math.min(s.attempt || 1, settings.maxAttempts) + ' of ' + settings.maxAttempts]);
    }
    return v;
  }

  function renderCountdown() {
    const s = state.schedule;
    const now = Date.now();
    const time = $('countdown');
    const label = $('dialLabel');
    const ring = $('ring');
    if (settings.enabled && state.phase === PHASE.WAITING && s) {
      const fa = CAR.machine.fireAt(s, settings);
      const target = now < s.resetAt ? s.resetAt : fa;
      time.textContent = fmt.duration(target - now);
      time.classList.remove('word');
      label.textContent = now < s.resetAt ? 'Time remaining' : 'Safety delay';
      const total = Math.max(1, fa - s.detectedAt);
      const frac = Math.min(1, Math.max(0, (now - s.detectedAt) / total));
      ring.style.strokeDashoffset = String(RING * (1 - frac));
    }
  }

  function render() {
    const v = view();
    $('status').dataset.phase = v.phase;
    $('title').textContent = v.title;
    $('sub').textContent = v.sub;
    const active = settings.enabled && state.phase === PHASE.WAITING && state.schedule;
    const time = $('countdown');
    if (!active) {
      time.textContent = v.word;
      time.classList.add('word');
      $('dialLabel').textContent = '';
      $('ring').style.strokeDashoffset = '';
    }
    const facts = $('facts');
    facts.replaceChildren();
    for (const [k, val] of v.facts) {
      const row = document.createElement('div');
      const dt = document.createElement('dt');
      const dd = document.createElement('dd');
      dt.textContent = k;
      dd.textContent = val;
      row.append(dt, dd);
      facts.append(row);
    }
    renderCountdown();

    $('enabled').checked = settings.enabled;
    const hasSchedule = !!state.schedule && [PHASE.WAITING, PHASE.RESUMING, PHASE.VERIFYING, PHASE.ATTENTION].includes(state.phase);
    const busy = state.phase === PHASE.RESUMING || state.phase === PHASE.VERIFYING;
    $('resumeNow').disabled = !settings.enabled || busy || !(hasSchedule || claudeTab);
    $('cancel').hidden = !hasSchedule;
    $('toggleMonitor').textContent = settings.monitoring ? 'Stop monitoring' : 'Start monitoring';
    $('toggleMonitor').disabled = !settings.enabled;
    $('test').disabled = !claudeTab;
    $('selfTest').disabled = !claudeTab;
    $('manualGo').disabled = !settings.enabled || !claudeTab;
  }

  async function refresh() {
    [state, settings] = await Promise.all([CAR.storage.getState(), CAR.storage.getSettings()]);
    CAR.applyTheme(settings.theme);
    render();
  }

  function describeTest(r) {
    if (!r || !r.ok) return 'Could not reach this tab. Reload the Claude tab once and try again.';
    const lines = [];
    lines.push('Page: ' + r.path);
    lines.push('Monitoring: ' + (r.monitoring ? 'on' : 'off'));
    lines.push('Message box found: ' + (r.composerFound ? 'yes' : 'no'));
    lines.push('Claude generating: ' + (r.generating ? 'yes' : 'no'));
    if (r.found && r.best) {
      lines.push('');
      lines.push('Limit notice: FOUND (score ' + r.best.score + ')');
      lines.push('Text: ' + r.best.text);
      const p = r.best.parsed;
      if (p && p.ok) lines.push('Reset time: ' + fmt.clock(p.resetAt) + ' (' + fmt.duration(p.resetAt - Date.now()) + ' from now)' + (p.confidence === 'low' ? ' - low confidence, will not auto-schedule' : ''));
      else lines.push('Reset time: could not be read (' + ((p && p.reason) || 'unknown') + ')');
    } else {
      lines.push('');
      lines.push('Limit notice: not found');
      if (r.rejected && r.rejected.length) {
        lines.push('Closest text that was ignored:');
        for (const c of r.rejected) lines.push('- "' + c.text + '" (score ' + c.score + ')');
      }
    }
    return lines.join('\n');
  }

  async function init() {
    $('version').textContent = 'v' + chrome.runtime.getManifest().version;
    await findClaudeTab();
    await refresh();
    requestAnimationFrame(() => requestAnimationFrame(() => document.documentElement.classList.remove('preload')));

    $('enabled').addEventListener('change', (e) => CAR.storage.setSettings({ enabled: e.target.checked }));
    $('toggleMonitor').addEventListener('click', () => CAR.storage.setSettings({ monitoring: !settings.monitoring }));
    $('openOptions').addEventListener('click', (e) => {
      e.preventDefault();
      chrome.runtime.openOptionsPage();
    });
    $('cancel').addEventListener('click', async () => {
      await send({ type: MSG.CANCEL });
      notice('Scheduled resume cancelled.', 'ok');
    });
    $('reset').addEventListener('click', async () => {
      await send({ type: MSG.RESET });
      $('testResult').hidden = true;
      notice('Status reset.', 'ok');
    });
    $('resumeNow').addEventListener('click', async () => {
      notice('Resuming…');
      const r = await send({ type: MSG.RESUME_NOW, tabId: claudeTab && claudeTab.id, path: claudeTab && claudeTab.path });
      if (!r.ok) notice(ERRORS[r.error] || 'Could not start the resume.', 'error');
      else notice('');
    });
    $('test').addEventListener('click', async () => {
      const out = $('testResult');
      try {
        const r = await chrome.tabs.sendMessage(claudeTab.id, { type: MSG.TEST_DETECTION }, { frameId: 0 });
        out.textContent = describeTest(r);
      } catch (_) {
        out.textContent = describeTest(null);
      }
      out.hidden = false;
    });
    $('selfTest').addEventListener('click', async () => {
      const out = $('testResult');
      out.textContent = 'Checking…';
      out.hidden = false;
      try {
        const r = await chrome.tabs.sendMessage(claudeTab.id, { type: MSG.SELF_TEST }, { frameId: 0 });
        const yn = (v) => (v ? 'yes' : 'no');
        const lines = ['Message box found: ' + yn(r.composerFound)];
        if (r.composer) lines.push('Type: <' + r.composer.tag + '> role=' + r.composer.role + ' contenteditable=' + r.composer.contenteditable);
        lines.push('Send button found: ' + yn(r.sendButtonFound));
        if (r.skipped) lines.push('Typing test skipped: ' + r.skipped + '.');
        else if (r.composerFound) {
          lines.push('Text accepted by the box: ' + yn(r.inserted));
          const reaction = {
            changed: 'yes (Send became available after typing, so the page registered the text)',
            inconclusive: 'INCONCLUSIVE (Send was already enabled before typing, so this cannot prove anything)',
            none: 'NO (Send stayed disabled)',
            'no-button': 'INCONCLUSIVE (no Send button found)'
          }[r.sendReaction] || 'unknown';
          lines.push('Send button reacted: ' + reaction);
          lines.push('Test character removed: ' + yn(r.cleared));
          lines.push('Nothing was sent.');
          if (!r.inserted || r.sendReaction === 'none') lines.push('', 'Auto-resume is NOT safe to rely on on this page: the editor did not register typed text. Please report this.');
          else if (r.sendReaction !== 'changed') lines.push('', 'Not proven. Run the live scheduled-continuation test from the README before relying on auto-resume.');
        }
        out.textContent = lines.join('\n');
      } catch (_) {
        out.textContent = describeTest(null);
      }
    });
    $('manualGo').addEventListener('click', async () => {
      const text = $('manualText').value.trim();
      const r = await send({ type: MSG.MANUAL_SCHEDULE, tabId: claudeTab && claudeTab.id, text });
      if (r.ok) {
        notice('Scheduled for ' + fmt.clock(r.resetAt) + '.', 'ok');
        $('manual').open = false;
      } else notice(ERRORS[r.error] || ERRORS['no-time-found'], 'error');
    });

    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local') refresh();
    });
    setInterval(renderCountdown, 1000);
  }

  init();
})();
