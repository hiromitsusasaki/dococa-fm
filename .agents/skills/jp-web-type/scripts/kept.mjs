#!/usr/bin/env node
// kept: 作り直しで、リンク、見出し、フォームが消えていないかを、パスで突き合わせる。
//   node kept.mjs record <いまのサイトの URL> [/path ...] [--file design/kept.json] [--force]
//   node kept.mjs check  <新しいサイトの URL> [--file design/kept.json]
// record は、記録がもうあれば止まる（作り直したあとに流して、もとの記録を失わないため）。上書きは --force
// 意図して消すものは、記録と同じ場所の kept-allow.json に理由と一緒に書く:
//   [{ "page": "/old", "reason": "…" }, { "item": "/products#x", "reason": "…" }]
// 終了コード: 0 = 消えたものなし / 1 = 消えたものあり / 2 = 検査できなかった
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { withBrowser } from './browser.mjs';

const args = process.argv.slice(2);
const die = (msg) => { console.error(`kept: ${msg}`); process.exit(2); };
const force = args.includes('--force'); if (force) args.splice(args.indexOf('--force'), 1);
const i = args.indexOf('--file');
const file = i < 0 ? 'design/kept.json' : args.splice(i, 2)[1];
const [mode, base, ...paths] = args;
if (!file || !['record', 'check'].includes(mode) || !/^https?:\/\//.test(base ?? '') || paths.some((p) => p.startsWith('--'))) die('usage: kept.mjs record|check <URL> [/path ...] [--file design/kept.json] [--force]');
if (mode === 'record' && existsSync(file) && !force) die(`記録がもうある: ${file}。上書きするなら --force`);
const read = (f) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch (e) { die(`読めない: ${f} ${e.message}`); } };

// ページの中で動く。同じサイトの中のリンクは、ドメインを落としてパスだけにする
function inventory(origins) {
  const text = (e) => e.textContent.trim().replace(/\s+/g, ' ');
  const uniq = (a) => [...new Set(a)].filter(Boolean);
  const tidy = (p) => p.replace(/\/index\.html(?=$|[?#])/, '/').replace(/(.)\/(?=$|[?#])/, '$1');
  const home = new Set([location.origin, ...origins]);
  const link = (raw) => {
    let u; try { u = new URL(raw, location.href); } catch { return raw; } // 壊れたリンクは、書いてあるまま
    if (!home.has(u.origin)) return u.href;
    return u.hash && tidy(u.pathname) === tidy(location.pathname) ? u.hash : tidy(u.pathname + u.search + u.hash);
  };
  return {
    links: uniq([...document.querySelectorAll('a[href]')].map((a) => link(a.getAttribute('href')))),
    headings: uniq([...document.querySelectorAll('h1,h2,h3')].map(text)),
    fields: uniq([...document.querySelectorAll('form')].flatMap((f) => [`form ${link(f.getAttribute('action') || location.pathname)}`, ...[...f.elements].filter((e) => e.name).map((e) => `${e.name} (${e.type})`)])),
  };
}

const originOf = (u) => { try { return new URL(u).origin; } catch { return die(`住所として読めない: ${u}`); } };
let was = null; const origins = [originOf(base)];
if (mode === 'check') {
  if (!existsSync(file)) die(`記録が無い: ${file}。作り直す前に record で取る`);
  const saved = read(file); was = saved?.pages ?? {};
  if (!Object.keys(was).length || Object.values(was).some((p) => !['links', 'headings', 'fields'].every((k) => Array.isArray(p?.[k])))) die(`記録が空か、壊れている: ${file}`);
  if (saved.from) origins.push(originOf(saved.from)); // もとの住所で書いたリンクも、同じサイトとみなす
}
const list = mode === 'record' ? (paths.length ? paths : ['/']) : Object.keys(was);
const allowFile = join(dirname(file), 'kept-allow.json');
const allow = existsSync(allowFile) ? read(allowFile) : [];
if (!Array.isArray(allow)) die(`${allowFile}: 配列で書く`);
for (const a of allow) if (!(a?.page || a?.item) || !String(a.reason ?? '').trim()) die(`${allowFile}: 理由の無い項目がある: ${JSON.stringify(a)}`);
const okPage = new Set(allow.map((a) => a.page)); const okItem = new Set(allow.map((a) => a.item));

const pages = {}; const missing = [];
try {
  await withBrowser(async (open) => {
    const queue = list.filter((p) => !okPage.has(p));
    await Promise.all(Array.from({ length: Math.min(4, queue.length) }, async () => {
      const tab = await open();
      for (let p; (p = queue.shift());) {
        try { await tab.goto(new URL(p, base).href, 1440); pages[p] = await tab.evaluate(`(${inventory})(${JSON.stringify(origins)})`); }
        catch (e) { if (mode === 'record' || !/が返った/.test(e.message)) throw e; missing.push(p); }
      }
    }));
  });
} catch (e) { die(e.message); }

if (mode === 'record') {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ from: base, pages }, null, 2)}\n`);
  const n = (k) => Object.values(pages).reduce((s, p) => s + p[k].length, 0);
  console.log(`記録した: ${list.length} ページ、リンク ${n('links')}、見出し ${n('headings')}、フォームの欄 ${n('fields')} → ${file}`);
  process.exit(0);
}
const all = Object.fromEntries(['links', 'headings', 'fields'].map((k) => [k, new Set(Object.values(pages).flatMap((p) => p[k]))]));
let fails = 0; let warns = 0;
const say = (level, msg) => { if (level === 'FAIL') fails++; else warns++; console.log(`  ${level} kept  ${msg}`); };
for (const p of missing) say('FAIL', `ページが無い: ${p}`);
for (const [p, now] of Object.entries(pages)) for (const [k, label] of [['links', 'リンク'], ['fields', 'フォームの欄'], ['headings', '見出し']])
  for (const x of was[p][k]) {
    if (now[k].includes(x) || okItem.has(x) || okPage.has(x)) continue;
    const moved = all[k].has(x);
    say(k === 'headings' || moved ? 'WARN' : 'FAIL', `${p} の${label}が${moved ? '別のページに移った' : '消えた'}: ${x}`);
  }
console.log(`kept: ${Object.keys(pages).length} ページを照合、許した項目 ${allow.length} 件、FAIL ${fails} 件、WARN ${warns} 件`);
process.exit(fails ? 1 : 0);
