/* تحدي المعرفة - client */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const LETTERS = ['أ', 'ب', 'ج', 'د'];

  // ---- transport
  // On Cloudflare Workers there is no Socket.IO: same events, plain WebSocket.
  function makeNet() {
    const handlers = {};
    let ws = null;
    let wanted = null;
    let ready = false;
    let seq = 0;
    const pending = {};

    const net = {
      on(ev, fn) {
        (handlers[ev] = handlers[ev] || []).push(fn);
        return net;
      },
      fire(ev, arg) {
        (handlers[ev] || []).forEach((fn) => {
          try { fn(arg); } catch (e) { console.error(e); }
        });
      },
      open(code) {
        code = String(code || '').toUpperCase();
        if (ws && wanted === code && (ws.readyState === 0 || ws.readyState === 1)) return;
        if (ws) { try { ws.close(); } catch (e) {} }
        wanted = code;
        ready = false;
        const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
        ws = new WebSocket(proto + '//' + location.host + '/ws?code=' + encodeURIComponent(code));
        ws.onopen = () => { ready = true; net.fire('connect'); };
        ws.onclose = () => { if (ready) { ready = false; net.fire('disconnect'); } else { ready = false; net.fire('disconnect'); } };
        ws.onerror = () => {};
        ws.onmessage = (ev) => {
          let m;
          try { m = JSON.parse(ev.data); } catch (e) { return; }
          if (m.e === 'state') net.fire('state', m.d);
          else if (m.e === 'app:error') net.fire('app:error', m.d);
          else if (m.e === 'ack') {
            const cb = pending[m.id];
            delete pending[m.id];
            if (cb) cb(m.d);
          }
        };
      },
      raw(ev, data, ack) {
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
      emit(ev, data, ack) {
        if (typeof data === 'function') { ack = data; data = {}; }
        if (ev === 'room:create') {
          fetch('/api/room', { method: 'POST' })
            .then((r) => r.json())
            .then((j) => {
              if (!j || !j.code) { if (ack) ack({ ok: false, message: 'مش قادر أعمل أوضة، جرب تاني' }); return; }
              net.open(j.code);
              net.raw('room:create', Object.assign({}, data, { code: j.code }), ack);
            })
            .catch(() => { if (ack) ack({ ok: false, message: 'مش قادر أعمل أوضة، جرب تاني' }); });
          return net;
        }
        if ((ev === 'room:join' || ev === 'room:rejoin') && data && data.code) net.open(data.code);
        net.raw(ev, data, ack);
        return net;
      },
    };
    return net;
  }

  const socket = (typeof window.io === 'function') ? window.io() : makeNet();

  let state = null;
  let offset = 0;
  let picked = null;
  let builtRound = -1;
  let rafId = null;
  let toastTimer = null;

  const session = {
    load() {
      try { return JSON.parse(localStorage.getItem('quiz.session') || 'null'); } catch (e) { return null; }
    },
    save(v) { try { localStorage.setItem('quiz.session', JSON.stringify(v)); } catch (e) {} },
    clear() { try { localStorage.removeItem('quiz.session'); } catch (e) {} },
  };

  function toast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
  }

  let noticeTimer = null;
  function notice(msg) {
    const el = $('notice');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => el.classList.remove('show'), 2600);
  }

  function setVerdict(kind, main, sub) {
    const v = $('verdict');
    v.className = 'verdict ' + kind;
    $('verdict-main').textContent = main;
    const subEl = $('verdict-sub');
    subEl.textContent = sub || '';
    subEl.title = sub || '';
  }

  function show(screenId) {
    document.querySelectorAll('.screen').forEach((s) => {
      s.classList.toggle('is-active', s.id === screenId);
    });
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text);
    }
    return new Promise((resolve, reject) => {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy') ? resolve() : reject(new Error('copy failed')); }
      catch (e) { reject(e); }
      document.body.removeChild(ta);
    });
  }

  function catLabel(id) {
    const cat = ((state && state.categories) || []).find((c) => c.id === id);
    return cat ? cat.name : 'خلط';
  }

  function catIcon(id) {
    const cat = ((state && state.categories) || []).find((c) => c.id === id);
    return cat && cat.icon ? cat.icon : '🎲';
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    ));
  }

  // ---------------------------------------------------------------- lobby

  function renderLobby() {
    show('screen-lobby');
    $('room-code').textContent = state.code;

    const isAdmin = state.you === state.adminId;
    $('players-count').textContent = `${state.playerCount} / ${state.maxPlayers}`;

    const grid = $('seats-grid');
    grid.innerHTML = '';
    for (let i = 0; i < state.maxPlayers; i++) {
      const p = state.players[i];
      const cell = document.createElement('div');
      cell.className = 'seat';
      if (!p) {
        cell.classList.add('empty');
        cell.innerHTML = '<span class="seat-avatar empty">+</span><span class="seat-name">مقعد فاضي</span>';
      } else {
        if (p.id === state.you) cell.classList.add('me');
        if (!p.connected) cell.classList.add('off');
        cell.innerHTML =
          `<span class="seat-avatar">${escapeHtml((p.name || '؟').trim().charAt(0))}</span>` +
          `<span class="seat-name">${escapeHtml(p.name)}</span>` +
          (p.isAdmin ? '<span class="seat-badge">أدمن</span>' : '');
        cell.title = p.connected ? p.name : `${p.name} (واقف — المقعد محفوظ مؤقتًا)`;
      }
      grid.appendChild(cell);
    }

    $('admin-panel').hidden = !isAdmin;
    $('waiting-panel').hidden = isAdmin;
    if (!isAdmin) {
      const desc = (state.settingsSchema || [])
        .map((f) => {
          const v = state.settings[f.key];
          if (f.type === 'select') {
            const o = (f.options || []).find((x) => x.value === v);
            return o ? o.label : v;
          }
          return `${v} ${f.unit || ''}`.trim();
        })
        .join(' · ');
      $('waiting-settings').textContent = desc ? `الإعدادات: ${desc}` : '';
    }

    renderSettingsForm();

    const me = state.players.find((p) => p.id === state.you);
    if (me) session.save({ code: state.code, playerId: me.id });
  }

  // اللوبي بيرسم الإعدادات من الـ schema اللي جاية من موديول اللعبة
  function renderSettingsForm() {
    const box = $('settings-controls');
    if (!box) return;
    box.innerHTML = '';
    (state.settingsSchema || []).forEach((f) => {
      const wrap = document.createElement('div');
      wrap.className = 'setting';
      const label = document.createElement('span');
      label.className = 'label';
      label.textContent = f.label;
      wrap.appendChild(label);

      if (f.type === 'select') {
        const chips = document.createElement('div');
        chips.className = 'chips';
        (f.options || []).forEach((o) => {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'chip' + (state.settings[f.key] === o.value ? ' is-on' : '');
          b.textContent = o.label;
          b.onclick = () => sendSettings({ [f.key]: o.value });
          chips.appendChild(b);
        });
        wrap.appendChild(chips);
      } else if (f.type === 'number') {
        const st = document.createElement('div');
        st.className = 'stepper';
        const minus = document.createElement('button');
        minus.type = 'button'; minus.className = 'step'; minus.textContent = '−';
        minus.setAttribute('aria-label', 'قلل');
        minus.disabled = state.settings[f.key] <= f.min;
        minus.onclick = () => sendSettings({ [f.key]: Math.max(f.min, state.settings[f.key] - (f.step || 1)) });
        const val = document.createElement('span');
        val.dir = 'ltr';
        val.textContent = `${state.settings[f.key]}${f.unit ? ' ' + f.unit : ''}`;
        const plus = document.createElement('button');
        plus.type = 'button'; plus.className = 'step'; plus.textContent = '+';
        plus.setAttribute('aria-label', 'زود');
        plus.disabled = state.settings[f.key] >= f.max;
        plus.onclick = () => sendSettings({ [f.key]: Math.min(f.max, state.settings[f.key] + (f.step || 1)) });
        st.append(plus, val, minus);
        wrap.appendChild(st);
      }
      box.appendChild(wrap);
    });
  }

  function sendSettings(patch) {
    socket.emit('room:settings', patch);
  }

  // ---------------------------------------------------------------- game

  function renderGame() {
    show('screen-game');
    const q = state.question;
    if (!q) return;

    const last = state.index + 1 >= state.total;
    $('q-counter').innerHTML = `سؤال ${state.index + 1} من ${state.total}` +
      (last ? ' <span class="last-q">· آخر سؤال</span>' : '');
    $('q-category').textContent = catLabel(q.category);
    $('question-text').textContent = q.q;

    const revealed = state.phase === 'reveal';
    const mine = (state.lastRound && state.lastRound.results.find((r) => r.id === state.you)) || null;

    if (builtRound !== state.index) {
      builtRound = state.index;
      picked = null;
      const box = $('options');
      box.innerHTML = '';
      q.options.forEach((text, i) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'option';
        b.dataset.i = String(i);
        b.innerHTML = `<span class="mark">${LETTERS[i]}</span><span class="o-text">${escapeHtml(text)}</span>`;
        b.onclick = () => pick(i);
        box.appendChild(b);
      });
    }

    document.querySelectorAll('#options .option').forEach((b) => {
      const i = Number(b.dataset.i);
      b.classList.remove('correct', 'wrong', 'picked', 'dim');
      b.disabled = revealed || picked !== null;
      if (revealed) {
        if (i === q.answer) b.classList.add('correct');
        else if (picked === i) b.classList.add('wrong');
        else b.classList.add('dim');
      } else if (picked === i) {
        b.classList.add('picked');
      }
    });

    if (revealed) {
      if (mine && mine.correct) {
        setVerdict('ok', `إجابة صح! +${mine.points} نقطة`, q.sourceNote || '');
      } else {
        setVerdict('no', `الإجابة الصح: ${q.options[q.answer]}`,
          (mine && mine.option === null ? 'الوقت خلص قبل ما تجاوب · ' : '') + (q.sourceNote || ''));
      }
    } else if (picked !== null) {
      setVerdict('locked', 'تم تسجيل إجابتك ✓', 'قفلنا إجابتك، مستنيين الباقي');
    } else {
      setVerdict('idle', 'اختار إجابة من الأربعة', '');
    }

    $('answered-count').textContent = revealed ? '' : `${state.answeredCount} / ${state.playerCount}`;
    const list = $('scores-list');
    list.innerHTML = '';
    state.players.forEach((p, i) => {
      const li = document.createElement('li');
      if (p.id === state.you) li.classList.add('me');
      const result = revealed && state.lastRound
        ? state.lastRound.results.find((r) => r.id === p.id)
        : null;
      if (result && result.points > 0) li.classList.add('gain');
      li.innerHTML =
        `<span class="rank">${i + 1}</span>` +
        `<span class="s-name">${escapeHtml(p.name)}${p.connected ? '' : ' (واقف)'}</span>` +
        (result ? `<span class="muted">${result.correct ? '+' + result.points : '✗'}</span>` : '') +
        `<span class="s-score">${p.score}</span>`;
      list.appendChild(li);
    });

    startTimer();
  }

  function pick(i) {
    if (!state || state.phase !== 'question' || picked !== null) return;
    picked = i;
    socket.emit('room:answer', { index: state.index, option: i });
    document.querySelectorAll('#options .option').forEach((b) => {
      const bi = Number(b.dataset.i);
      b.disabled = true;
      b.classList.toggle('picked', bi === i);
    });
    setVerdict('locked', 'تم تسجيل إجابتك ✓', 'قفلنا إجابتك، مستنيين الباقي');
  }

  function startTimer() {
    if (rafId) cancelAnimationFrame(rafId);
    const fill = $('timer-fill');
    const num = $('timer-num');
    const bar = document.querySelector('.timer-bar');
    const total = (state.seconds || 20) * 1000;

    function tick() {
      if (!state || state.status !== 'playing') { rafId = null; return; }
      const left = Math.max(0, state.endsAt - (Date.now() + offset));
      const pct = Math.max(0, Math.min(1, left / total));
      fill.style.width = (pct * 100).toFixed(1) + '%';
      num.textContent = String(Math.ceil(left / 1000));
      bar.classList.toggle('low', pct <= 0.3);
      rafId = requestAnimationFrame(tick);
    }
    tick();
  }

  // ---------------------------------------------------------------- end

  function renderEnd() {
    show('screen-end');
    const board = state.leaderboard || [];
    const list = $('final-list');
    list.innerHTML = '';
    board.forEach((row) => {
      const li = document.createElement('li');
      if (row.id === state.you) li.classList.add('me');
      if (row.place === 1) li.classList.add('first');
      const tied = board.filter((r) => r.place === row.place).length > 1;
      li.innerHTML =
        `<span class="rank">${row.place}</span>` +
        `<span class="s-name">${escapeHtml(row.name)}${row.id === state.you ? ' (أنت)' : ''}` +
        (tied ? '<span class="tie-label">تعادل</span>' : '') + '</span>' +
        `<span class="s-score">${row.score}</span>`;
      list.appendChild(li);
    });

    const top = board[0];
    $('end-sub').textContent = top
      ? `الفايز: ${top.name} بـ ${top.score} نقطة`
      : 'الترتيب النهائي';

    const isAdmin = state.you === state.adminId;
    $('btn-again').hidden = !isAdmin;
    $('again-hint').textContent = isAdmin
      ? 'اللاعبين هيفضلوا في الأوضة وتقدروا تلعبوا جولة جديدة'
      : 'مستنيين الأدمن يبدأ جولة جديدة';
  }

  // ---------------------------------------------------------------- socket

  let renderTimer = null;

  socket.on('state', (s) => {
    if (typeof s.now === 'number') offset = s.now - Date.now();
    const prev = state;
    state = s;

    if (prev && prev.adminId && s.adminId && s.adminId !== prev.adminId && s.status !== 'ended') {
      notice(s.you === s.adminId ? 'بقيت أدمن الأوضة' : 'الأدمن خرج، فيه أدمن جديد');
    }

    // السؤال بيظهر في ميعاد السيرفر مش في لحظة وصول الرسالة، وساعة الجهاز
    // لو غلط مالهاش تأثير لأن offset بيصلّح الفرق مع ساعة السيرفر.
    function showPlaying() {
      if (state !== s) return;
      if (prev && prev.index !== s.index) picked = null;
      renderGame();
    }

    if (s.status === 'lobby') {
      builtRound = -1;
      renderLobby();
    } else if (s.status === 'playing') {
      if (renderTimer) { clearTimeout(renderTimer); renderTimer = null; }
      const due = Number(s.questionAt) || 0;
      const delay = due ? due - (Date.now() + offset) : 0;
      if (s.phase === 'question' && delay > 20) {
        renderTimer = setTimeout(() => { renderTimer = null; showPlaying(); }, delay);
      } else {
        showPlaying();
      }
    } else if (s.status === 'ended') {
      renderEnd();
    }
  });

  socket.on('app:error', (e) => {
    toast(e && e.message ? e.message : 'حصلت مشكلة، جرب تاني');
  });

  socket.on('connect', () => {
    $('reconnect').hidden = true;
    const s = session.load();
    if (s && s.code && s.playerId && !state) {
      socket.emit('room:rejoin', s, (res) => {
        if (!res || !res.ok) {
          session.clear();
          show('screen-home');
        }
      });
    }
  });

  socket.on('disconnect', () => {
    if (state) $('reconnect').hidden = false;
  });

  // ---------------------------------------------------------------- bindings

  $('btn-create').onclick = () => {
    const name = $('input-name').value.trim();
    if (!name) return toast('اكتب اسمك الأول');
    socket.emit('room:create', { name }, (res) => {
      if (res && res.ok) session.save({ code: res.code, playerId: res.playerId });
    });
  };

  $('btn-join').onclick = () => {
    const name = $('input-name').value.trim();
    const code = $('input-code').value.trim().toUpperCase();
    if (!name) return toast('اكتب اسمك الأول');
    if (code.length !== 6) return toast('كود الأوضة ٦ حروف');
    socket.emit('room:join', { name, code }, (res) => {
      if (res && res.ok) session.save({ code: res.code, playerId: res.playerId });
    });
  };

  $('input-code').addEventListener('input', (e) => {
    e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
  });

  $('input-name').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); $('btn-create').click(); }
  });
  $('input-code').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); $('btn-join').click(); }
  });

  $('btn-copy').onclick = () => {
    copyText(state ? state.code : '').then(
      () => {
        $('copy-label').textContent = 'اتنسخ ✓';
        setTimeout(() => { $('copy-label').textContent = 'نسخ'; }, 1600);
      },
      () => toast('انسخ الكود بإيدك: ' + (state ? state.code : ''))
    );
  };

  $('btn-start').onclick = () => socket.emit('room:start');
  $('btn-again').onclick = () => socket.emit('room:again');

  function leave() {
    socket.emit('room:leave');
    session.clear();
    state = null;
    builtRound = -1;
    show('screen-home');
  }
  $('btn-leave-lobby').onclick = leave;
  $('btn-leave-end').onclick = leave;

  const saved = session.load();
  if (saved && saved.code) {
    socket.emit('room:rejoin', saved, (res) => {
      if (!res || !res.ok) { session.clear(); show('screen-home'); }
    });
  } else {
    show('screen-home');
  }
})();
