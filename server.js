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

// ─── Ticket Generation ────────────────────────────────────────────────────────
function range(a, b) {
  const r = [];
  for (let i = a; i <= b; i++) r.push(i);
  return r;
}

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const COLUMN_RANGES = [
  range(1,9), range(10,19), range(20,29), range(30,39), range(40,49),
  range(50,59), range(60,69), range(70,79), range(80,90),
];

function generateTicket() {
  const MAX_RETRIES = 100;
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    const grid = Array.from({length: 3}, () => new Array(9).fill(0));
    const rowRemaining = [5, 5, 5];

    // Step 1: column counts (each 1-3, sum = 15)
    const counts = new Array(9).fill(1);
    let added = 0;
    let safetyLoops = 0;
    while (added < 6 && safetyLoops++ < 1000) {
      const c = Math.floor(Math.random() * 9);
      if (counts[c] < 3) { counts[c]++; added++; }
    }

    // Step 2 & 3: assign rows and fill numbers
    let success = true;
    for (let c = 0; c < 9; c++) {
      const availableRows = [0, 1, 2].filter(r => rowRemaining[r] > 0);
      if (availableRows.length < counts[c]) { success = false; break; }
      const assignedRows = shuffle(availableRows).slice(0, counts[c]);
      assignedRows.forEach(r => rowRemaining[r]--);

      const colPool = shuffle(COLUMN_RANGES[c]);
      const chosen = colPool.slice(0, counts[c]).sort((a, b) => a - b);
      assignedRows.sort((a, b) => a - b);
      for (let i = 0; i < counts[c]; i++) {
        grid[assignedRows[i]][c] = chosen[i];
      }
    }

    if (!success || rowRemaining.some(r => r !== 0)) continue;

    // Step 4: sort each column top-to-bottom
    for (let c = 0; c < 9; c++) {
      const nums = [0,1,2].map(r => grid[r][c]).filter(n => n !== 0).sort((a,b) => a-b);
      let idx = 0;
      for (let r = 0; r < 3; r++) {
        if (grid[r][c] !== 0) grid[r][c] = nums[idx++];
      }
    }
    return grid;
  }
  throw new Error('Ticket generation failed after MAX_RETRIES');
}

// ─── Prize Validation ─────────────────────────────────────────────────────────
function validateClaim(game, playerId, prizeKey) {
  const player = game.players.get(playerId);
  if (!player) return { valid: false, reason: 'Player not found' };
  const calledSet = new Set(game.calledNumbers);
  const ticket = player.ticket;
  const validMarked = new Set(player.marked.filter(n => calledSet.has(n)));

  const rowNums = (r) => ticket[r].filter(n => n !== 0);
  const firstOf = (r) => ticket[r].find(n => n !== 0);
  const lastOf  = (r) => [...ticket[r]].reverse().find(n => n !== 0);

  switch (prizeKey) {
    case 'earlyFive':
      return { valid: validMarked.size >= 5 };
    case 'topLine':
      return { valid: rowNums(0).every(n => validMarked.has(n)) };
    case 'middleLine':
      return { valid: rowNums(1).every(n => validMarked.has(n)) };
    case 'bottomLine':
      return { valid: rowNums(2).every(n => validMarked.has(n)) };
    case 'corners': {
      const corners = [firstOf(0), lastOf(0), firstOf(2), lastOf(2)];
      return { valid: corners.every(n => n && validMarked.has(n)) };
    }
    case 'fullHouse': {
      const all = [0,1,2].flatMap(r => rowNums(r));
      return { valid: all.every(n => validMarked.has(n)) };
    }
    default:
      return { valid: false, reason: 'Unknown prize key' };
  }
}

// ─── Start (only when run directly, not when required by tests) ───────────────
if (require.main === module) {
  loadState();
  server.listen(PORT, '0.0.0.0', () => {
    const ip = getLocalIP();
    console.log(`\n╔══════════════════════════════════╗`);
    console.log(`║  MC Tambola Plus — Server Ready  ║`);
    console.log(`║  Local: http://${ip}:${PORT}  ║`);
    console.log(`╚══════════════════════════════════╝\n`);
  });
}

module.exports = { games, getLocalIP, getMime, saveState, loadState, serializeGames, generateTicket, validateClaim }; // for test.js
