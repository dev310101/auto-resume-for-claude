/* Background service worker (Manifest V3).
 *
 * Design: the worker holds NO state in memory that matters. Everything lives in chrome.storage.local (state machine
 * state) and chrome.alarms (wake-ups). Every wake-up -- alarm, message, browser start, or the worker simply being
 * started again after Chrome killed it -- runs the same path: load state, feed one event to the pure state machine
 * (background/state-machine.js), persist the result, then carry out the effects it returns.
 * A one-minute watchdog alarm runs while something is scheduled, so a missed or cleared alarm (sleep, restart)
 * is repaired within a minute. */
importScripts('../shared/constants.js', '../shared/storage.js', '../content/reset-time-parser.js', './state-machine.js');

const { MSG, ALARM, PHASE, TIMING } = CAR;
const ICON = 'assets/icons/icon128.png';

// ---------- serialised dispatch ----------
let queue = Promise.resolve();
let shortTimer = null;
const notificationTabs = new Map();

function locked(fn) {
  const run = queue.then(fn);
  queue = run.catch(() => {});
  return run;
}

function dispatch(event) {
  return locked(async () => {
    const [state, settings] = await Promise.all([CAR.storage.getState(), CAR.storage.getSettings()]);
    const now = Date.now();
    const out = CAR.machine.reduce(state, event, { now, settings });
    if (out.state !== state) {
      await CAR.storage.setState(out.state);
      if (out.state.phase !== state.phase) {
        const why = (out.state.last && out.state.last.reason) || '';
        await CAR.storage.log(state.phase + ' -> ' + out.state.phase + ' (' + event.type + (why ? ': ' + why : '') + ')');
      }
    }
    await runEffects(out.effects, settings, now);
    await updateBadge(out.state, settings, now);
    return out.state;
  });
}

// ---------- effects ----------
async function runEffects(effects, settings, now) {
  for (const e of effects) {
    try {
      if (e.type === 'alarms') await applyAlarms(e, now);
      else if (e.type === 'notify') await notify(e);
      else if (e.type === 'resolve-target') resolveTarget(e.schedule); // async, feeds events back
      else if (e.type === 'send-resume') sendResume(e);
    } catch (err) {
      await CAR.storage.log('effect ' + e.type + ' failed: ' + (err && err.message));
    }
  }
}

async function applyAlarms(e, now) {
  for (const name of e.clear) await chrome.alarms.clear(name);
  for (const a of e.set) {
    const existing = await chrome.alarms.get(a.name);
    if (a.periodInMinutes) {
      if (!existing) chrome.alarms.create(a.name, { periodInMinutes: a.periodInMinutes });
    } else if (!existing || Math.abs(existing.scheduledTime - a.when) > 1000) {
      chrome.alarms.create(a.name, { when: Math.max(a.when, now + 1) });
    }
  }
  // Precision aid: when the reset is only seconds away, also keep a short in-memory timer. The alarm remains the
  // source of truth; if the worker is killed first, the alarm (or the watchdog) still fires.
  clearTimeout(shortTimer);
  shortTimer = null;
  const fire = e.set.find((a) => a.name === ALARM.FIRE);
  if (fire && fire.when - now <= TIMING.shortTimerMs) {
    shortTimer = setTimeout(() => dispatch({ type: 'due' }), Math.max(0, fire.when - Date.now()) + 50);
  }
}

async function notify(e) {
  const text = e.kind === 'detected' ? CAR.NOTIFY_TEXT.detected(CAR.fmt.clock(e.resetAt)) : CAR.NOTIFY_TEXT[e.kind]();
  const id = 'car-' + e.kind + '-' + Date.now();
  if (e.tabId) notificationTabs.set(id, e.tabId);
  const opts = {
    type: 'basic',
    iconUrl: chrome.runtime.getURL(ICON),
    title: 'Claude Auto-Resume',
    message: text,
    priority: e.kind === 'failed' ? 2 : 0
  };
  if (e.reason && CAR.REASON_TEXT[e.reason]) opts.contextMessage = CAR.REASON_TEXT[e.reason].slice(0, 120);
  await chrome.notifications.create(id, opts);
}

async function updateBadge(state, settings, now) {
  let text = '';
  let color = '#5E637E';
  const s = state.schedule;
  if (!settings.enabled) {
    text = 'off';
  } else if (state.phase === PHASE.WAITING && s) {
    const ms = Math.max(0, CAR.machine.fireAt(s, settings) - now);
    text = ms >= 3600e3 ? Math.floor(ms / 3600e3) + 'h' : Math.max(1, Math.ceil(ms / 60e3)) + 'm';
    color = '#B97308';
  } else if (state.phase === PHASE.RESUMING || state.phase === PHASE.VERIFYING) {
    text = '…';
    color = '#4B49C8';
  } else if (state.phase === PHASE.RESUMED) {
    text = '✓';
    color = '#2E8B5F';
  } else if (state.phase === PHASE.ATTENTION) {
    text = '!';
    color = '#C8412F';
  }
  await chrome.action.setBadgeText({ text });
  await chrome.action.setBadgeBackgroundColor({ color });
}

