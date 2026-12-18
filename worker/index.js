// Cloudflare Worker + Durable Object port of server.js
// Same client-visible protocol as the Socket.IO server: events room:create,
// room:join, room:rejoin, room:settings, room:start, room:answer, room:again,
// room:leave; server sends 'state' and 'app:error'; acks are request/response.
import bank from '../data/questions.json';
import { XoRoom, xoNewCode } from './xo.js';

const MAX_PLAYERS = 10;
const GRACE_MS = 90 * 1000;
const REVEAL_MS = 6000;
const ANSWER_ALL_DELAY_MS = 450;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_LEN = 6;

const CATEGORY_IDS = bank.categories.map((c) => c.id);
const POOL = new Map(CATEGORY_IDS.map((id) => [id, bank.questions.filter((q) => q.category === id)]));
const DEFAULT_SETTINGS = { category: 'mixed', count: 10, seconds: 20 };
const LIMITS = { minCount: 1, maxCount: 10, minSeconds: 10, maxSeconds: 60 };

// ---------------------------------------------------------------- helpers

function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function newId() {
  return 'p_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
}

function newCode() {
  let code = '';
  for (let i = 0; i < CODE_LEN; i++) {
    code += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
  }
  return code;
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

function finalLeaderboard(room) {
  const sorted = room.players.slice().sort((a, b) => b.score - a.score || a.name.localeCompare(b.name, 'ar'));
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

function publicState(room, playerId) {
  const revealed = room.phase === 'reveal';
  const q = room.status === 'playing' || room.status === 'ended' ? room.questions[room.index] : null;
  const answered = room.roundAnswers || {};
  const players = room.players
    .map((p) => ({
      id: p.id,
      name: p.name,
      score: p.score,
      connected: p.connected,
      isAdmin: p.id === room.adminId,
      answered: Object.prototype.hasOwnProperty.call(answered, p.id),
    }))
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name, 'ar'));

  return {
    code: room.code,
    you: playerId,
    now: Date.now(),
    adminId: room.adminId,
    status: room.status,
    phase: room.phase,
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
    playerCount: room.players.length,
    maxPlayers: MAX_PLAYERS,
    players,
    index: room.index,
    total: room.questions.length,
    seconds: room.settings.seconds,
    questionAt: room.questionAt || 0,
    endsAt: room.endsAt,
    answeredCount: Object.keys(answered).length,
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

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

// ---------------------------------------------------------------- Durable Object: one per room

export { XoRoom };

export class Room {
  constructor(state, env) {
    this.ctx = state;
    this.storage = state.storage;
    this.room = null;
    state.blockConcurrencyWhile(async () => {
      this.room = (await this.storage.get('room')) || null;
    });
  }

  async save() {
    if (!this.room) {
      await this.storage.deleteAll();
      return;
    }
    await this.storage.put('room', this.room);
  }

  // ---- sockets

  sockets() {
    return this.ctx.getWebSockets();
  }

  pidOf(ws) {
    const a = ws.deserializeAttachment();
    return a && a.pid ? a.pid : null;
  }

  send(ws, e, d, id) {
    try {
      ws.send(JSON.stringify(id ? { e, d, id } : { e, d }));
    } catch (err) {
      /* socket already gone */
    }
  }

  ack(ws, id, d) {
    if (id === null || id === undefined) return;
    this.send(ws, 'ack', d, id);
  }

  fail(ws, message, id) {
    this.send(ws, 'app:error', { message });
    this.ack(ws, id, { ok: false, message });
  }

  broadcast() {
    const room = this.room;
    if (!room) return;
    for (const ws of this.sockets()) {
      const pid = this.pidOf(ws);
      if (!pid) continue;
      const p = room.players.find((x) => x.id === pid);
      if (!p || !p.connected) continue;
      this.send(ws, 'state', publicState(room, pid));
    }
  }

  // ---- timers: one alarm, earliest deadline wins

  nextDeadline() {
    const r = this.room;
    if (!r) return null;
    const t = [];
    if (r.phase === 'question') {
      if (r.closeAt) t.push(r.closeAt);
      else if (r.endsAt) t.push(r.endsAt + 250);
    }
    if (r.phase === 'reveal' && r.endsAt) t.push(r.endsAt);
    for (const p of r.players) if (!p.connected && p.graceUntil) t.push(p.graceUntil);
    if (!t.length) return null;
    return Math.min.apply(null, t);
  }

  async schedule() {
    const at = this.nextDeadline();
    if (at) {
      const cur = await this.storage.getAlarm();
      if (cur === null || Math.abs(cur - at) > 50) await this.storage.setAlarm(at);
    } else {
      await this.storage.deleteAlarm();
    }
  }

  async alarm() {
    const r = this.room;
    if (!r) return;
    const now = Date.now();

    for (const p of r.players.slice()) {
      if (!p.connected && p.graceUntil && p.graceUntil <= now) this.removePlayer(p.id);
    }
    if (this.room && this.room.phase === 'question') {
      if (this.room.closeAt && now >= this.room.closeAt) this.closeRound('all-answered');
      else if (now >= this.room.endsAt + 250) this.closeRound('time');
    } else if (this.room && this.room.phase === 'reveal') {
      if (now >= this.room.endsAt) this.advance();
    }
    this.broadcast();
    await this.save();
    await this.schedule();
  }

  // ---- game flow (ported 1:1 from server.js)

  showQuestion() {
    const room = this.room;
    room.index += 1;
    room.roundAnswers = {};
    room.lastRound = null;
    room.phase = 'question';
    room.closeAt = 0;
    room.questionAt = Date.now();                    // the server instant this question is current
    room.endsAt = room.questionAt + room.settings.seconds * 1000;
    this.broadcast();
  }

  closeRound(reason) {
    const room = this.room;
    if (!room || room.phase !== 'question') return;
    const q = room.questions[room.index];
    const totalMs = room.settings.seconds * 1000;
    const results = [];

    for (const p of room.players) {
      const ans = room.roundAnswers[p.id];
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
    room.closeAt = 0;
    room.lastRound = { reason, answer: q.answer, results };
    room.endsAt = Date.now() + REVEAL_MS;
    this.broadcast();
  }

  advance() {
    const room = this.room;
    if (room.index + 1 >= room.questions.length) {
      room.status = 'ended';
      room.phase = 'idle';
      room.endsAt = 0;
      room.closeAt = 0;
      this.broadcast();
      return;
    }
    this.showQuestion();
  }

  backToLobby() {
    const room = this.room;
    room.status = 'lobby';
    room.phase = 'idle';
    room.index = -1;
    room.questions = [];
    room.roundAnswers = {};
    room.lastRound = null;
    room.endsAt = 0;
    room.closeAt = 0;
    for (const p of room.players) p.score = 0;
    this.broadcast();
  }

  removePlayer(playerId) {
    const room = this.room;
    if (!room) return;
    const idx = room.players.findIndex((p) => p.id === playerId);
    if (idx === -1) return;
    room.players.splice(idx, 1);
    delete room.roundAnswers[playerId];

    if (room.adminId === playerId) {
      const next = room.players.find((p) => p.connected) || room.players[0];
      room.adminId = next ? next.id : null;
    }

    if (room.players.length === 0) {
      this.room = null;
      return;
    }

    if (room.status === 'playing' && room.phase === 'question') {
      const waiting = room.players.filter((p) => p.connected);
      if (waiting.length === 0) {
        room.status = 'lobby';
        room.phase = 'idle';
        room.index = -1;
        room.questions = [];
        room.roundAnswers = {};
        room.endsAt = 0;
        room.closeAt = 0;
      }
    }
    this.broadcast();
  }

  // ---- http (websocket upgrade + room availability probe)

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/init') {
      const free = !this.room || this.room.players.length === 0;
      return json({ ok: free, code: this.room ? this.room.code : null });
    }
    if (url.pathname === '/health') {
      return json({ ok: true, room: this.room ? this.room.code : null, players: this.room ? this.room.players.length : 0 });
    }
    if ((request.headers.get('Upgrade') || '').toLowerCase() === 'websocket') {
      const pair = new WebSocketPair();
      const client = pair[0];
      const server = pair[1];
      this.ctx.acceptWebSocket(server);
      return new Response(null, { status: 101, webSocket: client });
    }
    return new Response('not found', { status: 404 });
  }

  // ---- websocket handlers (Hibernation API)

  async webSocketMessage(ws, raw) {
    let msg;
    try {
      msg = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw));
    } catch (e) {
      return;
    }
    const e = msg && msg.e;
    const d = (msg && msg.d) || {};
    const id = msg && msg.id !== undefined ? msg.id : null;

    if (e === 'room:create') return this.onCreate(ws, d, id);
    if (e === 'room:join') return this.onJoin(ws, d, id);
    if (e === 'room:rejoin') return this.onRejoin(ws, d, id);
    if (e === 'room:settings') return this.onSettings(ws, d, id);
    if (e === 'room:start') return this.onStart(ws, d, id);
    if (e === 'room:answer') return this.onAnswer(ws, d, id);
    if (e === 'room:again') return this.onAgain(ws, d, id);
    if (e === 'room:leave') return this.onLeave(ws, d, id);
  }

  async onCreate(ws, d, id) {
    const name = cleanName(d.name);
    if (!name) return this.fail(ws, 'اكتب اسمك الأول عشان نبدأ', id);
    if (this.room && this.room.players.length > 0) {
      return this.fail(ws, 'الكود ده مستخدم، جرب تاني', id);
    }
    const code = (d.code || newCode()).toUpperCase();
    const playerId = newId();
    this.room = {
      code,
      adminId: playerId,
      players: [{ id: playerId, name, score: 0, connected: true, seat: Date.now(), graceUntil: 0 }],
      settings: Object.assign({}, DEFAULT_SETTINGS),
      status: 'lobby',
      phase: 'idle',
      questions: [],
      index: -1,
      endsAt: 0,
      closeAt: 0,
      roundAnswers: {},
      lastRound: null,
      createdAt: Date.now(),
    };
    ws.serializeAttachment({ pid: playerId });
    this.ack(ws, id, { ok: true, code, playerId });
    this.broadcast();
    await this.save();
    await this.schedule();
  }

  async onJoin(ws, d, id) {
    const room = this.room;
    const name = cleanName(d.name);
    if (!name) return this.fail(ws, 'اكتب اسمك الأول عشان نبدأ', id);
    if (!room) return this.fail(ws, 'مفيش أوضة بالكود ده، اتأكد منه تاني', id);
    if (room.players.length >= MAX_PLAYERS) return this.fail(ws, 'الأوضة اتملت، ١٠ لاعبين بالكتير', id);
    if (room.status !== 'lobby') return this.fail(ws, 'اللعبة بدأت خلاص، استنى الجولة اللي بعدها', id);
    if (room.players.some((p) => norm(p.name) === norm(name))) {
      return this.fail(ws, 'الاسم ده موجود في الأوضة، اختار اسم تاني', id);
    }
    const playerId = newId();
    room.players.push({ id: playerId, name, score: 0, connected: true, seat: Date.now(), graceUntil: 0 });
    ws.serializeAttachment({ pid: playerId });
    this.ack(ws, id, { ok: true, code: room.code, playerId });
    this.broadcast();
    await this.save();
    await this.schedule();
  }

  async onRejoin(ws, d, id) {
    const room = this.room;
    if (!room) return this.fail(ws, 'الأوضة قفلت', id);
    const playerId = String(d.playerId || '');
    const player = room.players.find((p) => p.id === playerId);
    if (!player) return this.fail(ws, 'مقعدك اتشال، ارجع ادخل من الأول', id);
    player.connected = true;
    player.graceUntil = 0;
    ws.serializeAttachment({ pid: playerId });
    this.ack(ws, id, { ok: true, code: room.code, playerId });
    this.broadcast();
    await this.save();
    await this.schedule();
  }

  async onSettings(ws, d, id) {
    const room = this.room;
    const pid = this.pidOf(ws);
    if (!room) return this.fail(ws, 'الأوضة مش موجودة', id);
    if (pid !== room.adminId) return this.fail(ws, 'الأدمن بس اللي يظبط الإعدادات', id);
    if (room.status !== 'lobby') return this.fail(ws, 'مش وقت تغيير الإعدادات', id);

    const s = Object.assign({}, room.settings);
    if (typeof d.category === 'string') {
      if (d.category !== 'mixed' && CATEGORY_IDS.indexOf(d.category) === -1) {
        return this.fail(ws, 'الفئة دي مش موجودة', id);
      }
      s.category = d.category;
    }
    if (d.count !== undefined) {
      const n = Number(d.count);
      if (!Number.isInteger(n) || n < LIMITS.minCount || n > LIMITS.maxCount) {
        return this.fail(ws, 'عدد الأسئلة من ' + LIMITS.minCount + ' لـ ' + LIMITS.maxCount, id);
      }
      s.count = n;
    }
    if (d.seconds !== undefined) {
      const n = Number(d.seconds);
      if (!Number.isInteger(n) || n < LIMITS.minSeconds || n > LIMITS.maxSeconds) {
        return this.fail(ws, 'وقت السؤال من ' + LIMITS.minSeconds + ' لـ ' + LIMITS.maxSeconds + ' ثانية', id);
      }
      s.seconds = n;
    }
    room.settings = s;
    this.ack(ws, id, { ok: true });
    this.broadcast();
    await this.save();
  }

  async onStart(ws, d, id) {
    const room = this.room;
    const pid = this.pidOf(ws);
    if (!room) return this.fail(ws, 'الأوضة مش موجودة', id);
    if (pid !== room.adminId) return this.fail(ws, 'الأدمن بس اللي يبدأ اللعبة', id);
    if (room.status === 'playing') return this.fail(ws, 'اللعبة شغالة خلاص', id);
    if (room.players.length < 1) return this.fail(ws, 'محتاجين لاعب واحد على الأقل', id);

    const questions = pickQuestions(room.settings.category, room.settings.count);
    if (!questions.length) return this.fail(ws, 'مفيش أسئلة في الفئة دي', id);

    room.questions = questions;
    room.index = -1;
    room.status = 'playing';
    room.phase = 'idle';
    room.lastRound = null;
    room.roundAnswers = {};
    for (const p of room.players) p.score = 0;
    this.ack(ws, id, { ok: true });
    this.showQuestion();
    await this.save();
    await this.schedule();
  }

  async onAnswer(ws, d, id) {
    const room = this.room;
    const pid = this.pidOf(ws);
    if (!room) return this.fail(ws, 'الأوضة مش موجودة', id);
    if (room.status !== 'playing' || room.phase !== 'question') return this.fail(ws, 'مفيش سؤال شغال دلوقتي', id);
    const player = room.players.find((p) => p.id === pid);
    if (!player) return this.fail(ws, 'مقعدك مش موجود', id);
    if (Object.prototype.hasOwnProperty.call(room.roundAnswers, player.id)) return;
    if (Number(d.index) !== room.index) return this.fail(ws, 'السؤال ده عدّى', id);
    const option = Number(d.option);
    if (!Number.isInteger(option) || option < 0 || option > 3) return this.fail(ws, 'اختار إجابة من الأربعة', id);
    if (Date.now() > room.endsAt) return this.fail(ws, 'الوقت خلص', id);

    room.roundAnswers[player.id] = { option, at: Date.now() };
    this.ack(ws, id, { ok: true });
    this.broadcast();

    const waiting = room.players.filter((p) => p.connected);
    if (waiting.length > 0 && waiting.every((p) => Object.prototype.hasOwnProperty.call(room.roundAnswers, p.id))) {
      room.closeAt = Date.now() + ANSWER_ALL_DELAY_MS;
    }
    await this.save();
    await this.schedule();
  }

  async onAgain(ws, d, id) {
    const room = this.room;
    const pid = this.pidOf(ws);
    if (!room) return this.fail(ws, 'الأوضة مش موجودة', id);
    if (pid !== room.adminId) return this.fail(ws, 'الأدمن بس اللي يبدأ من جديد', id);
    if (room.status !== 'ended') return this.fail(ws, 'اللعبة لسه ما خلصتش', id);
    this.ack(ws, id, { ok: true });
    this.backToLobby();
    await this.save();
    await this.schedule();
  }

  async onLeave(ws, d, id) {
    const pid = this.pidOf(ws);
    if (!this.room || !pid) return;
    ws.serializeAttachment({});
    this.removePlayer(pid);
    await this.save();
    await this.schedule();
  }

  async webSocketClose(ws) {
    const pid = this.pidOf(ws);
    if (!this.room || !pid) return;
    const player = this.room.players.find((p) => p.id === pid);
    if (!player) return;
    // another tab may still hold this seat
    const stillOpen = this.sockets().some((s) => s !== ws && this.pidOf(s) === pid);
    if (stillOpen) return;
    player.connected = false;
    player.graceUntil = Date.now() + GRACE_MS;
    this.broadcast();
    await this.save();
    await this.schedule();
  }

  async webSocketError(ws) {
    return this.webSocketClose(ws);
  }
}

