const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const ROWS = [200, 400, 600, 800, 1000];
const MAX_ROOMS = 200, MAX_PLAYERS = 30, ROOM_TTL_MS = 8 * 60 * 60 * 1000;
const INDEX = fs.readFileSync(path.join(__dirname, 'index.html'));

const rooms = new Map();
const token = () => crypto.randomBytes(12).toString('hex');
const val = (n, d) => { n = Math.round(Number(n)); return Number.isFinite(n) && n >= 1 && n <= 100000 ? n : d; };
const clean = (s, n) => String(s == null ? '' : s).trim().slice(0, n);

function newCode() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  for (let t = 0; t < 50; t++) {
    let c = '';
    for (let i = 0; i < 4; i++) c += A[crypto.randomInt(A.length)];
    if (!rooms.has(c)) return c;
  }
  return null;
}

function validBoard(b) {
  if (!b || !Array.isArray(b.cats) || b.cats.length !== 5) return null;
  const cats = [];
  for (const c of b.cats) {
    if (!c || !Array.isArray(c.clues) || c.clues.length !== 5) return null;
    const name = clean(c.name, 28);
    if (!name) return null;
    const clues = c.clues.map((x, i) => ({ v: val(x && x.v, ROWS[i]), q: clean(x && x.q, 400), a: clean(x && x.a, 120) }));
    if (clues.some(x => !x.q || !x.a)) return null;
    cats.push({ name, clues });
  }
  return { cats };
}

function view(room, role) {
  const s = room.S;
  const v = {
    code: room.code, phase: s.phase, cats: s.cats, vals: room.board.cats.flatMap(c => c.clues.map(x => x.v)), used: s.used, cur: s.cur,
    round: s.round, buzzer: s.buzzer, locked: s.locked, answer: s.answer,
    players: Object.fromEntries(Object.entries(room.players).map(([id, p]) => [id, { name: p.name, score: p.score }]))
  };
  if (role === 'host' && s.cur) v.hostAnswer = room.board.cats[s.cur.c].clues[s.cur.r].a;
  return v;
}
function broadcast(room) {
  room.last = Date.now();
  for (const c of room.clients) c.res.write(`event: state\ndata: ${JSON.stringify(view(room, c.role))}\n\n`);
}
function closeRoom(room) {
  for (const c of room.clients) { c.res.write('event: closed\ndata: {}\n\n'); c.res.end(); }
  room.clients.clear();
  rooms.delete(room.code);
}

function revealClue(room) {
  const s = room.S;
  s.phase = 'reveal';
  s.answer = room.board.cats[s.cur.c].clues[s.cur.r].a;
}

function hostAction(room, b) {
  const s = room.S;
  switch (b.type) {
    case 'start':
      if (s.phase !== 'lobby') return 'Game already started.';
      s.phase = 'board'; return null;
    case 'pick': {
      const i = Number(b.i);
      if (s.phase !== 'board' || !Number.isInteger(i) || i < 0 || i > 24 || s.used[i]) return 'Pick an unused clue.';
      const c = Math.floor(i / 5), r = i % 5;
      s.used[i] = true;
      s.cur = { c, r, q: room.board.cats[c].clues[r].q, cat: s.cats[c], v: room.board.cats[c].clues[r].v };
      s.phase = 'clue'; s.round++; s.locked = []; s.buzzer = null; s.answer = null;
      return null;
    }
    case 'open':
      if (s.phase !== 'clue') return 'Not ready.';
      s.phase = 'buzzing'; return null;
    case 'reveal':
      if (!['clue', 'buzzing', 'answering'].includes(s.phase)) return 'Not ready.';
      s.buzzer = null; revealClue(room); return null;
    case 'correct':
      if (s.phase !== 'answering' || !room.players[s.buzzer]) return 'No one is answering.';
      room.players[s.buzzer].score += s.cur.v; revealClue(room); return null;
    case 'wrong':
      if (s.phase !== 'answering' || !room.players[s.buzzer]) return 'No one is answering.';
      room.players[s.buzzer].score -= s.cur.v;
      s.locked.push(s.buzzer); s.buzzer = null;
      if (s.locked.filter(id => room.players[id]).length >= Object.keys(room.players).length) revealClue(room);
      else { s.round++; s.phase = 'buzzing'; }
      return null;
    case 'back':
      if (s.phase !== 'reveal') return 'Not ready.';
      s.phase = 'board'; s.cur = null; s.buzzer = null; s.answer = null; s.locked = []; return null;
    case 'setscore': {
      const n = Math.round(Number(b.n));
      if (!room.players[b.pid] || !Number.isFinite(n) || Math.abs(n) > 1000000) return 'Bad score.';
      room.players[b.pid].score = n; return null;
    }
    case 'adj': {
      const d = Number(b.d);
      if (!room.players[b.pid] || !Number.isFinite(d) || Math.abs(d) > 1000) return 'Bad adjustment.';
      room.players[b.pid].score += d; return null;
    }
  }
  return 'Unknown action.';
}

