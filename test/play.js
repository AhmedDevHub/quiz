#!/usr/bin/env node
'use strict';

/**
 * اختبار تشغيل كامل للسيرفر من غير متصفح.
 * بيعمل أوضة، بيدخل لاعبين، بيبدأ لعبة، بيجاوب من الاتنين،
 * وبيتأكد إن النقط والترتيب مطابقين للقواعد.
 *
 * الاستخدام: السيرفر لازم يكون شغال، وبعدين: npm run test:play
 * أو: PORT=3100 npm start & ثم PORT=3100 npm run test:play
 */

const { io } = require('socket.io-client');
const bank = require('../data/questions.json');

const PORT = process.env.PORT || 3000;
const URL = `http://localhost:${PORT}`;

const byId = new Map(bank.questions.map((q) => [q.id, q]));

// الاختيارات بتتخلط كل جولة، فبنلاقي مكان الإجابة الصح بالنص مش بالرقم
function correctIndex(st) {
  const served = st.question;
  const orig = byId.get(served.id);
  return served.options.indexOf(orig.options[orig.answer]);
}
function wrongIndex(st) {
  return (correctIndex(st) + 1) % 4;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;

function ok(cond, label, extra) {
  if (cond) {
    console.log(`  ✓ ${label}`);
  } else {
    failures++;
    console.log(`  ✗ ${label}${extra ? ' — ' + JSON.stringify(extra) : ''}`);
  }
}

function connect(name) {
  const sock = io(URL, { transports: ['websocket'], forceNew: true });
  sock.name = name;
  sock.state = null;
  sock.errors = [];
  sock.on('state', (s) => { sock.state = s; });
  sock.on('app:error', (e) => { sock.errors.push(e.message); });
  return sock;
}

function once(sock, ev, timeout = 5000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout waiting for ${ev}`)), timeout);
    sock.once(ev, (v) => { clearTimeout(t); resolve(v); });
  });
}

function waitFor(sock, pred, label, timeout = 12000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const iv = setInterval(() => {
      if (sock.state && pred(sock.state)) { clearInterval(iv); resolve(sock.state); }
      else if (Date.now() - started > timeout) {
        clearInterval(iv);
        reject(new Error(`timeout waiting: ${label}`));
      }
    }, 40);
  });
}

function emit(sock, ev, payload, timeout = 8000) {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve({ ok: false, message: '(no ack — timeout)' }), timeout);
    sock.emit(ev, payload, (res) => { clearTimeout(t); resolve(res || { ok: false }); });
  });
}

(async function main() {
  console.log(`\n== اختبار اللعب الجماعي على ${URL} ==\n`);

  const A = connect('A');
  const B = connect('B');
  await Promise.all([once(A, 'connect'), once(B, 'connect')]);

  // ---------- 1. إنشاء أوضة
  console.log('1) إنشاء أوضة والدخول بكود');
  const created = await emit(A, 'room:create', { name: 'أحمد' });
  ok(created && created.ok, 'الأدمن عمل أوضة', created);
  const code = created.code;
  ok(/^[A-Z0-9]{6}$/.test(code), `كود الأوضة ٦ حروف: ${code}`);

  const joined = await emit(B, 'room:join', { code, name: 'منة' });
  ok(joined && joined.ok, 'اللاعب التاني دخل بالكود');

  await waitFor(A, (s) => s.playerCount === 2, 'playerCount=2');
  ok(A.state.players.length === 2, 'اللاعبين الاتنين ظاهرين في اللوبي');
  ok(A.state.adminId === created.playerId, 'اللي عمل الأوضة هو الأدمن');
  ok(A.state.status === 'lobby', 'الحالة lobby قبل البداية');

  // ---------- 2. رفض الاسم المكرر
  console.log('\n2) رفض الاسم المكرر');
  const C = connect('C');
  await once(C, 'connect');
  B.errors.length = 0;
  const dup = await emit(C, 'room:join', { code, name: 'منة' });
  await sleep(120);
  ok(!dup.ok, 'الدخول باسم مكرر اترفض');
  console.log(`     رسالة الرفض: "${C.errors[C.errors.length - 1] || dup.message || ''}"`);

  // ---------- 3. الأدمن يظبط الإعدادات
  console.log('\n3) الأدمن يختار الفئة وعدد الأسئلة والوقت');
  A.emit('room:settings', { category: 'movies', count: 5, seconds: 10 });
  await waitFor(A, (s) => s.settings.count === 5, 'settings.count=5');
  ok(A.state.settings.category === 'movies', 'الفئة اتحولت لأفلام');
  ok(A.state.settings.seconds === 10, 'وقت السؤال ١٠ ثواني');
  ok(B.state.settings.category === 'movies', 'اللاعب التاني شايف نفس الإعدادات');
  ok(B.state.adminId !== joined.playerId, 'اللاعب التاني مش أدمن');

  // غير الأدمن مينفعش يبدأ
  B.errors.length = 0;
  B.emit('room:start');
  await sleep(200);
  ok(B.errors.length === 1, `غير الأدمن ممنوع يبدأ: "${B.errors[0] || ''}"`);

  // ---------- 4. اللعب
  console.log('\n4) اللعبة: نفس السؤال للاتنين في نفس اللحظة');
  A.emit('room:start');
  await waitFor(A, (s) => s.status === 'playing' && s.phase === 'question', 'game start');
  await waitFor(B, (s) => s.status === 'playing' && s.phase === 'question', 'B in game');

  const q1a = A.state.question;
  const q1b = B.state.question;
  ok(q1a && q1a.id === q1b.id, 'نفس السؤال وصل للاتنين', [q1a && q1a.id, q1b && q1b.id]);
  ok(q1a.answer === null && q1a.sourceNote === null, 'الإجابة مش مكشوفة قبل قفل الجولة');
  ok(q1a.options.length === 4, 'أربع اختيارات');
  console.log(`     السؤال: ${q1a.q}`);
  console.log(`     الاختيارات: ${q1a.options.join(' | ')}`);

  const expected = [];
  let rounds = 0;

  // جولة 1: الاتنين صح، أحمد أسرع
  {
    const id = A.state.question.id;
    A.emit('room:answer', { index: A.state.index, option: correctIndex(A.state) });
    await sleep(700);
    B.emit('room:answer', { index: B.state.index, option: correctIndex(A.state) });
    // إجابة تانية من أحمد بعد ما قفل = مرفوضة/متجاهلة
    A.emit('room:answer', { index: A.state.index, option: wrongIndex(A.state) });
    const rev = await waitFor(A, (s) => s.phase === 'reveal', 'reveal 1');
    ok(rev.question.answer !== null, 'الإجابة اتكشفت بعد قفل الجولة');
    const ra = rev.lastRound.results.find((r) => r.name === 'أحمد');
    const rb = rev.lastRound.results.find((r) => r.name === 'منة');
    ok(ra.correct && rb.correct, 'الاتنين إجابتهم صح');
    ok(ra.points > rb.points, `الأسرع خد نقط أكتر (${ra.points} > ${rb.points})`);
    ok(ra.points <= 1000 && rb.points >= 500, 'النقط في نطاق 500–1000');
    ok(ra.option === correctIndex(rev), 'الإجابة المقفولة هي الأولى بس');
    expected.push({ a: ra.points, b: rb.points });
    rounds++;
  }

  // جولة 2: أحمد غلط، منة صح
  {
    await waitFor(A, (s) => s.phase === 'question' && s.index === 1, 'q2');
    const id = A.state.question.id;
    A.emit('room:answer', { index: 1, option: wrongIndex(A.state) });
    B.emit('room:answer', { index: 1, option: correctIndex(A.state) });
    const rev = await waitFor(A, (s) => s.phase === 'reveal' && s.index === 1, 'reveal 2');
    const ra = rev.lastRound.results.find((r) => r.name === 'أحمد');
    const rb = rev.lastRound.results.find((r) => r.name === 'منة');
    ok(ra.correct === false && ra.points === 0, 'الإجابة الغلط = صفر نقط');
    ok(rb.correct && rb.points >= 500, 'الإجابة الصح خدت نقط');
    expected.push({ a: 0, b: rb.points });
    rounds++;
  }

  // ---------- 5. انقطاع وإعادة اتصال
  console.log('\n5) اللاعب التاني بيسقط ويرجع بنفس المقعد والنقط');
  const scoreBefore = A.state.players.find((p) => p.name === 'منة').score;
  B.disconnect();
  await waitFor(A, (s) => s.players.find((p) => p.name === 'منة').connected === false, 'B offline');
  ok(true, 'السيرفر لاحظ الانقطاع (المقعد لسه محجوز)');
  const B2 = connect('B2');
  await once(B2, 'connect');
  const re = await emit(B2, 'room:rejoin', { code, playerId: joined.playerId });
  ok(re && re.ok, 'رجعت بنفس الهوية');
  await waitFor(B2, (s) => s.status === 'playing', 'B2 back in game');
  const seat = B2.state.players.find((p) => p.name === 'منة');
  ok(seat && seat.score === scoreBefore, `النقط محفوظة بعد الرجوع (${seat && seat.score})`);
  ok(seat && seat.connected === true, 'المقعد رجع متصل');

  // جولة 3 و4: نكمل من غير تعقيد
  for (const idx of [2, 3]) {
    await waitFor(A, (s) => s.phase === 'question' && s.index === idx, `q${idx + 1}`);
    const id = A.state.question.id;
    A.emit('room:answer', { index: idx, option: correctIndex(A.state) });
    B2.emit('room:answer', { index: idx, option: wrongIndex(A.state) });
    const rev = await waitFor(A, (s) => s.phase === 'reveal' && s.index === idx, `reveal ${idx + 1}`);
    const ra = rev.lastRound.results.find((r) => r.name === 'أحمد');
    const rb = rev.lastRound.results.find((r) => r.name === 'منة');
    expected.push({ a: ra.points, b: rb.points });
    rounds++;
  }

  // جولة 5: الكل جاوب → الجولة تقفل قبل الوقت
  {
    const idx = 4;
    await waitFor(A, (s) => s.phase === 'question' && s.index === idx, 'q5');
    const id = A.state.question.id;
    A.emit('room:answer', { index: idx, option: correctIndex(A.state) });
    B2.emit('room:answer', { index: idx, option: correctIndex(A.state) });
    const rev = await waitFor(A, (s) => s.phase === 'reveal' && s.index === idx, 'reveal 5', 15000);
    const ra = rev.lastRound.results.find((r) => r.name === 'أحمد');
    const rb = rev.lastRound.results.find((r) => r.name === 'منة');
    ok(rev.lastRound.reason === 'all-answered', `الجولة قفلت لما الكل جاوب (${rev.lastRound.reason})`);
    expected.push({ a: ra.points, b: rb.points });
    rounds++;
  }

  // ---------- 6. الترتيب النهائي
  console.log('\n6) الترتيب النهائي');
  const end = await waitFor(A, (s) => s.status === 'ended', 'game end', 15000);
  const sumA = expected.reduce((t, r) => t + r.a, 0);
  const sumB = expected.reduce((t, r) => t + r.b, 0);
  const board = end.leaderboard;
  console.log(`     عدد الجولات: ${rounds}`);
  console.log('     الترتيب: ' + board.map((r) => `${r.place}) ${r.name}: ${r.score}`).join('  |  '));

  const rowA = board.find((r) => r.name === 'أحمد');
  const rowB = board.find((r) => r.name === 'منة');
  ok(rowA.score === sumA, `مجموع نقط أحمد = مجموع الجولات (${rowA.score} = ${sumA})`);
  ok(rowB.score === sumB, `مجموع نقط منة = مجموع الجولات (${rowB.score} = ${sumB})`);
  ok(rowA.score > rowB.score, 'أحمد الأول لأن نقطه أكتر');
  ok(rowA.place === 1 && rowB.place === 2, 'المراكز ١ و٢ صح');
  ok(end.question === null || end.phase === 'idle', 'اللعبة خلصت');

  // ---------- 7. العب تاني
  console.log('\n7) "العب تاني" بيرجع الأوضة للوبي');
  A.emit('room:again');
  const back = await waitFor(A, (s) => s.status === 'lobby', 'back to lobby');
  ok(back.players.every((p) => p.score === 0), 'النقط اتصفرت');
  ok(back.players.length === 2, 'اللاعبين فضلوا في الأوضة');

  // ---------- 8. أوضة مليانة
  console.log('\n8) رفض الأوضة المليانة (١٠ لاعبين)');
  const H = connect('H');
  await once(H, 'connect');
  const h = await emit(H, 'room:create', { name: 'لاعب ١' });
  const extras = [];
  for (let i = 2; i <= 10; i++) {
    const s = connect('X' + i);
    await once(s, 'connect');
    const r = await emit(s, 'room:join', { code: h.code, name: 'لاعب ' + i });
    if (!r.ok) { failures++; console.log(`  ✗ لاعب ${i} اترفض بدل ما يدخل`); }
    extras.push(s);
  }
  const E11 = connect('E11');
  await once(E11, 'connect');
  E11.errors.length = 0;
  const r11 = await emit(E11, 'room:join', { code: h.code, name: 'اللاعب ١١' });
  await sleep(150);
  ok(!r11.ok, 'اللاعب الـ١١ اترفض');
  console.log(`     رسالة الرفض: "${E11.errors[0] || ''}"`);
  ok(H.state.playerCount === 10, 'الأوضة فيها ١٠ لاعبين بالظبط');

  // ---------- 9. خروج الأدمن
  console.log('\n9) لو الأدمن خرج، اللي بعده يبقى أدمن');
  const beforeAdmin = A.state.adminId;
  const otherId = A.state.players.find((p) => p.id !== beforeAdmin).id;
  A.emit('room:leave');
  const after = await waitFor(B2, (s) => s.adminId !== beforeAdmin, 'admin promoted');
  ok(after.adminId === otherId, 'اللاعب التاني بقى أدمن');
  ok(after.players.length === 1, 'اللاعب اللي خرج اتشال من الأوضة');

  [A, B, B2, C, H, E11, ...extras].forEach((s) => s.close());

  console.log(`\n== النتيجة: ${failures === 0 ? 'كل الاختبارات نجحت ✓' : failures + ' اختبار فشل ✗'} ==\n`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((e) => {
  console.error('\n✗ الاختبار وقف بخطأ:', e.message);
  process.exit(1);
});
