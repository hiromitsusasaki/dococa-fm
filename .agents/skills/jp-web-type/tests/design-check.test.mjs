import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fakeTools, html, run, temp, tool } from './helpers.mjs';
const at = (p) => fileURLToPath(new URL(p, import.meta.url));
const repo = (t, fake) => {
  const dir = temp(t); mkdirSync(join(dir, 'dist')); mkdirSync(join(dir, 'design')); mkdirSync(join(dir, 'tmp'));
  cpSync(at('good.html'), join(dir, 'dist/index.html'));
  const env = { ...(fake ? fakeTools(dir, fake === true ? {} : fake) : {}), TMPDIR: join(dir, 'tmp') };
  return { dir, put: (f, s) => { mkdirSync(join(dir, f, '..'), { recursive: true }); writeFileSync(join(dir, f), s); }, check: (a, o = {}) => run(tool('design-check.mjs'), a, { cwd: dir, ...o, env: { ...env, ...o.env } }) };
};
const page = (links, headings) => ({ links, headings, fields: [] });
const LOW = `console.log(JSON.stringify({ findings: [{ severity: 'warning', rule: 'contrast-ratio', path: 'b', message: 'has contrast ratio 1.16:1' }] }))`;

test('本物の道具で: 整ったページは通り、消えたページと崩れは止める', async (t) => {
  const { check, put, dir } = repo(t);
  const ok = await check(['--serve', 'dist']);
  assert.equal(ok.status, 0, ok.out);
  put('design/kept.json', JSON.stringify({ pages: { '/': page([], []), '/gone': page([], []) } }));
  cpSync(at('bad.html'), join(dir, 'dist/bad.html'));
  const ng = await check(['--serve', 'dist', '/bad']);
  assert.equal(ng.status, 1, ng.out); assert.match(ng.out, /ページが無い: \/gone/); assert.match(ng.out, /FAIL overflow-x/);
});

test('濃さの差の不足は、npm の警告が前後に付いても止める。読めない出力は 2', async (t) => {
  for (const [lint, want] of [[`console.error('npm warn x'); ${LOW}`, 1], [`${LOW}; console.error('npm warn x')`, 1], ["console.log('npm error')", 2]]) {
    const { check, put } = repo(t, { lint }); put('DESIGN.md', '# d');
    const r = await check(['--serve', 'dist']); assert.equal(r.status, want, r.out);
  }
});
test('見出しが消えた WARN を、終了 0 でも出す', async (t) => {
  const { check, put } = repo(t, true); put('design/kept.json', JSON.stringify({ pages: { '/': page([], ['消えた見出し']) } }));
  const r = await check(['--serve', 'dist']); assert.equal(r.status, 0, r.out); assert.match(r.out, /WARN kept .*消えた見出し/);
});
test('省いた検査を、見ていないと言う', async (t) => {
  const r = await repo(t, true).check(['--serve', 'dist']);
  assert.match(r.out, /DESIGN\.md lint: 見ていない/); assert.match(r.out, /kept: 見ていない/);
});
test('--allow-mincho を渡せる。知らないオプションと値の無いオプションは 2', async (t) => {
  const { check, put } = repo(t, true); put('dist/m.html', html('<p style="font-family:\'Hiragino Mincho ProN\',\'Noto Serif CJK JP\'">明朝体の文章</p>'));
  assert.equal((await check(['--serve', 'dist', '/m'])).status, 1);
  const r = await check(['--serve', 'dist', '/m', '--allow-mincho']); assert.equal(r.status, 0, r.out);
  for (const bad of [['--serve', 'dist', '--nope'], ['--serve', 'dist', '--out'], ['--serve', 'none']]) { const x = await check(bad); assert.equal(x.status, 2); assert.ok(!/404/.test(x.out), x.out); }
});
test('時間切れは 2 で、一時フォルダを残さない', async (t) => {
  const { check, dir } = repo(t, { detect: 'setTimeout(() => {}, 60000)' });
  const r = await check(['--serve', 'dist'], { env: { DESIGN_CHECK_TIMEOUT: '9' } });
  assert.equal(r.status, 2, r.out); assert.match(r.out, /impeccable detect: 検査できなかった/);
  assert.deepEqual(readdirSync(join(dir, 'tmp')).filter((f) => f.startsWith('design-check-')), []);
});
test('途中で SIGTERM を受けても、子と一時フォルダを残さない', async (t) => {
  const { check, dir } = repo(t, { detect: `require('fs').writeFileSync(process.env.FAKE_DIR + '/pid', String(process.pid)); setTimeout(() => {}, 60000)` });
  const r = await check(['--serve', 'dist'], { signalAfter: ['SIGTERM', 2000] });
  assert.notEqual(r.status, 0); await new Promise((ok) => setTimeout(ok, 1500));
  assert.deepEqual(readdirSync(join(dir, 'tmp')).filter((f) => f.startsWith('design-check-')), []);
  assert.throws(() => process.kill(Number(readFileSync(join(dir, 'pid'), 'utf8')), 0));
});
test('impeccable の指摘（標準エラーに出る）を見せる', async (t) => {
  const r = await repo(t, { detect: "console.error('cramped-padding'); process.exit(2)" }).check(['--serve', 'dist']);
  assert.equal(r.status, 1, r.out); assert.match(r.out, /cramped-padding/);
});
test('長い出力を黙って切らず、日本語のパスの画像を上書きしない', async (t) => {
  const { check, put, dir } = repo(t, true);
  put('dist/紹介.html', html(Array.from({ length: 50 }, (_, i) => `<p style="font-size:9px">小さい文字 ${i}</p>`).join(''))); put('dist/記録.html', html('<p>記録のページです。</p>'));
  const r = await check(['--serve', 'dist', '/紹介', '/記録', '--out', 'shots']);
  assert.match(r.out, /小さい文字 49/); assert.equal(readdirSync(join(dir, 'shots')).length, 2);
  assert.ok(existsSync(join(dir, 'shots')));
});
test('道具が例外で落ちたら、理由を出して 2 にする。読めない住所も 2', async (t) => {
  const { dir, put } = repo(t, true); cpSync(tool('.'), join(dir, 'tools'), { recursive: true }); put('tools/jp-check.mjs', "throw new Error('わざと落とした')");
  const r = await run(join(dir, 'tools/design-check.mjs'), ['--serve', 'dist'], { cwd: dir, env: fakeTools(dir) });
  assert.equal(r.status, 2, r.out); assert.match(r.out, /わざと落とした/);
  assert.equal((await repo(t, true).check(['--serve', 'dist', '/%E3%81'])).status, 2);
});
