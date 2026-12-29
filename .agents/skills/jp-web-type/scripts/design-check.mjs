#!/usr/bin/env node
// design-check: 機械の検査を 1 つの命令で流す。
//   node design-check.mjs <URL> [/path ...] [--out DIR] [--allow-mincho]
//   node design-check.mjs --serve dist [/path ...] [--out DIR]   組み立てたフォルダを、この間だけ 127.0.0.1 で配る
// 流すもの: jp-check（ページごと）、impeccable detect、DESIGN.md の lint（あれば）、kept（design/kept.json があれば）
// DESIGN.md と design/kept.json は、いまのフォルダで探す。リポジトリの一番上で流す
// 終了コード: 0 = 全部通った / 1 = 直すものがある / 2 = 検査できなかったものがある
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const IMPECCABLE = '4.13.21'; const DESIGN_MD = '0.5.0';
const args = process.argv.slice(2);
const usage = (msg) => { console.error(`design-check: ${msg}\nusage: design-check.mjs <URL> | --serve DIR [/path ...] [--out DIR] [--allow-mincho]`); process.exit(2); };
const opt = (name) => { const i = args.indexOf(name); if (i < 0) return null; const v = args.splice(i, 2)[1]; return !v || v.startsWith('--') ? usage(`${name} の値が無い`) : v; };
const out = opt('--out'); const dir = opt('--serve');
const mincho = args.includes('--allow-mincho'); if (mincho) args.splice(args.indexOf('--allow-mincho'), 1);
const odd = args.find((a) => a.startsWith('-')); if (odd) usage(`知らないオプション: ${odd}`);
let server = null;
if (dir) {
  const root = resolve(dir);
  if (!existsSync(join(root, 'index.html'))) usage(`${dir}/index.html が無い。先に組み立てる`);
  const TYPE = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.avif': 'image/avif', '.woff2': 'font/woff2' };
  server = createServer((q, r) => {
    let f; try { f = resolve(root, `.${decodeURIComponent(new URL(q.url, 'http://x').pathname)}`); } catch { f = ''; }
    const hit = f === root || f.startsWith(root + sep) ? [f, join(f, 'index.html'), `${f}.html`].find((x) => existsSync(x) && statSync(x).isFile()) : null;
    r.writeHead(hit ? 200 : 404, { 'content-type': hit ? TYPE[extname(hit)] ?? 'application/octet-stream' : 'text/plain' });
    r.end(hit ? readFileSync(hit) : 'not found');
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  args.unshift(`http://127.0.0.1:${server.address().port}`);
}
const [base, ...paths] = args;
if (!/^https?:\/\//.test(base ?? '')) usage('URL か --serve が要る');
const urls = (paths.length ? paths : ['']).map((p) => { try { const u = new URL(p, base); decodeURIComponent(u.pathname + u.search); return u.href; } catch { return usage(`住所として読めない: ${base} ${p}`); } });
const here = (f) => fileURLToPath(new URL(f, import.meta.url));
const local = join(homedir(), '.agents/skills/impeccable/scripts/impeccable');
const npx = (spec, ...rest) => ['npx', ['--yes', spec, ...rest]];

const used = new Set();
const jobs = urls.map((u) => {
  const { pathname, search } = new URL(u); const path = decodeURIComponent(pathname + search);
  const stem = path.replace(/^\/|\/$/g, '').replace(/[\s/\\?%*:|"<>]+/g, '-') || 'top';
  let name = stem; for (let n = 2; used.has(name); n++) name = `${stem}-${n}`;
  used.add(name);
  return [`jp-check ${path}`, process.execPath, [here('jp-check.mjs'), u, ...(mincho ? ['--allow-mincho'] : []), ...(out ? ['--out', join(out, name)] : [])]];
});
jobs.push(['impeccable detect', ...(existsSync(local) ? [local, ['detect', ...urls]] : npx(`impeccable@${IMPECCABLE}`, 'detect', ...urls))]);
const skipped = [];
if (existsSync('DESIGN.md')) jobs.push(['DESIGN.md lint', ...npx(`@google/design.md@${DESIGN_MD}`, 'lint', 'DESIGN.md')]); else skipped.push('DESIGN.md lint: 見ていない（DESIGN.md が無い');
if (existsSync('design/kept.json')) jobs.push(['kept', process.execPath, [here('kept.mjs'), 'check', base]]); else skipped.push('kept: 見ていない（design/kept.json が無い');

// 子は組ごと止める。npx や Chrome のような孫も残さない
const LIMIT = Number(process.env.DESIGN_CHECK_TIMEOUT) || 120;
const live = new Set();
const end = (p) => { const hit = (sig) => { try { process.kill(-p.pid, sig); } catch { /* もう終わっている */ } }; hit('SIGTERM'); setTimeout(hit, 8000, 'SIGKILL').unref(); };
let quitting = false;
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => { quitting = true; for (const p of live) end(p); if (!live.size) process.exit(2); });

const run = ([name, cmd, argv], order) => new Promise((ok) => {
  const t = Date.now(); let text = ''; let err = ''; let late = false;
  const p = spawn(cmd, argv, { detached: true, env: { ...process.env, DO_NOT_TRACK: '1', IMPECCABLE_NO_UPDATE_CHECK: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  live.add(p);
  const timer = setTimeout(() => { late = true; end(p); }, LIMIT * 1000);
  p.stdout.on('data', (d) => { text += d; }); p.stderr.on('data', (d) => { err += d; });
  p.on('error', (e) => { err += e.message; });
  p.on('close', (code) => {
    clearTimeout(timer); live.delete(p);
    // impeccable detect だけは、指摘ありが 2、検査できないが 1
    const bad = name === 'impeccable detect' ? 2 : 1;
    let level = code === 0 ? 0 : code === bad ? 1 : 2;
    if (level === 1 && bad === 1 && !text.trim()) level = 2; // 指摘を 1 つも出さずに 1 で終わったら、道具が落ちている
    if (late) { level = 2; err += `\n${LIMIT} 秒で終わらないので止めた`; }
    if (name === 'DESIGN.md lint' && level < 2) {
      // lint は濃さの差の不足を warning にとどめて 0 で終わるので、こちらで「直すもの」に上げる
      try {
        const list = JSON.parse(text).findings.filter((f) => f.severity !== 'info');
        if (list.some((f) => /contrast ratio/.test(f.message))) level = 1;
        text = list.map((f) => `  ${f.severity === 'error' ? 'FAIL' : 'WARN'} ${f.rule}  ${f.path ?? ''} ${f.message}`).join('\n');
      } catch { level = 2; err += '\nlint の出力を読めない'; }
    }
    ok({ order, name, level, text: [text.trimEnd(), level === 2 || (level && !text.trim()) ? err.trim() : ''].filter(Boolean).join('\n'), sec: ((Date.now() - t) / 1000).toFixed(1) });
  });
});
// Chrome を起こすものがあるので、同時に 2 つまで
const results = []; const queue = jobs.map((j, i) => [j, i]);
await Promise.all([0, 1].map(async () => { for (let j; !quitting && (j = queue.shift());) results.push(await run(...j)); }));
if (quitting) process.exit(2);
server?.close();

for (const r of results.sort((a, b) => a.order - b.order)) {
  console.log(`\n== ${r.name}: ${['通った', '直すものがある', '検査できなかった'][r.level]}（${r.sec} 秒）`);
  if (r.text) console.log(r.text);
}
for (const x of skipped) console.log(`\n== ${x}: ${process.cwd()}）`);
process.exit(Math.max(...results.map((r) => r.level)));
