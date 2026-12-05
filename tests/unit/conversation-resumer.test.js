'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { setup } = require('./helpers/dom-env.js');

const PROMPT = 'Please continue exactly where you stopped.';

/** Minimal fake of Claude's page: contenteditable composer + Send button that posts a user message. */
function fakeClaude(extraHtml = '', { sendWorks = true, enterWorks = false } = {}) {
  const env = setup(`<!doctype html><html><body><main>
    <div class="thread"><div data-testid="user-message">hello</div></div>
    ${extraHtml}
    <div class="wrap"><div id="composer" contenteditable="true" role="textbox" aria-label="Write your prompt to Claude"></div>
    <button id="send" aria-label="Send message">Send</button></div></main></body></html>`);
  const d = env.document;
  const composer = d.getElementById('composer');
  const send = d.getElementById('send');
  env.sent = [];
  const post = () => {
    const text = composer.textContent.trim();
    if (!text) return;
    env.sent.push(text);
    const m = d.createElement('div');
    m.setAttribute('data-testid', 'user-message');
    m.textContent = text;
    d.querySelector('.thread').appendChild(m);
    composer.textContent = '';
    const stop = d.createElement('button');
    stop.setAttribute('aria-label', 'Stop response');
    stop.id = 'stop';
    d.querySelector('.wrap').appendChild(stop);
  };
  if (sendWorks) send.addEventListener('click', post);
  if (enterWorks) composer.addEventListener('keydown', (e) => e.key === 'Enter' && post());
  env.composer = composer;
  env.send = send;
  return env;
}

const loaded = (env) => new Promise((res) => (env.document.readyState === 'complete' ? res() : env.window.addEventListener('load', res)));
const run = async (env, over) => (await loaded(env), env.CAR.resumer.resume(Object.assign({ prompt: PROMPT, expectedPath: '/chat/test-conversation', sendId: 's1' }, over)));

test('inserts the prompt and submits it exactly once', async () => {
  const env = fakeClaude();
  const r = await run(env);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(env.sent, [PROMPT]);
});

test('the same attempt id can never be submitted twice (even after the first one succeeded)', async () => {
  const env = fakeClaude();
  assert.equal((await run(env)).ok, true);
  env.document.getElementById('stop').remove();
  const again = await run(env);
  assert.equal(again.ok, false);
  assert.equal(again.reason, 'duplicate');
  assert.equal(env.sent.length, 1);
});

test('refuses when the tab is on a different conversation', async () => {
  const env = fakeClaude();
  const r = await run(env, { expectedPath: '/chat/another' });
  assert.equal(r.reason, 'conversation-changed');
  assert.equal(env.sent.length, 0);
});

test('never overwrites a draft the user is typing', async () => {
  const env = fakeClaude();
  env.composer.textContent = 'my half-written question';
  const r = await run(env);
  assert.equal(r.reason, 'composer-busy');
  assert.equal(env.composer.textContent, 'my half-written question');
  assert.equal(env.sent.length, 0);
});

test('does nothing if Claude is already generating (user resumed manually)', async () => {
  const env = fakeClaude('<button aria-label="Stop response"></button>');
  const r = await run(env);
  assert.equal(r.reason, 'user-resumed');
  assert.equal(env.sent.length, 0);
});

test('reports still-limited with the new reset time when a different future reset is displayed', async () => {
  const env = fakeClaude(`<div role="status">You've hit your session limit · resets in 3 hours <a>Upgrade</a></div>`);
  const r = await run(env, { knownRaw: '3:45pm' });
  assert.equal(r.reason, 'still-limited');
  assert.ok(r.newResetAt > Date.now() + 2.9 * 3600e3);
  assert.equal(env.sent.length, 0);
});

