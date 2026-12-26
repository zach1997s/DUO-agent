import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dshAdapter } from '../src/core/adapters/dsh.ts';
import { codexAdapter } from '../src/core/adapters/codex.ts';
import { doubaoAdapter } from '../src/core/adapters/doubao.ts';
import { workbuddyAdapter } from '../src/core/adapters/workbuddy.ts';
import type { NormalizedEvent } from '../src/core/types.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const fx = (name: string) => path.join(here, 'fixtures', name);

function parseFile(adapter: any, file: string): NormalizedEvent[] {
  const out: NormalizedEvent[] = [];
  for (const line of readFileSync(fx(file), 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const ev = adapter.parseLine(line);
    if (ev) out.push(ev);
  }
  return out;
}

const member = (engine: any, cwd = 'C:\\tmp\\ws') => ({ id: engine, name: engine, engine, cwd } as any);
const req = (m: any, o: any = {}) => ({ member: m, prompt: 'hi', logDir: 'C:\\tmp\\logs', ...o }) as any;

test('dsh: 真实 R1 日志 → 事件归一化 + 终局文本', () => {
  const evs = parseFile(dshAdapter, 'dsh_r1.jsonl');
  const kinds = new Set(evs.map((e) => e.kind));
  assert.ok(kinds.has('session'));
  assert.ok(kinds.has('thought'));
  assert.ok(kinds.has('tool_start'));
  assert.ok(kinds.has('tool_end'));
  assert.ok(kinds.has('text'));
  const sess = evs.find((e) => e.kind === 'session') as any;
  assert.match(sess.sessionId, /^session-/);
  const finalText = dshAdapter.extractFinal(evs);
  assert.ok(finalText.length > 0);
  // final 事件是最后一个 text(final=true)
  const lastFinal = [...evs].reverse().find((e: any) => e.kind === 'text' && e.final) as any;
  assert.equal(lastFinal.text, finalText);
});

test('dsh: 首轮/续跑的命令行（prompt 走 stdin，绝不进 argv）', () => {
  const m = member('dsh');
  const a1 = dshAdapter.buildInvocation(req(m));
  assert.equal(a1.command, 'cmd.exe');
  assert.deepEqual(a1.args.slice(0, 3), ['/c', 'dsh', '--profile']);
  assert.ok(a1.args.includes('--json'));
  assert.ok(a1.args.includes('--permission-mode'));
  assert.ok(a1.args.includes('--approval-policy'));
  assert.equal(a1.args[a1.args.length - 1], '-');
  assert.ok(!a1.args.includes('hi'));
  const a2 = dshAdapter.buildInvocation(req(m, { sessionId: 'session-abc' }));
  const i = a2.args.indexOf('--session-id');
  assert.ok(i > 0);
  assert.equal(a2.args[i + 1], 'session-abc');
  assert.equal(a2.args[a2.args.length - 1], '-');
});

test('codex: 真实 R1 日志 → session/工具/文本', () => {
  const evs = parseFile(codexAdapter, 'codex_r1.jsonl');
  const sess = evs.find((e) => e.kind === 'session') as any;
  assert.ok(sess && /^[0-9a-f-]{36}$/.test(sess.sessionId));
  assert.ok(evs.some((e) => e.kind === 'tool_start'));
  assert.ok(evs.some((e) => e.kind === 'tool_end'));
  assert.ok(evs.some((e) => e.kind === 'text' && (e as any).final));
  assert.ok(evs.some((e) => e.kind === 'usage'));
  assert.ok(codexAdapter.extractFinal(evs).length > 0);
});

test('codex: 命令必须带 unelevated + approval never；续跑用 exec resume', () => {
  const m = member('codex', 'D:\\ws\\codex');
  const a1 = codexAdapter.buildInvocation(req(m));
  assert.deepEqual(a1.args.slice(0, 2), ['exec', '-s']);
  assert.ok(a1.args.includes('windows.sandbox="unelevated"'));
  assert.ok(a1.args.includes('approval_policy="never"'));
  assert.ok(a1.args.includes('--skip-git-repo-check'));
  assert.equal(a1.args[a1.args.length - 1], '-');
  assert.equal(a1.cwd, 'D:\\ws\\codex');
  const a2 = codexAdapter.buildInvocation(req(m, { sessionId: 'abc-123' }));
  assert.deepEqual(a2.args.slice(0, 3), ['exec', 'resume', 'abc-123']);
  assert.ok(a2.args.includes('windows.sandbox="unelevated"'));
});

test('doubao: 真实工具调用日志 → session/tool_use/tool_result/result', () => {
  const evs = parseFile(doubaoAdapter, 'doubao_tool.jsonl');
  const sess = evs.find((e) => e.kind === 'session') as any;
  assert.equal(sess.sessionId, '38462182875992322');
  const ts = evs.find((e) => e.kind === 'tool_start') as any;
  assert.equal(ts.name, 'Write');
  const te = evs.find((e) => e.kind === 'tool_end') as any;
  assert.equal(te.ok, true);
  const finalText = doubaoAdapter.extractFinal(evs);
  assert.ok(finalText.includes('t_doubao_probe.txt'));
});

test('doubao: 命令行带 -C / -p - / stream-json / always_allow，续跑带 --resume', () => {
  const m = member('doubao', 'D:\\ws\\doubao');
  const a1 = doubaoAdapter.buildInvocation(req(m));
  assert.deepEqual(a1.args.slice(0, 4), ['-C', 'D:\\ws\\doubao', '-p', '-']);
  assert.ok(a1.args.includes('stream-json'));
  assert.ok(a1.args.includes('always_allow'));
  assert.ok(!a1.args.includes('--resume'));
  const a2 = doubaoAdapter.buildInvocation(req(m, { sessionId: 'sess-9' }));
  const i = a2.args.indexOf('--resume');
  assert.ok(i > 0 && a2.args[i + 1] === 'sess-9');
});

test('workbuddy: 真实样本（2.192.0）→ session / text / final', () => {
  const evs = parseFile(workbuddyAdapter, 'workbuddy_sample.jsonl');
  const sess = evs.find((e) => e.kind === 'session') as any;
  assert.ok(sess && /^[0-9a-f-]{36}$/.test(sess.sessionId));
  assert.ok(evs.some((e) => e.kind === 'text' && !(e as any).final));
  assert.equal(workbuddyAdapter.extractFinal(evs), '好');
});

test('workbuddy: 命令行（cmd /c codebuddy -p stream-json -y；续跑带 --resume）', () => {
  const m = member('workbuddy', 'D:\\ws\\wb');
  const a1 = workbuddyAdapter.buildInvocation(req(m));
  assert.equal(a1.command, 'cmd.exe');
  assert.equal(a1.args[0], '/c');
  assert.ok(a1.args.includes('-p'));
  assert.ok(a1.args.includes('--output-format') && a1.args.includes('stream-json'));
  assert.ok(a1.args.includes('--dangerously-skip-permissions'));
  assert.ok(!a1.args.includes('--resume'));
  const a2 = workbuddyAdapter.buildInvocation(req(m, { sessionId: 'sess-42' }));
  const i = a2.args.indexOf('--resume');
  assert.ok(i > 0 && a2.args[i + 1] === 'sess-42');
});
