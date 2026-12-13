// X and O (tic-tac-toe): one Durable Object per room, two players, hibernation API.
const GRACE_MS = 90 * 1000;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const LINES = [[0,1,2],[3,4,5],[6,7,8],[0,3,6],[1,4,7],[2,5,8],[0,4,8],[2,4,6]];

function newId() {
  return 'x_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
}
function newCode() {
  let c = '';
  for (let i = 0; i < 6; i++) c += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
  return c;
}
function cleanName(raw) {
  const n = String(raw || '').trim().replace(/\s+/g, ' ');
  return n ? n.slice(0, 18) : null;
}
function emptyBoard() { return [null,null,null,null,null,null,null,null,null]; }
function winnerOf(b) {
  for (const L of LINES) {
    const [a, c, d] = L;
    if (b[a] && b[a] === b[c] && b[a] === b[d]) return { mark: b[a], line: L };
  }
  return b.every((x) => x) ? { mark: null, line: null } : null;
}
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

export class XoRoom {
  constructor(state) {
    this.ctx = state;
    this.storage = state.storage;
    this.room = null;
    state.blockConcurrencyWhile(async () => {
      this.room = (await this.storage.get('room')) || null;
    });
  }

  async save() {
    if (!this.room) { await this.storage.deleteAll(); return; }
    await this.storage.put('room', this.room);
  }

  pidOf(ws) { const a = ws.deserializeAttachment(); return a && a.pid ? a.pid : null; }
  send(ws, e, d, id) { try { ws.send(JSON.stringify(id ? { e, d, id } : { e, d })); } catch (err) {} }
  ack(ws, id, d) { if (id !== null && id !== undefined) this.send(ws, 'ack', d, id); }
  fail(ws, message, id) { this.send(ws, 'app:error', { message }); this.ack(ws, id, { ok: false, message }); }

  view(playerId) {
    const r = this.room;
    const me = r.players.find((p) => p.id === playerId);
    return {
      code: r.code,
      you: playerId,
      youMark: me ? me.mark : null,
      players: r.players.map((p) => ({ id: p.id, name: p.name, mark: p.mark, connected: p.connected, score: p.score })),
      board: r.board,
      turn: r.turn,
      status: r.status,          // waiting | playing | won | draw
      winner: r.winner,          // 'X' | 'O' | null
      line: r.line,
      round: r.round,
      starter: r.starter,
      lastMove: r.lastMove,
    };
  }

  broadcast() {
    if (!this.room) return;
    for (const ws of this.ctx.getWebSockets()) {
      const pid = this.pidOf(ws);
      if (!pid) continue;
      const p = this.room.players.find((x) => x.id === pid);
      if (!p || !p.connected) continue;
      this.send(ws, 'state', this.view(pid));
    }
  }

  async schedule() {
    const r = this.room;
    const times = r ? r.players.filter((p) => !p.connected && p.graceUntil).map((p) => p.graceUntil) : [];
    if (times.length) await this.storage.setAlarm(Math.min.apply(null, times));
    else await this.storage.deleteAlarm();
  }

  async alarm() {
    const r = this.room;
    if (!r) return;
    const now = Date.now();
    for (const p of r.players.slice()) {
      if (!p.connected && p.graceUntil && p.graceUntil <= now) this.drop(p.id);
    }
    this.broadcast();
    await this.save();
    await this.schedule();
  }

  drop(playerId) {
    const r = this.room;
    if (!r) return;
    r.players = r.players.filter((p) => p.id !== playerId);
    if (r.players.length === 0) { this.room = null; return; }
    // a game in progress cannot continue without both seats
    r.board = emptyBoard();
    r.status = 'waiting';
    r.winner = null;
    r.line = null;
    r.turn = r.starter;
    r.lastMove = null;
    if (r.players.length === 1) r.players[0].mark = 'X';
  }

  startIfReady() {
    const r = this.room;
    if (!r || r.status !== 'waiting') return;
    const seated = r.players.filter((p) => p.connected);
    if (seated.length === 2) {
      r.status = 'playing';
      r.board = emptyBoard();
      r.winner = null;
      r.line = null;
      r.lastMove = null;
      r.turn = r.starter;
    }
  }

