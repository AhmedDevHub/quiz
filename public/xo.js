/* X و O — client */
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const session = {
    load() { try { return JSON.parse(localStorage.getItem('xo.session') || 'null'); } catch (e) { return null; } },
    save(v) { try { localStorage.setItem('xo.session', JSON.stringify(v)); } catch (e) {} },
    clear() { try { localStorage.removeItem('xo.session'); } catch (e) {} },
  };

  let toastTimer = null;
  function toast(msg) {
    const t = $('toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), 2600);
  }

  function show(id) {
    document.querySelectorAll('.screen').forEach((s) => s.classList.toggle('is-active', s.id === id));
  }

  // ---- transport: plain WebSocket, same frame shape as the quiz page
  const net = (() => {
    const handlers = {};
    let ws = null, ready = false, seq = 0, code = null;
    const pending = {};
    const n = {
      on(ev, fn) { (handlers[ev] = handlers[ev] || []).push(fn); return n; },
      fire(ev, arg) { (handlers[ev] || []).forEach((f) => { try { f(arg); } catch (e) { console.error(e); } }); },
      open(roomCode) {
        roomCode = String(roomCode || '').toUpperCase();
        if (ws && code === roomCode && (ws.readyState === 0 || ws.readyState === 1)) return;
        if (ws) { try { ws.close(); } catch (e) {} }
        code = roomCode; ready = false;
        const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
        ws = new WebSocket(proto + '//' + location.host + '/xo-ws?code=' + encodeURIComponent(roomCode));
        ws.onopen = () => { ready = true; n.fire('connect'); };
        ws.onclose = () => { ready = false; n.fire('disconnect'); };
        ws.onerror = () => {};
        ws.onmessage = (ev) => {
          let m; try { m = JSON.parse(ev.data); } catch (e) { return; }
          if (m.e === 'state') n.fire('state', m.d);
          else if (m.e === 'app:error') n.fire('app:error', m.d);
          else if (m.e === 'ack') { const cb = pending[m.id]; delete pending[m.id]; if (cb) cb(m.d); }
        };
      },
      send(ev, data, ack) {
        const id = ack ? ++seq : null;
        if (id) pending[id] = ack;
        const frame = JSON.stringify({ e: ev, d: data || {}, id: id });
        if (ready && ws && ws.readyState === 1) { ws.send(frame); return; }
        let tries = 0;
        const timer = setInterval(() => {
          tries += 1;
          if (ready && ws && ws.readyState === 1) { clearInterval(timer); ws.send(frame); }
          else if (tries > 150) clearInterval(timer);
        }, 40);
      },
    };
    return n;
  })();

  let state = null;

  function render() {
    if (!state) return;
    $('room-code').textContent = state.code;
    const px = $('p-x'), po = $('p-o');
    const x = state.players.find((p) => p.mark === 'X');
    const o = state.players.find((p) => p.mark === 'O');
    px.querySelector('.xo-name').textContent = x ? x.name : 'مستنيين…';
    po.querySelector('.xo-name').textContent = o ? o.name : 'مستنيين…';
    px.querySelector('.xo-score').textContent = x ? x.score : 0;
    po.querySelector('.xo-score').textContent = o ? o.score : 0;
    px.classList.toggle('is-you', !!x && x.id === state.you);
    po.classList.toggle('is-you', !!o && o.id === state.you);
    px.classList.toggle('is-turn', state.status === 'playing' && state.turn === 'X');
    po.classList.toggle('is-turn', state.status === 'playing' && state.turn === 'O');

    const cells = document.querySelectorAll('.xo-cell');
    cells.forEach((c, i) => {
      const v = state.board[i];
      c.textContent = v || '';
      c.className = 'xo-cell' + (v ? ' ' + v.toLowerCase() : '');
      c.disabled = state.status !== 'playing' || !!v || state.turn !== state.youMark;
      if (state.line && state.line.includes(i)) c.classList.add('win');
    });

    const solo = !!state.bot;
    $('btn-copy').hidden = solo;
    $('room-hint').textContent = solo
      ? 'لعبة فردية — ضد البوت (' + state.bot.label + ')'
      : 'ابعت الكود لخصمك';

    let msg = '';
    if (state.status === 'waiting') msg = 'مستنيين اللاعب التاني… ابعت الكود لخصمك';
    else if (state.status === 'playing') msg = state.turn === state.youMark ? 'دورك' : (solo ? 'البوت بيلعب…' : 'دور خصمك…');
    else if (state.status === 'won') msg = state.winner === state.youMark ? 'كسبت الجولة!' : 'خصمك كسب الجولة';
    else if (state.status === 'draw') msg = 'تعادل، محدش كسب';
    $('status').textContent = msg;
    $('btn-again').hidden = !(state.status === 'won' || state.status === 'draw');
    $('btn-again').textContent = 'العب تاني (الجولة ' + (state.round + 1) + ')';
  }

  net.on('state', (s) => { state = s; session.save({ code: s.code, playerId: s.you, name: (s.players.find((p) => p.id === s.you) || {}).name }); show('screen-game'); render(); });
  net.on('app:error', (e) => toast(e && e.message ? e.message : 'حصلت مشكلة'));
  net.on('connect', () => { $('reconnect').hidden = true; });
  net.on('disconnect', () => { if (state) $('reconnect').hidden = false; });

  function join(name, code, playerId, bot) {
    net.open(code);
    net.send('xo:join', { name, code, playerId, bot }, (res) => {
      if (!res || !res.ok) { session.clear(); show('screen-home'); }
      else session.save({ code: res.code, playerId: res.playerId, name, bot: bot || null });
    });
  }

  $('btn-create').onclick = async () => {
    const name = $('input-name').value.trim();
    if (!name) return toast('اكتب اسمك الأول');
    try {
      const r = await fetch('/api/xo-room', { method: 'POST' });
      const j = await r.json();
      if (!j || !j.code) return toast('مش قادر أعمل أوضة، جرب تاني');
      join(name, j.code);
    } catch (e) { toast('مش قادر أعمل أوضة، جرب تاني'); }
  };

  document.querySelectorAll('.bot-btn').forEach((b) => {
    b.addEventListener('click', async () => {
      const name = $('input-name').value.trim();
      if (!name) return toast('اكتب اسمك الأول');
      b.classList.add('is-picked');
      try {
        const r = await fetch('/api/xo-room', { method: 'POST' });
        const j = await r.json();
        if (!j || !j.code) return toast('مش قادر أبدأ، جرب تاني');
        join(name, j.code, null, b.dataset.bot);
      } catch (e) { toast('مش قادر أبدأ، جرب تاني'); }
    });
  });

  $('btn-join').onclick = () => {
    const name = $('input-name').value.trim();
    const code = $('input-code').value.trim().toUpperCase();
    if (!name) return toast('اكتب اسمك الأول');
    if (code.length !== 6) return toast('كود الأوضة ٦ حروف');
    join(name, code);
  };

  $('input-code').addEventListener('input', (e) => {
    e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
  });
  $('input-name').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); $('btn-create').click(); } });
  $('input-code').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); $('btn-join').click(); } });

  document.querySelectorAll('.xo-cell').forEach((c) => {
    c.addEventListener('click', () => {
      if (!state || state.status !== 'playing' || state.turn !== state.youMark) return;
      net.send('xo:move', { cell: Number(c.dataset.cell) });
    });
  });

  $('btn-again').onclick = () => net.send('xo:again');
  $('btn-copy').onclick = () => {
    const code = state ? state.code : '';
    const done = () => { $('btn-copy').textContent = 'اتنسخ ✓'; setTimeout(() => { $('btn-copy').textContent = 'نسخ'; }, 1600); };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(code).then(done, () => toast('انسخ الكود بإيدك: ' + code));
    else toast('الكود: ' + code);
  };

  function leave() {
    net.send('xo:leave');
    session.clear();
    state = null;
    show('screen-home');
  }
  $('btn-leave').onclick = leave;

  const saved = session.load();
  if (saved && saved.code && saved.playerId) join(saved.name || 'لاعب', saved.code, saved.playerId, saved.bot);
  else show('screen-home');
})();
