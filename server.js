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

// ─── WebSocket (no external library — raw upgrade) ───────────────────────────
function wsHandshake(req, socket) {
  const key = req.headers['sec-websocket-key'];
  const accept = crypto
    .createHash('sha1')
    .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );
}

function parseWSFrame(buf) {
  if (buf.length < 2) return null;
  const b0 = buf[0], b1 = buf[1];
  const opcode = b0 & 0x0f;
  const masked  = (b1 & 0x80) !== 0;
  let len = b1 & 0x7f;
  let offset = 2;
  if (len === 126) { len = buf.readUInt16BE(2); offset = 4; }
  else if (len === 127) { len = Number(buf.readBigUInt64BE(2)); offset = 10; }
  if (buf.length < offset + (masked ? 4 : 0) + len) return null;
  let payload;
  if (masked) {
    const mask = buf.slice(offset, offset + 4); offset += 4;
    payload = Buffer.alloc(len);
    for (let i = 0; i < len; i++) payload[i] = buf[offset + i] ^ mask[i % 4];
  } else {
    payload = buf.slice(offset, offset + len);
  }
  return { opcode, payload };
}

function makeWSFrame(data) {
  const payload = Buffer.from(data, 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x81; header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81; header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81; header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function sendWS(socket, obj) {
  try {
    if (socket && !socket.destroyed) socket.write(makeWSFrame(JSON.stringify(obj)));
  } catch(e) { /* ignore */ }
}

function broadcastPlayers(game, obj) {
  for (const p of game.players.values()) sendWS(p.socket, obj);
}

server.on('upgrade', (req, socket, head) => {
  if (req.url !== '/ws') { socket.destroy(); return; }
  wsHandshake(req, socket);
  let buf = Buffer.alloc(0);

  socket.on('data', chunk => {
    try {
      buf = Buffer.concat([buf, chunk]);
      const frame = parseWSFrame(buf);
      if (!frame) return;
      buf = Buffer.alloc(0);
      if (frame.opcode === 8) { socket.destroy(); return; } // close
      if (frame.opcode === 9) { // ping → pong
        const pong = Buffer.from([0x8a, 0]);
        socket.write(pong); return;
      }
      if (frame.opcode !== 1) return; // ignore non-text
      const msg = JSON.parse(frame.payload.toString('utf8'));
      handleMessage(socket, msg);
    } catch(e) { console.error('[ws data error]', e.message); }
  });

  socket.on('close', () => handleDisconnect(socket));
  socket.on('error', () => handleDisconnect(socket));
});

// ─── Game Helpers ─────────────────────────────────────────────────────────────
function makeGameId() {
  return crypto.randomBytes(3).toString('hex').toUpperCase();
}

function makePrizesState() {
  const entry = () => ({ claimed: false, winnerId: null, winnerName: null });
  return {
    earlyFive:   entry(),
    topLine:     entry(),
    middleLine:  entry(),
    bottomLine:  entry(),
    corners:     entry(),
    fullHouse:   entry(),
  };
}

function makeNumberPool() {
  return shuffle(Array.from({length: 90}, (_, i) => i + 1));
}

function callerStateFor(game) {
  return {
    gameId: game.gameId,
    name: game.name,
    phase: game.phase,
    calledNumbers: game.calledNumbers,
    currentNumber: game.currentNumber,
    remaining: game.remaining.length,
    speed: game.speed,
    autoMode: game.autoMode,
    prizes: game.prizes,
    players: [...game.players.values()].map(p => ({
      playerId: p.playerId,
      name: p.name,
      hasTicket: !!p.ticket,
      markedCount: (p.marked || []).length,
      connected: p.connected,
    })),
  };
}

function playerStateFor(game, player) {
  return {
    phase: game.phase,
    calledNumbers: game.calledNumbers,
    currentNumber: game.currentNumber,
    ticket: player.ticket,
    marked: player.marked,
    pendingClaims: [...player.pendingClaims],
    prizes: game.prizes,
  };
}

const PRIZE_NAMES = {
  earlyFive: 'Early Five', topLine: 'Top Line', middleLine: 'Middle Line',
  bottomLine: 'Bottom Line', corners: 'Corners', fullHouse: 'Full House',
};

// Track which socket is which (caller or player)
const socketMeta = new WeakMap(); // socket → { role:'caller'|'player', gameId, playerId }

function handleMessage(socket, msg) {
  const { type, gameId } = msg;
  const game = gameId ? games.get(gameId) : null;

  switch (type) {
    // ── Caller: list games (used by players too) ──────────────────────────────
    case 'listGames': {
      const list = [...games.values()]
        .filter(g => g.phase !== 'ended')
        .map(g => ({ gameId: g.gameId, name: g.name, playerCount: g.players.size, phase: g.phase }));
      sendWS(socket, { type: 'gameList', games: list });
      break;
    }

    // ── Caller: create game ───────────────────────────────────────────────────
    case 'createGame': {
      const { name, pin } = msg;
      if (!name || name.length < 1 || name.length > 30) {
        sendWS(socket, { type: 'nameConflict', reason: 'Game name must be 1–30 characters' }); break;
      }
      if (!pin || !/^\d{4,8}$/.test(pin)) {
        sendWS(socket, { type: 'nameConflict', reason: 'PIN must be 4–8 digits' }); break;
      }
      const nameLC = name.toLowerCase();
      for (const g of games.values()) {
        if (g.name.toLowerCase() === nameLC) {
          sendWS(socket, { type: 'nameConflict', reason: 'Game name already taken' }); return;
        }
      }
      const newGameId = makeGameId();
      const newGame = {
        gameId: newGameId, name, pin,
        phase: 'lobby',
        calledNumbers: [], currentNumber: null,
        remaining: makeNumberPool(),
        players: new Map(), prizes: makePrizesState(),
        speed: 5, autoMode: false, autoTimer: null,
        callerSocket: socket, bannedNames: new Set(),
        createdAt: Date.now(), lastActivity: Date.now(),
      };
      games.set(newGameId, newGame);
      socketMeta.set(socket, { role: 'caller', gameId: newGameId });
      saveState();
      sendWS(socket, { type: 'gameCreated', gameId: newGameId });
      sendWS(socket, { type: 'stateUpdate', state: callerStateFor(newGame) });
      break;
    }

    // ── Caller: reclaim ───────────────────────────────────────────────────────
    case 'reclaimCaller': {
      if (!game) { sendWS(socket, { type: 'reclaimError', reason: 'Game not found' }); break; }
      if (game.pin !== msg.pin) { sendWS(socket, { type: 'reclaimError', reason: 'Invalid PIN' }); break; }
      game.callerSocket = socket;
      socketMeta.set(socket, { role: 'caller', gameId });
      sendWS(socket, { type: 'stateUpdate', state: callerStateFor(game) });
      break;
    }

    // ── Caller: get state ─────────────────────────────────────────────────────
    case 'getState': {
      const meta = socketMeta.get(socket);
      if (!game) break;
      if (meta && meta.role === 'caller') {
        sendWS(socket, { type: 'stateUpdate', state: callerStateFor(game) });
      } else {
        const player = [...game.players.values()].find(p => p.socket === socket);
        if (player) sendWS(socket, { type: 'playerStateUpdate', state: playerStateFor(game, player) });
      }
      break;
    }

    // ── Player: join ──────────────────────────────────────────────────────────
    case 'joinGame': {
      if (!game) { sendWS(socket, { type: 'joinError', reason: 'Game not found' }); break; }
      if (game.phase === 'playing' || game.phase === 'paused') {
        sendWS(socket, { type: 'joinError', reason: 'Game already in progress' }); break;
      }
      if (game.phase === 'ended') {
        sendWS(socket, { type: 'joinError', reason: 'Game has ended' }); break;
      }
      if (game.players.size >= MAX_PLAYERS) {
        sendWS(socket, { type: 'joinError', reason: 'Game is full (50 players max)' }); break;
      }
      const { name } = msg;
      if (!name || name.trim().length === 0 || name.length > 20) {
        sendWS(socket, { type: 'joinError', reason: 'Invalid name' }); break;
      }
      const trimName = name.trim();
      if (game.bannedNames.has(trimName.toLowerCase())) {
        sendWS(socket, { type: 'joinError', reason: 'You are banned from this game' }); break;
      }
      for (const p of game.players.values()) {
        if (p.name.toLowerCase() === trimName.toLowerCase()) {
          if (p.connected) {
            sendWS(socket, { type: 'joinError', reason: 'Name already taken' }); return;
          } else {
            sendWS(socket, { type: 'joinError', reason: 'Name taken — use Rejoin if this was your session' }); return;
          }
        }
      }
      const playerId = game.players.size + 1;
      const player = {
        playerId, name: trimName, ticket: null, marked: [],
        connected: true, socket, pendingClaims: new Set(),
      };
      game.players.set(playerId, player);
      socketMeta.set(socket, { role: 'player', gameId, playerId });
      game.lastActivity = Date.now();
      saveState();
      sendWS(socket, { type: 'joined', playerId, name: trimName, gameId });
      sendWS(socket, { type: 'playerStateUpdate', state: playerStateFor(game, player) });
      sendWS(game.callerSocket, { type: 'playerJoined', playerId, playerName: trimName });
      sendWS(game.callerSocket, { type: 'stateUpdate', state: callerStateFor(game) });
      break;
    }

    // ── Player: rejoin ────────────────────────────────────────────────────────
    case 'rejoinGame': {
      if (!game) { sendWS(socket, { type: 'joinError', reason: 'Game not found' }); break; }
      const { playerId, name } = msg;
      const player = game.players.get(playerId);
      if (!player || player.name !== name || player.connected) {
        sendWS(socket, { type: 'joinError', reason: 'Rejoin failed — session not found' }); break;
      }
      player.connected = true;
      player.socket = socket;
      socketMeta.set(socket, { role: 'player', gameId, playerId });
      game.lastActivity = Date.now();
      sendWS(socket, { type: 'rejoined', playerId, name, gameId });
      sendWS(socket, { type: 'playerStateUpdate', state: playerStateFor(game, player) });
      sendWS(game.callerSocket, { type: 'playerRejoined', playerId, playerName: name });
      sendWS(game.callerSocket, { type: 'stateUpdate', state: callerStateFor(game) });
      break;
    }

    default:
      handleCallerMessage(socket, msg, game);
  }
}

// ─── Auto-call ────────────────────────────────────────────────────────────────
function scheduleAutoCall(game) {
  clearAutoTimer(game);
  game.autoTimer = setTimeout(() => {
    try {
      if (game.phase !== 'playing' || !game.autoMode) return;
      if (game.remaining.length === 0) { endGame(game, 'All 90 numbers called'); return; }
      const num = game.remaining.pop();
      game.calledNumbers.push(num);
      game.currentNumber = num;
      game.lastActivity = Date.now();
      saveState();
      broadcastPlayers(game, { type: 'numberCalled', number: num, calledNumbers: game.calledNumbers });
      sendWS(game.callerSocket, { type: 'stateUpdate', state: callerStateFor(game) });
      if (game.autoMode) scheduleAutoCall(game);
    } catch(e) { console.error('[autoCall error]', e.message); }
  }, game.speed * 1000);
}

function clearAutoTimer(game) {
  if (game.autoTimer) { clearTimeout(game.autoTimer); game.autoTimer = null; }
}

function endGame(game, reason) {
  clearAutoTimer(game);
  game.phase = 'ended';
  game.autoMode = false;
  game.lastActivity = Date.now();
  saveState();
  broadcastPlayers(game, { type: 'gameEnded', reason });
  sendWS(game.callerSocket, { type: 'stateUpdate', state: callerStateFor(game) });
}

// ─── Disconnect handler ───────────────────────────────────────────────────────
function handleDisconnect(socket) {
  const meta = socketMeta.get(socket);
  if (!meta) return;
  const game = games.get(meta.gameId);
  if (!game) return;
  if (meta.role === 'caller') {
    game.callerSocket = null;
  } else if (meta.role === 'player') {
    const player = game.players.get(meta.playerId);
    if (player) {
      player.connected = false;
      player.socket = null;
      sendWS(game.callerSocket, { type: 'playerDisconnected', playerId: meta.playerId });
      sendWS(game.callerSocket, { type: 'stateUpdate', state: callerStateFor(game) });
    }
  }
  socketMeta.delete(socket);
}

function handleCallerMessage(socket, msg, game) {
  if (!game) return;
  const { type, gameId } = msg;

  // Verify caller
  if (game.callerSocket !== socket) {
    // Could be a player message — route accordingly
    handlePlayerMessage(socket, msg, game);
    return;
  }

  switch (type) {
    case 'startGame': {
      if (game.phase !== 'lobby') break;
      game.phase = 'playing';
      game.lastActivity = Date.now();
      saveState();
      broadcastPlayers(game, { type: 'gameStarted' });
      sendWS(socket, { type: 'stateUpdate', state: callerStateFor(game) });
      break;
    }
    case 'pauseGame': {
      if (game.phase !== 'playing') break;
      clearAutoTimer(game);
      game.phase = 'paused';
      game.autoMode = false;
      game.lastActivity = Date.now();
      saveState();
      broadcastPlayers(game, { type: 'gamePaused' });
      sendWS(socket, { type: 'stateUpdate', state: callerStateFor(game) });
      break;
    }
    case 'resumeGame': {
      if (game.phase !== 'paused') break;
      game.phase = 'playing';
      game.lastActivity = Date.now();
      saveState();
      broadcastPlayers(game, { type: 'gameResumed' });
      sendWS(socket, { type: 'stateUpdate', state: callerStateFor(game) });
      break;
    }
    case 'endGame': {
      endGame(game, 'Host ended the game');
      sendWS(socket, { type: 'stateUpdate', state: callerStateFor(game) });
      break;
    }
    case 'resetGame': {
      if (game.phase !== 'ended') break;
      clearAutoTimer(game);
      game.phase = 'lobby';
      game.calledNumbers = [];
      game.currentNumber = null;
      game.remaining = makeNumberPool();
      game.prizes = makePrizesState();
      game.autoMode = false;
      game.bannedNames = new Set();
      for (const p of game.players.values()) {
        p.ticket = null; p.marked = []; p.pendingClaims = new Set();
      }
      game.lastActivity = Date.now();
      saveState();
      broadcastPlayers(game, { type: 'gameReset' });
      sendWS(socket, { type: 'stateUpdate', state: callerStateFor(game) });
      break;
    }
    case 'callNumber': {
      if (game.phase !== 'playing') break;
      if (game.remaining.length === 0) { endGame(game, 'All 90 numbers called'); break; }
      const num = game.remaining.pop();
      game.calledNumbers.push(num);
      game.currentNumber = num;
      game.lastActivity = Date.now();
      saveState();
      broadcastPlayers(game, { type: 'numberCalled', number: num, calledNumbers: game.calledNumbers });
      sendWS(socket, { type: 'stateUpdate', state: callerStateFor(game) });
      break;
    }
    case 'setSpeed': {
      const spd = parseInt(msg.speed, 10);
      if (spd >= 1 && spd <= 30) { game.speed = spd; saveState(); }
      sendWS(socket, { type: 'stateUpdate', state: callerStateFor(game) });
      break;
    }
    case 'startAuto': {
      if (game.phase !== 'playing') break;
      game.autoMode = true;
      scheduleAutoCall(game);
      sendWS(socket, { type: 'stateUpdate', state: callerStateFor(game) });
      break;
    }
    case 'stopAuto': {
      clearAutoTimer(game);
      game.autoMode = false;
      saveState();
      sendWS(socket, { type: 'stateUpdate', state: callerStateFor(game) });
      break;
    }
    case 'assignTicket': {
      if (game.phase !== 'lobby') break;
      const p = game.players.get(msg.playerId);
      if (!p) break;
      p.ticket = generateTicket();
      game.lastActivity = Date.now();
      saveState();
      sendWS(p.socket, { type: 'ticketAssigned', ticket: p.ticket });
      sendWS(socket, { type: 'stateUpdate', state: callerStateFor(game) });
      break;
    }
    case 'assignAllTickets': {
      if (game.phase !== 'lobby') break;
      for (const p of game.players.values()) {
        p.ticket = generateTicket();
        sendWS(p.socket, { type: 'ticketAssigned', ticket: p.ticket });
      }
      game.lastActivity = Date.now();
      saveState();
      sendWS(socket, { type: 'stateUpdate', state: callerStateFor(game) });
      break;
    }
    case 'kickPlayer': {
      const kp = game.players.get(msg.playerId);
      if (!kp) break;
      sendWS(kp.socket, { type: 'kicked', reason: 'You were removed by the host' });
      if (kp.socket) kp.socket.destroy();
      game.players.delete(msg.playerId);
      game.lastActivity = Date.now();
      saveState();
      sendWS(socket, { type: 'stateUpdate', state: callerStateFor(game) });
      break;
    }
    case 'banPlayer': {
      const bp = game.players.get(msg.playerId);
      if (!bp) break;
      game.bannedNames.add(bp.name.toLowerCase());
      sendWS(bp.socket, { type: 'banned', reason: 'You were banned from this game' });
      if (bp.socket) bp.socket.destroy();
      game.players.delete(msg.playerId);
      game.lastActivity = Date.now();
      saveState();
      sendWS(socket, { type: 'stateUpdate', state: callerStateFor(game) });
      break;
    }
    case 'approveClaim': {
      const { playerId, prizeKey } = msg;
      const ap = game.players.get(playerId);
      if (!ap || !ap.pendingClaims.has(prizeKey)) break;
      if (game.prizes[prizeKey].claimed) {
        sendWS(ap.socket, { type: 'claimRejected', prizeKey, reason: 'Prize already claimed' }); break;
      }
      ap.pendingClaims.delete(prizeKey);
      game.prizes[prizeKey] = { claimed: true, winnerId: playerId, winnerName: ap.name };
      game.lastActivity = Date.now();
      saveState();
      broadcastPlayers(game, { type: 'prizeClaimed', prizeKey, prizeName: PRIZE_NAMES[prizeKey], playerName: ap.name });
      sendWS(game.callerSocket, { type: 'stateUpdate', state: callerStateFor(game) });
      if (prizeKey === 'fullHouse') endGame(game, `Full House claimed by ${ap.name}`);
      break;
    }
    case 'rejectClaim': {
      const { playerId: rpid, prizeKey: rpk } = msg;
      const rp = game.players.get(rpid);
      if (!rp) break;
      rp.pendingClaims.delete(rpk);
      sendWS(rp.socket, { type: 'claimRejected', prizeKey: rpk, reason: 'Claim rejected by host' });
      break;
    }
  }
}

function handlePlayerMessage(socket, msg, game) {
  if (!game) return;
  const meta = socketMeta.get(socket);
  if (!meta || meta.role !== 'player') return;
  const player = game.players.get(meta.playerId);
  if (!player) return;

  switch (msg.type) {
    case 'markNumber': {
      const n = parseInt(msg.number, 10);
      if (!player.marked.includes(n)) player.marked.push(n);
      break;
    }
    case 'unmarkNumber': {
      player.marked = player.marked.filter(x => x !== msg.number);
      break;
    }
    case 'claimPrize': {
      const { prizeKey } = msg;
      if (!PRIZE_NAMES[prizeKey]) break;
      if (game.prizes[prizeKey].claimed) {
        sendWS(socket, { type: 'claimRejected', prizeKey, reason: 'Prize already claimed' }); break;
      }
      if (player.pendingClaims.has(prizeKey)) break; // silent ignore
      const result = validateClaim(game, meta.playerId, prizeKey);
      if (!result.valid) {
        sendWS(game.callerSocket, { type: 'claimInvalid', prizeKey, playerId: meta.playerId, playerName: player.name, reason: 'Numbers not yet fully called' });
        sendWS(socket, { type: 'claimRejected', prizeKey, reason: 'Numbers not yet fully called' });
        break;
      }
      player.pendingClaims.add(prizeKey);
      const serverValidMarked = player.marked.filter(n => game.calledNumbers.includes(n));
      sendWS(game.callerSocket, { type: 'claimRequest', playerId: meta.playerId, playerName: player.name, prizeKey, prizeName: PRIZE_NAMES[prizeKey], ticket: player.ticket, serverValidMarked });
      sendWS(socket, { type: 'claimPending', prizeKey });
      break;
    }
  }
}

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
