/* Conversation resumer: everything that touches Claude's message box.
 *
 * Uses ordinary DOM interaction only (focus, type like a user would, click Send). No internal APIs, no fetch calls.
 * resume() performs its checks in a fixed order and returns { ok, reason, ... } so the background can decide what
 * to do. Once the Send button has been pressed the attempt is recorded in sessionStorage (keyed by sendId), so a
 * reloaded page or a repeated message can never submit the same attempt twice.
 */
(function (root) {
  'use strict';
  const CAR = (root.CAR = root.CAR || {});
  const dom = CAR.dom;
  const det = () => CAR.detector;

  const SEL = {
    composer: '[contenteditable]:not([contenteditable="false"]),textarea,[role="textbox"]',
    stop: 'button[aria-label*="stop" i],[data-testid="stop-button"],[data-is-streaming="true"]',
    send: 'button[aria-label*="send" i],[data-testid*="send"],button[type="submit"]',
    placeholderish: /message|reply|write|prompt|ask|chat|claude/i
  };

  const shared = { generationSeenAt: 0, selfSubmitting: false };
  const LAST_SEND_KEY = 'car:last-send';
  const SEND_COOLDOWN_MS = 120000; // one schedule never auto-submits twice within 2 minutes, whatever the attempt id

  function isTextField(el) {
    return el && (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT');
  }

  function readText(el) {
    if (!el) return '';
    if (isTextField(el)) return el.value || '';
    return (el.innerText !== undefined ? el.innerText : el.textContent) || '';
  }

  function cfg() {
    return det().DEFAULT_CONFIG.selectors;
  }

  /** Pick the active conversation input: score every visible editable, prefer the lowest on the page. */
  function findComposer(doc) {
    doc = doc || root.document;
    const sel = cfg();
    let best = null;
    let bestScore = -Infinity;
    let bestTop = -Infinity;
    for (const el of doc.querySelectorAll(SEL.composer)) {
      if (!dom.isVisible(el) || el.disabled || el.readOnly || el.getAttribute('aria-disabled') === 'true') continue;
      if (el.tagName === 'INPUT') continue;
      if (dom.closestAny(el, sel.userMessage)) continue;
      let score = 0;
      if (el.getAttribute('role') === 'textbox') score += 2;
      if (el.classList && el.classList.contains('ProseMirror')) score += 1;
      const hint = [el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.getAttribute('data-placeholder'), el.getAttribute('data-testid')].join(' ');
      if (SEL.placeholderish.test(hint)) score += 1;
      if (findSendButton(doc, el)) score += 2;
      if (dom.closestAny(el, sel.assistantMessage)) score -= 3;
      const top = dom.noLayout() ? 0 : el.getBoundingClientRect().top;
      // later in the document / lower on screen wins ties
      if (score > bestScore || (score === bestScore && top >= bestTop)) {
        best = el;
        bestScore = score;
        bestTop = top;
      }
    }
    return best;
  }

  function isGenerating(doc) {
    doc = doc || root.document;
    for (const el of doc.querySelectorAll(SEL.stop)) {
      if (dom.isVisible(el)) return true;
    }
    return false;
  }

  function findSendButton(doc, composer) {
    doc = doc || root.document;
    let scope = composer;
    for (let i = 0; scope && i < 7; i++, scope = scope.parentElement) {
      for (const b of scope.querySelectorAll(SEL.send)) {
        const label = (b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('data-testid') || '');
        if (/stop/i.test(label)) continue;
        if (!dom.isVisible(b)) continue;
        return b;
      }
    }
    return null;
  }

  const buttonEnabled = (b) => !!b && !b.disabled && b.getAttribute('aria-disabled') !== 'true';

  function selectAll(el) {
    try {
      const view = el.ownerDocument.defaultView;
      const sel = view.getSelection();
      const range = el.ownerDocument.createRange();
      range.selectNodeContents(el);
      sel.removeAllRanges();
      sel.addRange(range);
    } catch (_) {
      /* selection is best-effort */
    }
  }

  /** Type text into a textarea or rich contenteditable (ProseMirror-style). Returns true if it shows up. */
  function insertText(el, text) {
    const probe = text.slice(0, Math.min(30, text.length));
    const has = () => readText(el).includes(probe);
    el.focus();
    if (isTextField(el)) {
      const proto = el.tagName === 'TEXTAREA' ? root.HTMLTextAreaElement : root.HTMLInputElement;
      const setter = proto && Object.getOwnPropertyDescriptor(proto.prototype, 'value');
      if (setter && setter.set) setter.set.call(el, text);
      else el.value = text;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return has();
    }
    const doc = el.ownerDocument;
    selectAll(el);
    try {
      if (typeof doc.execCommand === 'function') doc.execCommand('insertText', false, text);
    } catch (_) {
      /* fall through to the next strategy */
    }
    if (has()) return true;
    try {
      const dt = new DataTransfer();
      dt.setData('text/plain', text);
      selectAll(el);
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    } catch (_) {
      /* DataTransfer/ClipboardEvent may be unavailable */
    }
    if (has()) return true;
    try {
      el.dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertText', data: text, bubbles: true, cancelable: true }));
    } catch (_) {
      /* ignore */
    }
    if (has()) return true;
    el.textContent = text;
    try {
      el.dispatchEvent(new InputEvent('input', { inputType: 'insertText', data: text, bubbles: true }));
    } catch (_) {
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }
    return has();
  }

  function pressEnter(el) {
    el.focus();
    const init = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
    el.dispatchEvent(new KeyboardEvent('keydown', init));
    el.dispatchEvent(new KeyboardEvent('keypress', init));
    el.dispatchEvent(new KeyboardEvent('keyup', init));
  }

  /** How many text nodes outside the editable composer contain this prefix (used to see our message appear). */
  function countPrompt(doc, prefix) {
    const editable = cfg().editable;
    const walker = doc.createTreeWalker(doc.body, 4, null);
    let n;
    let count = 0;
    while ((n = walker.nextNode())) {
      if (!n.nodeValue || n.nodeValue.indexOf(prefix) === -1) continue;
      if (dom.closestAny(n.parentElement, editable)) continue;
      count++;
    }
    return count;
  }

  const fail = (reason, extra) => Object.assign({ ok: false, reason: reason }, extra || {});

  /**
   * opts: { prompt, expectedPath, knownRaw, sendId, scheduleId, manual }
   * reasons: duplicate, offline, not-ready, conversation-changed, composer-not-found, user-resumed,
   *          composer-busy, still-limited, insert-failed, submit-failed
   */
  async function resume(opts) {
    const doc = root.document;
    const prompt = String(opts.prompt || '').trim();
    if (!prompt) return fail('submit-failed');
    const sentinel = 'car:sent:' + opts.sendId;
    try {
      if (root.sessionStorage.getItem(sentinel)) return fail('duplicate');
    } catch (_) {
      /* sessionStorage can be blocked; the background's phase guard still prevents duplicates */
    }

    if (!opts.manual) {
      try {
        const [lastSchedule, lastTime] = String(root.sessionStorage.getItem(LAST_SEND_KEY) || '|').split('|');
        if (lastSchedule === String(opts.scheduleId) && Date.now() - Number(lastTime) < SEND_COOLDOWN_MS) return fail('duplicate');
      } catch (_) {
        /* ignore */
      }
    }
    if (root.navigator && root.navigator.onLine === false) return fail('offline');
    if (doc.readyState === 'loading') return fail('not-ready');
    if (dom.pathKey() !== opts.expectedPath) return fail('conversation-changed');

    const composer = findComposer(doc);
    if (!composer) return fail('composer-not-found');
    if (isGenerating(doc)) return fail('user-resumed');
    const existing = readText(composer).trim();
    if (existing && existing !== prompt) return fail('composer-busy');

    // Is a limit notice still showing, and does it promise a later reset than the one we waited for?
    const found = det().detect(doc, { parseOptions: { allowPast: true } });
    if (found.found && found.best.parsed && found.best.parsed.ok) {
      const p = found.best.parsed;
      const same = opts.knownRaw && dom.normalize(p.matched) === dom.normalize(opts.knownRaw);
      if (!same && p.resetAt - Date.now() > 15000) return fail('still-limited', { newResetAt: p.resetAt, raw: p.matched });
    }

    if (!insertText(composer, prompt)) return fail('insert-failed');

    await dom.waitFor(() => buttonEnabled(findSendButton(doc, composer)), { timeout: 3000, interval: 100 });
    const button = findSendButton(doc, composer);
    const prefix = prompt.slice(0, 40);
    const before = countPrompt(doc, prefix);
    const composerCleared = () => {
      const c = composer.isConnected ? composer : findComposer(doc);
      return !c || !readText(c).includes(prefix.slice(0, 20));
    };

    // Point of no return: record the attempt before pressing Send.
    try {
      root.sessionStorage.setItem(sentinel, String(Date.now()));
      root.sessionStorage.setItem(LAST_SEND_KEY, String(opts.scheduleId) + '|' + Date.now());
    } catch (_) {
      /* ignore */
    }
    shared.selfSubmitting = true;
    const startedAt = Date.now();
    try {
      if (buttonEnabled(button)) button.click();
      else pressEnter(composer);
      let sent = await dom.waitFor(() => composerCleared() || isGenerating(doc), { timeout: 4000, interval: 100 });
      if (!sent && !composerCleared()) {
        pressEnter(composer); // one fallback, only while our text is still sitting in the box
        sent = await dom.waitFor(() => composerCleared() || isGenerating(doc), { timeout: 4000, interval: 100 });
      }
      if (!sent) return fail('submit-failed');
      const confirmed = await dom.waitFor(() => isGenerating(doc) || countPrompt(doc, prefix) > before, { timeout: 10000, interval: 200 });
      // Stricter than "the box cleared": success needs Claude to start generating OR our text to appear in the thread.
      if (!confirmed) return fail('unconfirmed');
      return { ok: true, confidence: 'high', startedAt: startedAt };
    } finally {
      shared.selfSubmitting = false;
    }
  }

  function clearComposer(el) {
    if (isTextField(el)) {
      const proto = el.tagName === 'TEXTAREA' ? root.HTMLTextAreaElement : root.HTMLInputElement;
      const setter = proto && Object.getOwnPropertyDescriptor(proto.prototype, 'value');
      if (setter && setter.set) setter.set.call(el, '');
      else el.value = '';
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return;
    }
    el.focus();
    selectAll(el);
    try {
      if (typeof el.ownerDocument.execCommand === 'function') el.ownerDocument.execCommand('delete');
    } catch (_) {
      /* fall through */
    }
    if (readText(el).trim()) {
      el.textContent = '';
      try {
        el.dispatchEvent(new InputEvent('input', { inputType: 'deleteContentBackward', bubbles: true }));
      } catch (_) {
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
    }
  }

  /**
   * Read-only-ish diagnostic for the popup's "Check message box": finds the box and Send button, types ONE character,
   * checks that the page reacted (Send becomes enabled = the editor really registered the text), then removes it.
   * Never presses Send. Skipped if there is a draft or Claude is generating.
   */
  async function selfTest() {
    const doc = root.document;
    const composer = findComposer(doc);
    const out = { composerFound: !!composer };
    if (!composer) return out;
    out.composer = { tag: composer.tagName.toLowerCase(), role: composer.getAttribute('role'), contenteditable: composer.getAttribute('contenteditable') };
    const before = findSendButton(doc, composer);
    out.sendButtonFound = !!before;
    out.sendEnabledBefore = buttonEnabled(before);
    if (readText(composer).trim()) return Object.assign(out, { skipped: 'there is a draft in the message box' });
    if (isGenerating(doc)) return Object.assign(out, { skipped: 'Claude is generating a response' });
    out.inserted = insertText(composer, 'x');
    out.sendEnabledAfterInsert = await dom.waitFor(() => buttonEnabled(findSendButton(doc, composer)), { timeout: 2000, interval: 100 });
    // Only a change to "Send is available" proves the page registered the text: disabled -> enabled, or (as on the live
    // site, which shows voice buttons while the box is empty) absent -> present and enabled. If Send was already
    // enabled this cannot tell, and says so instead of reporting a pass.
    const after = findSendButton(doc, composer);
    out.sendButtonFound = out.sendButtonFound || !!after;
    if (out.sendEnabledBefore) out.sendReaction = 'inconclusive';
    else if (!out.sendButtonFound) out.sendReaction = 'no-button';
    else out.sendReaction = out.sendEnabledAfterInsert ? 'changed' : 'none';
    clearComposer(composer);
    out.cleared = !readText(composer).trim();
    return out;
  }

  CAR.resumer = { selfTest, clearComposer, shared, SEL, findComposer, findSendButton, isGenerating, readText, insertText, pressEnter, countPrompt, resume };
  if (typeof module === 'object' && module.exports) module.exports = CAR.resumer;
})(typeof globalThis !== 'undefined' ? globalThis : self);
