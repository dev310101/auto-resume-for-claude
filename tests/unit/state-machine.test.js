'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const CAR = require('../../shared/constants.js');
const M = require('../../background/state-machine.js');
const { PHASE } = CAR;

const T0 = new Date(2026, 10, 14, 14, 0, 0).getTime();
const base = () => CAR.sanitizeSettings({ safetyDelaySec: 30 });
let idn = 0;
const ctxAt = (now, settings) => ({ now, settings: settings || base(), newId: () => 'id' + ++idn });
const run = (state, ev, now, settings) => M.reduce(state, ev, ctxAt(now, settings));
const limit = (over) => Object.assign({ type: 'limit', tabId: 7, path: '/chat/abc', resetAt: T0 + 10 * 60e3, raw: '2:10pm' }, over);
const kinds = (r) => r.effects.map((e) => e.type + (e.kind ? ':' + e.kind : ''));

function toWaiting(settings, over) {
  return run(M.initialState(), limit(over), T0, settings).state;
}
function toResuming(settings) {
  const w = toWaiting(settings);
  const fireTime = M.fireAt(w.schedule, settings || base());
  return run(w, { type: 'due' }, fireTime + 1000, settings).state;
}

test('limit creates exactly one schedule and notifies once', () => {
  const r = run(M.initialState(), limit(), T0);
  assert.equal(r.state.phase, PHASE.WAITING);
  assert.equal(r.state.schedule.key, '/chat/abc');
  assert.ok(kinds(r).includes('notify:detected'));
  const alarms = r.effects.find((e) => e.type === 'alarms');
  assert.equal(alarms.set.find((a) => a.name === CAR.ALARM.FIRE).when, T0 + 10 * 60e3 + 30e3);
});

test('same notice detected repeatedly never creates a second schedule or a second notification', () => {
  let s = toWaiting();
  const id = s.schedule.id;
  for (let i = 0; i < 5; i++) {
    const r = run(s, limit(), T0 + i * 1000);
    assert.equal(r.state, s); // unchanged reference
    assert.deepEqual(kinds(r), []);
    s = r.state;
  }
  assert.equal(s.schedule.id, id);
});

test('a limit from another tab or conversation is ignored while one schedule is waiting', () => {
  const s = toWaiting();
  assert.equal(run(s, limit({ tabId: 9 }), T0).state, s);
  assert.equal(run(s, limit({ path: '/chat/other' }), T0).state, s);
});

test('updated reset text in the same tab reschedules instead of duplicating', () => {
  const s = toWaiting();
  const r = run(s, limit({ raw: '2:40pm', resetAt: T0 + 40 * 60e3 }), T0 + 1000);
  assert.equal(r.state.schedule.id, s.schedule.id);
  assert.equal(r.state.schedule.resetAt, T0 + 40 * 60e3);
});

test('nothing fires early; due fires once at reset + safety delay', () => {
  const s = toWaiting();
  const fa = M.fireAt(s.schedule, base());
  assert.equal(fa, s.schedule.resetAt + 30e3);
  assert.equal(run(s, { type: 'due' }, fa - 1).state.phase, PHASE.WAITING);
  const r = run(s, { type: 'due' }, fa);
  assert.equal(r.state.phase, PHASE.RESUMING);
  assert.ok(kinds(r).includes('resolve-target'));
  assert.ok(kinds(r).includes('notify:resuming'));
  // alarm + watchdog racing: the second one is a no-op
  const again = run(r.state, { type: 'due' }, fa + 5);
  assert.equal(again.state.phase, PHASE.RESUMING);
  assert.ok(!kinds(again).includes('resolve-target'));
  assert.ok(!kinds(again).includes('send-resume'));
});

test('upcoming-reset warning fires once, one minute before reset', () => {
  const s = toWaiting();
  const t = s.schedule.resetAt - 59e3;
  const r = run(s, { type: 'warn' }, t);
  assert.ok(kinds(r).includes('notify:upcoming'));
  const r2 = run(r.state, { type: 'warn' }, t + 1000);
  assert.ok(!kinds(r2).includes('notify:upcoming'));
});

