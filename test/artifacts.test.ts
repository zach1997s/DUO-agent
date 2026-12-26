import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { snapshotDir, diffSnapshots } from '../src/core/artifacts.ts';

test('snapshotDir + diffSnapshots：识别新增与修改，未变的排除', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'desk-art-'));
  writeFileSync(path.join(dir, 'a.txt'), 'hello');
  writeFileSync(path.join(dir, 'keep.txt'), 'same');
  const s1 = snapshotDir(dir);

  // 等 1ms 确保 mtime 不同（其实靠 size 变化也能识别）
  writeFileSync(path.join(dir, 'a.txt'), 'hello world');
  writeFileSync(path.join(dir, 'b.txt'), 'new');
  const s2 = snapshotDir(dir);

  const d = diffSnapshots(s1, s2).map((x) => path.basename(x.path)).sort();
  assert.deepEqual(d, ['a.txt', 'b.txt']);
});

test('snapshotDir：跳过 node_modules / .git', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'desk-art-'));
  mkdirSync(path.join(dir, 'node_modules'));
  writeFileSync(path.join(dir, 'node_modules', 'x.js'), 'x');
  mkdirSync(path.join(dir, '.git'));
  writeFileSync(path.join(dir, '.git', 'HEAD'), 'x');
  writeFileSync(path.join(dir, 'ok.txt'), 'x');
  const s = snapshotDir(dir);
  const names = [...s.values()].map((v) => path.basename(v.path));
  assert.deepEqual(names, ['ok.txt']);
});
