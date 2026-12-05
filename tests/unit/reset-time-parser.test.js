'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseResetTime } = require('../../content/reset-time-parser.js');

// Local-time helper so the suite passes in any TZ.
const at = (y, mo, d, h, mi = 0, s = 0) => new Date(y, mo - 1, d, h, mi, s, 0).getTime();
const NOW = at(2026, 11, 14, 14, 0, 0); // Sat 14 Nov 2026, 2:00 PM local

test('12-hour times with am/pm', () => {
  let r = parseResetTime("You've hit your session limit · resets 3:45pm", NOW);
  assert.equal(r.ok, true);
  assert.equal(r.resetAt, at(2026, 11, 14, 15, 45));
  assert.equal(r.kind, 'clock');
  assert.equal(r.confidence, 'high');

  r = parseResetTime('Resets at 3:45 PM', NOW);
  assert.equal(r.resetAt, at(2026, 11, 14, 15, 45));

  r = parseResetTime('resets 11:30 AM', at(2026, 11, 14, 9, 0));
  assert.equal(r.resetAt, at(2026, 11, 14, 11, 30));

  r = parseResetTime('resets 4:15 PM', NOW);
  assert.equal(r.resetAt, at(2026, 11, 14, 16, 15));

  r = parseResetTime('resets 3pm', NOW);
  assert.equal(r.resetAt, at(2026, 11, 14, 15, 0));
});

test('12:00 AM is midnight and 12:00 PM is noon', () => {
  const late = at(2026, 11, 14, 22, 0);
  let r = parseResetTime('resets 12:00 AM', late);
  assert.equal(r.resetAt, at(2026, 11, 15, 0, 0));
  r = parseResetTime('resets 12:00 PM', at(2026, 11, 14, 10, 0));
  assert.equal(r.resetAt, at(2026, 11, 14, 12, 0));
  r = parseResetTime('resets 12am', late);
  assert.equal(r.resetAt, at(2026, 11, 15, 0, 0));
  r = parseResetTime('resets midnight', late);
  assert.equal(r.resetAt, at(2026, 11, 15, 0, 0));
  r = parseResetTime('resets noon', at(2026, 11, 14, 9, 0));
  assert.equal(r.resetAt, at(2026, 11, 14, 12, 0));
});

test('reset after midnight rolls to the next day', () => {
  const r = parseResetTime("You've reached your usage limit. Resets 1:15 AM", at(2026, 11, 14, 23, 30));
  assert.equal(r.ok, true);
  assert.equal(r.resetAt, at(2026, 11, 15, 1, 15));
  assert.equal(r.confidence, 'high');
});

test('month and year boundaries', () => {
  const r = parseResetTime('resets 12:30 AM', at(2026, 12, 31, 23, 50));
  assert.equal(r.resetAt, at(2027, 1, 1, 0, 30));
});

test('a time that already passed rolls forward, except inside the 60 s grace window', () => {
  let r = parseResetTime('resets 1:00 PM', NOW); // 1 PM passed an hour ago
  assert.equal(r.resetAt, at(2026, 11, 15, 13, 0));
  assert.equal(r.confidence, 'low'); // 23 h away for a clock-only time -> suspicious

  r = parseResetTime('resets 1:59 PM', at(2026, 11, 14, 13, 59, 30)); // 30 s ago
  assert.equal(r.resetAt, at(2026, 11, 14, 13, 59));
  assert.ok(r.waitMs < 0);
});

test('allowPast keeps the same-day time (used to judge stale banners)', () => {
  const r = parseResetTime('resets 1:00 PM', NOW, { allowPast: true });
  assert.equal(r.resetAt, at(2026, 11, 14, 13, 0));
});

test('24-hour times only when unmistakable', () => {
  let r = parseResetTime('resets 15:45', NOW);
  assert.equal(r.ok, true);
  assert.equal(r.resetAt, at(2026, 11, 14, 15, 45));
  r = parseResetTime('resets 05:30', at(2026, 11, 14, 2, 0));
  assert.equal(r.resetAt, at(2026, 11, 14, 5, 30));
  r = parseResetTime('resets 00:15', at(2026, 11, 14, 23, 0));
  assert.equal(r.resetAt, at(2026, 11, 15, 0, 15));
  r = parseResetTime('resets 3:45', NOW);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'ambiguous-meridiem');
  r = parseResetTime('resets 12:00', NOW);
  assert.equal(r.reason, 'ambiguous-meridiem');
});

test('non-breaking / narrow spaces and a.m./p.m. spellings', () => {
  let r = parseResetTime('resets 3:45\u202fPM', NOW);
  assert.equal(r.resetAt, at(2026, 11, 14, 15, 45));
  r = parseResetTime('resets 3:45\u00a0p.m.', NOW);
  assert.equal(r.resetAt, at(2026, 11, 14, 15, 45));
});

