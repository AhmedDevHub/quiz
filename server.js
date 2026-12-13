'use strict';

const path = require('path');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');
const bank = require('./data/questions.json');

const PORT = process.env.PORT || 3000;

const MAX_PLAYERS = 10;
const GRACE_MS = 90 * 1000;      // seat kept this long after a drop
const REVEAL_MS = 6000;          // answer shown this long between rounds
const ANSWER_ALL_DELAY_MS = 450; // small beat before early reveal
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no O/0/I/1
const CODE_LEN = 6;

const CATEGORY_IDS = bank.categories.map((c) => c.id);
const POOL = new Map(CATEGORY_IDS.map((id) => [id, bank.questions.filter((q) => q.category === id)]));

const DEFAULT_SETTINGS = { category: 'mixed', count: 10, seconds: 20 };
const LIMITS = { minCount: 1, maxCount: 10, minSeconds: 10, maxSeconds: 60 };

/** @type {Map<string, Room>} */
const rooms = new Map();

// ---------------------------------------------------------------- helpers

function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function newCode() {
  let code;
  do {
    code = '';
    for (let i = 0; i < CODE_LEN; i++) {
      code += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
    }
  } while (rooms.has(code));
  return code;
}

function newId() {
  return 'p_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
}

function norm(s) {
  return String(s || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function cleanName(raw) {
  const name = String(raw || '').trim().replace(/\s+/g, ' ');
  if (name.length < 1) return null;
  return name.slice(0, 18);
}

function shuffleOptions(q) {
  const order = shuffle(q.options.map((_, i) => i));
  return Object.assign({}, q, {
    options: order.map((i) => q.options[i]),
    answer: order.indexOf(q.answer),
  });
}

function pickQuestions(category, count) {
  const n = Math.min(count, LIMITS.maxCount);
  if (category === 'mixed') {
    // round-robin across categories so a mixed game is varied
    const decks = shuffle(CATEGORY_IDS).map((id) => shuffle(POOL.get(id)));
    const out = [];
    let i = 0;
    while (out.length < n) {
      let added = false;
      for (const deck of decks) {
        if (out.length >= n) break;
        if (i < deck.length) {
          out.push(deck[i]);
          added = true;
        }
      }
      if (!added) break;
      i++;
    }
    return shuffle(out).map(shuffleOptions);
  }
  return shuffle(POOL.get(category) || []).slice(0, n).map(shuffleOptions);
}

function publicState(room, playerId) {
  const revealed = room.phase === 'reveal';
  const q = room.status === 'playing' || room.status === 'ended' ? room.questions[room.index] : null;
  const players = [...room.players.values()]
    .map((p) => ({
      id: p.id,
      name: p.name,
      score: p.score,
      connected: p.connected,
      isAdmin: p.id === room.adminId,
      answered: room.roundAnswers.has(p.id),
    }))
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name, 'ar'));

  return {
    code: room.code,
    you: playerId,
    now: Date.now(),
    adminId: room.adminId,
    status: room.status,          // lobby | playing | ended
    phase: room.phase,            // idle | question | reveal
    settings: room.settings,
    limits: LIMITS,
    settingsSchema: [
      {
        key: 'category', type: 'select', label: 'الفئة',
        options: [{ value: 'mixed', label: 'خلط' }].concat(
          bank.categories.map((c) => ({ value: c.id, label: c.name }))
        ),
      },
      { key: 'count', type: 'number', label: 'عدد الأسئلة', min: LIMITS.minCount, max: LIMITS.maxCount, step: 1, unit: 'سؤال' },
      { key: 'seconds', type: 'number', label: 'وقت السؤال', min: LIMITS.minSeconds, max: LIMITS.maxSeconds, step: 5, unit: 'ثانية' },
    ],
    categories: bank.categories.map((c) => ({ id: c.id, name: c.name, icon: c.icon })),
    playerCount: room.players.size,
    maxPlayers: MAX_PLAYERS,
    players,
    index: room.index,
    total: room.questions.length,
    seconds: room.settings.seconds,
    endsAt: room.endsAt,
    answeredCount: room.roundAnswers.size,
    question: q
      ? {
          id: q.id,
          category: q.category,
          q: q.q,
          options: q.options,
          answer: revealed ? q.answer : null,
          sourceNote: revealed ? q.sourceNote : null,
        }
      : null,
    lastRound: revealed ? room.lastRound : null,
    leaderboard: room.status === 'ended' ? finalLeaderboard(room) : null,
  };
}

