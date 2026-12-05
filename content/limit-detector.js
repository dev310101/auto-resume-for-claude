/* Usage-limit detector.
 *
 * Goal: recognise Claude's real "you've hit your limit · resets …" notice, and NOT an ordinary chat message that
 * merely talks about limits. It does not depend on any single CSS class: it finds text, climbs to the smallest
 * element that holds the whole notice, then scores that element from several independent signals.
 *
 *   + limit phrase ("You've hit your session limit")        required, hard gate
 *   + reset phrase ("resets 3:45pm")
 *   + short text, notice starts with the limit phrase
 *   + role=alert/status, a nearby Upgrade/Learn more button, placed near the composer, outside the scroll pane
 *   - inside an assistant message / code block / quote / user message / the composer
 *   - hedged or conditional wording ("if you hit your limit…", questions, quotes)
 *
 * The weights, phrases and selectors below are configuration (DEFAULT_CONFIG) so they can be adjusted in one
 * place when Claude's interface changes. Selectors are only used as *exclusions and bonuses*; losing one of them
 * never makes the detector fire on its own.
 */
(function (root, factory) {
  const CAR = (root.CAR = root.CAR || {});
  const dom = CAR.dom || (typeof require === 'function' ? require('./dom-utils.js') : null);
  const parser = CAR.resetParser || (typeof require === 'function' ? require('./reset-time-parser.js') : null);
  const api = factory(dom, parser);
  CAR.detector = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : self, function (dom, parser) {
  'use strict';

  const DEFAULT_CONFIG = {
    maxTextLength: 600,
    shortTextLength: 300,
    threshold: 11,
    maxClimb: 6,
    maxTextNodes: 4000,
    weights: {
      strongLimit: 4,
      resetPhrase: 3,
      short: 2,
      leading: 1,
      alertRole: 2,
      outsideScrollPane: 1,
      cta: 1,
      nearComposer: 1,
      inAssistantMessage: -6,
      inCode: -6,
      hedged: -5
    },
    strongLimit: [
      /\byou(?:'ve| have) (?:hit|reached|exceeded) (?:your|the|our) (?:[\w-]+ ){0,3}?(?:limit|limits|usage|quota|cap)\b/i,
      /\byou(?:'ve| have) reached the maximum (?:usage|number of messages|amount)\b/i,
      /\b(?:usage|session|message|weekly|daily|5-hour|five-hour) limit (?:reached|exceeded|hit)\b/i,
      /\b(?:usage|session|message|weekly|daily) limit (?:has been|was|is) (?:reached|exceeded)\b/i,
      /\byour (?:[\w-]+ ){0,2}limits? (?:will|should) (?:reset|refresh)\b/i,
      /\byou(?:'re| are) out of (?:free )?(?:messages|usage)\b/i,
      /\b(?:your )?(?:free )?usage (?:returns|renews|refreshes)\b/i,
      /\bpaused\b[^.!?]{0,40}\b(?:usage|limit|messages)\b/i,
      /\byou(?:'ve| have) used (?:up )?(?:all|your) (?:of )?(?:your )?(?:free )?(?:messages|usage)\b/i
    ],
    resetPhrase: [
      /\bre-?sets?\b[^.!?]{0,40}(?:\d|\bnoon\b|\bmidnight\b|\bhours?\b|\bminutes?\b|\btomorrow\b)/i,
      // wording seen on the live site: "out of free messages until 3:00 PM", "usage returns at 3:00 PM"
      /\b(?:until|returns?|renews?|refreshes|available again)\b[^.!?]{0,30}(?:\d|\bnoon\b|\bmidnight\b|\btomorrow\b)/i
    ],
    hedged: [
      /\b(?:if|when|once|whenever|in case|should|might|may|could|would)\b[^.!?\n]{0,50}\b(?:hit|reach|reached|exceed|exceeded)\b/i,
      /\?/,
      /^["“'‘`]/
    ],
    quickFilter: /limit|usage|reset|maximum|out of|used (?:up )?all|messages/i,
    ctaText: /upgrade|subscribe|get more|learn more|see plans|dismiss|got it|buy|add credits|extra usage|^continue$/i,
    selectors: {
      userMessage: ['[data-testid="user-message"]', '.font-user-message'],
      assistantMessage: [
        '[data-test-render-count]',
        '.font-claude-message',
        '.font-claude-response',
        '[data-is-streaming]',
        '.standard-markdown',
        '.progressive-markdown',
        '[class*="markdown"]'
      ],
      code: ['pre', 'code', 'blockquote', 'kbd', 'samp', '[class*="code-block"]'],
      editable: ['[contenteditable]:not([contenteditable="false"])', 'textarea', 'input', '[role="textbox"]'],
      alert: ['[role="alert"]', '[role="status"]', '[aria-live="assertive"]', '[aria-live="polite"]'],
      cta: 'a,button,[role="button"]',
      composer: '[contenteditable]:not([contenteditable="false"]),textarea,[role="textbox"]'
    }
  };

  function mergeConfig(over) {
    if (!over) return DEFAULT_CONFIG;
    return Object.assign({}, DEFAULT_CONFIG, over, {
      weights: Object.assign({}, DEFAULT_CONFIG.weights, over.weights || {}),
      selectors: Object.assign({}, DEFAULT_CONFIG.selectors, over.selectors || {})
    });
  }

  function norm(t) {
    return dom ? dom.normalize(t) : String(t || '').replace(/\s+/g, ' ').trim();
  }

  function matchFirst(list, text) {
    for (const re of list) {
      const m = re.exec(text);
      if (m) return m;
    }
    return null;
  }

  function isHedged(text, cfg) {
    cfg = cfg || DEFAULT_CONFIG;
    return cfg.hedged.some((re) => re.test(text));
  }

  /** Pure text check used by tests and diagnostics: which phrases does this string contain? */
  function analyzeText(text, config) {
    const cfg = mergeConfig(config);
    const t = norm(text);
    const strong = matchFirst(cfg.strongLimit, t);
    const reset = matchFirst(cfg.resetPhrase, t);
    return { strong: !!strong, reset: !!reset, hedged: isHedged(t, cfg), length: t.length };
  }

  function findLooseComposer(doc, cfg) {
    const list = doc.querySelectorAll(cfg.selectors.composer);
    let pick = null;
    for (const el of list) {
      if (!dom.isVisible(el)) continue;
      pick = el; // last visible one wins: the real composer is below any inline edit boxes
    }
    return pick;
  }

  function isNearComposer(el, composer) {
    if (!composer) return false;
    if (dom.noLayout()) {
      // No geometry available (jsdom): fall back to "shares a close ancestor with the composer".
      let a = composer.parentElement;
      for (let i = 0; a && i < 6; i++, a = a.parentElement) if (a.contains(el)) return true;
      return false;
    }
    const r = el.getBoundingClientRect();
    const c = composer.getBoundingClientRect();
    if (!c.width || !r.width) return false;
    return r.bottom <= c.top + 8 && c.top - r.bottom < 350;
  }

  function isOutsideScrollPane(el) {
    if (dom.noLayout()) return false;
    const view = el.ownerDocument.defaultView;
    for (let a = el.parentElement; a && a !== el.ownerDocument.body && a !== el.ownerDocument.documentElement; a = a.parentElement) {
      const oy = view.getComputedStyle(a).overflowY;
      if ((oy === 'auto' || oy === 'scroll') && a.scrollHeight > a.clientHeight + 4) return false;
    }
    return true;
  }

  function hasCta(el, cfg) {
    const parent = el.parentElement;
    const scope = parent && norm(parent.textContent).length <= 800 ? parent : el;
    for (const c of scope.querySelectorAll(cfg.selectors.cta)) {
      if (cfg.ctaText.test(norm(c.textContent))) return true;
    }
    return false;
  }

  /** Score one candidate element. Never throws. */
  function evaluate(el, cfg, ctx) {
    const w = cfg.weights;
    const reasons = [];
    let score = 0;
    const add = (n, why) => {
      score += n;
      reasons.push((n >= 0 ? '+' : '') + n + ' ' + why);
    };
    const out = (accept, hard) => ({
      element: el,
      text: text,
      score: score,
      accept: accept && !hard && score >= cfg.threshold,
      reasons: reasons,
      hardReject: hard || null
    });

    const text = norm(el.textContent);
    if (text.length > cfg.maxTextLength) {
      reasons.push('rejected: text is ' + text.length + ' chars (limit ' + cfg.maxTextLength + ')');
      return out(false, 'too-long');
    }
    const strong = matchFirst(cfg.strongLimit, text);
    if (!strong) return out(false, 'no-limit-phrase');
    add(w.strongLimit, 'limit phrase');

    const reset = matchFirst(cfg.resetPhrase, text);
    if (reset) add(w.resetPhrase, 'reset phrase');
    if (text.length <= cfg.shortTextLength) add(w.short, 'short text');
    if (strong.index <= 12 || strong.index <= text.length * 0.25) add(w.leading, 'starts with limit phrase');

    const editable = dom.closestAny(el, cfg.selectors.editable);
    if (editable) {
      const c = ctx.composer;
      const isMainComposer = !c || editable === c || editable.contains(c) || c.contains(editable);
      const mostlyNotice = text.length / Math.max(1, norm(editable.textContent).length) >= 0.6;
      if (isMainComposer || !mostlyNotice) {
        reasons.push('rejected: inside an input/composer');
        return out(false, 'editable');
      }
      reasons.push('0 notice sits in an editable box that is not the message box');
    }
    if (dom.closestAny(el, cfg.selectors.userMessage)) {
      reasons.push('rejected: inside a user message');
      return out(false, 'user-message');
    }
    if (dom.closestAny(el, cfg.selectors.code)) add(w.inCode, 'inside code/quote block');

    const msg = dom.closestAny(el, cfg.selectors.assistantMessage);
    if (msg) {
      const msgText = norm(msg.textContent);
      if (msgText.length <= cfg.maxTextLength * 1.5 && text.length / Math.max(1, msgText.length) >= 0.6) {
        reasons.push('0 notice rendered as its own message bubble');
      } else {
        add(w.inAssistantMessage, 'inside a longer assistant message');
      }
    }

    if (isHedged(text, cfg)) add(w.hedged, 'conditional / question / quoted wording');
    if (dom.closestAny(el, cfg.selectors.alert)) add(w.alertRole, 'role=alert/status');
    if (hasCta(el, cfg)) add(w.cta, 'nearby Upgrade/Learn more control');
    if (isNearComposer(el, ctx.composer)) add(w.nearComposer, 'near the message box');
    if (isOutsideScrollPane(el)) add(w.outsideScrollPane, 'outside the scrolling message list');

    return out(true, null);
  }

  /** Smallest ancestor that contains the whole notice: limit phrase first, then widen until the reset phrase fits. */
  function findContainer(textNode, cfg) {
    let el = textNode.nodeType === 3 ? textNode.parentElement : textNode;
    let strongEl = null;
    for (let i = 0; el && i <= cfg.maxClimb; i++, el = el.parentElement) {
      const t = norm(el.textContent);
      if (t.length > cfg.maxTextLength) break;
      if (matchFirst(cfg.strongLimit, t)) {
        strongEl = el;
        break;
      }
    }
    if (!strongEl) return null;
    // Widen only while the text stays notice-sized, and only for a reset phrase that sits right next to the limit
    // phrase. Otherwise a page that also mentions "resets 3pm" elsewhere would be merged into one giant candidate.
    let e2 = strongEl;
    for (let i = 0; e2 && i <= cfg.maxClimb; i++, e2 = e2.parentElement) {
      const t = norm(e2.textContent);
      if (t.length > cfg.shortTextLength) break;
      const strong = matchFirst(cfg.strongLimit, t);
      const reset = matchFirst(cfg.resetPhrase, t);
      if (strong && reset) {
        const gap = reset.index - (strong.index + strong[0].length);
        if (gap >= -120 && gap <= 120) return e2;
      }
    }
    return strongEl;
  }

  function finish(evals, cfg, now, parseOpts) {
    const list = Array.from(evals.values()).sort((a, b) => b.score - a.score);
    const accepted = list.filter((e) => e.accept);
    let best = null;
    if (accepted.length) {
      best = accepted[0];
      const strong = matchFirst(cfg.strongLimit, best.text);
      const reset = matchFirst(cfg.resetPhrase, best.text);
      best.limitText = strong ? strong[0] : '';
      best.resetText = reset ? best.text.slice(reset.index, reset.index + 80) : '';
      best.parsed = reset
        ? parser.parseResetTime(best.text, now, parseOpts)
        : { ok: false, reason: 'no-reset-phrase' };
    }
    return { found: !!best, best: best, candidates: list };
  }

  /**
   * Scan one or more DOM roots. `roots` may be elements, text nodes, or a document.
   * options: { config, now, parseOptions }
   */
  function scan(roots, options) {
    const o = options || {};
    const cfg = mergeConfig(o.config);
    const list = Array.isArray(roots) ? roots : [roots];
    const first = list.find(Boolean);
    const doc = first ? first.ownerDocument || first : null;
    if (!doc) return { found: false, best: null, candidates: [] };
    const ctx = { composer: findLooseComposer(doc, cfg) };
    const evals = new Map();
    let visited = 0;

    const consider = (textNode) => {
      const v = textNode.nodeValue;
      if (!v || v.length < 5 || !cfg.quickFilter.test(v)) return;
      const el = findContainer(textNode, cfg);
      if (!el || evals.has(el)) return;
      try {
        evals.set(el, evaluate(el, cfg, ctx));
      } catch (_) {
        /* a malformed node must not break scanning */
      }
    };

    for (const r of list) {
      if (!r) continue;
      if (r.nodeType === 3) {
        consider(r);
        continue;
      }
      const base = r.nodeType === 9 ? r.body || r.documentElement : r;
      if (!base) continue;
      const walker = doc.createTreeWalker(base, 4 /* NodeFilter.SHOW_TEXT */, null);
      let n;
      while ((n = walker.nextNode())) {
        if (++visited > cfg.maxTextNodes) break;
        consider(n);
      }
    }
    return finish(evals, cfg, o.now == null ? Date.now() : o.now, o.parseOptions);
  }

  function detect(doc, options) {
    return scan(doc, options);
  }

  /** JSON-safe summary for the "Test detection" button and the diagnostics log. */
  function summarize(result) {
    const short = (e) => ({ text: dom.truncate(e.text, 140), score: e.score, accept: e.accept, reasons: e.reasons });
    return {
      found: result.found,
      best: result.best
        ? Object.assign(short(result.best), {
            parsed: result.best.parsed
              ? {
                  ok: result.best.parsed.ok,
                  reason: result.best.parsed.reason || null,
                  resetAt: result.best.parsed.resetAt || null,
                  matched: result.best.parsed.matched || null,
                  confidence: result.best.parsed.confidence || null
                }
              : null
          })
        : null,
      rejected: result.candidates.filter((e) => !e.accept).slice(0, 3).map(short)
    };
  }

  return { DEFAULT_CONFIG, mergeConfig, analyzeText, isHedged, findContainer, evaluate, scan, detect, summarize, matchFirst };
});
