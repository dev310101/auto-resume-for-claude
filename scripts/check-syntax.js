'use strict';
/* Runs `node --check` on every JavaScript file of the extension and tests. */
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const root = path.resolve(__dirname, '..');
const skip = new Set(['node_modules', 'dist-dev', '.git']);
let n = 0;
(function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (skip.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (e.name.endsWith('.js')) {
      execFileSync(process.execPath, ['--check', p], { stdio: 'pipe' });
      n++;
    }
  }
})(root);
console.log('syntax OK: ' + n + ' JavaScript files');