  async fetch(request) {
    const url = new URL(request.url);
    // the room code the client connected with; used when this DO creates the room
    this.codeHint = String(url.searchParams.get('code') || '').toUpperCase() || null;
    if (url.pathname === '/init') {
      const free = !this.room || this.room.players.length === 0;
      return json({ ok: free });
    }
    if ((request.headers.get('Upgrade') || '').toLowerCase() === 'websocket') {
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1]);
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    return new Response('not found', { status: 404 });
  }

  async webSocketMessage(ws, raw) {
    let m;
    try { m = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw)); } catch (e) { return; }
    const d = (m && m.d) || {};
    const id = m && m.id !== undefined ? m.id : null;
    if (m.e === 'xo:join') return this.onJoin(ws, d, id);
    if (m.e === 'xo:move') return this.onMove(ws, d, id);
    if (m.e === 'xo:again') return this.onAgain(ws, d, id);
    if (m.e === 'xo:leave') return this.onLeave(ws, d, id);
  }

  async onJoin(ws, d, id) {
    const name = cleanName(d.name);
    if (!name) return this.fail(ws, 'اكتب اسمك الأول', id);

    // rejoin with the seat the client remembers
    if (d.playerId && this.room) {
      const p = this.room.players.find((x) => x.id === d.playerId);
      if (p) {
        p.connected = true; p.graceUntil = 0; p.name = name;
        ws.serializeAttachment({ pid: p.id });
        this.startIfReady();
        this.ack(ws, id, { ok: true, code: this.room.code, playerId: p.id, mark: p.mark });
        this.broadcast(); await this.save(); await this.schedule();
        return;
      }
    }

    if (!this.room) {
      const playerId = newId();
      this.room = {
        code: (this.codeHint || d.code || newCode()).toUpperCase(),
        players: [{ id: playerId, name, mark: 'X', score: 0, connected: true, graceUntil: 0 }],
        board: emptyBoard(), turn: 'X', status: 'waiting', winner: null, line: null,
        round: 1, starter: 'X', lastMove: null, createdAt: Date.now(),
      };
      ws.serializeAttachment({ pid: playerId });
      this.ack(ws, id, { ok: true, code: this.room.code, playerId, mark: 'X' });
      this.broadcast(); await this.save(); await this.schedule();
      return;
    }

    const room = this.room;
    if (room.players.length >= 2) return this.fail(ws, 'الأوضة كاملة، اللعبة دي لاعبين بس', id);
    if (room.players.some((p) => p.name.trim().toLowerCase() === name.trim().toLowerCase())) {
      return this.fail(ws, 'الاسم ده موجود، اختار اسم تاني', id);
    }
    const used = room.players.map((p) => p.mark);
    const playerId = newId();
    room.players.push({ id: playerId, name, mark: used.includes('X') ? 'O' : 'X', score: 0, connected: true, graceUntil: 0 });
    ws.serializeAttachment({ pid: playerId });
    this.startIfReady();
    const me = room.players.find((p) => p.id === playerId);
    this.ack(ws, id, { ok: true, code: room.code, playerId, mark: me.mark });
    this.broadcast(); await this.save(); await this.schedule();
  }

  async onMove(ws, d, id) {
    const room = this.room;
    const pid = this.pidOf(ws);
    if (!room) return this.fail(ws, 'الأوضة مش موجودة', id);
    const me = room.players.find((p) => p.id === pid);
    if (!me) return this.fail(ws, 'مقعدك مش موجود', id);
    if (room.status !== 'playing') return this.fail(ws, 'اللعبة لسه ما بدأتش', id);
    if (room.turn !== me.mark) return this.fail(ws, 'دور خصمك دلوقتي', id);
    const cell = Number(d.cell);
    if (!Number.isInteger(cell) || cell < 0 || cell > 8) return this.fail(ws, 'مربع غير صحيح', id);
    if (room.board[cell]) return this.fail(ws, 'المربع ده مشغول', id);

    room.board[cell] = me.mark;
    room.lastMove = cell;
    const res = winnerOf(room.board);
    if (res && res.mark) {
      room.status = 'won';
      room.winner = res.mark;
      room.line = res.line;
      const p = room.players.find((x) => x.mark === res.mark);
      if (p) p.score += 1;
    } else if (res) {
      room.status = 'draw';
      room.winner = null;
      room.line = null;
    } else {
      room.turn = me.mark === 'X' ? 'O' : 'X';
    }
    this.ack(ws, id, { ok: true });
    this.broadcast();
    await this.save();
  }

  async onAgain(ws, d, id) {
    const room = this.room;
    if (!room) return this.fail(ws, 'الأوضة مش موجودة', id);
    if (room.players.filter((p) => p.connected).length < 2) return this.fail(ws, 'مستنيين اللاعب التاني', id);
    room.round += 1;
    room.starter = room.starter === 'X' ? 'O' : 'X';   // البداية بتتبدل كل جولة
    room.board = emptyBoard();
    room.status = 'playing';
    room.winner = null;
    room.line = null;
    room.lastMove = null;
    room.turn = room.starter;
    this.ack(ws, id, { ok: true });
    this.broadcast();
    await this.save();
  }

  async onLeave(ws, d, id) {
    const pid = this.pidOf(ws);
    if (!this.room || !pid) return;
    ws.serializeAttachment({});
    this.drop(pid);
    this.ack(ws, id, { ok: true });
    this.broadcast();
    await this.save();
    await this.schedule();
  }

  async webSocketClose(ws) {
    const pid = this.pidOf(ws);
    if (!this.room || !pid) return;
    const p = this.room.players.find((x) => x.id === pid);
    if (!p) return;
    const stillOpen = this.ctx.getWebSockets().some((s) => s !== ws && this.pidOf(s) === pid);
    if (stillOpen) return;
    p.connected = false;
    p.graceUntil = Date.now() + GRACE_MS;
    this.broadcast();
    await this.save();
    await this.schedule();
  }

  async webSocketError(ws) { return this.webSocketClose(ws); }
}

export { newCode as xoNewCode };