test('safety delay and settings changes recompute the alarm', () => {
  const s = toWaiting();
  const next = CAR.sanitizeSettings({ safetyDelaySec: 120 });
  const r = run(s, { type: 'settings-changed', next }, T0 + 1000, next);
  const fire = r.effects.find((e) => e.type === 'alarms').set.find((a) => a.name === CAR.ALARM.FIRE);
  assert.equal(fire.when, s.schedule.resetAt + 120e3);
});

test('disabling Auto-Resume during the countdown cancels it', () => {
  const s = toWaiting();
  const off = CAR.sanitizeSettings({ enabled: false });
  const r = run(s, { type: 'settings-changed', next: off }, T0 + 1000, off);
  assert.equal(r.state.phase, PHASE.IDLE);
  assert.equal(r.state.schedule, null);
  assert.equal(r.state.last.reason, 'disabled');
});

test('target resolved -> exactly one send-resume effect with the configured prompt', () => {
  const settings = CAR.sanitizeSettings({ prompt: 'go on' });
  const s = toResuming(settings);
  const r = run(s, { type: 'target-resolved', scheduleId: s.schedule.id, sendId: s.schedule.sendId, ok: true, tabId: 7 }, T0 + 700e3, settings);
  const sends = r.effects.filter((e) => e.type === 'send-resume');
  assert.equal(sends.length, 1);
  assert.equal(sends[0].prompt, 'go on');
  assert.equal(sends[0].expectedPath, '/chat/abc');
  // a stale/duplicate resolution does nothing
  const dup = run(s, { type: 'target-resolved', scheduleId: s.schedule.id, sendId: 'stale', ok: true, tabId: 7 }, T0 + 700e3, settings);
  assert.equal(dup.effects.filter((e) => e.type === 'send-resume').length, 0);
});

test('successful submit -> verifying -> resumed, with notifications', () => {
  const s = toResuming();
  const ids = { scheduleId: s.schedule.id, sendId: s.schedule.sendId };
  let r = run(s, Object.assign({ type: 'send-result', ok: true }, ids), T0 + 700e3);
  assert.equal(r.state.phase, PHASE.VERIFYING);
  assert.ok(kinds(r).includes('notify:success'));
  r = run(r.state, { type: 'post-resume', scheduleId: s.schedule.id, outcome: 'responding' }, T0 + 705e3);
  assert.equal(r.state.phase, PHASE.RESUMED);
  assert.equal(r.state.last.kind, 'resumed');
  // a second send-result is ignored (no duplicate processing)
  const dup = run(r.state, Object.assign({ type: 'send-result', ok: true }, ids), T0 + 706e3);
  assert.equal(dup.state, r.state);
});

test('no response after submit -> attention, never an automatic re-send', () => {
  const s = toResuming();
  let r = run(s, { type: 'send-result', ok: true, scheduleId: s.schedule.id, sendId: s.schedule.sendId }, T0 + 700e3);
  r = run(r.state, { type: 'post-resume', scheduleId: s.schedule.id, outcome: 'no-response' }, T0 + 760e3);
  assert.equal(r.state.phase, PHASE.ATTENTION);
  assert.equal(r.state.last.reason, 'no-response');
  assert.ok(kinds(r).includes('notify:failed'));
  const later = run(r.state, { type: 'tick' }, T0 + 9999e3);
  assert.ok(!kinds(later).includes('resolve-target'));
});

test('a message the user sends while waiting cancels the schedule (manual resume)', () => {
  const s = toWaiting();
  const r = run(s, { type: 'user-activity', kind: 'submit', tabId: 7, path: '/chat/abc' }, T0 + 5000);
  assert.equal(r.state.phase, PHASE.IDLE);
  assert.equal(r.state.last.reason, 'manual-resume');
  const t = run(r.state, { type: 'tick' }, T0 + 9999e3);
  assert.ok(!kinds(t).includes('resolve-target'));
  // activity in a different conversation does not cancel
  assert.equal(run(s, { type: 'user-activity', kind: 'submit', tabId: 9, path: '/chat/zzz' }, T0).state, s);
});

