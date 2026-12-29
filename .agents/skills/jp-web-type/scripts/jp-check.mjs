#!/usr/bin/env node
// jp-check: 日本語ページの組版と崩れを、実際に描画して検査する。依存なし（Node 22+ と Chrome / Edge / Chromium）。
//   node jp-check.mjs <file.html | http://localhost:PORT/...> [--out DIR] [--widths 1440,390] [--extra 320,768,1024] [--json] [--allow-mincho]
//   読み込みの 2 秒後まで待ち、一番下までスクロールしてから調べる。それより遅れて始まる変化は見ない
//   --widths は画像も撮る幅。--extra は機械の検査だけをする幅（--extra none で省く）
// 終了コード: 0 = FAIL なし / 1 = FAIL あり / 2 = 検査できなかった
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { toUrl, withBrowser } from './browser.mjs';

const args = process.argv.slice(2);
const opt = (name, fallback) => { const i = args.indexOf(name); return i < 0 ? fallback : args.splice(i, 2)[1]; };
const flag = (name) => { const i = args.indexOf(name); if (i < 0) return false; args.splice(i, 1); return true; };
const nums = (v) => (!v || v === 'none' ? [] : v.split(',').map(Number));
const out = opt('--out', null);
const widths = nums(opt('--widths', '1440,390'));
const extra = nums(opt('--extra', '320,768,1024')).filter((w) => !widths.includes(w));
const json = flag('--json');
const allowMincho = flag('--allow-mincho');
const target = args.find((a) => !a.startsWith('--'));
const die = (msg) => { console.error(`jp-check: ${msg}`); process.exit(2); };
if (!target || args.length > 1 || !widths.length || [...widths, ...extra].some((w) => !(w >= 240 && w <= 4096))) die('usage: jp-check.mjs <file|url> [--out DIR] [--widths 1440,390] [--extra 320,768,1024] [--json] [--allow-mincho]');

