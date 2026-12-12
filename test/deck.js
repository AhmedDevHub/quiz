#!/usr/bin/env node
'use strict';

/**
 * اختبار بناء الجولة: عدد الأسئلة، مفيش تكرار، الاختيارات بتتخلط،
 * والإجابة الصح بتفضل صح بعد الخلط.
 *
 * الاستخدام: npm run test:deck
 */

process.env.PORT = '0';
const { __test } = require('../server');
const bank = require('../data/questions.json');

const byId = new Map(bank.questions.map((q) => [q.id, q]));
let failures = 0;

function ok(cond, label, extra) {
  if (cond) console.log(`  ✓ ${label}`);
  else { failures++; console.log(`  ✗ ${label}${extra !== undefined ? ' — ' + JSON.stringify(extra) : ''}`); }
}

console.log('\n== اختبار بناء الجولة ==\n');

for (const cat of ['mixed', 'movies', 'food', 'animals', 'general', 'countries', 'objects']) {
  const deck = __test.pickQuestions(cat, 10);
  ok(deck.length === 10, `${cat}: ١٠ أسئلة`, deck.length);
  ok(new Set(deck.map((q) => q.id)).size === deck.length, `${cat}: مفيش سؤال مكرر جوه الجولة`);

  let good = true;
  for (const q of deck) {
    const orig = byId.get(q.id);
    if (!orig) { good = false; break; }
    if (q.options.slice().sort().join('|') !== orig.options.slice().sort().join('|')) { good = false; break; }
    if (q.options[q.answer] !== orig.options[orig.answer]) { good = false; break; }
  }
  ok(good, `${cat}: الإجابة الصح لسه صح بعد خلط الاختيارات`);
}

ok(__test.pickQuestions('mixed', 50).length === 10, 'طلب أكتر من ١٠ بيرجع ١٠ بالظبط');
ok(__test.pickQuestions('mixed', 3).length === 3, 'الأدمن يقدر يطلب أقل من ١٠');

let changed = 0;
for (let i = 0; i < 6; i++) {
  const a = __test.pickQuestions('movies', 10);
  const b = __test.pickQuestions('movies', 10);
  const same = a.filter((q) => {
    const other = b.find((x) => x.id === q.id);
    return other && other.options.join('|') === q.options.join('|');
  }).length;
  if (same < a.length) changed++;
}
ok(changed >= 4, `ترتيب الاختيارات بيتغير بين الجولات (${changed}/6)`);

const slots = [0, 0, 0, 0];
for (let i = 0; i < 40; i++) for (const q of __test.pickQuestions('mixed', 10)) slots[q.answer]++;
const total = slots.reduce((a, b) => a + b, 0);
const pct = slots.map((n) => Math.round((n / total) * 100));
ok(Math.min(...pct) > 12, `مكان الإجابة الصح متوزيع — ${pct.join(' / ')}%`);

console.log(`\n== النتيجة: ${failures === 0 ? 'كل الاختبارات نجحت ✓' : failures + ' فشل ✗'} ==\n`);
process.exit(failures === 0 ? 0 : 1);