test('claude starting to generate while waiting also counts as manual resume', () => {
  const s = toWaiting();
  const r = run(s, { type: 'user-activity', kind: 'generation', tabId: 7, path: '/chat/abc' }, T0 + 5000);
  assert.equal(r.state.phase, PHASE.IDLE);
});

test('retry chain: second limit after a resume schedules attempt 2; max attempts stops it', () => {
  const settings = CAR.sanitizeSettings({ maxAttempts: 2 });
  let s = toResuming(settings);
  const finish = (st, t) => {
    let r = run(st, { type: 'send-result', ok: true, scheduleId: st.schedule.id, sendId: st.schedule.sendId }, t, settings);
    return run(r.state, { type: 'post-resume', scheduleId: st.schedule.id, outcome: 'responding' }, t + 1000, settings).state;
  };
  s = finish(s, T0 + 700e3);
  assert.equal(s.chain.attemptsUsed, 1);

  // new limit with new reset text
  let r = run(s, limit({ raw: '6:00pm', resetAt: T0 + 4 * 3600e3 }), T0 + 800e3, settings);
  assert.equal(r.state.phase, PHASE.WAITING);
  assert.equal(r.state.schedule.attempt, 2);
  const fa = M.fireAt(r.state.schedule, settings);
  s = run(r.state, { type: 'due' }, fa, settings).state;
  assert.equal(s.chain.attemptsUsed, 2);
  s = finish(s, fa + 5000);

  // third limit: maximum reached
  r = run(s, limit({ raw: '11:00pm', resetAt: T0 + 9 * 3600e3 }), fa + 3600e3, settings);
  assert.equal(r.state.phase, PHASE.ATTENTION);
  assert.equal(r.state.last.reason, 'max-attempts');
  assert.ok(kinds(r).includes('notify:failed'));
  // repeated detections of the same thing do not re-notify
  const again = run(r.state, limit({ raw: '11:00pm', resetAt: T0 + 9 * 3600e3 }), fa + 3601e3, settings);
  assert.equal(again.state, r.state);
});

test('the notice we already resumed from, still on screen, is not treated as a new limit', () => {
  const s = toResuming();
  let r = run(s, { type: 'send-result', ok: true, scheduleId: s.schedule.id, sendId: s.schedule.sendId }, T0 + 700e3);
  r = run(r.state, { type: 'post-resume', scheduleId: s.schedule.id, outcome: 'responding' }, T0 + 705e3);
  const again = run(r.state, limit(), T0 + 710e3); // same raw '2:10pm'
  assert.equal(again.state, r.state);
});

test('auto retry off: a second limit in the same chain needs attention', () => {
  const settings = CAR.sanitizeSettings({ autoRetry: false });
  let s = toResuming(settings);
  let r = run(s, { type: 'send-result', ok: true, scheduleId: s.schedule.id, sendId: s.schedule.sendId }, T0 + 700e3, settings);
  r = run(r.state, { type: 'post-resume', scheduleId: s.schedule.id, outcome: 'responding' }, T0 + 705e3, settings);
  r = run(r.state, limit({ raw: '7pm', resetAt: T0 + 5 * 3600e3 }), T0 + 800e3, settings);
  assert.equal(r.state.phase, PHASE.ATTENTION);
  assert.equal(r.state.last.reason, 'retry-disabled');
});

test('human activity resets the chain so later limits start fresh', () => {
  let s = toResuming();
  let r = run(s, { type: 'send-result', ok: true, scheduleId: s.schedule.id, sendId: s.schedule.sendId }, T0 + 700e3);
  r = run(r.state, { type: 'post-resume', scheduleId: s.schedule.id, outcome: 'responding' }, T0 + 705e3);
  r = run(r.state, { type: 'user-activity', kind: 'submit', tabId: 7, path: '/chat/abc' }, T0 + 900e3);
  assert.equal(r.state.chain, null);
});

