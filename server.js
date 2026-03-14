'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

// ─── Constants ────────────────────────────────────────────────────────────────
const PORT = 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const STATE_FILE = path.join(__dirname, 'gamestate.json');
const MAX_PLAYERS = 50;
const GAME_EXPIRY_MS = 24 * 60 * 60 * 1000; // 24 hours

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js':   'application/javascript',
  '.css':  'text/css',
  '.json': 'application/json',
  '.png':  'image/png',
  '.ico':  'image/x-icon',
};

// ─── In-memory game store ─────────────────────────────────────────────────────
const games = new Map(); // gameId → GameState

// ─── Local IP ─────────────────────────────────────────────────────────────────
function getLocalIP() {
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const iface of ifaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) return iface.address;
    }
  }
  return '127.0.0.1';
}

// ─── MIME helper ─────────────────────────────────────────────────────────────
function getMime(filePath) {
  return MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
}

// ─── Persistence stubs (implemented in Task 3) ────────────────────────────────
function saveState() { /* implemented in Task 3 */ }
function loadState() { /* implemented in Task 3 */ }

// ─── HTTP request handler ─────────────────────────────────────────────────────
function handleHTTP(req, res) {
  // /api/ip endpoint
  if (req.url === '/api/ip') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ip: getLocalIP() }));
    return;
  }

  // Normalize URL
  let urlPath = req.url.split('?')[0];
  if (urlPath === '/' || urlPath === '') urlPath = '/launch.html';
  if (urlPath === '/caller') urlPath = '/caller.html';

  const filePath = path.join(PUBLIC_DIR, urlPath);
  // Prevent directory traversal
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403, { 'Content-Type': 'text/plain' }); res.end('Forbidden'); return;
  }

  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found'); return; }
    res.writeHead(200, { 'Content-Type': getMime(filePath) });
    res.end(data);
  });
}

// ─── HTTP server ──────────────────────────────────────────────────────────────
const server = http.createServer(handleHTTP);

// ─── Crash safety ─────────────────────────────────────────────────────────────
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err);
  saveState();
});
process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]', reason);
  saveState();
});

// ─── Start ────────────────────────────────────────────────────────────────────
loadState();
server.listen(PORT, '0.0.0.0', () => {
  const ip = getLocalIP();
  console.log(`\n╔══════════════════════════════════╗`);
  console.log(`║  MC Tambola Plus — Server Ready  ║`);
  console.log(`║  Local: http://${ip}:${PORT}  ║`);
  console.log(`╚══════════════════════════════════╝\n`);
});

module.exports = { games, getLocalIP, getMime, saveState, loadState }; // for test.js
