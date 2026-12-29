// テストの部品: 手元で配るサーバー、コマンドの実行、偽の npx
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const scripts = process.env.SCRIPTS_DIR ?? fileURLToPath(new URL('../scripts', import.meta.url)); // 直す前の版で流すときに差し替える
export const tool = (name) => join(scripts, name);
export const html = (body, head = '<meta name="viewport" content="width=device-width">') => `<!doctype html><html lang="ja"><head><meta charset="utf-8">${head}<title>t</title><style>body{margin:24px;font:16px/1.9 "Hiragino Sans","Noto Sans CJK JP",sans-serif}</style></head><body>${body}</body></html>`;

export function run(cmd, args = [], { cwd, env, signalAfter } = {}) {
  return new Promise((ok) => {
    const p = spawn(process.execPath, [cmd, ...args], { cwd, env: { ...process.env, ...env } });
    let out = ''; p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; });
    if (signalAfter) setTimeout(() => p.kill(signalAfter[0]), signalAfter[1]);
    p.on('close', (status, signal) => ok({ status, signal, out }));
  });
}

export async function serve(t, pages) {
  const s = createServer((q, r) => {
    const p = pages[decodeURIComponent(q.url)];
    if (typeof p === 'function') return p(q, r);
    r.writeHead(p ? 200 : 404, { 'content-type': 'text/html; charset=utf-8', ...p?.headers });
    r.end(p?.body ?? p ?? 'no');
  });
  await new Promise((ok) => s.listen(0, '127.0.0.1', ok));
  t.after(() => { s.closeAllConnections(); s.close(); });
  return `http://127.0.0.1:${s.address().port}`;
}

export function temp(t) {
  const d = mkdtempSync(join(tmpdir(), 'jpwt-test-'));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

// 通信せずに試すため、npx と impeccable を偽物に向ける。lint と detect の振る舞いは中身の JS で決める。
// HOME は替えない（本物の Chrome が、替えた HOME にキーチェーンを探しに行き、画面にダイアログが出る）
export function fakeTools(dir, { lint = 'console.log(JSON.stringify({ findings: [] }))', detect = '' } = {}) {
  const bin = join(dir, 'bin'); mkdirSync(bin, { recursive: true });
  const put = (name, js) => { writeFileSync(join(bin, name), `#!${process.execPath}\n${js}\n`); chmodSync(join(bin, name), 0o755); return join(bin, name); };
  put('npx', `if (process.argv.join(' ').includes('design.md@')) { ${lint} } else { ${detect} }`);
  return { PATH: `${bin}:${process.env.PATH}`, IMPECCABLE_BIN: put('impeccable', detect), FAKE_DIR: dir };
}
