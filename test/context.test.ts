import test from 'node:test';
import assert from 'node:assert/strict';
import { withGroupContext } from '../src/core/context.ts';

test('withGroupContext：没有其他成员发言 → 原样返回', () => {
  assert.equal(withGroupContext('你好', []), '你好');
});

test('withGroupContext：附上最近 6 条（多出来的丢弃）并带标注', () => {
  const others = Array.from({ length: 8 }, (_, i) => ({ name: i % 2 ? 'codex' : '豆包', text: 'reply' + i }));
  const p = withGroupContext('问题', others);
  assert.match(p, /其他成员近期/);
  assert.ok(p.includes('reply7') && p.includes('reply2'));
  assert.ok(!p.includes('reply0') && !p.includes('reply1'));
  assert.ok(p.endsWith('【你收到的消息】\n问题'));
});

test('withGroupContext：长回复截断到 500 字、换行压成空格', () => {
  const p = withGroupContext('问', [{ name: 'codex', text: 'a\nb' + 'x'.repeat(800) }]);
  assert.ok(p.includes('- codex：a b'));
  const line = p.split('\n').find((l) => l.startsWith('- codex：'))!;
  assert.ok(line.length <= 10 + 500 + 8);
});
