'use strict';
/* Serves the mock Claude page for manual testing with the dev build (npm run dev-build):
 *   node tests/mock/server.js   ->  http://localhost:8765/chat/mock-1234 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const PORT = Number(process.env.PORT) || 8765;
const html = fs.readFileSync(path.join(__dirname, 'mock-claude.html'));
http
  .createServer((req, res) => {
    if (req.url === '/' || req.url === '') {
      res.writeHead(302, { Location: '/chat/mock-1234' });
      return res.end();
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  })
  .listen(PORT, () => console.log('Mock Claude on http://localhost:' + PORT + '/chat/mock-1234'));
