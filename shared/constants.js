/* Shared constants, defaults and small helpers.
 * Loaded by content scripts, the service worker (importScripts), the popup and the options page.
 * Classic script (no ES modules) so the same file works everywhere; also require()-able from Node tests. */
(function (root) {
  'use strict';
  const CAR = (root.CAR = root.CAR || {});

  CAR.DEFAULT_PROMPT =
    'Please continue exactly where you stopped. Maintain the original context, instructions, formatting, ' +
    'and approach. Do not repeat previously completed work. Continue from the last unfinished point.';

  CAR.DEFAULT_SETTINGS = Object.freeze({
    enabled: true, // master switch (header toggle)
    monitoring: true, // watch pages for new limit messages
    scheduleOnLoad: true, // also schedule when a limit message is already on screen at page load
    prompt: CAR.DEFAULT_PROMPT,
    safetyDelaySec: 30,
    maxAttempts: 3,
    autoRetry: true,
    notifyOnDetect: true,
    notifyBeforeResume: true,
    notifyAfterResume: true,
    theme: 'system'
  });

  CAR.BOUNDS = Object.freeze({ safetyDelaySec: [0, 300], maxAttempts: [1, 10], promptMaxLength: 2000 });

  // Origins the extension is allowed to act on. scripts/make-dev-build.js patches these two lines for local mock testing.
  CAR.ALLOWED_ORIGINS = ['https://claude.ai'];
  CAR.TAB_URL_PATTERNS = ['https://claude.ai/*'];

  CAR.STORAGE_KEYS = Object.freeze({ settings: 'car_settings', state: 'car_state', log: 'car_log' });

  CAR.PHASE = Object.freeze({
    IDLE: 'idle',
    WAITING: 'waiting',
    RESUMING: 'resuming',
    VERIFYING: 'verifying',
    RESUMED: 'resumed',
    ATTENTION: 'attention'
  });

  CAR.MSG = Object.freeze({
    // content -> background
    HELLO: 'car:hello',
    LIMIT: 'car:limit',
    LIMIT_UNREADABLE: 'car:limit-unreadable',
    USER_ACTIVITY: 'car:user-activity',
    SEND_RESULT: 'car:send-result',
    POST_RESUME: 'car:post-resume',
    // background -> content
    RESUME: 'car:resume',
    TEST_DETECTION: 'car:test-detection',
    GET_CONTEXT: 'car:get-context',
    SELF_TEST: 'car:self-test',
    // popup -> background
    CANCEL: 'car:cancel',
    RESUME_NOW: 'car:resume-now',
    RESET: 'car:reset',
    MANUAL_SCHEDULE: 'car:manual-schedule'
  });

  CAR.ALARM = Object.freeze({
    FIRE: 'car-fire',
    WARN: 'car-warn',
    WATCHDOG: 'car-watchdog',
    TIMEOUT: 'car-timeout'
  });

  CAR.TIMING = Object.freeze({
    warnBeforeMs: 60 * 1000,
    resumeTimeoutMs: 75 * 1000,
    verifyTimeoutMs: 120 * 1000,
    postResumeObserveMs: 60 * 1000,
    staleAfterMs: 12 * 60 * 60 * 1000,
    maxTransientRetries: 5,
    maxStillLimited: 5,
    retryBackoffMs: [30000, 60000, 120000, 240000, 300000],
    shortTimerMs: 25 * 1000
  });

  CAR.REASON_TEXT = Object.freeze({
    'tab-closed': 'The Claude tab was closed. Reopen that conversation, then press Resume now.',
    'conversation-changed': 'The tab is showing a different conversation now, so nothing was sent.',
    'multiple-tabs': 'This conversation is open in several tabs, so nothing was sent. Press Resume now in the one you want.',
    'composer-busy': 'The message box already has a draft, so nothing was sent.',
    'submit-failed': 'The prompt was typed but could not be sent. Press Enter in the Claude tab to send it.',
    unconfirmed: 'The message box cleared, but the prompt never appeared in the conversation and Claude did not start. Check the Claude tab before sending anything again.',
    'insert-failed': 'The prompt could not be typed into the message box. Claude’s page may have changed.',
    'no-response': 'The prompt was sent, but Claude did not start responding. Check the Claude tab.',
    timeout: 'The Claude tab did not report back in time. Check the Claude tab.',
    'max-attempts': 'The maximum number of automatic resumes was reached for this conversation.',
    'retry-disabled': 'The limit came back and automatic retry is turned off.',
    'time-unreadable': 'A limit message was found, but its reset time could not be read with confidence. Use “Schedule manually” below.',
    'still-limited': 'Claude still shows a usage limit after repeated checks.',
    stale: 'The scheduled time passed long ago, so nothing was sent.',
    'not-ready': 'The Claude page was not ready (offline or still loading) after several tries.',
    'manual-resume': 'You sent a message yourself, so the scheduled resume was cancelled.',
    disabled: 'Auto-Resume was turned off.',
    user: 'Cancelled.'
  });

  CAR.NOTIFY_TEXT = Object.freeze({
    detected: (clock) => 'Claude usage limit detected. Your session is expected to reset at ' + clock + '.',
    upcoming: () => 'Claude is expected to reset in 1 minute.',
    resuming: () => 'Claude’s usage limit should have reset. Attempting to continue your conversation.',
    success: () => 'Your continuation prompt was successfully submitted.',
    failed: () => 'Automatic resume could not be completed. Please check your Claude tab.',
    unreadable: () =>
      'Claude usage limit detected, but the reset time could not be read. Auto-resume will not run on its own.'
  });

  const BOOL_KEYS = ['enabled', 'monitoring', 'scheduleOnLoad', 'autoRetry', 'notifyOnDetect', 'notifyBeforeResume', 'notifyAfterResume'];

  function clampInt(v, bounds, fallback) {
    const n = Math.round(Number(v));
    if (!Number.isFinite(n)) return fallback;
    return Math.min(bounds[1], Math.max(bounds[0], n));
  }

  CAR.sanitizeSettings = function sanitizeSettings(raw) {
    const d = CAR.DEFAULT_SETTINGS;
    const src = raw && typeof raw === 'object' ? raw : {};
    const out = {};
    for (const k of BOOL_KEYS) out[k] = typeof src[k] === 'boolean' ? src[k] : d[k];
    out.safetyDelaySec = clampInt(src.safetyDelaySec, CAR.BOUNDS.safetyDelaySec, d.safetyDelaySec);
    out.maxAttempts = clampInt(src.maxAttempts, CAR.BOUNDS.maxAttempts, d.maxAttempts);
    let prompt = typeof src.prompt === 'string' ? src.prompt.trim() : d.prompt;
    if (!prompt) prompt = d.prompt;
    out.prompt = prompt.slice(0, CAR.BOUNDS.promptMaxLength);
    out.theme = ['system', 'light', 'dark'].includes(src.theme) ? src.theme : d.theme;
    return out;
  };

  CAR.fmt = {
    /** HH:MM:SS, rounded up so the display reaches 00:00:00 exactly at the deadline. */
    duration(ms) {
      const total = Math.max(0, Math.ceil(ms / 1000));
      const h = Math.floor(total / 3600);
      const m = Math.floor((total % 3600) / 60);
      const s = total % 60;
      return [h, m, s].map((n) => String(n).padStart(2, '0')).join(':');
    },
    clock(ts) {
      return new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    },
    clockSeconds(ts) {
      return new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' });
    }
  };

  if (typeof module === 'object' && module.exports) module.exports = CAR;
})(typeof globalThis !== 'undefined' ? globalThis : self);