function finalLeaderboard(room) {
  const sorted = [...room.players.values()].sort(
    (a, b) => b.score - a.score || a.name.localeCompare(b.name, 'ar')
  );
  let place = 0;
  let prevScore = null;
  return sorted.map((p, i) => {
    if (p.score !== prevScore) {
      place = i + 1;
      prevScore = p.score;
    }
    return { id: p.id, name: p.name, score: p.score, place, isAdmin: p.id === room.adminId };
  });
}

function broadcast(room) {
  for (const p of room.players.values()) {
    if (p.connected && p.socketId) {
      io.to(p.socketId).emit('state', publicState(room, p.id));
    }
  }
}

function fail(socket, message, ack) {
  socket.emit('app:error', { message });
  if (typeof ack === 'function') ack({ ok: false, message });
}

function clearTimers(room) {
  if (room.timer) clearTimeout(room.timer);
  if (room.revealTimer) clearTimeout(room.revealTimer);
  room.timer = null;
  room.revealTimer = null;
}

function clearGrace(room, player) {
  if (player.graceTimer) clearTimeout(player.graceTimer);
  player.graceTimer = null;
}

function removePlayer(room, playerId) {
  const player = room.players.get(playerId);
  if (!player) return;
  clearGrace(room, player);
  room.players.delete(playerId);
  room.roundAnswers.delete(playerId);

  // hand the admin badge to the next player left in the room
  if (room.adminId === playerId) {
    const next = [...room.players.values()].find((p) => p.connected) || [...room.players.values()][0];
    room.adminId = next ? next.id : null;
  }

  if (room.players.size === 0) {
    clearTimers(room);
    rooms.delete(room.code);
    return;
  }

  // if the game is running and everyone left mid-question, close it out
  if (room.status === 'playing' && room.phase === 'question') {
    const waiting = [...room.players.values()].filter((p) => p.connected);
    if (waiting.length === 0) {
      clearTimers(room);
      room.status = 'lobby';
      room.phase = 'idle';
      room.index = -1;
      room.questions = [];
      room.roundAnswers.clear();
    }
  }
  broadcast(room);
}

function dropFromRoom(room, playerId) {
  removePlayer(room, playerId);
}

// ---------------------------------------------------------------- game flow

function showQuestion(room) {
  room.index += 1;
  room.roundAnswers.clear();
  room.lastRound = null;
  room.phase = 'question';
  room.endsAt = Date.now() + room.settings.seconds * 1000;
  clearTimers(room);
  room.timer = setTimeout(() => closeRound(room, 'time'), room.settings.seconds * 1000 + 250);
  broadcast(room);
}

function closeRound(room, reason) {
  if (room.phase !== 'question') return;
  clearTimers(room);
  const q = room.questions[room.index];
  const totalMs = room.settings.seconds * 1000;
  const results = [];

  for (const p of room.players.values()) {
    const ans = room.roundAnswers.get(p.id);
    let points = 0;
    if (ans && ans.option === q.answer) {
      const remaining = Math.max(0, Math.min(totalMs, room.endsAt - ans.at));
      points = 500 + Math.round(500 * (remaining / totalMs));
    }
    p.score += points;
    results.push({
      id: p.id,
      name: p.name,
      option: ans ? ans.option : null,
      correct: !!(ans && ans.option === q.answer),
      points,
      score: p.score,
    });
  }

  room.phase = 'reveal';
  room.lastRound = { reason, answer: q.answer, results };
  room.endsAt = Date.now() + REVEAL_MS;
  broadcast(room);
  room.revealTimer = setTimeout(() => advance(room), REVEAL_MS);
}

function advance(room) {
  clearTimers(room);
  if (room.index + 1 >= room.questions.length) {
    room.status = 'ended';
    room.phase = 'idle';
    room.endsAt = 0;
    broadcast(room);
    return;
  }
  showQuestion(room);
}

function backToLobby(room) {
  clearTimers(room);
  room.status = 'lobby';
  room.phase = 'idle';
  room.index = -1;
  room.questions = [];
  room.roundAnswers.clear();
  room.lastRound = null;
  room.endsAt = 0;
  for (const p of room.players.values()) p.score = 0;
  broadcast(room);
}

// ---------------------------------------------------------------- http