// ---------- tabs ----------
function pathOf(url) {
  try {
    const u = new URL(url);
    if (!CAR.ALLOWED_ORIGINS.includes(u.origin)) return null;
    return u.pathname.replace(/\/+$/, '') || '/';
  } catch (_) {
    return null;
  }
}

async function getTab(id) {
  try {
    return await chrome.tabs.get(id);
  } catch (_) {
    return null;
  }
}

function waitTabComplete(tabId, timeout) {
  return new Promise((resolve) => {
    const t = setTimeout(() => done(false), timeout);
    const onUpdated = (id, info) => {
      if (id === tabId && info.status === 'complete') done(true);
    };
    function done(v) {
      clearTimeout(t);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      resolve(v);
    }
    chrome.tabs.onUpdated.addListener(onUpdated);
  });
}

/** Find the tab that still shows the ORIGINAL conversation. Never falls back to a different conversation. */
async function resolveTarget(s) {
  let outcome;
  try {
    let tab = await getTab(s.tabId);
    if (tab && pathOf(tab.url) === null) tab = null; // id was reused by an unrelated tab (e.g. after a browser restart)
    if (tab) {
      outcome = pathOf(tab.url) === s.key ? { ok: true, tab } : { ok: false, reason: 'conversation-changed' };
    } else {
      const all = await chrome.tabs.query({ url: CAR.TAB_URL_PATTERNS });
      const matches = all.filter((t) => pathOf(t.url) === s.key);
      if (matches.length === 1) outcome = { ok: true, tab: matches[0] };
      else if (matches.length > 1) outcome = { ok: false, reason: 'multiple-tabs' };
      else outcome = { ok: false, reason: 'tab-closed' };
    }
    if (outcome.ok && outcome.tab.discarded) {
      await chrome.tabs.reload(outcome.tab.id);
      await waitTabComplete(outcome.tab.id, 20000);
      await new Promise((r) => setTimeout(r, 2500));
    }
  } catch (err) {
    outcome = { ok: false, reason: 'tab-closed' };
  }
  dispatch({
    type: 'target-resolved',
    scheduleId: s.id,
    sendId: s.sendId,
    ok: outcome.ok,
    reason: outcome.reason,
    tabId: outcome.ok ? outcome.tab.id : undefined
  });
}

async function sendResume(e) {
  const msg = {
    type: MSG.RESUME,
    scheduleId: e.scheduleId,
    sendId: e.sendId,
    prompt: e.prompt,
    expectedPath: e.expectedPath,
    knownRaw: e.knownRaw,
    manual: e.manual
  };
  const tryOnce = async () => {
    const r = await chrome.tabs.sendMessage(e.tabId, msg, { frameId: 0 });
    if (!r || !r.accepted) throw new Error('not accepted');
  };
  try {
    await tryOnce();
  } catch (_) {
    try {
      // The tab may predate the extension install/update: inject the content scripts, then retry once.
      await chrome.scripting.executeScript({ target: { tabId: e.tabId }, files: chrome.runtime.getManifest().content_scripts[0].js });
      await new Promise((r) => setTimeout(r, 800));
      await tryOnce();
    } catch (err) {
      dispatch({ type: 'send-result', scheduleId: e.scheduleId, sendId: e.sendId, ok: false, reason: 'no-content-script', transient: true });
    }
  }
}

// ---------- message routing ----------
const cleanPath = (p) => (typeof p === 'string' && p.startsWith('/') && p.length <= 300 ? p.replace(/\/+$/, '') || '/' : null);
const isOriginOk = (url) => typeof url === 'string' && CAR.ALLOWED_ORIGINS.some((o) => url.startsWith(o + '/'));

