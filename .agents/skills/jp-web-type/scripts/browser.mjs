// Chrome を直接動かす部品。依存なし（Node 22+ と Chrome / Edge / Chromium）。
// この道具からは何も送らない。ただし、ページが使う資源（Web フォントなど）は読み、Chrome 自身も Google のサーバーと通信する。
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export function toUrl(target) {
  if (/^https?:/.test(target)) return target;
  if (!existsSync(resolve(target))) throw new Error(`ファイルが無い: ${target}`);
  return pathToFileURL(resolve(target)).href;
}

// 1 つの Chrome を起こし、work(open) を走らせて、必ず片付ける。open() は新しいタブを返す
export async function withBrowser(work) {
  if (typeof WebSocket === 'undefined') throw new Error('Node 22 以上が要る');
  const chrome = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/microsoft-edge-stable',
  ].find((p) => p && existsSync(p));
  if (!chrome) throw new Error('Chrome が見つからない。CHROME_PATH で指す');
  const profile = mkdtempSync(join(tmpdir(), 'design-check-'));
  // 本人のキーチェーン（Linux では鍵の保管庫）に触れさせない。触れると、画面に確認のダイアログが出ることがある
  const child = spawn(chrome, ['--headless=new', '--use-mock-keychain', '--password-store=basic', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-sync', '--hide-scrollbars', '--force-color-profile=srgb', 'about:blank'], { detached: true, stdio: ['ignore', 'ignore', 'pipe'] });
  let stopping;
  const stop = () => (stopping ??= (async () => {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      const gone = new Promise((r) => child.once('exit', r));
      child.kill();
      const force = setTimeout(() => child.kill('SIGKILL'), 5000);
      await gone; clearTimeout(force);
    }
    // 本体が終わっても、子が少しのあいだ書き続ける。組ごと終わらせ、いなくなってから消す
    const group = (sig) => { try { return process.kill(-child.pid, sig); } catch { return false; } };
    if (child.pid) for (let i = 0; i < 40 && group('SIGKILL'); i++) await new Promise((r) => setTimeout(r, 50));
    rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  })());
  // 外から止められても、Chrome とプロフィールを残さない
  const quit = () => { stop().finally(() => process.exit(2)); };
  const SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'];
  for (const sig of SIGNALS) process.once(sig, quit);
  const dead = new Promise((_, no) => { child.once('error', no); child.once('exit', () => no(new Error('Chrome が途中で終わった'))); });
  dead.catch(() => {});
  try {
    const endpoint = await new Promise((ok, no) => {
      let buf = '';
      const timer = setTimeout(() => no(new Error('Chrome が 20 秒で起動しない')), 20000);
      dead.catch((e) => { clearTimeout(timer); no(e); });
      child.stderr.on('data', (d) => { buf += d; const m = /ws:\/\/\S+/.exec(buf); if (m) { clearTimeout(timer); ok(m[0]); } });
    });
    const ws = new WebSocket(endpoint);
    await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = () => no(new Error('Chrome につながらない')); });
    let id = 0; const waiting = new Map(); const listeners = new Map();
    ws.onmessage = ({ data }) => {
      const m = JSON.parse(data);
      if (m.id) { const w = waiting.get(m.id); waiting.delete(m.id); m.error ? w.no(new Error(m.error.message)) : w.ok(m.result); }
      else listeners.get(`${m.sessionId} ${m.method}`)?.(m.params);
    };
    const call = (method, params, sessionId) => new Promise((ok, no) => { waiting.set(++id, { ok, no }); ws.send(JSON.stringify({ id, method, params, sessionId })); });
    const open = async () => {
      // 別の窓にする。同じ窓の裏のタブだと、描画と IntersectionObserver が止まる
      const { targetId } = await call('Target.createTarget', { url: 'about:blank', newWindow: true });
      const { sessionId } = await call('Target.attachToTarget', { targetId, flatten: true });
      const send = (method, params = {}) => call(method, params, sessionId);
      for (const domain of ['Page', 'DOM', 'CSS', 'Network']) await send(`${domain}.enable`);
      await send('Emulation.setFocusEmulationEnabled', { enabled: true });
      const busy = new Set(); let lastNet = 0;
      const on = (name, fn) => listeners.set(`${sessionId} ${name}`, fn);
      // iframe の文書は待たない。別のサイトのものは、終わった知らせがこの窓に届かない
      const skip = (e) => e.type === 'EventSource' || (e.type === 'Document' && e.frameId !== targetId);
      on('Network.requestWillBeSent', (e) => { if (!skip(e) && !e.request.url.startsWith('data:')) busy.add(e.requestId); lastNet = Date.now(); });
      for (const name of ['loadingFinished', 'loadingFailed']) on(`Network.${name}`, (e) => { busy.delete(e.requestId); lastNet = Date.now(); });
      const evaluate = async (expression) => {
        const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
        if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
        return r.result.value;
      };
      // 通信と DOM の変化が 0.5 秒止まるまで待つ。load のあと 2 秒は必ず見る。10 秒で打ち切り、落ち着いたかを返す
      const quiet = async (least) => {
        for (const start = Date.now(); Date.now() - start < 10000;) {
          const dom = await evaluate('performance.now() - window.__changed');
          if (Date.now() - start >= least && !busy.size && Date.now() - lastNet > 500 && dom > 500) return true;
          await new Promise((r) => setTimeout(r, 100));
        }
        return false;
      };
      // 戻り値は、落ち着いてから調べられたか
      const goto = async (url, width) => {
        await send('Emulation.setDeviceMetricsOverride', { width, height: width < 600 ? 844 : 900, deviceScaleFactor: 1, mobile: width < 600 });
        await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
        busy.clear();
        const loaded = new Promise((ok) => on('Page.loadEventFired', ok));
        const nav = await send('Page.navigate', { url });
        if (nav.errorText) throw new Error(`開けない: ${url} ${nav.errorText}`);
        let timer;
        await Promise.race([loaded, new Promise((_, no) => { timer = setTimeout(() => no(new Error(`30 秒で読み終わらない: ${url}`)), 30000); })]);
        clearTimeout(timer);
        const status = await evaluate("performance.getEntriesByType('navigation')[0]?.responseStatus ?? 200");
        if (status >= 400) throw new Error(`${status} が返った: ${url}`);
        await evaluate(`window.__changed = performance.now(); new MutationObserver(() => { window.__changed = performance.now(); }).observe(document, { childList: true, subtree: true, characterData: true }); document.fonts.ready.then(() => 1)`);
        let calm = await quiet(2000);
        for (let i = 0, height = 0; i < 3; i++) {
          const now = await evaluate(`(${sweep})()`);
          calm = await quiet(0) && calm;
          if (now === height) break;
          height = now;
        }
        return calm;
      };
      return { send, evaluate, goto };
    };
    return await Promise.race([work(open), dead]);
  } finally {
    for (const sig of SIGNALS) process.off(sig, quit);
    await stop();
  }
}

// ページの中で動く。一番下まで見てから上に戻る。途中で見えた文字を window.__seen に覚え、ページの高さを返す
async function sweep() {
  const seen = (window.__seen ??= new WeakSet());
  const root = document.scrollingElement ?? document.documentElement;
  const mark = () => {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let n; (n = walker.nextNode());) if (n.data.trim() && !seen.has(n.parentElement) && n.parentElement.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) seen.add(n.parentElement);
  };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  for (let y = 0, i = 0; i < 60; i++, y += innerHeight * 0.8) {
    window.scrollTo({ top: y, behavior: 'instant' });
    await wait(80); mark();
    if (y + innerHeight >= root.scrollHeight) break;
  }
  window.scrollTo({ top: 0, behavior: 'instant' });
  const moving = document.getAnimations().filter((a) => a.effect?.getComputedTiming().endTime < 5000);
  await Promise.race([Promise.allSettled(moving.map((a) => a.finished)), wait(2000)]);
  mark();
  return root.scrollHeight;
}
