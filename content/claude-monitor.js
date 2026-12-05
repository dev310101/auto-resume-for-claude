/* Content-script entry point for claude.ai.
 *
 *  - watches the page with ONE MutationObserver (no polling), scanning only the nodes that were added or changed;
 *  - reports limit notices to the background worker (which owns all scheduling);
 *  - notices when the user sends a message themselves, so a scheduled resume can be cancelled;
 *  - performs the resume when the background asks, then watches briefly to see whether Claude responds.
 *
 * Nothing about the conversation is read or stored other than the limit notice's own reset text. */
(function (root) {
  'use strict';
  const CAR = root.CAR;
  if (!CAR || !CAR.detector || !CAR.resumer || !root.chrome || !chrome.runtime || !chrome.runtime.id) return;
  // A newer injection (extension update, or programmatic injection into an old tab) takes over from an older one.
  if (typeof root.__CAR_DISPOSE__ === 'function') {
    try {
      root.__CAR_DISPOSE__();
    } catch (_) {
      /* the old instance may already be dead */
    }
  }
  let disposed = false;

  const { MSG, TIMING, STORAGE_KEYS } = CAR;
  const dom = CAR.dom;
  const det = CAR.detector;
  const res = CAR.resumer;
  const editableSel = det.DEFAULT_CONFIG.selectors.editable;

  let settings = CAR.sanitizeSettings(null);
  let observer = null;
  let flushTimer = null;
  let needFull = false;
  let initialScanDone = false;
  let lastPath = dom.pathKey();
  let lastSig = '';
  let lastLimitReportAt = 0;
  let generating = false;
  let activeBanner = null;
  const pending = new Set();
  const ignoredBanners = new WeakSet();

  let composerEl = null;
  const refreshComposer = () => {
    composerEl = res.findComposer(document);
  };
  // Mutations inside the user's own message box are ignored (typing must stay cheap). Other editable-looking boxes,
  // such as one that might hold Claude's limit notice, are still scanned.
  const inEditable = (n) => {
    const el = n.nodeType === 1 ? n : n.parentElement;
    const ed = el && dom.closestAny(el, editableSel);
    if (!ed) return false;
    return !composerEl || ed === composerEl || ed.contains(composerEl) || composerEl.contains(ed);
  };

  const monitoringOn = () => settings.enabled && settings.monitoring;

  function report(msg) {
    return dom.sendMessage(msg);
  }

  function scanAndReport(roots, onLoad) {
    const r = det.scan(roots, { now: Date.now() });
    if (!r.found) return r;
    const best = r.best;
    if (ignoredBanners.has(best.element)) return r;
    activeBanner = best.element;
    const p = best.parsed;
    const path = dom.pathKey();
    if (p && p.ok && p.confidence === 'high') {
      const raw = dom.normalize(p.matched).slice(0, 80);
      const sig = path + '|' + raw;
      if (sig === lastSig) return r;
      lastSig = sig;
      lastLimitReportAt = Date.now();
      report({ type: MSG.LIMIT, path: path, resetAt: p.resetAt, raw: raw, onLoad: !!onLoad });
    } else {
      const reason = p && p.ok ? 'low-confidence' : (p && p.reason) || 'unreadable';
      const sig = path + '|unreadable|' + reason;
      if (sig === lastSig) return r;
      lastSig = sig;
      lastLimitReportAt = Date.now();
      report({ type: MSG.LIMIT_UNREADABLE, path: path, reason: reason, onLoad: !!onLoad });
    }
    return r;
  }

  function checkGeneration() {
    const g = res.isGenerating(document);
    if (g) res.shared.generationSeenAt = Date.now();
    if (g && !generating && !res.shared.selfSubmitting) {
      report({ type: MSG.USER_ACTIVITY, kind: 'generation', path: dom.pathKey() });
    }
    generating = g;
  }

  function flush() {
    flushTimer = null;
    if (disposed) return;
    if (dom.contextInvalid) return stopObserving();
    if (!monitoringOn()) return;
    const path = dom.pathKey();
    if (path !== lastPath) {
      lastPath = path;
      lastSig = '';
      activeBanner = null;
      needFull = true;
    }
    refreshComposer();
    checkGeneration();
    if (activeBanner && !activeBanner.isConnected) {
      activeBanner = null;
      lastSig = ''; // the notice went away; a later identical one is reported again (the background de-duplicates)
    }
    let roots;
    if (needFull || pending.size > 300) {
      roots = [document.body];
    } else {
      roots = Array.from(pending).filter((n) => n.isConnected);
    }
    pending.clear();
    const wasFull = needFull;
    needFull = false;
    if (roots.length) scanAndReport(roots, wasFull && !initialScanDone ? true : false);
    if (wasFull) initialScanDone = true;
  }

  function schedule() {
    if (flushTimer) return;
    flushTimer = setTimeout(flush, 300);
  }

  function startObserving() {
    if (observer || !document.body) return;
    refreshComposer();
    observer = new MutationObserver((muts) => {
      for (const m of muts) {
        if (m.type === 'characterData') {
          if (m.target.parentElement && !inEditable(m.target)) pending.add(m.target);
        } else {
          for (const n of m.addedNodes) {
            if ((n.nodeType === 1 || n.nodeType === 3) && !inEditable(n)) pending.add(n);
          }
        }
        if (pending.size > 400) {
          pending.clear();
          needFull = true;
        }
      }
      schedule();
    });
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    needFull = true;
    schedule();
  }

  function stopObserving() {
    if (observer) observer.disconnect();
    observer = null;
    pending.clear();
    clearTimeout(flushTimer);
    flushTimer = null;
  }

  function applySettings(next) {
    settings = CAR.sanitizeSettings(next);
    if (monitoringOn()) startObserving();
    else stopObserving();
  }

  // ---- user activity: a person sending a message (or Claude starting by itself) cancels a pending auto-resume ----
  function composerHasText() {
    const c = res.findComposer(document);
    return !!c && res.readText(c).trim().length > 0;
  }
  function onUserSubmit() {
    if (res.shared.selfSubmitting || !settings.enabled) return;
    report({ type: MSG.USER_ACTIVITY, kind: 'submit', path: dom.pathKey() });
  }
  const onKeydown = (e) => {
    if (disposed || e.key !== 'Enter' || e.shiftKey || e.isComposing || !e.isTrusted) return;
    if (!e.target || !e.target.closest || !e.target.closest(editableSel.join(','))) return;
    if (composerHasText()) onUserSubmit();
  };
  const onClick = (e) => {
    if (disposed || !e.isTrusted || !e.target || !e.target.closest) return;
    const b = e.target.closest('button');
    if (!b || !/send/i.test(b.getAttribute('aria-label') || '')) return;
    if (composerHasText()) onUserSubmit();
  };
  document.addEventListener('keydown', onKeydown, true);
  document.addEventListener('click', onClick, true);

  // ---- resume ----
  async function postResult(payload) {
    for (let i = 0; i < 3; i++) {
      const r = await report(payload);
      if (r !== undefined) return;
      await dom.sleep(1000);
    }
  }

  async function observeOutcome(scheduleId, startedAt) {
    const best = det.scan(document, { now: Date.now() });
    if (best.found) ignoredBanners.add(best.best.element); // the old notice is not a "new limit"
    const responding = await dom.waitFor(() => res.shared.generationSeenAt >= startedAt || res.isGenerating(document), {
      timeout: TIMING.postResumeObserveMs,
      interval: 500
    });
    let outcome = 'no-response';
    if (responding) outcome = 'responding';
    else if (lastLimitReportAt >= startedAt) outcome = 'limit';
    await postResult({ type: MSG.POST_RESUME, scheduleId: scheduleId, outcome: outcome });
  }

  async function runResume(msg) {
    let result;
    try {
      result = await res.resume({
        prompt: msg.prompt,
        expectedPath: msg.expectedPath,
        knownRaw: msg.knownRaw,
        sendId: msg.sendId,
        scheduleId: msg.scheduleId,
        manual: msg.manual
      });
    } catch (e) {
      result = { ok: false, reason: 'submit-failed' };
    }
    await postResult(Object.assign({ type: MSG.SEND_RESULT, scheduleId: msg.scheduleId, sendId: msg.sendId }, result));
    if (result.ok) observeOutcome(msg.scheduleId, result.startedAt || Date.now());
  }

  function testDetection() {
    const r = det.scan(document, { now: Date.now() });
    return Object.assign(
      {
        ok: true,
        path: dom.pathKey(),
        monitoring: monitoringOn(),
        composerFound: !!res.findComposer(document),
        generating: res.isGenerating(document)
      },
      det.summarize(r)
    );
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (disposed || !msg || typeof msg.type !== 'string' || sender.id !== chrome.runtime.id) return;
    switch (msg.type) {
      case MSG.RESUME:
        sendResponse({ accepted: true });
        runResume(msg);
        return;
      case MSG.TEST_DETECTION:
        sendResponse(testDetection());
        return;
      case MSG.SELF_TEST:
        res.selfTest().then(sendResponse, () => sendResponse({ composerFound: false, error: true }));
        return true;
      case MSG.GET_CONTEXT:
        sendResponse({ path: dom.pathKey(), generating: res.isGenerating(document), hasComposer: !!res.findComposer(document) });
        return;
      default:
    }
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (!disposed && area === 'local' && changes[STORAGE_KEYS.settings]) applySettings(changes[STORAGE_KEYS.settings].newValue);
  });
  root.addEventListener('popstate', schedule);
  if (root.navigation && root.navigation.addEventListener) root.navigation.addEventListener('navigatesuccess', schedule);

  root.__CAR_DISPOSE__ = function dispose() {
    disposed = true;
    stopObserving();
    document.removeEventListener('keydown', onKeydown, true);
    document.removeEventListener('click', onClick, true);
    root.removeEventListener('popstate', schedule);
    if (root.navigation && root.navigation.removeEventListener) root.navigation.removeEventListener('navigatesuccess', schedule);
  };

  (async function init() {
    try {
      const stored = await chrome.storage.local.get(STORAGE_KEYS.settings);
      applySettings(stored[STORAGE_KEYS.settings]);
    } catch (_) {
      applySettings(null);
    }
    report({ type: MSG.HELLO, path: dom.pathKey() });
  })();
})(typeof globalThis !== 'undefined' ? globalThis : self);