async function route(msg, sender) {
  const fromContent = !!sender.tab;
  if (fromContent) {
    if (!isOriginOk(sender.url)) return { ok: false, error: 'bad-origin' };
  } else if (sender.id !== chrome.runtime.id) {
    return { ok: false, error: 'bad-sender' };
  }
  const tabId = sender.tab && sender.tab.id;
  const path = cleanPath(msg.path);
  const now = Date.now();

  switch (msg.type) {
    // ----- from content scripts -----
    case MSG.HELLO:
      if (!fromContent || !path) return { ok: false };
      await dispatch({ type: 'hello', tabId, path });
      return { ok: true };
    case MSG.LIMIT: {
      if (!fromContent || !path) return { ok: false };
      const resetAt = Number(msg.resetAt);
      if (!Number.isFinite(resetAt) || resetAt < now - 15 * 60e3 || resetAt > now + 8 * 24 * 3600e3) return { ok: false, error: 'bad-time' };
      await dispatch({ type: 'limit', tabId, path, resetAt, raw: String(msg.raw || '').slice(0, 80), onLoad: !!msg.onLoad });
      return { ok: true };
    }
    case MSG.LIMIT_UNREADABLE:
      if (!fromContent || !path) return { ok: false };
      await dispatch({ type: 'limit-unreadable', tabId, path, reason: String(msg.reason || '').slice(0, 40), onLoad: !!msg.onLoad });
      return { ok: true };
    case MSG.USER_ACTIVITY:
      if (!fromContent || !path) return { ok: false };
      await dispatch({ type: 'user-activity', kind: msg.kind === 'generation' ? 'generation' : 'submit', tabId, path });
      return { ok: true };
    case MSG.SEND_RESULT:
      if (!fromContent) return { ok: false };
      await dispatch({
        type: 'send-result',
        scheduleId: msg.scheduleId,
        sendId: msg.sendId,
        ok: !!msg.ok,
        reason: typeof msg.reason === 'string' ? msg.reason : undefined,
        newResetAt: Number.isFinite(Number(msg.newResetAt)) ? Number(msg.newResetAt) : undefined,
        raw: typeof msg.raw === 'string' ? msg.raw.slice(0, 80) : undefined,
        confidence: msg.confidence === 'low' ? 'low' : 'high'
      });
      return { ok: true };
    case MSG.POST_RESUME:
      if (!fromContent) return { ok: false };
      await dispatch({ type: 'post-resume', scheduleId: msg.scheduleId, outcome: String(msg.outcome) });
      return { ok: true };

    // ----- from the popup -----
    case MSG.CANCEL:
      if (fromContent) return { ok: false };
      await dispatch({ type: 'cancel', reason: 'user' });
      return { ok: true };
    case MSG.RESET:
      if (fromContent) return { ok: false };
      await dispatch({ type: 'reset' });
      return { ok: true };
    case MSG.RESUME_NOW: {
      if (fromContent) return { ok: false };
      const state = await CAR.storage.getState();
      if (state.schedule && path && path !== state.schedule.key) return { ok: false, error: 'wrong-conversation' };
      if (!state.schedule && !(Number.isInteger(msg.tabId) && path)) return { ok: false, error: 'no-claude-tab' };
      await dispatch({ type: 'resume-now', tabId: msg.tabId, path });
      return { ok: true };
    }
    case MSG.MANUAL_SCHEDULE: {
      if (fromContent || !Number.isInteger(msg.tabId)) return { ok: false, error: 'no-claude-tab' };
      let ctx;
      try {
        ctx = await chrome.tabs.sendMessage(msg.tabId, { type: MSG.GET_CONTEXT }, { frameId: 0 });
      } catch (_) {
        return { ok: false, error: 'no-content-script' };
      }
      const key = ctx && cleanPath(ctx.path);
      if (!key) return { ok: false, error: 'no-claude-tab' };
      const parsed = CAR.parseResetTime(String(msg.text || ''), now);
      if (!parsed.ok) return { ok: false, error: parsed.reason };
      await dispatch({ type: 'manual-schedule', tabId: msg.tabId, path: key, resetAt: parsed.resetAt, raw: parsed.matched });
      return { ok: true, resetAt: parsed.resetAt };
    }
    default:
      return { ok: false, error: 'unknown' };
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string' || !msg.type.startsWith('car:')) return false;
  route(msg, sender)
    .then(sendResponse)
    .catch((e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
  return true;
});

// ---------- lifecycle wiring (all registered synchronously at top level) ----------
const ALARM_EVENTS = { [ALARM.FIRE]: 'due', [ALARM.WARN]: 'warn', [ALARM.WATCHDOG]: 'tick', [ALARM.TIMEOUT]: 'timeout' };
chrome.alarms.onAlarm.addListener((a) => {
  if (ALARM_EVENTS[a.name]) dispatch({ type: ALARM_EVENTS[a.name] });
});

chrome.tabs.onRemoved.addListener((tabId) => dispatch({ type: 'tab-removed', tabId }));

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes[CAR.STORAGE_KEYS.settings]) return;
  const next = CAR.sanitizeSettings(changes[CAR.STORAGE_KEYS.settings].newValue);
  dispatch({ type: 'settings-changed', next });
});

chrome.notifications.onClicked.addListener(async (id) => {
  try {
    const state = await CAR.storage.getState();
    const tabId = notificationTabs.get(id) || (state.schedule && state.schedule.tabId);
    const tab = tabId ? await getTab(tabId) : null;
    if (tab) {
      await chrome.tabs.update(tab.id, { active: true });
      await chrome.windows.update(tab.windowId, { focused: true });
    }
    chrome.notifications.clear(id);
  } catch (_) {
    /* the tab may be gone */
  }
});

chrome.runtime.onInstalled.addListener(async () => {
  const stored = await chrome.storage.local.get(CAR.STORAGE_KEYS.settings);
  if (!stored[CAR.STORAGE_KEYS.settings]) await CAR.storage.setSettings({});
  try {
    const tabs = await chrome.tabs.query({ url: CAR.TAB_URL_PATTERNS });
    const files = chrome.runtime.getManifest().content_scripts[0].js;
    for (const t of tabs) chrome.scripting.executeScript({ target: { tabId: t.id }, files }).catch(() => {});
  } catch (_) {
    /* best effort */
  }
  dispatch({ type: 'tick' });
});

chrome.runtime.onStartup.addListener(() => dispatch({ type: 'tick' }));

// Every time the worker starts (including after being killed), reconcile persisted state with alarms.
dispatch({ type: 'tick' });
