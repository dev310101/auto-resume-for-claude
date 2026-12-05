'use strict';
/* Boots a jsdom window, exposes it as globals, and (re)loads the content-script modules against it. */
const path = require('path');
let JSDOM;
try {
  ({ JSDOM } = require('jsdom'));
} catch (e) {
  throw new Error('jsdom is not installed. Run `npm install` (it is a dev dependency, not shipped in the extension zip).');
}

const ROOT = path.resolve(__dirname, '../../..');
const MODULES = [
  'shared/constants.js',
  'content/dom-utils.js',
  'content/reset-time-parser.js',
  'content/limit-detector.js',
  'content/conversation-resumer.js'
];

function define(name, value) {
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
}

function setup(html, url) {
  const jsdom = new JSDOM(html || '<!doctype html><html><body></body></html>', {
    url: url || 'https://claude.ai/chat/test-conversation',
    pretendToBeVisual: true
  });
  const w = jsdom.window;
  ['window', 'document', 'navigator', 'location', 'Node', 'Element', 'HTMLElement', 'MutationObserver', 'Event', 'KeyboardEvent', 'InputEvent', 'MouseEvent', 'HTMLTextAreaElement', 'HTMLInputElement', 'getComputedStyle'].forEach((k) => {
    if (w[k] !== undefined) define(k, typeof w[k] === 'function' && k === 'getComputedStyle' ? w[k].bind(w) : w[k]);
  });
  define('sessionStorage', w.sessionStorage);
  delete globalThis.CAR;
  const loaded = {};
  for (const m of MODULES) {
    const full = path.join(ROOT, m);
    try {
      delete require.cache[require.resolve(full)];
      require(full);
      loaded[m] = true;
    } catch (e) {
      if (e.code !== 'MODULE_NOT_FOUND') throw e;
    }
  }
  return { jsdom, window: w, document: w.document, CAR: globalThis.CAR, loaded };
}

module.exports = { setup, ROOT };
