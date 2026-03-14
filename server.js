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

// ─── Persistence ─────────────────────────────────────────────────────────────
function serializeGames() {
  const obj = {};
  for (const [id, g] of games) {
    obj[id] = {
      gameId: g.gameId,
      name: g.name,
      pin: g.pin,
      phase: g.phase,
      calledNumbers: g.calledNumbers,
      currentNumber: g.currentNumber,
      remaining: g.remaining,
      speed: g.speed,
      autoMode: false, // never persist true
      bannedNames: [...g.bannedNames],
      createdAt: g.createdAt,
      lastActivity: g.lastActivity,
      prizes: g.prizes,
      players: [...g.players.values()].map(p => ({
        playerId: p.playerId,
        name: p.name,
        ticket: p.ticket,
        marked: p.marked,
        connected: false,
        pendingClaims: [...p.pendingClaims],
      })),
    };
  }
  return JSON.stringify(obj, null, 2);
}

function saveState() {
  try {
    const tmp = STATE_FILE + '.tmp';
    fs.writeFileSync(tmp, serializeGames());
    fs.renameSync(tmp, STATE_FILE);
  } catch (e) {
    console.error('[saveState error]', e.message);
  }
}

function loadState() {
  try {
    if (!fs.existsSync(STATE_FILE)) return;
    const raw = fs.readFileSync(STATE_FILE, 'utf8');
    const obj = JSON.parse(raw);
    const now = Date.now();
    for (const [id, g] of Object.entries(obj)) {
      if (g.phase === 'ended' && now - g.lastActivity > GAME_EXPIRY_MS) continue;
      const players = new Map();
      for (const p of g.players) {
        players.set(p.playerId, {
          ...p,
          connected: false,
          socket: null,
          pendingClaims: new Set(p.pendingClaims || []),
        });
      }
      games.set(id, {
        ...g,
        autoMode: false,
        autoTimer: null,
        callerSocket: null,
        bannedNames: new Set(g.bannedNames || []),
        players,
      });
    }
    console.log(`[loadState] Restored ${games.size} game(s)`);
  } catch (e) {
    console.warn('[loadState] Could not load state, starting fresh:', e.message);
  }
}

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

module.exports = { games, getLocalIP, getMime, saveState, loadState, serializeGames }; // for test.js
