'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { setup } = require('./helpers/dom-env.js');

const COMPOSER = `
  <div class="composer-wrap"><div class="composer-inner">
    <div contenteditable="true" role="textbox" aria-label="Write your prompt to Claude"></div>
    <button aria-label="Send message">Send</button>
  </div></div>`;

function page(bodyHtml) {
  const env = setup('<!doctype html><html><body><main>' + bodyHtml + COMPOSER + '</main></body></html>');
  return env;
}
const THREAD = `<div class="thread">
  <div data-testid="user-message">Please write the whole migration guide.</div>
  <div class="font-claude-response"><p>Sure. Part 1 of the migration guide follows…</p></div>
</div>`;

const NOW = new Date(2026, 10, 14, 14, 0, 0).getTime();
const detect = (env, opts) => env.CAR.detector.detect(env.document, Object.assign({ now: NOW }, opts));

test('detects the session-limit banner and parses its reset time', () => {
  const env = page(THREAD + `<div role="status"><span>You've hit your session limit · resets 3:45pm</span> <a href="#">Upgrade</a></div>`);
  const r = detect(env);
  assert.equal(r.found, true, JSON.stringify(r.candidates.map((c) => c.reasons)));
  assert.equal(r.best.parsed.ok, true);
  assert.equal(r.best.parsed.resetAt, new Date(2026, 10, 14, 15, 45).getTime());
});

test('handles several wordings of the notice', () => {
  const variants = [
    ["You've reached your usage limit. Resets at 3:45 PM.", new Date(2026, 10, 14, 15, 45)],
    ['You’ve hit your limit · resets 11:30 PM', new Date(2026, 10, 14, 23, 30)],
    ['Usage limit reached · resets 4:15 PM', new Date(2026, 10, 14, 16, 15)],
    ["You've reached the maximum usage for now. Resets in 45 minutes", new Date(NOW + 45 * 60e3)],
    ['Your limit will reset in 2 hours', new Date(NOW + 2 * 3600e3)],
    ['You have reached your usage limit. It resets at 5pm', new Date(2026, 10, 14, 17, 0)]
  ];
  for (const [text, expected] of variants) {
    const env = page(THREAD + `<div role="alert">${text} <button>Upgrade plan</button></div>`);
    const r = detect(env);
    assert.equal(r.found, true, text + ' :: ' + JSON.stringify(r.candidates.map((c) => c.reasons)));
    assert.equal(r.best.parsed.ok, true, text);
    assert.equal(r.best.parsed.resetAt, expected.getTime(), text);
  }
});

test('finds a notice split across several inline elements', () => {
  const env = page(THREAD + `<div role="status"><span>You've hit your </span><b>session limit</b><span> · resets 3:45pm</span></div>`);
  const r = detect(env);
  assert.equal(r.found, true);
  assert.equal(r.best.parsed.ok, true);
});

test('limit notice without a reset time is found but flagged unparseable', () => {
  const env = page(THREAD + `<div role="status">You've reached the maximum usage for now. <a href="#">Upgrade</a></div>`);
  const r = detect(env);
  assert.equal(r.found, true);
  assert.equal(r.best.parsed.ok, false);
  assert.equal(r.best.parsed.reason, 'no-reset-phrase');
});

test('does NOT trigger on an assistant message that discusses limits', () => {
  const prose = `<div class="font-claude-response"><p>Claude plans have usage limits. If you hit your session limit, it
    resets on a rolling schedule — for example it resets 3pm if you started at 10am. Until then you can wait or upgrade.</p></div>`;
  const env = page(`<div class="thread">${prose}</div>`);
  assert.equal(detect(env).found, false);
});

test('does NOT trigger on a code block or quote that contains the exact notice text', () => {
  const env = page(`<div class="thread"><div class="font-claude-response"><p>The banner looks like this:</p>
    <pre><code>You've hit your session limit · resets 3:45pm</code></pre>
    <blockquote>You've hit your session limit · resets 3:45pm</blockquote></div></div>`);
  assert.equal(detect(env).found, false);
});

test('does NOT trigger on text inside a user message', () => {
  const env = page(`<div class="thread"><div data-testid="user-message">You've hit your usage limit · resets 3:45pm</div></div>`);
  assert.equal(detect(env).found, false);
});

test('does NOT trigger on text typed into the composer', () => {
  const env = setup(`<!doctype html><body><main><div contenteditable="true" role="textbox">You've hit your session limit · resets 3:45pm</div></main></body>`);
  assert.equal(detect(env).found, false);
});

test('conditional, quoted or question wording is rejected even in a short element', () => {
  for (const text of [
    "If you've hit your usage limit, it resets 3pm",
    'Have you hit your usage limit? It resets at 3pm',
    '"You\'ve hit your usage limit · resets 3pm" is the message you will see'
  ]) {
    const env = page(`<div role="status">${text}</div>`);
    assert.equal(detect(env).found, false, text);
  }
});

test('bare text with no structural evidence is not enough (class names may change, but a stray sentence stays ignored)', () => {
  const env = setup(`<!doctype html><body><div><p>Note: you've hit your usage limit · resets 3:45pm</p></div></body>`);
  const r = detect(env);
  assert.equal(r.found, false);
  assert.ok(r.candidates[0].score < 11);
});

test('very long text is never treated as the notice', () => {
  const filler = 'lorem ipsum dolor sit amet '.repeat(40);
  const env = page(`<div role="status">You've hit your usage limit · resets 3:45pm. ${filler}</div>`);
  const r = detect(env);
  assert.equal(r.found, false);
});