test('still limited at send time: reschedule to the new reset time, do not burn an attempt', () => {
  const s = toResuming();
  assert.equal(s.chain.attemptsUsed, 1);
  const r = run(s, { type: 'send-result', ok: false, reason: 'still-limited', newResetAt: T0 + 3600e3, raw: '3:00pm', scheduleId: s.schedule.id, sendId: s.schedule.sendId }, T0 + 700e3);
  assert.equal(r.state.phase, PHASE.WAITING);
  assert.equal(r.state.schedule.resetAt, T0 + 3600e3);
  assert.equal(r.state.chain.attemptsUsed, 0);
});

test('transient failures retry with backoff, then give up', () => {
  let s = toResuming();
  let t = T0 + 700e3;
  for (let i = 0; i < 5; i++) {
    const r = run(s, { type: 'send-result', ok: false, reason: 'offline', scheduleId: s.schedule.id, sendId: s.schedule.sendId }, t);
    assert.equal(r.state.phase, PHASE.WAITING, 'retry ' + i);
    assert.equal(r.state.schedule.retryAt, t + CAR.TIMING.retryBackoffMs[i]);
    t = r.state.schedule.retryAt;
    s = run(r.state, { type: 'due' }, t).state;
    assert.equal(s.phase, PHASE.RESUMING);
  }
  const last = run(s, { type: 'send-result', ok: false, reason: 'offline', scheduleId: s.schedule.id, sendId: s.schedule.sendId }, t);
  assert.equal(last.state.phase, PHASE.ATTENTION);
  assert.equal(last.state.last.reason, 'not-ready');
  assert.equal(last.state.chain.attemptsUsed, 0);
});

test('conversation changed / closed tab / busy composer ask for manual intervention and send nothing', () => {
  for (const reason of ['conversation-changed', 'composer-busy']) {
    const s = toResuming();
    const r = run(s, { type: 'send-result', ok: false, reason, scheduleId: s.schedule.id, sendId: s.schedule.sendId }, T0 + 700e3);
    assert.equal(r.state.phase, PHASE.ATTENTION, reason);
    assert.equal(r.state.last.reason, reason);
    assert.equal(r.effects.filter((e) => e.type === 'send-resume').length, 0);
  }
  for (const reason of ['tab-closed', 'multiple-tabs', 'conversation-changed']) {
    const s = toResuming();
    const r = run(s, { type: 'target-resolved', ok: false, reason, scheduleId: s.schedule.id, sendId: s.schedule.sendId }, T0 + 700e3);
    assert.equal(r.state.phase, PHASE.ATTENTION, reason);
    assert.equal(r.effects.filter((e) => e.type === 'send-resume').length, 0);
    assert.ok(r.state.schedule, 'schedule kept so Resume now still works');
  }
});

test('user-resumed result cancels quietly', () => {
  const s = toResuming();
  const r = run(s, { type: 'send-result', ok: false, reason: 'user-resumed', scheduleId: s.schedule.id, sendId: s.schedule.sendId }, T0 + 700e3);
  assert.equal(r.state.phase, PHASE.IDLE);
  assert.equal(r.state.last.reason, 'manual-resume');
});

test('worker killed mid-send: watchdog times out into attention instead of re-sending', () => {
  const s = toResuming();
  const r = run(s, { type: 'tick' }, s.schedule.resumeStartedAt + CAR.TIMING.resumeTimeoutMs + 1000);
  assert.equal(r.state.phase, PHASE.ATTENTION);
  assert.equal(r.state.last.reason, 'timeout');
  assert.ok(!kinds(r).includes('send-resume'));
});

test('worker restart (tick) re-creates alarms for a waiting schedule and fires one that came due while asleep', () => {
  const s = toWaiting();
  const r = run(s, { type: 'tick' }, T0 + 1000);
  const alarms = r.effects.find((e) => e.type === 'alarms');
  assert.ok(alarms.set.some((a) => a.name === CAR.ALARM.FIRE));
  assert.ok(alarms.set.some((a) => a.name === CAR.ALARM.WATCHDOG));
  const woke = run(s, { type: 'tick' }, s.schedule.resetAt + 90e3); // laptop slept through the reset
  assert.equal(woke.state.phase, PHASE.RESUMING);
});

