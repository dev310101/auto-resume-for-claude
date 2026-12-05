/* Small DOM/runtime helpers shared by the content scripts. No Claude-specific knowledge lives here. */
(function (root) {
  'use strict';
  const CAR = (root.CAR = root.CAR || {});

  const noLayout = () => typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent || '');

  const dom = {
    /** True in jsdom, where getBoundingClientRect() is always zero. Lets unit tests skip geometry checks. */
    noLayout: noLayout,

    normalize(text) {
      return String(text == null ? '' : text)
        .replace(/[\u00a0\u202f\u2009\u2007]/g, ' ')
        .replace(/[\u2018\u2019]/g, "'")
        .replace(/\s+/g, ' ')
        .trim();
    },

    truncate(s, n) {
      s = String(s == null ? '' : s);
      return s.length > n ? s.slice(0, n - 1) + '…' : s;
    },

    sleep(ms) {
      return new Promise((r) => setTimeout(r, ms));
    },

    debounce(fn, ms) {
      let t = null;
      const wrapped = (...args) => {
        clearTimeout(t);
        t = setTimeout(() => fn(...args), ms);
      };
      wrapped.cancel = () => clearTimeout(t);
      return wrapped;
    },

    isVisible(el) {
      if (!el || !el.isConnected) return false;
      if (el.hidden || el.getAttribute('aria-hidden') === 'true') return false;
      const view = el.ownerDocument && el.ownerDocument.defaultView;
      const cs = view && view.getComputedStyle ? view.getComputedStyle(el) : null;
      if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return false;
      if (noLayout()) return true;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    },

    closestAny(el, selectors) {
      if (!el || !el.closest || !selectors || !selectors.length) return null;
      try {
        return el.closest(selectors.join(','));
      } catch (_) {
        return null;
      }
    },

    /** Conversation identity: the URL path only (never the query string or page content). */
    pathKey(loc) {
      loc = loc || root.location;
      const p = (loc && loc.pathname) || '/';
      return p.replace(/\/+$/, '') || '/';
    },

    /**
     * Resolve true as soon as cond() is truthy, false on timeout.
     * Uses a MutationObserver plus a slow safety interval, and only exists for the few seconds after we act.
     */
    waitFor(cond, opts) {
      const o = Object.assign({ timeout: 5000, interval: 200, root: root.document }, opts || {});
      return new Promise((resolve) => {
        let done = false;
        let mo = null;
        let iv = null;
        let to = null;
        const finish = (v) => {
          if (done) return;
          done = true;
          if (mo) mo.disconnect();
          clearInterval(iv);
          clearTimeout(to);
          resolve(v);
        };
        const check = () => {
          try {
            if (cond()) finish(true);
          } catch (_) {
            /* keep waiting */
          }
        };
        if (o.root && typeof MutationObserver !== 'undefined') {
          mo = new MutationObserver(check);
          mo.observe(o.root, { childList: true, subtree: true, attributes: true, characterData: true });
        }
        iv = setInterval(check, o.interval);
        to = setTimeout(() => finish(false), o.timeout);
        check();
      });
    },

    /** chrome.runtime.sendMessage that never throws (extension reloads invalidate old content scripts). */
    async sendMessage(msg) {
      try {
        if (!root.chrome || !chrome.runtime || !chrome.runtime.id) {
          dom.contextInvalid = true;
          return undefined;
        }
        return await chrome.runtime.sendMessage(msg);
      } catch (e) {
        if (/context invalidated|Extension context/i.test(String(e && e.message))) dom.contextInvalid = true;
        return undefined;
      }
    },
    contextInvalid: false
  };

  CAR.dom = dom;
  if (typeof module === 'object' && module.exports) module.exports = dom;
})(typeof globalThis !== 'undefined' ? globalThis : self);
