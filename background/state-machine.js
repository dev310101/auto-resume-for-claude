/* Scheduling state machine. Pure: reduce(state, event, ctx) -> { state, effects }.
 * No chrome.* calls here; the service worker applies the returned effects. That makes every rule below unit-testable
 * and keeps the persisted state the single source of truth (the worker can be killed at any moment).
 *
 * Phases: idle -> waiting -> resuming -> verifying -> resumed, with `attention` for anything that needs a human.
 * Guarantees:
 *  - at most one active schedule;
 *  - a prompt is only ever requested from `resuming`, which is entered once per schedule (phase check + unique sendId);
 *  - when anything about a send is ambiguous, the machine stops in `attention` and never re-sends by itself. */
(function (root, factory) {
  const CAR = root.CAR || (typeof require === 'function' ? require('../shared/constants.js') : null);
  const api = factory(CAR);
  root.CAR = root.CAR || CAR;
  root.CAR.machine = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : self, function (CAR) {
  'use strict';
  const { PHASE, TIMING, ALARM } = CAR;
  const TRANSIENT = ['offline', 'composer-not-found', 'not-ready', 'no-content-script'];

  const initialState = () => ({ v: 1, phase: PHASE.IDLE, schedule: null, chain: null, last: null });

  const fireAt = (s, settings) => Math.max(s.resetAt + settings.safetyDelaySec * 1000, s.retryAt || 0);

  function newId() {
    return Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
  }

  function alarmsFor(state, settings, now) {
    const set = [];
    const clear = [];
    const s = state.schedule;
    if (state.phase === PHASE.WAITING && s) {
      set.push({ name: ALARM.FIRE, when: fireAt(s, settings) });
      const warnAt = s.resetAt - TIMING.warnBeforeMs;
      if (!s.warned && warnAt > now) set.push({ name: ALARM.WARN, when: warnAt });
      else clear.push(ALARM.WARN);
    } else {
      clear.push(ALARM.FIRE, ALARM.WARN);
    }
    if (state.phase === PHASE.RESUMING && s) set.push({ name: ALARM.TIMEOUT, when: (s.resumeStartedAt || now) + TIMING.resumeTimeoutMs });
    else if (state.phase === PHASE.VERIFYING && s) set.push({ name: ALARM.TIMEOUT, when: (s.submittedAt || now) + TIMING.verifyTimeoutMs });
    else clear.push(ALARM.TIMEOUT);
    if ([PHASE.WAITING, PHASE.RESUMING, PHASE.VERIFYING].includes(state.phase)) set.push({ name: ALARM.WATCHDOG, periodInMinutes: 1 });
    else clear.push(ALARM.WATCHDOG);
    return { type: 'alarms', set, clear };
  }

  function reduce(state, event, ctx) {
    state = state || initialState();
    const now = ctx.now;
    const settings = ctx.settings;
    const makeId = ctx.newId || newId;
    const fx = [];
    let next = state;
    const set = (patch) => {
      next = Object.assign({}, next, patch);
    };
    const notify = (kind, extra) => fx.push(Object.assign({ type: 'notify', kind, tabId: (next.schedule && next.schedule.tabId) || null }, extra || {}));
    const notifyFailed = (reason) => notify('failed', { reason });
    const isActive = () => [PHASE.WAITING, PHASE.RESUMING, PHASE.VERIFYING].includes(next.phase);

    const cancelTo = (reason) => {
      set({ phase: PHASE.IDLE, schedule: null, chain: null, last: { kind: 'cancelled', reason, at: now } });
    };

    /** Move to `attention`. keepSchedule retains it so Resume now still works. */
    const attention = (reason, opts) => {
      const o = Object.assign({ keepSchedule: true, refund: false, notify: true }, opts || {});
      if (next.phase === PHASE.ATTENTION && next.last && next.last.reason === reason) return; // idempotent
      let chain = next.chain;
      if (o.refund && chain && next.schedule && !next.schedule.manual && chain.attemptsUsed > 0) {
        chain = Object.assign({}, chain, { attemptsUsed: chain.attemptsUsed - 1 });
      }
      set({
        phase: PHASE.ATTENTION,
        schedule: o.keepSchedule ? next.schedule : null,
        chain,
        last: { kind: 'attention', reason, at: now }
      });
      if (o.notify) notifyFailed(reason);
    };

    const beginResume = (manual) => {
      const s = next.schedule;
      const chain = next.chain && next.chain.key === s.key ? next.chain : { key: s.key, attemptsUsed: 0, lastRaw: null };
      if (!manual && chain.attemptsUsed >= settings.maxAttempts) {
        set({ chain });
        attention('max-attempts');
        return;
      }
      const used = manual ? chain.attemptsUsed : chain.attemptsUsed + 1;
      const schedule = Object.assign({}, s, {
        resumeStartedAt: now,
        attempt: used,
        manual: !!manual,
        sendId: s.id + ':' + now + ':' + used
      });
      set({
        phase: PHASE.RESUMING,
        schedule,
        chain: Object.assign({}, chain, { attemptsUsed: used, lastRaw: s.raw || chain.lastRaw }),
        last: null
      });
      if (settings.notifyBeforeResume) notify('resuming');
      fx.push({ type: 'resolve-target', schedule });
    };

    const matchesSend = () =>
      next.phase === PHASE.RESUMING &&
      next.schedule &&
      next.schedule.id === event.scheduleId &&
      next.schedule.sendId === event.sendId;

    switch (event.type) {
      case 'limit': {
        if (!settings.enabled) break;
        if (event.onLoad && !settings.scheduleOnLoad) break;
        const key = event.path;
        const sch = state.schedule;
        if (state.phase === PHASE.WAITING && sch) {
          if (sch.tabId === event.tabId && sch.key === key) {
            if (sch.raw === event.raw) break; // same notice seen again: ignore
            set({ schedule: Object.assign({}, sch, { resetAt: event.resetAt, raw: event.raw, retryAt: 0, warned: false }) });
          } else if (sch.tabLost && sch.key === key) {
            set({ schedule: Object.assign({}, sch, { tabId: event.tabId, tabLost: false }) });
          }
          break; // another tab or conversation: the first schedule wins
        }
        if (state.phase === PHASE.RESUMING) break;
        const chain = state.chain && state.chain.key === key ? state.chain : { key, attemptsUsed: 0, lastRaw: null };
        if (chain.lastRaw && chain.lastRaw === event.raw) break; // the notice we already resumed from, still on screen
        const already = (r) => state.phase === PHASE.ATTENTION && state.last && state.last.reason === r;
        if (chain.attemptsUsed >= settings.maxAttempts) {
          if (already('max-attempts')) break;
          set({ chain });
          attention('max-attempts', { keepSchedule: false });
          break;
        }
        if (chain.attemptsUsed > 0 && !settings.autoRetry) {
          if (already('retry-disabled')) break;
          set({ chain });
          attention('retry-disabled', { keepSchedule: false });
          break;
        }
        const schedule = {
          id: makeId(),
          tabId: event.tabId,
          key,
          resetAt: event.resetAt,
          raw: event.raw || '',
          detectedAt: now,
          attempt: chain.attemptsUsed + 1,
          warned: false,
          transient: 0,
          stillLimited: 0,
          retryAt: 0,
          manual: false,
          tabLost: false
        };
        set({ phase: PHASE.WAITING, schedule, chain, last: null });
        if (settings.notifyOnDetect) notify('detected', { resetAt: event.resetAt });
        break;
      }

      case 'limit-unreadable': {
        if (!settings.enabled) break;
        if (event.onLoad && !settings.scheduleOnLoad) break;
        if (isActive()) break;
        attention('time-unreadable', { keepSchedule: false, notify: false });
        if (next !== state && settings.notifyOnDetect) notify('unreadable');
        break;
      }

      case 'manual-schedule': {
        if (!settings.enabled || state.phase === PHASE.RESUMING) break;
        const schedule = {
          id: makeId(),
          tabId: event.tabId,
          key: event.path,
          resetAt: event.resetAt,
          raw: event.raw || '',
          detectedAt: now,
          attempt: 1,
          warned: false,
          transient: 0,
          stillLimited: 0,
          retryAt: 0,
          manual: false,
          tabLost: false
        };
        set({ phase: PHASE.WAITING, schedule, chain: { key: event.path, attemptsUsed: 0, lastRaw: null }, last: null });
        if (settings.notifyOnDetect) notify('detected', { resetAt: event.resetAt });
        break;
      }

      case 'user-activity': {
        // A human sent a message (or Claude started generating by itself) in a Claude tab.
        if (state.phase === PHASE.WAITING && state.schedule && state.schedule.key === event.path) {
          cancelTo('manual-resume');
        } else if (state.phase === PHASE.VERIFYING && event.kind === 'generation' && state.schedule && state.schedule.tabId === event.tabId) {
          set({ phase: PHASE.RESUMED, last: { kind: 'resumed', at: now } });
        } else if (event.kind === 'submit' && !isActive() && state.chain) {
          set({ chain: null }); // human took over: the auto-resume chain starts fresh next time
        }
        break;
      }

      case 'tick':
      case 'due':
      case 'warn':
      case 'timeout': {
        const s = state.schedule;
        if (state.phase === PHASE.WAITING && s) {
          if (!settings.enabled) {
            cancelTo('disabled');
            break;
          }
          const fa = fireAt(s, settings);
          if (event.type !== 'warn' && event.type !== 'timeout' && now >= fa) {
            if (now - fa > TIMING.staleAfterMs) {
              attention('stale');
              break;
            }
            beginResume(false);
            break;
          }
          if (!s.warned && now >= s.resetAt - TIMING.warnBeforeMs && now < s.resetAt) {
            set({ schedule: Object.assign({}, s, { warned: true }) });
            if (settings.notifyBeforeResume) notify('upcoming');
          }
        } else if (state.phase === PHASE.RESUMING && s) {
          if (event.type === 'timeout' || now - s.resumeStartedAt > TIMING.resumeTimeoutMs) attention('timeout');
        } else if (state.phase === PHASE.VERIFYING && s) {
          if (event.type === 'timeout' || now - s.submittedAt > TIMING.verifyTimeoutMs) attention('no-response');
        }
        break;
      }

      case 'resume-now': {
        if (!settings.enabled || state.phase === PHASE.RESUMING) break;
        if (state.schedule && (state.phase === PHASE.WAITING || state.phase === PHASE.ATTENTION)) {
          if (event.tabId && event.path === state.schedule.key) {
            set({ schedule: Object.assign({}, state.schedule, { tabId: event.tabId, tabLost: false }) });
          }
          beginResume(true);
          break;
        }
        if (!event.tabId || !event.path) break;
        set({
          phase: PHASE.WAITING,
          schedule: {
            id: makeId(),
            tabId: event.tabId,
            key: event.path,
            resetAt: now,
            raw: '',
            detectedAt: now,
            attempt: 0,
            warned: true,
            transient: 0,
            stillLimited: 0,
            retryAt: 0,
            manual: true,
            tabLost: false
          }
        });
        beginResume(true);
        break;
      }

      case 'target-resolved': {
        if (!matchesSend()) break;
        if (event.ok) {
          set({ schedule: Object.assign({}, next.schedule, { tabId: event.tabId }) });
          fx.push({
            type: 'send-resume',
            tabId: event.tabId,
            scheduleId: next.schedule.id,
            sendId: next.schedule.sendId,
            prompt: settings.prompt,
            expectedPath: next.schedule.key,
            knownRaw: next.schedule.raw,
            manual: next.schedule.manual
          });
        } else {
          attention(event.reason || 'tab-closed', { refund: true });
        }
        break;
      }

      case 'send-result': {
        if (!matchesSend()) break;
        const s = next.schedule;
        if (event.ok) {
          set({
            phase: PHASE.VERIFYING,
            schedule: Object.assign({}, s, { submittedAt: now, confidence: event.confidence || 'high' }),
            last: { kind: 'submitted', at: now }
          });
          if (settings.notifyAfterResume) notify('success');
          break;
        }
        const reason = event.reason || 'submit-failed';
        const refundChain = () => {
          if (!s.manual && next.chain && next.chain.attemptsUsed > 0) {
            set({ chain: Object.assign({}, next.chain, { attemptsUsed: next.chain.attemptsUsed - 1 }) });
          }
        };
        if (reason === 'still-limited') {
          refundChain();
          if (s.stillLimited >= TIMING.maxStillLimited) {
            attention('still-limited');
            break;
          }
          const newReset = event.newResetAt > now ? event.newResetAt : now + 5 * 60 * 1000;
          set({
            phase: PHASE.WAITING,
            schedule: Object.assign({}, s, {
              resetAt: newReset,
              raw: event.raw || s.raw,
              retryAt: 0,
              warned: false,
              stillLimited: s.stillLimited + 1,
              sendId: undefined
            })
          });
        } else if (TRANSIENT.includes(reason) || event.transient) {
          refundChain();
          if (s.transient >= TIMING.maxTransientRetries) {
            attention('not-ready');
            break;
          }
          const delay = TIMING.retryBackoffMs[Math.min(s.transient, TIMING.retryBackoffMs.length - 1)];
          set({
            phase: PHASE.WAITING,
            schedule: Object.assign({}, s, { transient: s.transient + 1, retryAt: now + delay, sendId: undefined })
          });
        } else if (reason === 'user-resumed') {
          cancelTo('manual-resume');
        } else if (reason === 'conversation-changed' || reason === 'composer-busy') {
          attention(reason, { refund: true });
        } else if (reason === 'duplicate') {
          break;
        } else {
          attention(CAR.REASON_TEXT[reason] ? reason : 'submit-failed');
        }
        break;
      }

      case 'post-resume': {
        const s = state.schedule;
        if (state.phase !== PHASE.VERIFYING || !s || s.id !== event.scheduleId) break;
        if (event.outcome === 'responding') set({ phase: PHASE.RESUMED, last: { kind: 'resumed', at: now } });
        else if (event.outcome === 'no-response') attention('no-response');
        // outcome 'limit': a fresh `limit` event follows and is handled there
        break;
      }

      case 'cancel': {
        if (state.phase === PHASE.IDLE && !state.schedule) break;
        cancelTo(event.reason || 'user');
        break;
      }

      case 'reset': {
        next = initialState();
        break;
      }

      case 'settings-changed': {
        if (event.next && !event.next.enabled && isActive()) cancelTo('disabled');
        else fx.push(alarmsFor(next, settings, now)); // delay may have changed
        break;
      }

      case 'tab-removed': {
        if (state.schedule && state.schedule.tabId === event.tabId && state.phase === PHASE.WAITING) {
          set({ schedule: Object.assign({}, state.schedule, { tabLost: true }) });
        }
        break;
      }

      case 'hello': {
        const s = state.schedule;
        if (state.phase === PHASE.WAITING && s && s.tabLost && s.key === event.path) {
          set({ schedule: Object.assign({}, s, { tabId: event.tabId, tabLost: false }) });
        }
        break;
      }

      default:
        break;
    }

    if (next !== state || event.type === 'tick') fx.push(alarmsFor(next, settings, now));
    return { state: next, effects: fx };
  }

  return { reduce, initialState, fireAt, alarmsFor, TRANSIENT };
});
