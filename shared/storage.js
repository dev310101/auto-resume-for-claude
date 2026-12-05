/* chrome.storage.local helpers (service worker, popup, options). Stores only settings and scheduling state. */
(function (root) {
  'use strict';
  const CAR = root.CAR;
  const K = CAR.STORAGE_KEYS;
  const LOG_MAX = 40;

  CAR.storage = {
    async getSettings() {
      const r = await chrome.storage.local.get(K.settings);
      return CAR.sanitizeSettings(r[K.settings]);
    },
    async setSettings(patch) {
      const cur = await CAR.storage.getSettings();
      const next = CAR.sanitizeSettings(Object.assign({}, cur, patch));
      await chrome.storage.local.set({ [K.settings]: next });
      return next;
    },
    async getState() {
      const r = await chrome.storage.local.get(K.state);
      const s = r[K.state];
      return s && s.v === 1 ? s : CAR.machine.initialState();
    },
    async setState(state) {
      await chrome.storage.local.set({ [K.state]: state });
    },
    /** Tiny diagnostic log: event names and reason codes only, never conversation content. */
    async log(entry) {
      try {
        const r = await chrome.storage.local.get(K.log);
        const list = Array.isArray(r[K.log]) ? r[K.log] : [];
        list.push({ t: Date.now(), e: String(entry).slice(0, 160) });
        await chrome.storage.local.set({ [K.log]: list.slice(-LOG_MAX) });
      } catch (_) {
        /* logging must never break the extension */
      }
    },
    async getLog() {
      const r = await chrome.storage.local.get(K.log);
      return Array.isArray(r[K.log]) ? r[K.log] : [];
    },
    async clearLog() {
      await chrome.storage.local.remove(K.log);
    }
  };
})(typeof globalThis !== 'undefined' ? globalThis : self);
