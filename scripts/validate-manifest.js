'use strict';
/* Validates manifest.json against this project's rules: MV3, minimal permissions, claude.ai only,
 * every referenced file exists, no remote code in extension pages. Exit code 1 on any problem. */
const fs = require('fs');
const path = require('path');
const root = path.resolve(__dirname, '..');
const m = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
const errors = [];
const need = (cond, msg) => cond || errors.push(msg);
const exists = (p) => fs.existsSync(path.join(root, p));

need(m.manifest_version === 3, 'manifest_version must be 3');
need(m.background && m.background.service_worker && !m.background.persistent, 'must use a service worker');
need(exists(m.background.service_worker), 'service worker file missing');
const allowedPerms = new Set(['storage', 'alarms', 'notifications', 'scripting']);
for (const p of m.permissions || []) need(allowedPerms.has(p), 'unexpected permission: ' + p);
need(JSON.stringify(m.host_permissions) === JSON.stringify(['https://claude.ai/*']), 'host_permissions must be exactly https://claude.ai/*');
need(!m.optional_host_permissions, 'no optional host permissions');
need(!m.externally_connectable, 'no externally_connectable');
for (const cs of m.content_scripts || []) {
  need(JSON.stringify(cs.matches) === JSON.stringify(['https://claude.ai/*']), 'content script matches must be claude.ai only');
  for (const f of cs.js) need(exists(f), 'content script missing: ' + f);
}
for (const f of Object.values(m.icons || {})) need(exists(f), 'icon missing: ' + f);
need(exists(m.action.default_popup), 'popup missing');
need(exists(m.options_ui.page), 'options page missing');
need(!m.content_security_policy, 'do not loosen the default CSP');

// Extension pages must not load remote resources.
for (const html of [m.action.default_popup, m.options_ui.page]) {
  const src = fs.readFileSync(path.join(root, html), 'utf8');
  for (const match of src.matchAll(/(?:src|href)\s*=\s*"([^"]+)"/g)) {
    const url = match[1];
    need(!/^(https?:)?\/\//.test(url), html + ' references a remote resource: ' + url);
    if (!/^(#|chrome-)/.test(url)) need(exists(path.join(path.dirname(html), url)), html + ' references a missing file: ' + url);
  }
}
// No dynamic code execution or network calls in shipped code.
const shipped = ['background', 'content', 'popup', 'options', 'shared'];
for (const d of shipped) {
  for (const f of fs.readdirSync(path.join(root, d)).filter((x) => x.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(root, d, f), 'utf8');
    need(!/\beval\s*\(|new Function\s*\(|\bfetch\s*\(|XMLHttpRequest|WebSocket|sendBeacon/.test(src), d + '/' + f + ' uses eval/fetch/XHR/WebSocket/sendBeacon');
    need(!/https?:\/\/(?!claude\.ai)/.test(src.replace(/https:\/\/claude\.ai/g, '').replace(/\/\*[\s\S]*?\*\//g, '')) || f === 'constants.js', d + '/' + f + ' contains an external URL');
  }
}
if (errors.length) {
  console.error('Manifest validation FAILED:\n - ' + errors.join('\n - '));
  process.exit(1);
}
console.log('manifest OK: MV3, permissions [' + (m.permissions || []).join(', ') + '], hosts [' + m.host_permissions.join(', ') + ']');
