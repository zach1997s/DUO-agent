import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPlannerPrompt, parsePlan, buildSummaryPrompt } from '../src/core/planner.ts';

const members = [
  { id: 'dsh', name: 'dsh' },
  { id: 'codex', name: 'codex' },
  { id: 'doubao', name: '豆包' },
  { id: 'workbuddy', name: 'WorkBuddy', enabled: false },
];

test('planner prompt：列出可用成员与目标，要求只输出 JSON', () => {
  const p = buildPlannerPrompt('调研 A 与 B 的差异', members);
  assert.match(p, /dsh/);
  assert.match(p, /codex/);
  assert.match(p, /豆包/);
  assert.ok(!p.includes('workbuddy'));
  assert.match(p, /调研 A 与 B 的差异/);
  assert.match(p, /JSON/);
});

test('parsePlan：裸 JSON → 通过', () => {
  const r = parsePlan('{"summary":"分工","assignments":[{"member":"dsh","task":"做A"},{"member":"codex","task":"做B"}]}', members);
  assert.equal(r.ok, true);
  assert.equal(r.plan!.assignments.length, 2);
  assert.equal(r.plan!.assignments[0].member, 'dsh');
  assert.equal(r.plan!.summary, '分工');
});

test('parsePlan：```json 代码块 + 前后闲话 → 仍能抽出', () => {
  const txt = '好的，计划如下：\n```json\n{"summary":"x","assignments":[{"member":"doubao","task":"写文案"}]}\n```\n完毕';
  const r = parsePlan(txt, members);
  assert.equal(r.ok, true);
  assert.equal(r.plan!.assignments[0].member, 'doubao');
});

test('parsePlan：成员写中文名也能映射回 id', () => {
  const r = parsePlan('{"assignments":[{"member":"豆包","task":"t"}]}', members);
  assert.equal(r.ok, true);
  assert.equal(r.plan!.assignments[0].member, 'doubao');
});

test('parsePlan：拒绝未启用/未知成员', () => {
  assert.equal(parsePlan('{"assignments":[{"member":"workbuddy","task":"t"}]}', members).ok, false);
  assert.equal(parsePlan('{"assignments":[{"member":"nobody","task":"t"}]}', members).ok, false);
});

test('parsePlan：拒绝超过 4 条 / 空任务 / 无 JSON', () => {
  const five = { assignments: [1, 2, 3, 4, 5].map((i) => ({ member: 'dsh', task: 't' + i })) };
  assert.equal(parsePlan(JSON.stringify(five), members).ok, false);
  assert.equal(parsePlan('{"assignments":[{"member":"dsh","task":"  "}]}', members).ok, false);
  assert.equal(parsePlan('没有 JSON 的废话', members).ok, false);
  assert.equal(parsePlan('{"assignments":[]}', members).ok, false);
});

test('buildSummaryPrompt：包含计划概述与各成员回执，无回执也不崩', () => {
  const p = buildSummaryPrompt('分工', [
    { memberName: 'dsh', task: '做A', body: 'A 的结论' },
    { memberName: 'codex', task: '做B', body: 'B 的结论' },
  ]);
  assert.match(p, /分工/);
  assert.match(p, /- dsh（任务：做A）/);
  assert.match(p, /A 的结论/);
  assert.match(p, /codex/);
  const p2 = buildSummaryPrompt('x', []);
  assert.match(p2, /各成员回执/);
});
