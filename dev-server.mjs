// Local test server: node dev-server.mjs  →  http://localhost:3000
// Uses in-memory storage, so open two browser windows to play against yourself.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import handler from './api/room.js';

const PORT = process.env.PORT || 3000;
const file = p => readFile(new URL(p, import.meta.url));

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname === '/api/room') {
      let raw = ''; for await (const c of req) raw += c;
      try { req.body = raw ? JSON.parse(raw) : {}; } catch { req.body = {}; }
      res.status = c => { res.statusCode = c; return res; };
      res.json = o => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(o)); };
      return await handler(req, res);
    }
    if (url.pathname === '/favicon.svg') { res.setHeader('Content-Type', 'image/svg+xml'); return res.end(await file('./public/favicon.svg')); }
    if (url.pathname === '/' || /^\/[A-Za-z]{4}\/?$/.test(url.pathname)) {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.end(await file('./public/index.html'));
    }
    res.statusCode = 404; res.end('Not found');
  } catch (e) { console.error(e); res.statusCode = 500; res.end('Server error'); }
}).listen(PORT, () => console.log(`bid is running at http://localhost:${PORT}`));
