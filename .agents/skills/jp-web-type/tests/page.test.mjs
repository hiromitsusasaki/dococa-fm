import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { html, run, serve, temp, tool } from './helpers.mjs';
const P = '<p>決まった作業と開発を自動で回す仕組みです。</p>';
const check = async (t, page, ...rest) => {
  const u = await serve(t, page.pages ?? { '/': page });
  const r = await run(tool('jp-check.mjs'), [`${u}/`, '--json', '--extra', 'none', ...rest]);
  const found = r.status === 2 ? [] : JSON.parse(r.out).results.flatMap((x) => x.found);
  return { ...r, rules: new Set(found.map((f) => f.rule)), found };
};
const REVEAL = (once) => `<style>.r{opacity:0;transition:opacity .4s}.r.on{opacity:1}</style><script>const o=new IntersectionObserver((es)=>es.forEach((e)=>{e.target.classList.${once ? "contains('on')||e.isIntersecting&&e.target.classList.add('on')" : "toggle('on',e.isIntersecting)"}}));document.querySelectorAll('.r').forEach((e)=>o.observe(e))</script>`;

for (const once of [true, false]) test(`スクロールで現れる小さい文字を見つける（${once ? '出たまま' : '出入りする'}）`, async (t) => {
  const r = await check(t, html(`${P}<div style="height:3000px"></div><p class="r" style="font-size:9px">あとから見える文字</p><div style="height:2000px"></div>${REVEAL(once)}`));
  assert.ok(r.rules.has('small-text'), r.out); assert.ok(!r.rules.has('hidden-text'), r.out);
});
test('遅れて届く本文を見る（通信とタイマー）', async (t) => {
  const late = '<p style="font-size:9px;width:3000px">遅れて届いた小さい文字</p>';
  const a = await check(t, { pages: { '/': html(`${P}<main></main><script>fetch('/late').then((r)=>r.text()).then((x)=>document.querySelector('main').innerHTML=x)</script>`), '/late': (q, r) => setTimeout(() => { r.writeHead(200); r.end(late); }, 2600) } });
  const b = await check(t, html(`${P}<main></main><script>setTimeout(()=>document.querySelector('main').innerHTML=${JSON.stringify(late)},1500)</script>`));
  for (const r of [a, b]) for (const rule of ['small-text', 'overflow-x']) assert.ok(r.rules.has(rule), `${rule} ${r.out}`);
});
test('隠れたままの文字は WARN、viewport が無ければ FAIL', async (t) => {
  const r = await check(t, html(`${P}<p style="opacity:0">ずっと見えない文字</p>`, ''));
  assert.equal(r.status, 1); assert.ok(r.rules.has('viewport'), r.out);
  assert.equal(r.found.find((f) => f.rule === 'hidden-text')?.level, 'WARN', r.out);
});
test('閉じたメニュー（display:none）は数えない', async (t) => {
  const r = await check(t, html(`${P}<nav style="display:none">メニュー</nav><details><summary>開く</summary>中身</details>`));
  assert.ok(!r.rules.has('hidden-text'), r.out);
});
test('CSP のある正しいページを止めない', async (t) => {
  const css = 'a{transition:outline-color 3s,outline-width 3s;outline:0 solid transparent}a:focus-visible{outline:3px solid #000}';
  const body = `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>t</title><style nonce="n">body{margin:24px;font:16px/1.9 "Hiragino Sans","Noto Sans CJK JP",sans-serif}${css}</style></head><body>${P}<a href="/x">くわしく読む</a></body></html>`;
  const r = await check(t, { pages: { '/': { body, headers: { 'content-security-policy': "default-src 'self'; connect-src 'self'; style-src 'nonce-n'; img-src 'self'" } } } });
  assert.equal(r.status, 0, r.out);
});
test('Tab の枠: 同じ class で枠だけ無いリンク、26 個目より後、動く canvas', async (t) => {
  const css = '<style>a{display:inline-block;margin:6px}a:focus-visible{outline:3px solid #000}</style>';
  const many = Array.from({ length: 30 }, (_, i) => `<a class="c${i}" href="/${i}">項目${i}</a>`).join('');
  const same = await check(t, html(`${css}<nav><a href="/a">ひとつめ</a><a href="/b" style="outline:none">ふたつめ</a></nav>`));
  const late = await check(t, html(`${css}${many}<a class="z" href="/z" style="outline:none">さいごの項目</a>`));
  const cv = await check(t, html(`${css}<canvas width="900" height="500"></canvas><a href="/b" style="outline:none">消えた枠</a><script>const c=document.querySelector('canvas').getContext('2d');let n=0;setInterval(()=>{c.fillStyle=n++%2?'#000':'#fff';c.fillRect(0,0,900,500)},16)</script>`));
  for (const [r, name] of [[same, 'ふたつめ'], [late, 'さいごの項目'], [cv, '消えた枠']]) assert.deepEqual(r.found.filter((f) => f.rule === 'focus-invisible').map((f) => f.where), [`「${name}」`], r.out);
});
test('Tab の枠: 上限を超えたら、見ていないと言う', async (t) => {
  const r = await check(t, html(`<style>a:focus-visible{outline:3px solid #000}</style>${Array.from({ length: 70 }, (_, i) => `<a class="c${i}" href="/${i}">項目${i}</a> `).join('')}`));
  assert.ok(r.rules.has('focus-limit'), r.out);
});
test('段落の中の斜体と小さい文字を見つけ、ルビと上付きは止めない', async (t) => {
  const bad = await check(t, html('<p>ここは<em>強調した所</em>と<span style="font-size:8px">小さい所</span>がある。</p>'));
  assert.ok(bad.rules.has('jp-italic') && bad.rules.has('small-text'), bad.out);
  const ok = await check(t, html('<style>em{font-style:normal}rt{font-size:8px}sup{font-size:9px}</style><p><ruby>漢字<rt>かんじ</rt></ruby>と<em>強調</em>と脚注<sup>注一</sup>と <i>English</i> がある。</p>'));
  assert.equal(ok.status, 0, ok.out);
});
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) test(`${sig} で止めても、一時フォルダを残さない`, async (t) => {
  const dir = temp(t); const u = await serve(t, { '/': html(P) });
  const r = await run(tool('jp-check.mjs'), [`${u}/`], { env: { TMPDIR: dir }, signalAfter: [sig, 1800] });
  assert.notEqual(r.status, 0); assert.ok(existsSync(dir));
  assert.deepEqual(readdirSync(dir).filter((f) => f.startsWith('design-check-')), []);
});
test('別のサイトの iframe があるだけのページを、待ち続けない', async (t) => {
  const other = await serve(t, { '/': html('<p>別のサイト</p>') });
  const start = Date.now();
  const r = await check(t, html(`${P}<iframe title="別" src="${other.replace('127.0.0.1', 'localhost')}/"></iframe>`));
  assert.equal(r.status, 0, r.out); assert.ok(!r.rules.has('not-settled'), r.out); assert.ok(Date.now() - start < 12000);
});
test('落ち着かないページは、機械だけの幅でも言う', async (t) => {
  const u = await serve(t, { '/': html(`${P}<b></b><script>setInterval(()=>{document.querySelector('b').textContent=Date.now()},50)</script>`) });
  const r = await run(tool('jp-check.mjs'), [`${u}/`, '--json', '--widths', '390', '--extra', '768']);
  assert.deepEqual(JSON.parse(r.out).results.map((x) => x.found.some((f) => f.rule === 'not-settled')), [true, true], r.out);
});
