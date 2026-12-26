import test from 'node:test';
import assert from 'node:assert/strict';
import { parseMentions, stripMentions } from '../src/core/router.ts';

const members: any[] = [
  { id: 'dsh', name: 'dsh', engine: 'dsh', cwd: 'C:\\x' },
  { id: 'codex', name: 'codex', engine: 'codex', cwd: 'C:\\x' },
  { id: 'doubao', name: '豆包', engine: 'doubao', cwd: 'C:\\x' },
  { id: 'workbuddy', name: 'WorkBuddy', engine: 'workbuddy', cwd: 'C:\\x', enabled: false },
];

test('@dsh 定向一个成员', () => {
  const r = parseMentions('@dsh 你好', members);
  assert.deepEqual(r.targets.map((m) => m.id), ['dsh']);
  assert.equal(r.all, false);
});

test('@豆包 中文名命中 doubao', () => {
  const r = parseMentions('帮我看下 @豆包 这个', members);
  assert.deepEqual(r.targets.map((m) => m.id), ['doubao']);
});

test('@all 广播给所有已启用成员，未启用进 disabled', () => {
  const r = parseMentions('@all 报告一下', members);
  assert.equal(r.all, true);
  assert.deepEqual(r.targets.map((m) => m.id).sort(), ['codex', 'doubao', 'dsh']);
  assert.deepEqual(r.disabled.map((m) => m.id), ['workbuddy']);
});

test('@workbuddy 显式点名 → 进 disabled 不算 target', () => {
  const r = parseMentions('@workbuddy 帮个忙', members);
  assert.equal(r.targets.length, 0);
  assert.deepEqual(r.disabled.map((m) => m.id), ['workbuddy']);
});

test('无 @ / 未知 @xxx → 空 targets', () => {
  assert.equal(parseMentions('你好', members).targets.length, 0);
  assert.equal(parseMentions('@nobody hi', members).targets.length, 0);
});

test('多个 @ 去重', () => {
  const r = parseMentions('@dsh @dsh 再来 @codex', members);
  assert.deepEqual(r.targets.map((m) => m.id), ['dsh', 'codex']);
});


test('stripMentions：把 @提及 去掉再发给成员（防 dsh 误当子代理语法）', () => {
  assert.equal(stripMentions('各位晚上好@workbuddy @dsh @codex @doubao', members), '各位晚上好');
  assert.equal(stripMentions('@dsh 帮我看看这个', members), '帮我看看这个');
  assert.equal(stripMentions('@all 各自介绍一下自己', members), '各自介绍一下自己');
  assert.equal(stripMentions('联系 a@b.com 不是成员', members), '联系 a@b.com 不是成员');
  assert.equal(stripMentions('@dshx 未知提及保留', members), '@dshx 未知提及保留');
});