// ---------------------------------------------------------------- Worker entry

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/api/room' && request.method === 'POST') {
      for (let attempt = 0; attempt < 6; attempt++) {
        const code = newCode();
        const stub = env.ROOM.get(env.ROOM.idFromName(code));
        const res = await stub.fetch('https://room.internal/init', { method: 'POST' });
        const body = await res.json();
        if (body.ok) return json({ code });
      }
      return json({ error: 'no free room code' }, 503);
    }

    if (url.pathname === '/api/xo-room' && request.method === 'POST') {
      for (let attempt = 0; attempt < 6; attempt++) {
        const code = xoNewCode();
        const stub = env.XO.get(env.XO.idFromName('xo:' + code));
        const res = await stub.fetch('https://room.internal/init', { method: 'POST' });
        const body = await res.json();
        if (body.ok) return json({ code });
      }
      return json({ error: 'no free room code' }, 503);
    }

    if (url.pathname === '/xo-ws') {
      const code = String(url.searchParams.get('code') || '').trim().toUpperCase();
      if (!code) return new Response('missing code', { status: 400 });
      const stub = env.XO.get(env.XO.idFromName('xo:' + code));
      return stub.fetch(request);
    }

    if (url.pathname === '/ws') {
      const code = String(url.searchParams.get('code') || '').trim().toUpperCase();
      if (!code) return new Response('missing code', { status: 400 });
      const stub = env.ROOM.get(env.ROOM.idFromName(code));
      return stub.fetch(request);
    }

    if (url.pathname === '/health') {
      return json({ ok: true, questions: bank.questions.length, categories: bank.categories.length, runtime: 'workers' });
    }

    // the Socket.IO client bundle does not exist here; the page falls back to plain WebSocket
    if (url.pathname === '/socket.io/socket.io.js') {
      return new Response('/* plain websocket transport in use */', {
        headers: { 'content-type': 'application/javascript; charset=utf-8' },
      });
    }

    return env.ASSETS.fetch(request);
  },
};
