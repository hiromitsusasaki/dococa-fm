import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const at = (p) => fileURLToPath(new URL(p, import.meta.url));
const run = (file, ...rest) => spawnSync(process.execPath, [at('../scripts/jp-check.mjs'), file, '--json', ...rest], { encoding: 'utf8' });
const rules = (r) => new Set(JSON.parse(r.stdout).results.flatMap((x) => x.found.map((f) => f.rule)));

test('崩れたページでは、それぞれの規則が当たり、終了コードが 1 になる', () => {
  const r = run(at('bad.html'));
  assert.equal(r.status, 1, r.stderr);
  const got = rules(r);
  for (const rule of ['lang', 'overflow-x', 'small-text', 'small-body', 'tight-leading', 'jp-negative-tracking', 'jp-italic', 'kinsoku', 'broken-word', 'tight-heading-leading', 'mincho', 'split-latin', 'leading-dash']) assert.ok(got.has(rule), `${rule} が出ない: ${[...got]}`);
});
test('整ったページでは指摘が無く、終了コードが 0 になる', () => {
  const r = run(at('good.html'));
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual([...rules(r)], []);
});
test('明朝体は --allow-mincho で通る', () => assert.ok(!rules(run(at('bad.html'), '--allow-mincho')).has('mincho')));
test('開けないページは、合格にせず終了コード 2 にする', () => {
  assert.equal(run(at('none.html')).status, 2);
  assert.equal(run('http://127.0.0.1:9/').status, 2);
});