test('relative times', () => {
  const cases = [
    ['Your limit will reset in 2 hours', 2 * 3600e3],
    ['resets in 45 minutes', 45 * 60e3],
    ['resets in 1 hour 30 minutes', 90 * 60e3],
    ['resets in 2h 15m', 135 * 60e3],
    ['resets in an hour', 3600e3],
    ['resets in about 3 hours', 3 * 3600e3],
    ['resets in 1 hr and 5 min', 65 * 60e3],
    ['resets in 30 seconds', 30e3],
    ['resets in less than a minute', 60e3]
  ];
  for (const [text, ms] of cases) {
    const r = parseResetTime(text, NOW);
    assert.equal(r.ok, true, text);
    assert.equal(r.kind, 'relative', text);
    assert.equal(r.resetAt, NOW + ms, text);
  }
});

test('absolute time wins when both forms appear', () => {
  const r = parseResetTime('Limit resets in 2 hours (at 4:00 PM)', NOW);
  assert.equal(r.kind, 'clock');
  assert.equal(r.resetAt, at(2026, 11, 14, 16, 0));
});

test('weekday and date forms (weekly limits)', () => {
  let r = parseResetTime('resets Fri 9:00 AM', NOW); // NOW is Saturday
  assert.equal(r.ok, true);
  assert.equal(r.kind, 'weekday');
  assert.equal(r.resetAt, at(2026, 11, 20, 9, 0));

  r = parseResetTime('resets on Saturday at 5pm', NOW);
  assert.equal(r.resetAt, at(2026, 11, 14, 17, 0));
  assert.equal(r.confidence, 'high'); // weekday forms are exempt from the clock-only plausibility check

  r = parseResetTime('resets Nov 17 at 9 AM', NOW);
  assert.equal(r.kind, 'date');
  assert.equal(r.resetAt, at(2026, 11, 17, 9, 0));

  r = parseResetTime('resets tomorrow 9:15 AM', NOW);
  assert.equal(r.resetAt, at(2026, 11, 15, 9, 15));
});

test('rejects unsafe or invalid input', () => {
  assert.equal(parseResetTime('', NOW).reason, 'empty');
  assert.equal(parseResetTime('You have hit your limit', NOW).reason, 'no-time-found');
  assert.equal(parseResetTime('resets 25:99', NOW).reason, 'invalid-time');
  assert.equal(parseResetTime('resets 13:00 PM', NOW).reason, 'invalid-time');
  assert.equal(parseResetTime('resets 0:30 PM', NOW).reason, 'invalid-time');
  assert.equal(parseResetTime('resets 3:75 PM', NOW).reason, 'invalid-time');
  assert.equal(parseResetTime('resets Friday', NOW).reason, 'missing-time');
  assert.equal(parseResetTime('resets Feb 31 at 3pm', NOW).reason, 'invalid-time');
  assert.equal(parseResetTime('resets in 40 days', NOW).reason, 'too-far');
  assert.equal(parseResetTime(null, NOW).ok, false);
});

test('clock-only times far in the future are flagged low confidence', () => {
  const r = parseResetTime('resets 3:45 PM', at(2026, 11, 14, 6, 0)); // 9.75 h away
  assert.equal(r.ok, true);
  assert.equal(r.confidence, 'low');
  assert.ok(r.warnings.length > 0);
});

test('explicit timezones: accepted only when they match the local zone', () => {
  const same = parseResetTime('resets 3:45 PM UTC', NOW, { localOffsetMinutes: () => 0 });
  assert.equal(same.ok, true);
  const diff = parseResetTime('resets 3:45 PM PST', NOW, { localOffsetMinutes: () => 330 });
  assert.equal(diff.ok, false);
  assert.equal(diff.reason, 'unsupported-timezone');
  const iana = parseResetTime('resets 3:45 PM Asia/Kolkata', NOW, { timeZone: 'Asia/Kolkata' });
  assert.equal(iana.ok, true);
  const ianaBad = parseResetTime('resets 3:45 PM America/Denver', NOW, { timeZone: 'Asia/Kolkata' });
  assert.equal(ianaBad.reason, 'unsupported-timezone');
});

test('only text after the reset keyword is considered', () => {
  const r = parseResetTime('Sent at 9:15 AM. You have hit your limit, resets 3:45 PM', NOW);
  assert.equal(r.resetAt, at(2026, 11, 14, 15, 45));
});

test('matched token is stable (used for de-duplication)', () => {
  const a = parseResetTime('You’ve hit your session limit · resets 3:45pm Upgrade plan', NOW);
  const b = parseResetTime('You’ve hit your session limit · resets 3:45pm', NOW);
  assert.equal(a.matched, b.matched);
  assert.equal(a.matched, '3:45pm');
});

test('wording seen on the live site: "until 3:00 PM" and "usage returns at 3:00 PM"', () => {
  const now = at(2026, 11, 14, 13, 0); // 1:00 PM
  let r = parseResetTime('You are out of free messages until 3:00 PM', now);
  assert.equal(r.ok, true);
  assert.equal(r.resetAt, at(2026, 11, 14, 15, 0));
  assert.equal(r.confidence, 'high');
  r = parseResetTime('Paused: Your free usage returns at 3:00 PM. Continue then.', now);
  assert.equal(r.ok, true);
  assert.equal(r.resetAt, at(2026, 11, 14, 15, 0));
  assert.equal(parseResetTime('You are out of free messages until tomorrow 9am', now).resetAt, at(2026, 11, 15, 9, 0));
});