const app = express();
app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

app.get('/health', (req, res) => {
  let players = 0;
  for (const r of rooms.values()) players += r.players.size;
  res.json({ ok: true, rooms: rooms.size, players, questions: bank.questions.length, uptime: Math.round(process.uptime()) });
});

const server = http.createServer(app);
const io = new Server(server, { pingTimeout: 20000, pingInterval: 10000 });

// ---------------------------------------------------------------- sockets

io.on('connection', (socket) => {
  socket.data.roomCode = null;
  socket.data.playerId = null;

  socket.on('room:create', (payload = {}, ack) => {
    const name = cleanName(payload.name);
    if (!name) return fail(socket, 'اكتب اسمك الأول عشان نبدأ', ack);
    const code = newCode();
    const playerId = newId();
    const room = {
      code,
      adminId: playerId,
      players: new Map(),
      settings: { ...DEFAULT_SETTINGS },
      status: 'lobby',
      phase: 'idle',
      questions: [],
      index: -1,
      endsAt: 0,
      roundAnswers: new Map(),
      lastRound: null,
      timer: null,
      revealTimer: null,
      createdAt: Date.now(),
    };
    room.players.set(playerId, {
      id: playerId, name, score: 0, connected: true, socketId: socket.id, graceTimer: null, seat: Date.now(),
    });
    rooms.set(code, room);
    socket.data.roomCode = code;
    socket.data.playerId = playerId;
    socket.join(code);
    if (typeof ack === 'function') ack({ ok: true, code, playerId });
    broadcast(room);
  });

  socket.on('room:join', (payload = {}, ack) => {
    const code = String(payload.code || '').trim().toUpperCase();
    const name = cleanName(payload.name);
    if (!name) return fail(socket, 'اكتب اسمك الأول عشان نبدأ', ack);
    const room = rooms.get(code);
    if (!room) return fail(socket, 'مفيش أوضة بالكود ده، اتأكد منه تاني', ack);
    if (room.players.size >= MAX_PLAYERS) return fail(socket, 'الأوضة اتملت، ١٠ لاعبين بالكتير', ack);
    if (room.status !== 'lobby') return fail(socket, 'اللعبة بدأت خلاص، استنى الجولة اللي بعدها', ack);
    const taken = [...room.players.values()].some((p) => norm(p.name) === norm(name));
    if (taken) return fail(socket, 'الاسم ده موجود في الأوضة، اختار اسم تاني', ack);

    const playerId = newId();
    room.players.set(playerId, {
      id: playerId, name, score: 0, connected: true, socketId: socket.id, graceTimer: null, seat: Date.now(),
    });
    socket.data.roomCode = code;
    socket.data.playerId = playerId;
    socket.join(code);
    if (typeof ack === 'function') ack({ ok: true, code, playerId });
    broadcast(room);
  });

  socket.on('room:rejoin', (payload = {}, ack) => {
    const code = String(payload.code || '').trim().toUpperCase();
    const playerId = String(payload.playerId || '');
    const room = rooms.get(code);
    if (!room) return fail(socket, 'الأوضة قفلت', ack);
    const player = room.players.get(playerId);
    if (!player) return fail(socket, 'مقعدك اتشال، ارجع ادخل من الأول', ack);
    clearGrace(room, player);
    player.connected = true;
    player.socketId = socket.id;
    socket.data.roomCode = code;
    socket.data.playerId = playerId;
    socket.join(code);
    if (typeof ack === 'function') ack({ ok: true, code, playerId });
    broadcast(room);
  });

  socket.on('room:settings', (payload = {}) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return fail(socket, 'الأوضة مش موجودة');
    if (socket.data.playerId !== room.adminId) return fail(socket, 'الأدمن بس اللي يظبط الإعدادات');
    if (room.status !== 'lobby') return fail(socket, 'مش وقت تغيير الإعدادات');

    const s = { ...room.settings };
    if (typeof payload.category === 'string') {
      const cat = payload.category;
      if (cat !== 'mixed' && !CATEGORY_IDS.includes(cat)) return fail(socket, 'الفئة دي مش موجودة');
      s.category = cat;
    }
    if (payload.count !== undefined) {
      const n = Number(payload.count);
      if (!Number.isInteger(n) || n < LIMITS.minCount || n > LIMITS.maxCount) {
        return fail(socket, `عدد الأسئلة من ${LIMITS.minCount} لـ ${LIMITS.maxCount}`);
      }
      s.count = n;
    }
    if (payload.seconds !== undefined) {
      const n = Number(payload.seconds);
      if (!Number.isInteger(n) || n < LIMITS.minSeconds || n > LIMITS.maxSeconds) {
        return fail(socket, `وقت السؤال من ${LIMITS.minSeconds} لـ ${LIMITS.maxSeconds} ثانية`);
      }
      s.seconds = n;
    }
    room.settings = s;
    broadcast(room);
  });

  socket.on('room:start', () => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return fail(socket, 'الأوضة مش موجودة');
    if (socket.data.playerId !== room.adminId) return fail(socket, 'الأدمن بس اللي يبدأ اللعبة');
    if (room.status === 'playing') return fail(socket, 'اللعبة شغالة خلاص');
    const players = [...room.players.values()];
    if (players.length < 1) return fail(socket, 'محتاجين لاعب واحد على الأقل');

    const questions = pickQuestions(room.settings.category, room.settings.count);
    if (questions.length === 0) return fail(socket, 'مفيش أسئلة في الفئة دي');

    room.questions = questions;
    room.index = -1;
    room.status = 'playing';
    room.phase = 'idle';
    room.lastRound = null;
    room.roundAnswers.clear();
    for (const p of players) p.score = 0;
    showQuestion(room);
  });

  socket.on('room:answer', (payload = {}) => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return fail(socket, 'الأوضة مش موجودة');
    if (room.status !== 'playing' || room.phase !== 'question') return fail(socket, 'مفيش سؤال شغال دلوقتي');
    const player = room.players.get(socket.data.playerId);
    if (!player) return fail(socket, 'مقعدك مش موجود');
    if (room.roundAnswers.has(player.id)) return; // locked after the first answer
    if (Number(payload.index) !== room.index) return fail(socket, 'السؤال ده عدّى');
    const option = Number(payload.option);
    if (!Number.isInteger(option) || option < 0 || option > 3) return fail(socket, 'اختار إجابة من الأربعة');
    if (Date.now() > room.endsAt) return fail(socket, 'الوقت خلص');

    room.roundAnswers.set(player.id, { option, at: Date.now() });
    broadcast(room);

    const waiting = [...room.players.values()].filter((p) => p.connected);
    if (waiting.length > 0 && waiting.every((p) => room.roundAnswers.has(p.id))) {
      const room2 = room;
      clearTimeout(room2.timer);
      room2.timer = setTimeout(() => closeRound(room2, 'all-answered'), ANSWER_ALL_DELAY_MS);
    }
  });

  socket.on('room:again', () => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return fail(socket, 'الأوضة مش موجودة');
    if (socket.data.playerId !== room.adminId) return fail(socket, 'الأدمن بس اللي يبدأ من جديد');
    if (room.status !== 'ended') return fail(socket, 'اللعبة لسه ما خلصتش');
    backToLobby(room);
  });

  socket.on('room:leave', () => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return;
    const playerId = socket.data.playerId;
    socket.leave(room.code);
    socket.data.roomCode = null;
    socket.data.playerId = null;
    dropFromRoom(room, playerId);
  });

  socket.on('disconnect', () => {
    const room = rooms.get(socket.data.roomCode);
    if (!room) return;
    const player = room.players.get(socket.data.playerId);
    if (!player || player.socketId !== socket.id) return;
    player.connected = false;
    player.socketId = null;
    clearGrace(room, player);
    player.graceTimer = setTimeout(() => {
      const r = rooms.get(room.code);
      if (!r) return;
      const p = r.players.get(player.id);
      if (p && !p.connected) removePlayer(r, p.id);
    }, GRACE_MS);
    broadcast(room);
  });
});

// drop rooms that have been empty for a long time (safety net)
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    const anyConnected = [...room.players.values()].some((p) => p.connected);
    if (!anyConnected && now - room.createdAt > 6 * 60 * 60 * 1000) rooms.delete(code);
  }
}, 60 * 1000).unref();

server.listen(PORT, () => {
  console.log(`quiz-multiplayer listening on http://localhost:${PORT}`);
  console.log(`question bank: ${bank.questions.length} questions in ${bank.categories.length} categories`);
});

module.exports = { app, server, io, rooms, __test: { pickQuestions, shuffleOptions } };
