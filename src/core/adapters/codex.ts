import type { Adapter, NormalizedEvent, TurnRequest } from '../types.ts';
import { safeParseJson } from '../types.ts';
import { existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

export const DEFAULT_CODEX_EXE = 'C:\\Users\\Lenovo\\AppData\\Local\\OpenAI\\Codex\\bin\\6345be12207e4cb0\\codex.exe';

/**
 * 解析 codex.exe 路径：Codex 桌面版更新会换 hash 目录（实测 6345be… → d4f3af…），
 * 所以不能把某个 hash 目录写死。优先 CODEX_EXE 环境变量 → <LOCALAPPDATA>/OpenAI/Codex/bin/<hash>/codex.exe（按修改时间最新）→ 旧默认值。
 */
export function resolveCodexExe(): string {
  const envExe = process.env.CODEX_EXE;
  if (envExe && existsSync(envExe)) return envExe;
  try {
    const base = path.join(process.env.LOCALAPPDATA || '', 'OpenAI', 'Codex', 'bin');
    const hits: { p: string; m: number }[] = [];
    for (const d of readdirSync(base, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const p = path.join(base, d.name, 'codex.exe');
      if (existsSync(p)) hits.push({ p, m: statSync(p).mtimeMs });
    }
    hits.sort((a, b) => b.m - a.m);
    if (hits.length) return hits[0].p;
  } catch {}
  return DEFAULT_CODEX_EXE;
}

/**
 * codex（codex-cli 0.179.0-alpha.5.1）
 * 实测事件：thread.started / turn.started / item.started|item.completed / turn.completed
 * 实测要点：
 *  - 本机必须 -c windows.sandbox="unelevated" -c approval_policy="never"（config 里 sandbox=elevated
 *    在非交互 exec 下起不了沙箱 helper：ShellExecuteExW: 5）
 *  - 首轮：exec -s workspace-write -C <cwd> --skip-git-repo-check --color never --json ...
 *  - 续跑：exec resume <thread_id> ...（无 -s/-C，cwd 用当前进程 cwd）
 */
export const codexAdapter: Adapter = {
  engine: 'codex',

  buildInvocation(req: TurnRequest) {
    const exe = req.member.exe ?? resolveCodexExe();
    const common = [
      '--skip-git-repo-check',
      '--json',
      '-c',
      'windows.sandbox="unelevated"',
      '-c',
      'approval_policy="never"',
    ];
    let args: string[];
    if (req.sessionId) {
      // 注意：resume 子命令不接受 --color（实测报 unknown argument）
      args = ['exec', 'resume', req.sessionId, ...common];
    } else {
      args = ['exec', '-s', 'workspace-write', '-C', req.member.cwd, '--color', 'never', ...common];
    }
    if (req.member.extraArgs?.length) args.push(...req.member.extraArgs);
    args.push('-');
    return { command: exe, args, cwd: req.member.cwd };
  },

  parseLine(line: string): NormalizedEvent | null {
    const o = safeParseJson(line);
    if (!o || typeof o !== 'object') return { kind: 'raw', text: line };
    switch (o.type) {
      case 'thread.started':
        return o.thread_id ? { kind: 'session', sessionId: String(o.thread_id) } : null;
      case 'turn.started':
        return null;
      case 'turn.completed':
        return o.usage ? { kind: 'usage', data: o.usage } : null;
      case 'item.started':
      case 'item.completed': {
        const it = o.item ?? {};
        switch (it.type) {
          case 'agent_message': {
            const text = String(it.text ?? '');
            const final = it.phase === 'final_answer';
            return { kind: 'text', text, final };
          }
          case 'command_execution':
            if (o.type === 'item.started') {
              return { kind: 'tool_start', callId: it.id, name: 'command', input: it.command };
            }
            return { kind: 'tool_end', callId: it.id, ok: it.exit_code === 0, output: String(it.aggregated_output ?? '') };
          case 'file_change':
            if (o.type === 'item.started') {
              return { kind: 'tool_start', callId: it.id, name: 'file_change', input: it.changes };
            }
            return { kind: 'tool_end', callId: it.id, ok: it.status === 'completed' };
          case 'error':
            return { kind: 'error', message: String(it.message ?? '') };
          default:
            return null;
        }
      }
      default:
        return { kind: 'raw', text: line };
    }
  },

  extractFinal(events: NormalizedEvent[]): string {
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i];
      if (e.kind === 'text' && e.final) return e.text;
    }
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i];
      if (e.kind === 'text') return e.text;
    }
    return '';
  },
};
