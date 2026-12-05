'use strict';
/* Builds dist-dev/: a copy of the extension that ALSO runs on http://localhost:8765 (the mock Claude page),
 * so you can test everything without hitting your real usage limit. Never publish dist-dev/. */
const fs = require('fs');
const path = require('path');
const root = path.resolve(__dirname, '..');
const out = path.join(root, 'dist-dev');
const skip = new Set(['node_modules', 'dist-dev', '.git', 'tests', 'scripts', 'package.json', 'package-lock.json', 'README.md']);
fs.rmSync(out, { recursive: true, force: true });
(function copy(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    if (skip.has(e.name) && src === root) continue;
    if (e.name === 'icon512-preview.png') continue;
    const s = path.join(src, e.name);
    const d = path.join(dst, e.name);
    e.isDirectory() ? copy(s, d) : fs.copyFileSync(s, d);
  }
})(root, out);
const mp = path.join(out, 'manifest.json');
const m = JSON.parse(fs.readFileSync(mp, 'utf8'));
m.name += ' (DEV - mock page)';
m.host_permissions.push('http://localhost:8765/*');
m.content_scripts[0].matches.push('http://localhost:8765/*');
fs.writeFileSync(mp, JSON.stringify(m, null, 2));
const cp = path.join(out, 'shared/constants.js');
let c = fs.readFileSync(cp, 'utf8');
c = c.replace("CAR.ALLOWED_ORIGINS = ['https://claude.ai'];", "CAR.ALLOWED_ORIGINS = ['https://claude.ai', 'http://localhost:8765'];");
c = c.replace("CAR.TAB_URL_PATTERNS = ['https://claude.ai/*'];", "CAR.TAB_URL_PATTERNS = ['https://claude.ai/*', 'http://localhost:8765/*'];");
fs.writeFileSync(cp, c);
console.log('dev build written to ' + out + '\nLoad it via chrome://extensions -> Load unpacked, then run: npm run mock');
