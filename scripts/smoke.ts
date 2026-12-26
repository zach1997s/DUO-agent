// 真实冒烟：用内核跑一个成员的一轮对话（会真的调 CLI、消耗额度）
// 用法：node scripts/smoke.ts <memberId> "<prompt>" [--new]
//   --new  忽略已存 session，开新会话
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runTurn } from '../src/core/runner.ts';
import { SessionStore } from '../src/core/session-store.ts';
import type { MemberConfig, NormalizedEvent } from '../src/core/types.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const memberId = argv[0];
const isNew = argv.includes('--new');
const prompt = argv.slice(1).filter((a) => a !== '--new').join(' ').trim() || '只回复两个字：好的';

if (!memberId) {
  console.error('用法: node scripts/smoke.ts <memberId> "<prompt>" [--new]');
  process.exit(1);
}

const cfg = JSON.parse(readFileSync(path.join(root, 'config', 'members.json'), 'utf8'));
const member = (cfg.members as MemberConfig[]).find((m) => m.id === memberId);
if (!member) {
  console.error(`找不到成员 ${memberId}（可选: ${cfg.members.map((m: MemberConfig) => m.id).join(', ')}）`);
  process.exit(1);
}

const store = new SessionStore(path.join(root, 'data', 'sessions.json'));
const sessionId = isNew ? null : store.get(memberId);

console.log(`[smoke] member=${memberId} engine=${member.engine} session=${sessionId ?? '(新会话)'}`);
console.log(`[smoke] prompt=${prompt}`);

const h = runTurn(
  { member, prompt, sessionId, logDir: path.join(root, 'data', 'logs') },
  {
    onEvent(ev: NormalizedEvent) {
      if (ev.kind === 'session') console.log('[session]', ev.sessionId);
      else if (ev.kind === 'text' && !ev.partial) console.log('[text]', ev.text.slice(0, 200).replace(/\n/g, ' '));
      else if (ev.kind === 'tool_start') console.log('[tool]', ev.name);
      else if (ev.kind === 'status') console.log('[status]', ev.text);
      else if (ev.kind === 'error') console.log('[error]', ev.message.slice(0, 200));
    },
  },
);

const r = await h.promise;
if (r.sessionId && (r.status === 'done' || r.status === 'cancelled')) store.set(memberId, r.sessionId);

console.log(
  JSON.stringify(
    {
      status: r.status,
      exitCode: r.exitCode,
      sessionId: r.sessionId,
      finalText: r.finalText.slice(0, 500),
      durationMs: r.durationMs,
      error: r.error,
      logFile: r.logFile,
    },
    null,
    2,
  ),
);
process.exit(r.status === 'done' ? 0 : 1);