// ページの中で動く。描画された行の箱から判定する。
function inspect() {
  const JP = /[\u3040-\u30ff\u3400-\u9fff]/;
  const NO_START = /^[、。，．・：；？！ー」』）】〕〉》ぁぃぅぇぉっゃゅょゎァィゥェォッャュョヮ々]/;
  const NO_END = /[「『（【〔〈《]$/;
  const seg = new Intl.Segmenter('ja', { granularity: 'word' });
  const found = [];
  const add = (level, rule, el, detail) => found.push({ level, rule, where: label(el), detail });
  const label = (el) => {
    const cls = typeof el.className === 'string' && el.className.trim() ? `.${el.className.trim().split(/\s+/)[0]}` : '';
    return `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}${cls} 「${el.textContent.trim().replace(/\s+/g, ' ').slice(0, 24)}」`;
  };
  const blockOf = (el) => { while (el && /^(inline|contents)$/.test(getComputedStyle(el).display)) el = el.parentElement; return el; };

  // 文字を持つブロックごとに、文字と行の位置を集める
  const blocks = new Map(); const hidden = [];
  const told = new Map(); // 同じ段落の同じ指摘は 1 回だけ
  const once = (level, rule, block, el, detail) => { const k = rule + detail; if (!told.has(block)) told.set(block, new Set()); if (!told.get(block).has(k)) { told.get(block).add(k); add(level, rule, el, detail); } };
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node; (node = walker.nextNode());) {
    const parent = node.parentElement;
    if (!node.data.trim() || !parent || parent.closest('script,style,noscript,svg,[aria-hidden="true"]')) continue;
    const css = getComputedStyle(parent);
    if (!parent.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) && !window.__seen?.has(parent)) {
      if (parent.checkVisibility() && parent.getBoundingClientRect().width > 1) hidden.push(parent);
      continue;
    }
    const block = blockOf(parent);
    if (!block) continue;
    // 大きさと斜体は、段落の中の一部だけのこともあるので、文字ごとに見る。ルビと上付き・下付きは小さくてよい
    if (JP.test(node.data) && parent.getBoundingClientRect().width > 1) {
      const px = parseFloat(css.fontSize);
      if (px < 12 && !parent.closest('rt,rp,sup,sub')) once('FAIL', 'small-text', block, parent, `${px}px。日本語は 12px 未満にしない`);
      if (css.fontStyle !== 'normal') once('FAIL', 'jp-italic', block, parent, '和文に斜体。和文フォントに斜体は無く、機械的に傾く');
    }
    if (!blocks.has(block)) blocks.set(block, []);
    const chars = blocks.get(block);
    const range = document.createRange();
    let afterSpace = false;
    for (let i = 0; i < node.data.length; i++) {
      range.setStart(node, i); range.setEnd(node, i + 1);
      const r = range.getClientRects()[0];
      if (r && (r.width > 0 || /\S/.test(node.data[i])) && r.height > 1) chars.push({ c: node.data[i], top: r.top, bottom: r.bottom, left: r.left, right: r.right, size: parseFloat(getComputedStyle(parent).fontSize), afterSpace });
      afterSpace = /\s/.test(node.data[i]); // 行末の空白は幅 0 で落ちるので、覚えておく
    }
  }

  for (const [el, chars] of blocks) {
    const text = chars.map((x) => x.c).join('');
    for (let i = 1; i < chars.length; i++) {
      const [a, b] = [chars[i - 1], chars[i]];
      if (/[A-Za-z]/.test(a.c) && /[A-Za-z]/.test(b.c) && !b.afterSpace && b.top >= a.bottom - 1 && b.left < a.left) add('FAIL', 'split-latin', el, `英単語が途中で割れる: …${text.slice(Math.max(0, i - 6), i)}／${text.slice(i, i + 6)}…`);
    }
    if (!JP.test(text)) continue;
    const css = getComputedStyle(el);
    const size = parseFloat(css.fontSize);
    const heading = /^H[1-6]$/.test(el.tagName) || size >= 24;
    const lines = [];
    for (const ch of chars) {
      const last = lines.at(-1);
      const mid = (ch.top + ch.bottom) / 2;
      if (last && mid > last.top && mid < last.bottom && ch.left >= last.right - ch.size) { last.text += ch.c; last.right = Math.max(last.right, ch.right); last.top = Math.min(last.top, ch.top); last.bottom = Math.max(last.bottom, ch.bottom); }
      else lines.push({ text: ch.c, top: ch.top, bottom: ch.bottom, left: ch.left, right: ch.right });
    }
    const jpCount = [...text].filter((c) => JP.test(c)).length;
    const prose = !heading && jpCount >= 40;

    if (prose && size >= 12 && size < 15) add('WARN', 'small-body', el, `本文が ${size}px。15px 以上にする`);
    const track = parseFloat(css.letterSpacing) / size || 0;
    if (!heading && track < -0.005) add('FAIL', 'jp-negative-tracking', el, `字間 ${track.toFixed(3)}em。本文の和文は詰めない`);
    if (heading && track < -0.03) add('WARN', 'jp-tight-heading', el, `見出しの字間 ${track.toFixed(3)}em。和文は -0.03em まで`);
    if (!heading && track > 0.12) add('WARN', 'jp-wide-tracking', el, `字間 ${track.toFixed(3)}em`);

    if (lines.length < 2) continue;
    const leading = parseFloat(css.lineHeight) / size;
    if (Number.isFinite(leading)) {
      if (prose && leading < 1.6) add('FAIL', 'tight-leading', el, `本文の行間 ${leading.toFixed(2)}。1.7〜2.0 にする`);
      if (heading && leading < 1.25) add('WARN', 'tight-heading-leading', el, `折り返す見出しの行間 ${leading.toFixed(2)}。1.3 以上にする`);
    }
    const longest = Math.max(...lines.map((l) => (l.right - l.left) / size));
    if (prose && longest > 45) add('WARN', 'long-measure', el, `1 行が全角 ${Math.round(longest)} 字ぶん。40 字前後まで`);

    const bounds = new Set(); let pos = 0;
    for (const s of seg.segment(text)) { bounds.add(pos); pos += s.segment.length; }
    pos = 0;
    lines.forEach((line, i) => {
      const t = line.text.trim();
      if (i > 0 && NO_START.test(t)) add('FAIL', 'kinsoku', el, `行頭に「${t[0]}」（${i + 1} 行目）`);
      if (i > 0 && /^[—―–…]/.test(t)) add('WARN', 'leading-dash', el, `行頭に「${t[0]}」（${i + 1} 行目）`);
      if (i < lines.length - 1 && NO_END.test(t)) add('FAIL', 'kinsoku', el, `行末に「${t.at(-1)}」（${i + 1} 行目）`);
      if (i > 0 && heading && !bounds.has(pos) && JP.test(t[0])) add('WARN', 'broken-word', el, `見出しが語の途中で折れる: …${lines[i - 1].text.trim().slice(-5)}／${t.slice(0, 5)}…`);
      pos += line.text.length;
    });
    const tail = lines.at(-1).text.trim().replace(/[、。！？」）]/g, '');
    if (tail.length <= 2 && JP.test(tail)) add('WARN', 'orphan', el, `最後の行が「${lines.at(-1).text.trim()}」だけ`);
  }

  const root = document.documentElement;
  if (!/^ja\b/i.test(root.lang)) add('FAIL', 'lang', root, `html の lang が "${root.lang}"。ja にしないと、漢字が中国語の字形になることがある`);
  if (!/width\s*=\s*device-width/.test(document.querySelector('meta[name="viewport" i]')?.content ?? '')) add('FAIL', 'viewport', root, 'viewport の meta が無い。スマホで縮んで表示される: <meta name="viewport" content="width=device-width, initial-scale=1">');
  if (hidden.length) add('WARN', 'hidden-text', hidden[0], `一番下まで見ても現れない文字が ${hidden.length} か所。開いたり触れたりして出るものなら、よい`);
  if (root.scrollWidth - root.clientWidth > 1) {
    const wide = [...document.body.querySelectorAll('*')].filter((e) => e.getBoundingClientRect().right > root.clientWidth + 1).at(-1) ?? root;
    add('FAIL', 'overflow-x', wide, `横に ${root.scrollWidth - root.clientWidth}px はみ出す`);
  }
  // 使われた書体を調べる相手に印を付ける
  let n = 0;
  for (const el of blocks.keys()) if (JP.test(el.textContent)) el.setAttribute('data-jp-check', String(n++));
  return { found, blocks: n };
}