function readBody(req, cb) {
  let data = '';
  req.on('data', ch => { data += ch; if (data.length > 100000) req.destroy(); });
  req.on('end', () => { try { cb(JSON.parse(data || '{}')); } catch (e) { cb(null); } });
}
function send(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');

  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    return res.end(INDEX);
  }
  if (req.method === 'GET' && url.pathname === '/healthz') return send(res, 200, { ok: true, rooms: rooms.size });

  if (req.method === 'GET' && url.pathname === '/api/events') {
    const room = rooms.get((url.searchParams.get('code') || '').toUpperCase());
    const role = url.searchParams.get('role');
    const tk = url.searchParams.get('token');
    const pid = url.searchParams.get('pid');
    if (!room) return send(res, 404, { error: 'Room not found.' });
    if (role === 'host' ? tk !== room.hostToken : !(room.players[pid] && room.players[pid].token === tk)) return send(res, 403, { error: 'Not allowed.' });
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write('retry: 1500\n\n');
    const client = { res, role: role === 'host' ? 'host' : 'player', pid };
    room.clients.add(client);
    res.write(`event: state\ndata: ${JSON.stringify(view(room, client.role))}\n\n`);
    const hb = setInterval(() => res.write(': hb\n\n'), 20000);
    req.on('close', () => { clearInterval(hb); room.clients.delete(client); });
    return;
  }

  if (req.method === 'POST' && url.pathname.startsWith('/api/')) {
    return readBody(req, b => {
      if (!b) return send(res, 400, { error: 'Bad request.' });

      if (url.pathname === '/api/create') {
        if (rooms.size >= MAX_ROOMS) return send(res, 503, { error: 'Server is full. Try again later.' });
        const board = validBoard(b.board);
        if (!board) return send(res, 400, { error: 'Every category needs a name, and every clue needs text and an answer.' });
        const code = newCode();
        if (!code) return send(res, 503, { error: 'Could not make a room code.' });
        const room = {
          code, hostToken: token(), board, players: {}, clients: new Set(), last: Date.now(),
          S: { phase: 'lobby', cats: board.cats.map(c => c.name), used: Array(25).fill(false), cur: null, round: 0, buzzer: null, locked: [], answer: null }
        };
        rooms.set(code, room);
        return send(res, 200, { code, token: room.hostToken });
      }

      const room = rooms.get(clean(b.code, 4).toUpperCase());
      if (!room) return send(res, 404, { error: 'No room found with that code. Check it with your host.' });

      if (url.pathname === '/api/join') {
        const name = clean(b.name, 16);
        if (!name) return send(res, 400, { error: 'Enter your name.' });
        if (Object.keys(room.players).length >= MAX_PLAYERS) return send(res, 409, { error: 'This room is full.' });
        if (Object.values(room.players).some(p => p.name.toLowerCase() === name.toLowerCase())) return send(res, 409, { error: 'That name is taken. Pick another.' });
        const pid = crypto.randomBytes(4).toString('hex'), tk = token();
        room.players[pid] = { name, score: 0, token: tk };
        broadcast(room);
        return send(res, 200, { pid, token: tk, code: room.code, name });
      }

      if (url.pathname === '/api/action') {
        const s = room.S;
        if (b.role === 'host') {
          if (b.token !== room.hostToken) return send(res, 403, { error: 'Not allowed.' });
          if (b.type === 'close') { send(res, 200, {}); return closeRoom(room); }
          const err = hostAction(room, b);
          if (err) return send(res, 400, { error: err });
          broadcast(room);
          return send(res, 200, {});
        }
        const p = room.players[b.pid];
        if (!p || p.token !== b.token) return send(res, 403, { error: 'Not allowed.' });
        if (b.type === 'buzz') {
          if (s.phase === 'buzzing' && !s.locked.includes(b.pid)) { s.buzzer = b.pid; s.phase = 'answering'; broadcast(room); }
          return send(res, 200, {});
        }
        if (b.type === 'leave') {
          delete room.players[b.pid];
          if (s.buzzer === b.pid) { s.buzzer = null; s.round++; s.phase = 'buzzing'; }
          broadcast(room);
          return send(res, 200, {});
        }
        return send(res, 400, { error: 'Unknown action.' });
      }
      send(res, 404, { error: 'Not found.' });
    });
  }
  send(res, 404, { error: 'Not found.' });
});

setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) if (now - room.last > ROOM_TTL_MS) closeRoom(room);
}, 10 * 60 * 1000).unref();

server.listen(PORT, () => console.log(`Trivia Night running on port ${PORT}`));
