/* Reset-time parser. Pure functions, no DOM, no chrome.* APIs.
 *
 * parseResetTime("You've hit your session limit · resets 3:45pm", now) ->
 *   { ok: true, resetAt: <epoch ms>, kind: 'clock'|'weekday'|'date'|'relative', matched: '3:45pm',
 *     confidence: 'high'|'low', waitMs, warnings: [] }
 *   { ok: false, reason: 'no-time-found'|'ambiguous-meridiem'|'invalid-time'|'unsupported-timezone'|'too-far'|... }
 *
 * Safety rules:
 *  - a clock time without am/pm is only accepted when it is unmistakably 24-hour (13:00-23:59, 00:xx, or "05:30");
 *  - an explicit timezone that differs from the browser's is rejected rather than guessed;
 *  - a clock-only time that would be more than `clockOnlyMaxWaitMs` away is flagged confidence:'low'
 *    (session limits reset within hours, so a far-away time-of-day usually means a stale message). */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  const CAR = (root.CAR = root.CAR || {});
  CAR.parseResetTime = api.parseResetTime;
  CAR.resetParser = api;
})(typeof globalThis !== 'undefined' ? globalThis : self, function () {
  'use strict';

  const MIN = 60 * 1000;
  const HOUR = 60 * MIN;
  const DAY = 24 * HOUR;

  const DEFAULTS = {
    graceMs: 60 * 1000, // a time that passed < 1 min ago counts as "now" instead of tomorrow
    maxWaitMs: 8 * DAY,
    clockOnlyMaxWaitMs: 6 * HOUR,
    allowPast: false, // true: never roll a past clock time to tomorrow (used to judge stale banners)
    timeZone: undefined, // override for tests
    localOffsetMinutes: undefined // override for tests: (date) => minutes east of UTC
  };

  const WEEKDAYS = { sun: 0, sunday: 0, mon: 1, monday: 1, tue: 2, tues: 2, tuesday: 2, wed: 3, wednesday: 3, thu: 4, thur: 4, thurs: 4, thursday: 4, fri: 5, friday: 5, sat: 6, saturday: 6 };
  const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, sept: 8, oct: 9, nov: 10, dec: 11 };
  const TZ_OFFSETS = { utc: 0, gmt: 0, est: -300, edt: -240, cst: -360, cdt: -300, mst: -420, mdt: -360, pst: -480, pdt: -420, ist: 330, jst: 540, cet: 60, cest: 120, bst: 60 };

  const UNIT = '(?:days?|hours?|hrs?|hr|minutes?|mins?|min|seconds?|secs?|sec|d|h|m|s)';
  const COMPONENT = '(?:\\d+(?:\\.\\d+)?\\s*|(?:an?|one)\\s+)' + UNIT + '\\b';
  const RELATIVE_RE = new RegExp(
    '(?:^|\\s)(in\\s+(?:(?:about|around|approximately|roughly|~)\\s*)?' +
      COMPONENT +
      '(?:\\s*(?:,|and|&)?\\s*' +
      COMPONENT +
      ')*)',
    'i'
  );
  const LESS_THAN_MINUTE_RE = /(?:^|\s)in\s+less\s+than\s+(?:a|one|1)\s+minute\b/i;

  const CLOCK_A = /\b(\d{1,2}):(\d{2})(?::\d{2})?\s*(am|pm)?\b/i;
  const CLOCK_B = /\b(\d{1,2})\s*(am|pm)\b/i;
  const CLOCK_WORD = /\b(noon|midnight)\b/i;
  const WEEKDAY_RE = /\b(sunday|monday|tuesday|wednesday|thursday|friday|saturday|sun|mon|tues?|wed|thu(?:rs?)?|fri|sat)\b/i;
  const MONTH_NAMES = '(jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)[a-z]*\\.?';
  const MONTH_DAY_RE = new RegExp('\\b' + MONTH_NAMES + '\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b', 'i');
  const DAY_MONTH_RE = new RegExp('\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+' + MONTH_NAMES + '\\b', 'i');
  const TODAY_TOMORROW_RE = /\b(today|tomorrow)\b/i;
  const TZ_ABBR_RE = /\b(utc|gmt|est|edt|cst|cdt|mst|mdt|pst|pdt|ist|jst|cet|cest|bst)\b/i;
  const TZ_IANA_RE = /\b([A-Z][A-Za-z]+\/[A-Z][A-Za-z_]+(?:\/[A-Z][A-Za-z_]+)?)\b/;
  const RESET_KEYWORD_RE = /\bre-?sets?\b|\bresetting\b|\brefreshes\b|\bavailable again\b|\bresumes?\b|\buntil\b|\breturns?\b|\brenews?\b/i;

  function normalize(input) {
    return String(input == null ? '' : input)
      .replace(/[\u00a0\u202f\u2009\u2007]/g, ' ')
      .replace(/[\u2018\u2019]/g, "'")
      .replace(/\b([ap])\.\s?m\b\.?/gi, '$1m')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function fail(reason, extra) {
    return Object.assign({ ok: false, reason: reason }, extra || {});
  }

  function wordToNumber(w) {
    const s = w.toLowerCase();
    if (s === 'a' || s === 'an' || s === 'one') return 1;
    return parseFloat(s);
  }

  function unitMs(u) {
    const s = u.toLowerCase();
    if (s.startsWith('d')) return DAY;
    if (s.startsWith('h')) return HOUR;
    if (s.startsWith('mi') || s === 'm') return MIN;
    return 1000; // seconds
  }

  function parseRelative(seg) {
    if (LESS_THAN_MINUTE_RE.test(seg)) {
      const m = LESS_THAN_MINUTE_RE.exec(seg);
      return { ms: MIN, matched: m[0].trim() };
    }
    const m = RELATIVE_RE.exec(seg);
    if (!m) return null;
    const phrase = m[1];
    const compRe = new RegExp('(\\d+(?:\\.\\d+)?|\\ban?(?=\\s)|\\bone(?=\\s))\\s*(' + UNIT.slice(3, -1) + ')\\b', 'gi');
    let total = 0;
    let c;
    let count = 0;
    while ((c = compRe.exec(phrase))) {
      total += wordToNumber(c[1]) * unitMs(c[2]);
      count++;
    }
    if (!count || !(total > 0)) return { error: 'invalid-time' };
    return { ms: Math.round(total), matched: phrase.trim() };
  }

  function findClock(seg) {
    const hits = [];
    let m = CLOCK_A.exec(seg);
    if (m) hits.push({ idx: m.index, type: 'A', m: m });
    m = CLOCK_B.exec(seg);
    if (m) hits.push({ idx: m.index, type: 'B', m: m });
    m = CLOCK_WORD.exec(seg);
    if (m) hits.push({ idx: m.index, type: 'W', m: m });
    if (!hits.length) return null;
    hits.sort((a, b) => a.idx - b.idx);
    const h0 = hits[0];
    const mm = h0.m;
    if (h0.type === 'W') {
      return { hour: mm[1].toLowerCase() === 'noon' ? 12 : 0, minute: 0, matched: mm[0] };
    }
    let hour = parseInt(mm[1], 10);
    const minute = h0.type === 'A' ? parseInt(mm[2], 10) : 0;
    const meridiem = (h0.type === 'A' ? mm[3] : mm[2]) || '';
    if (minute > 59) return { error: 'invalid-time' };
    if (meridiem) {
      if (hour < 1 || hour > 12) return { error: 'invalid-time' };
      hour = (hour % 12) + (meridiem.toLowerCase() === 'pm' ? 12 : 0);
    } else {
      if (hour > 23) return { error: 'invalid-time' };
      const rawHour = mm[1];
      const unmistakable24h = hour >= 13 || hour === 0 || (rawHour.length === 2 && rawHour[0] === '0');
      if (!unmistakable24h) return { error: 'ambiguous-meridiem' };
    }
    return { hour: hour, minute: minute, matched: mm[0].trim() };
  }

  function findTimezone(seg) {
    const iana = TZ_IANA_RE.exec(seg);
    if (iana) return { kind: 'iana', value: iana[1] };
    const abbr = TZ_ABBR_RE.exec(seg);
    if (abbr) return { kind: 'abbr', value: abbr[1].toLowerCase() };
    return null;
  }

  function timezoneMatches(tz, date, opt) {
    if (tz.kind === 'iana') {
      let local = opt.timeZone;
      if (!local) {
        try {
          local = Intl.DateTimeFormat().resolvedOptions().timeZone;
        } catch (_) {
          return false;
        }
      }
      return String(local).toLowerCase() === tz.value.toLowerCase();
    }
    const offset = TZ_OFFSETS[tz.value];
    const localOffset = typeof opt.localOffsetMinutes === 'function' ? opt.localOffsetMinutes(date) : -date.getTimezoneOffset();
    return offset === localOffset;
  }

  function atTime(base, hour, minute, dayOffset) {
    const d = new Date(base);
    d.setHours(hour, minute, 0, 0);
    if (dayOffset) d.setDate(d.getDate() + dayOffset);
    return d;
  }

  function parseResetTime(input, now, options) {
    const opt = Object.assign({}, DEFAULTS, options || {});
    if (now == null) now = Date.now();
    const text = normalize(input);
    if (!text) return fail('empty');

    const kw = RESET_KEYWORD_RE.exec(text);
    const seg = kw ? text.slice(kw.index + kw[0].length) : text;
    const warnings = [];

    const clock = findClock(seg);
    if (clock && clock.error) return fail(clock.error);

    let date = null;
    let kind = null;
    const parts = [];
    const tz = findTimezone(seg);

    if (clock) {
      const md = MONTH_DAY_RE.exec(seg);
      const dm = md ? null : DAY_MONTH_RE.exec(seg);
      const wd = WEEKDAY_RE.exec(seg);
      const tt = TODAY_TOMORROW_RE.exec(seg);
      const grace = opt.graceMs;

      if (md || dm) {
        const monthKey = (md ? md[1] : dm[2]).toLowerCase();
        const month = MONTHS[monthKey];
        const day = parseInt(md ? md[2] : dm[1], 10);
        if (month === undefined || day < 1 || day > 31) return fail('invalid-time');
        let year = new Date(now).getFullYear();
        let d = new Date(year, month, day, clock.hour, clock.minute, 0, 0);
        if (d.getMonth() !== month) return fail('invalid-time'); // e.g. Feb 31
        if (d.getTime() <= now - grace && !opt.allowPast) {
          d = new Date(year + 1, month, day, clock.hour, clock.minute, 0, 0);
        }
        date = d;
        kind = 'date';
        parts.push((md || dm)[0].trim());
      } else if (wd) {
        const target = WEEKDAYS[wd[1].toLowerCase()];
        let d = atTime(now, clock.hour, clock.minute, 0);
        d.setDate(d.getDate() + ((target - d.getDay() + 7) % 7));
        if (d.getTime() <= now - grace && !opt.allowPast) d.setDate(d.getDate() + 7);
        date = d;
        kind = 'weekday';
        parts.push(wd[0]);
      } else if (tt && tt[1].toLowerCase() === 'tomorrow') {
        date = atTime(now, clock.hour, clock.minute, 1);
        kind = 'clock';
        parts.push(tt[0]);
      } else {
        let d = atTime(now, clock.hour, clock.minute, 0);
        if (d.getTime() <= now - grace && !opt.allowPast) d = atTime(now, clock.hour, clock.minute, 1);
        date = d;
        kind = 'clock';
        if (tt) parts.push(tt[0]);
      }
      parts.push(clock.matched);
    } else {
      const rel = parseRelative(seg);
      if (rel && rel.error) return fail(rel.error);
      if (rel) {
        date = new Date(now + rel.ms);
        kind = 'relative';
        parts.push(rel.matched);
      } else if (WEEKDAY_RE.test(seg) || MONTH_DAY_RE.test(seg) || DAY_MONTH_RE.test(seg)) {
        return fail('missing-time');
      } else {
        return fail('no-time-found');
      }
    }

    if (tz && kind !== 'relative' && !timezoneMatches(tz, date, opt)) {
      return fail('unsupported-timezone', { timezone: tz.value });
    }

    const waitMs = date.getTime() - now;
    if (waitMs > opt.maxWaitMs) return fail('too-far', { waitMs: waitMs });

    let confidence = 'high';
    if (kind === 'clock' && waitMs > opt.clockOnlyMaxWaitMs) {
      confidence = 'low';
      warnings.push('clock-only time is more than ' + Math.round(opt.clockOnlyMaxWaitMs / HOUR) + 'h away');
    }

    return {
      ok: true,
      resetAt: date.getTime(),
      kind: kind,
      matched: parts.join(' ').trim(),
      confidence: confidence,
      waitMs: waitMs,
      warnings: warnings
    };
  }

  return { parseResetTime: parseResetTime, normalize: normalize, DEFAULTS: DEFAULTS };
});