// 意地悪な題: 並んだ項目の先頭の見出しを、ありえる長さの題に替えて、崩れるかを見る
function stress() {
  const LONG = 'AIエージェントと過ごした三ヶ月で分かった、コーディングから業務自動化、自律エージェントの運用までの実践録（claude-code-orchestration-playbook 前編）';
  const groups = new Map();
  for (const h of document.querySelectorAll('h2,h3,h4')) {
    const item = h.closest('li,article,[class]:not(body):not(main)') ?? h.parentElement;
    const key = `${h.tagName} ${item.parentElement?.className} ${item.tagName}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(h);
  }
  const root = document.documentElement; const before = root.scrollWidth - root.clientWidth;
  const found = [];
  for (const all of groups.values()) {
    // 製品名のような欧文だけの見出しは、長い題にならないので替えない
    const hs = all.filter((x) => /[\u3040-\u30ff\u3400-\u9fff]/.test(x.textContent));
    if (all.length < 2 || !hs.length) continue;
    const h = hs[0]; const name = h.textContent.trim().slice(0, 20);
    const deep = h.querySelector('a') ?? h; const old = [...deep.childNodes];
    deep.replaceChildren(LONG);
    const over = root.scrollWidth - root.clientWidth;
    const css = getComputedStyle(h);
    if (over > Math.max(1, before)) found.push({ level: 'FAIL', rule: 'stress-overflow', where: `${h.tagName.toLowerCase()} 「${name}」`, detail: `長い題にすると、横に ${over}px はみ出す` });
    else if (h.scrollWidth - h.clientWidth > 1 && css.textOverflow !== 'ellipsis') found.push({ level: 'FAIL', rule: 'stress-overflow', where: `${h.tagName.toLowerCase()} 「${name}」`, detail: `長い題にすると、枠から ${h.scrollWidth - h.clientWidth}px はみ出すか、切れる` });
    deep.replaceChildren(...old);
  }
  return found;
}

// Tab で選んだときの見た目の変わり方を、画像で測る。3:1 以上に変わった画素が、太さ 2px の枠ぶんに届くかを見る
const RING_MAX = 60;
async function focusRings({ send, evaluate }, open) {
  const kinds = await evaluate(`(() => {
    // ページの CSP に止められない入れ方。動く canvas と動画は、比べる邪魔になるので隠す
    const sheet = new CSSStyleSheet();
    sheet.replaceSync('*,*::before,*::after{transition:none!important;animation:none!important;caret-color:transparent!important}canvas,video{visibility:hidden!important}');
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    const look = (e) => { const c = getComputedStyle(e); return [c.outline, c.outlineOffset, c.boxShadow, c.border, c.backgroundColor, c.color, c.textDecoration].join(); };
    const behind = (e) => { for (; e; e = e.parentElement) { const c = getComputedStyle(e); if (c.backgroundImage !== 'none' || !/^rgba\\(.*, 0\\)$/.test(c.backgroundColor)) return c.backgroundImage + c.backgroundColor; } return ''; };
    // 選ぶ前とあとの見た目が同じ組は、1 つだけ見る
    const seen = new Set();
    window.__f = [...document.querySelectorAll('a[href],button,input,select,textarea,summary,[tabindex]:not([tabindex="-1"])')].filter((e) => {
      if (e.disabled || !e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) || e.getBoundingClientRect().width <= 1) return false;
      const before = look(e); e.focus({ focusVisible: true, preventScroll: true });
      const k = [e.tagName, e.className, e.parentElement.className, e.closest('section,header,footer,nav')?.className, before, look(e), behind(e.parentElement)].join('|');
      e.blur();
      return !seen.has(k) && seen.add(k);
    });
    return window.__f.length; })()`);
  // 画像は空のタブで比べる（ページの中だと、CSP に止められることがある）
  const { evaluate: compare } = await open();
  await compare(`window.__diff = ${changed}`);
  const found = [];
  const shot = async () => (await send('Page.captureScreenshot', { format: 'png' })).data;
  for (let i = 0; i < Math.min(kinds, RING_MAX); i++) {
    const { name, need } = await evaluate(`(() => { document.activeElement?.blur(); const e = window.__f[${i}]; e.scrollIntoView({ block: 'center', behavior: 'instant' }); const r = e.getBoundingClientRect(); return { need: 4 * (r.width + r.height), name: (e.textContent.trim() || e.getAttribute('aria-label') || e.tagName).slice(0, 24) }; })()`);
    const plain = await shot();
    await evaluate(`window.__f[${i}].focus({ focusVisible: true, preventScroll: true })`);
    const lit = await shot();
    const got = plain === lit ? 0 : await compare(`window.__diff('${plain}', '${lit}')`);
    if (got < need * 0.1) found.push({ level: 'FAIL', rule: 'focus-invisible', where: `「${name}」`, detail: 'Tab で選んでも、見た目がほとんど変わらない。枠の色を背景と変える' });
    else if (got < need) found.push({ level: 'WARN', rule: 'focus-weak', where: `「${name}」`, detail: `Tab で選んだ印が弱い（太さ 2px の枠の ${Math.round(100 * got / need)}%）` });
  }
  if (kinds > RING_MAX) found.push({ level: 'WARN', rule: 'focus-limit', where: 'ページ全体', detail: `押せるものが ${kinds} 種類ある。Tab の枠は先頭の ${RING_MAX} 種類だけ見た` });
  return found;
}

// 2 枚の画像で、3:1 以上に変わった画素の数
async function changed(a, b) {
  const px = async (d) => { const m = await createImageBitmap(await (await fetch(`data:image/png;base64,${d}`)).blob()); const c = new OffscreenCanvas(m.width, m.height).getContext('2d'); c.drawImage(m, 0, 0); return c.getImageData(0, 0, m.width, m.height).data; };
  const lin = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
  const lum = (d, i) => 0.2126 * lin(d[i]) + 0.7152 * lin(d[i + 1]) + 0.0722 * lin(d[i + 2]);
  const [p, q] = [await px(a), await px(b)]; let n = 0;
  for (let i = 0; i < p.length; i += 4) if (p[i] !== q[i] || p[i + 1] !== q[i + 1] || p[i + 2] !== q[i + 2]) { const [x, y] = [lum(p, i), lum(q, i)]; if ((Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05) >= 3) n++; }
  return n;
}

async function checkAt(open, url, width, main) {
  const tab = await open(); const { send, evaluate, goto } = tab;
  const calm = await goto(url, width);
  const { found, blocks } = await evaluate(`(${inspect})()`);
  if (!calm) found.push({ level: 'WARN', rule: 'not-settled', where: 'ページ全体', detail: '10 秒待っても通信か中身の変化が止まらない。途中の状態を調べた' });
  if (!blocks) throw new Error('日本語の文字が 1 つも描画されていない');
  const fonts = {};
  if (main) {
    const { root } = await send('DOM.getDocument', { depth: 0 });
    const { nodeIds } = await send('DOM.querySelectorAll', { nodeId: root.nodeId, selector: '[data-jp-check]' });
    for (const nodeId of nodeIds) for (const f of (await send('CSS.getPlatformFontsForNode', { nodeId })).fonts) fonts[f.familyName] = (fonts[f.familyName] ?? 0) + f.glyphCount;
    for (const name of Object.keys(fonts)) {
      if (/mincho|明朝|serif (jp|cjk)|noto serif|yumin|song|宋/i.test(name) && !allowMincho) found.push({ level: 'FAIL', rule: 'mincho', where: name, detail: `明朝体が ${fonts[name]} 字に使われている` });
      if (/PingFang (SC|TC|HK)|Heiti|YaHei|JhengHei|CJK (SC|TC|HK|KR)|Sans (SC|TC|HK|KR)/i.test(name)) found.push({ level: 'FAIL', rule: 'non-jp-glyphs', where: name, detail: `日本語以外の漢字の書体が ${fonts[name]} 字に使われている` });
    }
  }
  let shot = null;
  if (out && main) {
    mkdirSync(out, { recursive: true });
    const { cssContentSize } = await send('Page.getLayoutMetrics');
    const { data } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip: { x: 0, y: 0, width, height: Math.min(cssContentSize.height, 12000), scale: 1 } });
    shot = join(out, `${width}.png`);
    writeFileSync(shot, Buffer.from(data, 'base64'));
    if (cssContentSize.height > 12000) found.push({ level: 'WARN', rule: 'shot-cut', where: 'ページ全体', detail: `画像は上から 12000px まで（全体は ${Math.round(cssContentSize.height)}px）` });
  }
  found.push(...await evaluate(`(${stress})()`));
  if (main && width === Math.max(...widths)) found.push(...await focusRings(tab, open));
  // 中間の幅では、崩れだけを出す。大きさや字間は、画像を撮る幅で見ている
  const BROKEN = new Set(['overflow-x', 'split-latin', 'stress-overflow', 'kinsoku', 'not-settled']);
  return { width, found: main ? found : found.filter((f) => BROKEN.has(f.rule)), fonts, shot };
}

let url; let results;
try {
  url = toUrl(target);
  // 幅ごとに窓を分けて、並べて調べる
  results = await withBrowser((open) => Promise.all([...widths.map((w) => checkAt(open, url, w, true)), ...extra.map((w) => checkAt(open, url, w, false))]));
} catch (e) { die(e.message); }

const fails = results.flatMap((r) => r.found).filter((f) => f.level === 'FAIL').length;
if (json) console.log(JSON.stringify({ url, fails, results }, null, 2));
else {
  for (const r of results) {
    console.log(`\n幅 ${r.width}  書体: ${Object.entries(r.fonts).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}(${v})`).join('、')}${r.shot ? `  画像: ${r.shot}` : ''}`);
    for (const f of r.found) console.log(`  ${f.level} ${f.rule}  ${f.where}\n       ${f.detail}`);
    if (!r.found.length) console.log('  指摘なし');
  }
  console.log(`\nFAIL ${fails} 件、WARN ${results.flatMap((r) => r.found).length - fails} 件`);
}
process.exit(fails ? 1 : 0);