test('notice rendered as its own assistant-style bubble is still accepted', () => {
  const env = page(`<div class="font-claude-response"><div role="status">You've hit your session limit · resets 3:45pm <a>Upgrade</a></div></div>`);
  assert.equal(detect(env).found, true);
});

test('scan() works on just a newly added node or text node (MutationObserver path)', () => {
  const env = page(THREAD);
  assert.equal(detect(env).found, false);
  const banner = env.document.createElement('div');
  banner.setAttribute('role', 'status');
  banner.innerHTML = `You've hit your session limit · resets 3:45pm <a>Upgrade</a>`;
  env.document.querySelector('main').insertBefore(banner, env.document.querySelector('.composer-wrap'));
  const r = env.CAR.detector.scan([banner], { now: NOW });
  assert.equal(r.found, true);
  const r2 = env.CAR.detector.scan([banner.firstChild], { now: NOW });
  assert.equal(r2.found, true);
});

test('analyzeText / summarize helpers', () => {
  const env = page(THREAD + `<div role="status">You've hit your session limit · resets 3:45pm</div>`);
  const a = env.CAR.detector.analyzeText("If you've hit your usage limit, it resets 3pm");
  assert.deepEqual([a.strong, a.reset, a.hedged], [true, true, true]);
  const s = env.CAR.detector.summarize(detect(env));
  assert.equal(s.found, true);
  assert.equal(s.best.parsed.ok, true);
  assert.doesNotThrow(() => JSON.stringify(s));
});

test('regression: a notice with no reset time is not merged with unrelated text that mentions "resets" elsewhere', () => {
  const env = page(
    `<div class="thread"><div class="font-claude-response"><p>Claude plans have usage limits, which reset on a rolling basis. If you hit your session limit it resets 3pm
    for example, so you can wait until then or upgrade your plan to get more usage out of each session.</p></div></div>
    <div role="status">You've hit your session limit. <a href="#">Upgrade</a></div>`
  );
  const r = detect(env);
  assert.equal(r.found, true);
  assert.equal(r.best.text.startsWith("You've hit your session limit"), true, r.best.text);
  assert.equal(r.best.parsed.ok, false);
});

// ---- the real claude.ai wording (from a screenshot of the live site) ----
const LIVE_THREAD_CARD = `<div class="card"><svg aria-hidden="true"></svg><span>Paused: Your free usage returns at 3:00 PM. Continue then.</span><button disabled>Continue</button></div>`;
const LIVE_BANNER = `<div class="notice"><span>You are out of free messages until 3:00 PM</span><button>Upgrade</button></div>`;
const LIVE_NOW = new Date(2026, 10, 14, 13, 0, 0).getTime();

test('live site: "You are out of free messages until 3:00 PM" above the message box is detected and parsed', () => {
  const env = page(THREAD + LIVE_BANNER);
  const r = detect(env, { now: LIVE_NOW });
  assert.equal(r.found, true, JSON.stringify(r.candidates.map((c) => [c.text, c.score, c.reasons])));
  assert.equal(r.best.parsed.ok, true);
  assert.equal(r.best.parsed.resetAt, new Date(2026, 10, 14, 15, 0).getTime());
});

test('live site: the in-thread "Paused: Your free usage returns at 3:00 PM" card is detected and parsed', () => {
  const env = page(`<div class="thread"><div data-testid="user-message">Please continue</div>${LIVE_THREAD_CARD}</div>`);
  const r = detect(env, { now: LIVE_NOW });
  assert.equal(r.found, true, JSON.stringify(r.candidates.map((c) => [c.text, c.score, c.reasons])));
  assert.equal(r.best.parsed.resetAt, new Date(2026, 10, 14, 15, 0).getTime());
});

test('live site: both notices together resolve to one reset time', () => {
  const env = page(`<div class="thread"><div data-testid="user-message">Please continue</div>${LIVE_THREAD_CARD}</div>` + LIVE_BANNER);
  const r = detect(env, { now: LIVE_NOW });
  assert.equal(r.found, true);
  assert.equal(r.best.parsed.resetAt, new Date(2026, 10, 14, 15, 0).getTime());
});

test('a notice that lives inside its own editable-looking box (not the message box) is still found', () => {
  const env = page(`<div class="notice"><div contenteditable="true" role="textbox" id="notice-box">You are out of free messages until 3:00 PM</div><button>Upgrade</button></div>`);
  const r = detect(env, { now: LIVE_NOW });
  assert.equal(r.found, true, JSON.stringify(r.candidates.map((c) => [c.text, c.score, c.reasons])));
});

test('the new wording does not trigger on assistant prose or quoted text', () => {
  const prose = `<div class="font-claude-response"><p>Free plans pause when you run out. Your free usage returns at the time shown, so if you are out of free messages until
    later today, you can wait, or upgrade; the exact time depends on when you started your session and on how long your earlier messages were.</p></div>`;
  assert.equal(detect(page(`<div class="thread">${prose}</div>`), { now: LIVE_NOW }).found, false);
  const quoted = `<div class="font-claude-response"><p>It says:</p><blockquote>You are out of free messages until 3:00 PM</blockquote></div>`;
  assert.equal(detect(page(`<div class="thread">${quoted}</div>`), { now: LIVE_NOW }).found, false);
  const typed = setup(`<!doctype html><body><main><div contenteditable="true" role="textbox">You are out of free messages until 3:00 PM</div></main></body>`);
  assert.equal(detect(typed, { now: LIVE_NOW }).found, false);
});
