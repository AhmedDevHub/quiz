#!/usr/bin/env node
'use strict';

/**
 * بيتأكد إن كل سؤال مصدره بيدعمه فعلًا.
 *
 * لكل سؤال: source (رابط مقال ويكيبيديا) + check (كلمة/جملة إنجليزية).
 * السكربت بيجيب ملخص المقال (الفقرة الافتتاحية) ويدور على الـ check،
 * ولو مش لاقيه بيجيب نص المقال الكامل (wikitext منظف) ويدور تاني.
 *
 * محتاج إنترنت. مش جزء من تشغيل السيرفر.
 * الاستخدام: npm run verify-facts
 * النتائج بتتخزن في .cache/ فالتشغيل التاني أسرع.
 */

const path = require('path');
const fs = require('fs');

const FILE = path.join(__dirname, '..', 'data', 'questions.json');
const CACHE_FILE = path.join(__dirname, '..', '.cache', 'wiki.json');
const UA = 'quiz-multiplayer-factcheck/1.0 (educational trivia app)';
const CONCURRENCY = 2;
const GAP_MS = 400;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function titleOf(url) {
  const m = /\/wiki\/(.+)$/.exec(url);
  if (!m) return null;
  try { return decodeURIComponent(m[1]).replace(/_/g, ' '); } catch (e) { return null; }
}

function cleanWikitext(s) {
  return s
    .replace(/<ref[^>]*\/>/g, ' ')
    .replace(/<ref[^>]*>[\s\S]*?<\/ref>/g, ' ')
    .replace(/\{\|[\s\S]*?\|\}/g, ' ')
    .replace(/\{\{[\s\S]*?\}\}/g, ' ')
    .replace(/\[\[(?:[^\]|]*\|)?([^\]]*)\]\]/g, '$1')
    .replace(/'''?/g, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ');
}

async function get(url, attempt = 1) {
  let res;
  try {
    res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json, text/plain, */*' } });
  } catch (e) {
    if (attempt > 5) throw e;
    await sleep(1000 * attempt);
    return get(url, attempt + 1);
  }
  if (res.status === 404) return null;
  if (res.status === 429 || res.status >= 500) {
    if (attempt > 8) throw new Error(`HTTP ${res.status} for ${url}`);
    const wait = Math.min(30000, 1500 * Math.pow(2, attempt - 1));
    await sleep(wait);
    return get(url, attempt + 1);
  }
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.text();
}

async function leadText(title) {
  const body = await get('https://en.wikipedia.org/api/rest_v1/page/summary/' + encodeURIComponent(title));
  if (!body) return null;
  try {
    const j = JSON.parse(body);
    return typeof j.extract === 'string' ? j.extract : null;
  } catch (e) { return null; }
}

async function fullText(title) {
  const body = await get('https://en.wikipedia.org/w/index.php?action=raw&title=' + encodeURIComponent(title));
  if (!body) return null;
  // النص المنظف + النص الخام: أسماء الممثلين والسنين ساعات بتكون جوه قوالب (infobox)
  return cleanWikitext(body) + '\n' + body;
}

let saveDirty = 0;
function saveCacheNow(cache) {
  fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
  fs.writeFileSync(CACHE_FILE, JSON.stringify(cache));
}

async function pool(items, worker, size) {
  let i = 0;
  const runners = Array.from({ length: Math.min(size, items.length) }, async () => {
    while (i < items.length) {
      const item = items[i++];
      await worker(item);
      await sleep(GAP_MS);
    }
  });
  await Promise.all(runners);
}

(async function main() {
  const data = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  const questions = data.questions;

  let cache = { lead: {}, full: {} };
  try {
    const raw = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    cache = { lead: raw.lead || {}, full: raw.full || {} };
  } catch (e) { /* no cache yet */ }

  const titles = new Map();
  for (const q of questions) {
    const t = titleOf(q.source);
    if (t && !titles.has(t.toLowerCase())) titles.set(t.toLowerCase(), t);
  }

  const needLead = [...titles.values()].filter((t) => !(t.toLowerCase() in cache.lead));
  console.log(`مقالات: ${titles.size} | الفقرة الافتتاحية محفوظة: ${titles.size - needLead.length} | بجيب: ${needLead.length}`);

  let n = 0;
  await pool(needLead, async (t) => {
    const text = await leadText(t);
    cache.lead[t.toLowerCase()] = text === null ? '' : text;
    n++;
    if (n % 10 === 0) saveCacheNow(cache);
    if (n % 40 === 0) process.stdout.write(`  ${n}/${needLead.length}\n`);
  }, CONCURRENCY);

  const stillOpen = [];
  for (const q of questions) {
    const t = titleOf(q.source);
    const lead = t ? (cache.lead[t.toLowerCase()] || '') : '';
    const needle = String(q.check || '').toLowerCase().trim();
    if (!needle || !lead.toLowerCase().includes(needle)) stillOpen.push(q);
  }

  const needFull = [...new Set(stillOpen.map((q) => titleOf(q.source)).filter(Boolean))]
    .filter((t) => !(t.toLowerCase() in cache.full));
  console.log(`محتاج نص كامل: ${needFull.length} مقال`);

  n = 0;
  await pool(needFull, async (t) => {
    const text = await fullText(t);
    cache.full[t.toLowerCase()] = text === null ? '' : text;
    n++;
    if (n % 10 === 0) saveCacheNow(cache);
    if (n % 40 === 0) process.stdout.write(`  ${n}/${needFull.length}\n`);
  }, CONCURRENCY);

  fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
  fs.writeFileSync(CACHE_FILE, JSON.stringify(cache));

  let pass = 0;
  const fails = [];
  for (const q of questions) {
    const t = titleOf(q.source);
    const lead = t ? (cache.lead[t.toLowerCase()] || '') : '';
    const full = t ? (cache.full[t.toLowerCase()] || '') : '';
    const needle = String(q.check || '').toLowerCase().trim();
    if (!lead && !full) { fails.push({ q, why: `مش لاقي المقال: ${t || q.source}` }); continue; }
    if (!needle) { fails.push({ q, why: 'مفيش كلمة تحقق (check)' }); continue; }
    if (lead.toLowerCase().includes(needle) || full.toLowerCase().includes(needle)) pass++;
    else fails.push({ q, why: `مش لاقي "${q.check}" في المقال` });
  }

  console.log(`\nنتيجة التحقق: ${pass}/${questions.length} سؤال مصدره بيدعمه`);
  if (fails.length) {
    console.log(`\n✗ ${fails.length} سؤال محتاج مراجعة:`);
    for (const f of fails) console.log(`  - ${f.q.id} (${f.q.category}) — ${f.why}\n    ${f.q.q}`);
    process.exit(1);
  }
  console.log('\n✓ كل سؤال اتأكد من مصدره على ويكيبيديا.');
})();