test('a stale copy of the same notice (same reset text) does not block sending', async () => {
  const env = fakeClaude(`<div role="status">You've hit your session limit · resets in 3 hours <a>Upgrade</a></div>`);
  const r = await run(env, { knownRaw: 'in 3 hours' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(env.sent.length, 1);
});

test('offline is reported as a transient failure', async () => {
  const env = fakeClaude();
  Object.defineProperty(env.window.navigator, 'onLine', { value: false, configurable: true });
  const r = await run(env);
  assert.equal(r.reason, 'offline');
  assert.equal(env.sent.length, 0);
});

test('no composer on the page', async () => {
  const env = setup('<!doctype html><body><p>nothing here</p></body>');
  assert.equal((await run(env)).reason, 'composer-not-found');
});

test('falls back to Enter when the Send button does nothing, and still submits only once', async () => {
  const env = fakeClaude('', { sendWorks: false, enterWorks: true });
  const r = await run(env);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(env.sent.length, 1);
});

test('reports submit-failed (and leaves the text for the user) when nothing sends it', async () => {
  const env = fakeClaude('', { sendWorks: false, enterWorks: false });
  const r = await run(env);
  assert.equal(r.reason, 'submit-failed');
  assert.equal(env.sent.length, 0);
  assert.ok(env.composer.textContent.includes('Please continue'));
});

test('composer discovery prefers the message box over inline edit boxes', () => {
  const env = fakeClaude('<div class="thread"><textarea id="edit-old-message" aria-label="Edit message"></textarea></div>');
  assert.equal(env.CAR.resumer.findComposer(env.document).id, 'composer');
});

test('works with a plain textarea composer too', async () => {
  const env = setup(`<!doctype html><body><main><textarea id="c" placeholder="Message Claude"></textarea><button aria-label="Send message">Send</button></main></body>`);
  const d = env.document;
  const sent = [];
  d.querySelector('button').addEventListener('click', () => {
    sent.push(d.getElementById('c').value);
    const m = d.createElement('div');
    m.setAttribute('data-testid', 'user-message');
    m.textContent = d.getElementById('c').value;
    d.querySelector('main').appendChild(m); // like Claude, the sent message shows up in the thread
    d.getElementById('c').value = '';
  });
  const r = await run(env);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(sent, [PROMPT]);
});

test('stricter verification: a cleared box with no sign of the message or of Claude starting is NOT reported as success', async () => {
  const env = fakeClaude('', { sendWorks: false });
  let clicks = 0;
  env.send.addEventListener('click', () => {
    clicks++;
    env.composer.textContent = ''; // box clears, but nothing appears in the thread and Claude never starts
  });
  const r = await run(env);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'unconfirmed');
  assert.equal(clicks, 1, 'Send must not be pressed again');
  assert.equal(env.sent.length, 0);
});

test('cooldown: the same schedule cannot auto-submit twice with different attempt ids (a new schedule and the manual override still can)', async () => {
  const env = fakeClaude();
  assert.equal((await run(env, { sendId: 'a1', scheduleId: 'S1' })).ok, true);
  env.document.getElementById('stop').remove();
  const second = await run(env, { sendId: 'a2', scheduleId: 'S1' });
  assert.equal(second.reason, 'duplicate');
  assert.equal(env.sent.length, 1);
  const manual = await run(env, { sendId: 'a3', scheduleId: 'S1', manual: true });
  assert.equal(manual.ok, true, JSON.stringify(manual));
  env.document.getElementById('stop').remove();
  const fresh = await run(env, { sendId: 'a4', scheduleId: 'S2' });
  assert.equal(fresh.ok, true, JSON.stringify(fresh));
  assert.equal(env.sent.length, 3);
});

test('selfTest: types one character, sees Send react, removes it, never sends', async () => {
  const env = fakeClaude();
  env.send.disabled = true;
  env.composer.addEventListener('input', () => (env.send.disabled = !env.composer.textContent.trim()));
  await new Promise((res) => (env.document.readyState === 'complete' ? res() : env.window.addEventListener('load', res)));
  const r = await env.CAR.resumer.selfTest();
  assert.equal(r.composerFound, true);
  assert.equal(r.sendButtonFound, true);
  assert.equal(r.inserted, true);
  assert.equal(r.sendEnabledAfterInsert, true);
  assert.equal(r.sendReaction, 'changed');
  assert.equal(r.cleared, true);
  assert.equal(env.composer.textContent, '');
  assert.equal(env.sent.length, 0);
});

test('selfTest is INCONCLUSIVE, not a pass, when Send was already enabled before typing (even if the editor ignores input)', async () => {
  const env = fakeClaude();
  env.send.disabled = false; // always enabled, and no input listener: the "app" never learns about the text
  await new Promise((res) => (env.document.readyState === 'complete' ? res() : env.window.addEventListener('load', res)));
  const r = await env.CAR.resumer.selfTest();
  assert.equal(r.sendEnabledBefore, true);
  assert.equal(r.sendEnabledAfterInsert, true);
  assert.equal(r.sendReaction, 'inconclusive');
});

test('selfTest reports no-button when the page has no Send button', async () => {
  const env = fakeClaude();
  env.send.remove();
  const r = await env.CAR.resumer.selfTest();
  assert.equal(r.sendReaction, 'no-button');
});

test('selfTest flags an editor that ignores programmatic input (Send never reacts), and skips when there is a draft', async () => {
  const env = fakeClaude();
  env.send.disabled = true; // stays disabled: the "app" never learns about the text
  const r = await env.CAR.resumer.selfTest();
  assert.equal(r.inserted, true);
  assert.equal(r.sendEnabledAfterInsert, false);
  assert.equal(r.sendReaction, 'none');

  const env2 = fakeClaude();
  env2.composer.textContent = 'my draft';
  const r2 = await env2.CAR.resumer.selfTest();
  assert.match(r2.skipped, /draft/);
  assert.equal(env2.composer.textContent, 'my draft');
});

test('selfTest: on the live layout the Send button only appears after typing (voice buttons while empty) and that counts as a reaction', async () => {
  const env = setup(`<!doctype html><body><main><div class="wrap"><div id="c" contenteditable="true" role="textbox" aria-label="Write a message"></div><button aria-label="Use voice mode">v</button></div></main></body>`);
  const d = env.document;
  d.getElementById('c').addEventListener('input', () => {
    if (d.getElementById('c').textContent.trim() && !d.getElementById('s')) {
      const b = d.createElement('button');
      b.id = 's';
      b.setAttribute('aria-label', 'Send message');
      d.querySelector('.wrap').appendChild(b);
    }
  });
  await new Promise((res) => (d.readyState === 'complete' ? res() : env.window.addEventListener('load', res)));
  const r = await env.CAR.resumer.selfTest();
  assert.equal(r.sendEnabledBefore, false);
  assert.equal(r.sendReaction, 'changed');
  assert.equal(r.sendButtonFound, true);
  assert.equal(r.cleared, true);
});
