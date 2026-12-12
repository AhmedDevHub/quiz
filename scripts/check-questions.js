#!/usr/bin/env node
'use strict';

/**
 * يتحقق من ملف data/questions.json:
 *  - الشكل العام والمفاتيح المطلوبة
 *  - كل سؤال: ٤ اختيارات مختلفة، إجابة صحيحة برقم صالح، نص مش فاضي
 *  - مفيش سؤال متكرر (ولا حتى بين فئات مختلفة)
 *  - مفيش اختيارات متكررة جوه نفس السؤال
 *  - مصدر مكتوب لكل سؤال
 *  - ٤٠ سؤال على الأقل في كل فئة، و٢٤٠ في الإجمالي
 *
 * الاستخدام: npm run check-questions
 * كود الخروج 1 لو فيه أي مشكلة.
 */

const path = require('path');
const fs = require('fs');

const FILE = path.join(__dirname, '..', 'data', 'questions.json');
const MIN_PER_CATEGORY = 40;
const MIN_TOTAL = 240;

const errors = [];
const warnings = [];

function err(where, msg) {
  errors.push(`${where}: ${msg}`);
}

function norm(s) {
  return String(s).replace(/\s+/g, ' ').trim();
}

let data;
try {
  data = JSON.parse(fs.readFileSync(FILE, 'utf8'));
} catch (e) {
  console.error(`✗ مقدرتش أقرا ${FILE}`);
  console.error(`  ${e.message}`);
  process.exit(1);
}

if (!data || typeof data !== 'object') {
  console.error('✗ الملف مش JSON object');
  process.exit(1);
}
if (!Array.isArray(data.categories) || data.categories.length === 0) {
  err('top-level', 'categories لازم تكون مصفوفة فيها عنصر واحد على الأقل');
}
if (!Array.isArray(data.questions)) {
  err('top-level', 'questions لازم تكون مصفوفة');
}

const categories = Array.isArray(data.categories) ? data.categories : [];
const questions = Array.isArray(data.questions) ? data.questions : [];

const catIds = new Set();
for (const [i, c] of categories.entries()) {
  const where = `categories[${i}]`;
  if (!c || typeof c !== 'object') { err(where, 'مش object'); continue; }
  if (!c.id || typeof c.id !== 'string') err(where, 'id ناقص');
  else if (catIds.has(c.id)) err(where, `id مكرر: ${c.id}`);
  else catIds.add(c.id);
  if (!c.name || typeof c.name !== 'string') err(where, 'name ناقص');
  if (typeof c.icon !== 'string' || c.icon.length === 0) warnings.push(`${where}: مفيش icon`);
}

const ids = new Map();
const seenQuestions = new Map();
const perCategory = new Map([...catIds].map((id) => [id, 0]));

for (const [i, q] of questions.entries()) {
  const where = q && q.id ? `questions[${q.id}]` : `questions[${i}]`;
  if (!q || typeof q !== 'object') { err(where, 'مش object'); continue; }

  // id
  if (!q.id || typeof q.id !== 'string' || !q.id.trim()) {
    err(where, 'id ناقص');
  } else if (ids.has(q.id)) {
    err(where, `id مكرر (موجود كمان في ${ids.get(q.id)})`);
  } else {
    ids.set(q.id, where);
  }

  // category
  if (!q.category || typeof q.category !== 'string') {
    err(where, 'category ناقصة');
  } else if (!catIds.has(q.category)) {
    err(where, `category مش معروفة: ${q.category}`);
  } else {
    perCategory.set(q.category, (perCategory.get(q.category) || 0) + 1);
  }

  // question text
  if (typeof q.q !== 'string' || !norm(q.q)) {
    err(where, 'نص السؤال فاضي');
  } else if (norm(q.q).length < 8) {
    warnings.push(`${where}: نص السؤال قصير جدًا`);
  } else {
    const key = norm(q.q);
    if (seenQuestions.has(key)) {
      err(where, `سؤال متكرر (نفسه موجود في ${seenQuestions.get(key)})`);
    } else {
      seenQuestions.set(key, where);
    }
  }

  // options
  if (!Array.isArray(q.options) || q.options.length !== 4) {
    err(where, 'لازم ٤ اختيارات بالظبط');
  } else {
    const seenOpts = new Set();
    for (const [j, o] of q.options.entries()) {
      if (typeof o !== 'string' || !norm(o)) {
        err(where, `الاختيار رقم ${j + 1} فاضي أو مش نص`);
        continue;
      }
      const k = norm(o).toLowerCase();
      if (seenOpts.has(k)) err(where, `اختيار مكرر جوه السؤال: "${norm(o)}"`);
      seenOpts.add(k);
    }
    // answer index
    if (!Number.isInteger(q.answer)) {
      err(where, 'answer لازم يكون رقم صحيح (0 لـ 3)');
    } else if (q.answer < 0 || q.answer > 3) {
      err(where, `answer بره النطاق: ${q.answer}`);
    }
  }

  // source
  if (typeof q.source !== 'string' || !norm(q.source)) {
    err(where, 'مفيش مصدر (source)');
  } else if (!/^https?:\/\//i.test(q.source)) {
    err(where, 'source لازم يكون رابط http(s)');
  }
  if (typeof q.sourceNote !== 'string' || !norm(q.sourceNote)) {
    err(where, 'مفيش وصف للمصدر (sourceNote)');
  }
  if (typeof q.check !== 'string' || !norm(q.check)) {
    warnings.push(`${where}: مفيش كلمة تحقق (check) للمصدر`);
  }
}

// per-category minimums
for (const [id, count] of perCategory) {
  if (count < MIN_PER_CATEGORY) {
    err('categories', `فئة "${id}" فيها ${count} سؤال، والحد الأدنى ${MIN_PER_CATEGORY}`);
  }
}
if (questions.length < MIN_TOTAL) {
  err('questions', `الإجمالي ${questions.length} سؤال، والحد الأدنى ${MIN_TOTAL}`);
}

// report
console.log(`بنك الأسئلة: ${questions.length} سؤال في ${categories.length} فئات`);
for (const c of categories) {
  console.log(`  - ${c.name || c.id}: ${perCategory.get(c.id) || 0}`);
}

if (warnings.length) {
  console.log(`\n${warnings.length} تنبيه:`);
  for (const w of warnings) console.log(`  ! ${w}`);
}

if (errors.length) {
  console.error(`\n✗ فيه ${errors.length} مشكلة:`);
  for (const e of errors) console.error(`  - ${e}`);
  process.exit(1);
}

console.log('\n✓ كل الأسئلة سليمة: ٤ اختيارات، إجابة صحيحة، مفيش تكرار، وكل سؤال ليه مصدر.');
