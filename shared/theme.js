/* Applies the saved theme to popup/options pages. "system" follows prefers-color-scheme via CSS. */
(function (root) {
  'use strict';
  root.CAR = root.CAR || {};
  root.CAR.applyTheme = function applyTheme(theme) {
    const t = ['light', 'dark'].includes(theme) ? theme : 'system';
    document.documentElement.setAttribute('data-theme', t);
  };
})(typeof globalThis !== 'undefined' ? globalThis : self);