test('a schedule that is hours overdue is stale: no automatic send', () => {
  const s = toWaiting();
  const r = run(s, { type: 'tick' }, s.schedule.resetAt + CAR.TIMING.staleAfterMs + 5 * 60e3);
  assert.equal(r.state.phase, PHASE.ATTENTION);
  assert.equal(r.state.last.reason, 'stale');
});

test('closed tab is flagged and a reopened tab of the same conversation is re-bound', () => {
  let s = toWaiting();
  s = run(s, { type: 'tab-removed', tabId: 7 }, T0 + 1000).state;
  assert.equal(s.schedule.tabLost, true);
  assert.equal(run(s, { type: 'hello', tabId: 11, path: '/chat/other' }, T0 + 2000).state.schedule.tabId, 7);
  s = run(s, { type: 'hello', tabId: 11, path: '/chat/abc' }, T0 + 2000).state;
  assert.equal(s.schedule.tabId, 11);
  assert.equal(s.schedule.tabLost, false);
});

test('manual Resume now: works from waiting without counting as an automatic attempt', () => {
  const s = toWaiting();
  const r = run(s, { type: 'resume-now', tabId: 7, path: '/chat/abc' }, T0 + 1000);
  assert.equal(r.state.phase, PHASE.RESUMING);
  assert.equal(r.state.schedule.manual, true);
  assert.equal(r.state.chain.attemptsUsed, 0);
  // ad-hoc (nothing scheduled)
  const adhoc = run(M.initialState(), { type: 'resume-now', tabId: 3, path: '/chat/q' }, T0);
  assert.equal(adhoc.state.phase, PHASE.RESUMING);
  assert.equal(adhoc.state.schedule.key, '/chat/q');
  // while already resuming: ignored
  assert.equal(run(r.state, { type: 'resume-now', tabId: 7, path: '/chat/abc' }, T0 + 2000).state, r.state);
});

test('cancel, reset and disabled master switch', () => {
  const s = toWaiting();
  const c = run(s, { type: 'cancel', reason: 'user' }, T0 + 1000);
  assert.equal(c.state.phase, PHASE.IDLE);
  assert.ok(c.effects.find((e) => e.type === 'alarms').clear.includes(CAR.ALARM.FIRE));
  assert.equal(run(s, { type: 'reset' }, T0).state.last, null);
  const off = CAR.sanitizeSettings({ enabled: false });
  assert.equal(run(M.initialState(), limit(), T0, off).state.phase, PHASE.IDLE);
});

test('unreadable limit: one attention state, one notification, no schedule', () => {
  const r = run(M.initialState(), { type: 'limit-unreadable', tabId: 7, path: '/chat/abc', reason: 'no-reset-phrase' }, T0);
  assert.equal(r.state.phase, PHASE.ATTENTION);
  assert.equal(r.state.last.reason, 'time-unreadable');
  assert.deepEqual(kinds(r).filter((k) => k.startsWith('notify')), ['notify:unreadable']);
  const again = run(r.state, { type: 'limit-unreadable', tabId: 7, path: '/chat/abc' }, T0 + 1000);
  assert.equal(again.state, r.state);
  assert.equal(again.effects.length, 0);
});

test('scheduleOnLoad=false ignores notices that were already on screen at page load', () => {
  const s = CAR.sanitizeSettings({ scheduleOnLoad: false });
  assert.equal(run(M.initialState(), limit({ onLoad: true }), T0, s).state.phase, PHASE.IDLE);
  assert.equal(run(M.initialState(), limit({ onLoad: false }), T0, s).state.phase, PHASE.WAITING);
});

test('manual schedule creates a waiting schedule and resets the chain', () => {
  const r = run(M.initialState(), { type: 'manual-schedule', tabId: 4, path: '/chat/m', resetAt: T0 + 60e3, raw: 'in 1m' }, T0);
  assert.equal(r.state.phase, PHASE.WAITING);
  assert.equal(r.state.chain.attemptsUsed, 0);
});
