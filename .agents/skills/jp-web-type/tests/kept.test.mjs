import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { html, run, serve, temp, tool } from './helpers.mjs';
const old = { '/': html('<h1>表紙</h1><a href="/about/">紹介</a><a href="#x">下へ</a><a href="https://example.com/">外</a><form action="/send"><input name="mail"></form>'), '/about/': html('<h1>紹介</h1><a href="/">戻る</a>') };
const setup = async (t) => {
  const dir = temp(t); const file = join(dir, 'kept.json'); const allow = join(dir, 'kept-allow.json');
  const kept = (...a) => run(tool('kept.mjs'), [...a, '--file', file]);
  const from = await serve(t, old);
  const r = await kept('record', from, '/', '/about/'); assert.equal(r.status, 0, r.out);
  return { kept, file, allow, from };
};
test('住所が変わっても、中身が残っていれば通る', async (t) => {
  const { kept } = await setup(t);
  const r = await kept('check', await serve(t, { ...old, '/': old['/'].replace('/about/', '/about') }));
  assert.equal(r.status, 0, r.out);
});
test('消えたリンク、フォームの欄、ページを見つける', async (t) => {
  const { kept } = await setup(t);
  const r = await kept('check', await serve(t, { '/': html('<h1>表紙</h1><a href="#x">下へ</a>') }));
  assert.equal(r.status, 1, r.out);
  for (const x of ['ページが無い: /about/', 'リンクが消えた: /about', 'リンクが消えた: https://example.com/', '欄が消えた: mail']) assert.ok(r.out.includes(x), `${x}\n${r.out}`);
  assert.ok(!r.out.includes('#x'));
});
test('理由を書いて許したものは通し、理由が無ければ検査しない', async (t) => {
  const { kept, allow } = await setup(t);
  const u = await serve(t, { '/': old['/'].replace('<a href="/about/">紹介</a>', '') });
  writeFileSync(allow, JSON.stringify([{ page: '/about/', reason: '統合した' }, { item: '/about', reason: '統合した' }]));
  assert.equal((await kept('check', u)).status, 0);
  writeFileSync(allow, JSON.stringify([{ page: '/about/' }]));
  assert.equal((await kept('check', u)).status, 2);
});
test('読めない記録、空の記録、落ちているサーバーは、合格にせず 2 にする', async (t) => {
  const { kept, file, allow, from } = await setup(t); const good = readFileSync(file, 'utf8');
  for (const u of ['http://127.0.0.1:9', 'http://']) assert.equal((await kept('check', u)).status, 2);
  for (const bad of ['{"pages":{}}', '{}', '{"pages":', 'null', '{"pages":{"/":{}}}', good.replace(from, 'maieu.studio')]) { writeFileSync(file, bad); assert.equal((await kept('check', from)).status, 2, bad); }
  writeFileSync(file, good); writeFileSync(allow, '[');
  assert.equal((await kept('check', from)).status, 2);
});
test('記録があれば record は止まり、--force のときだけ上書きする', async (t) => {
  const { kept, file } = await setup(t); const before = readFileSync(file, 'utf8');
  const u = await serve(t, { '/': html('<h1>新しい表紙</h1>') });
  assert.equal((await kept('record', u)).status, 2); assert.equal(readFileSync(file, 'utf8'), before);
  assert.equal((await kept('record', u, '--force')).status, 0); assert.notEqual(readFileSync(file, 'utf8'), before);
});
test('自分のドメインから書いたリンクと、壊れたリンクで誤らない', async (t) => {
  const { kept, from } = await setup(t);
  const page = old['/'].replace('/about/', `${from}/about/`).replace('<form', '<a href="https://">壊れた</a><form');
  const r = await kept('check', await serve(t, { ...old, '/': page }));
  assert.equal(r.status, 0, r.out);
});
