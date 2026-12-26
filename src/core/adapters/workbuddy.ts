import type { Adapter, NormalizedEvent, TurnRequest } from '../types.ts';
import { safeParseJson } from '../types.ts';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

/**
 * WorkBuddy 成员（官方 WorkBuddy Code CLI：@tencent-ai/codebuddy-code，实测 2.192.0）
 * 登录：`codebuddy` 交互里 /login（Chinese Site）浏览器授权；或 CODEBUDDY_API_KEY
 * 调用：cmd /c codebuddy.cmd -p --output-format stream-json
 *        [--dangerously-skip-permissions | --permission-mode X] [--resume <session_id>]
 *        prompt 走 stdin
 * 事件（Claude Code 风格，实测）：
 *   system/init{session_id,...}、system/status、system/usage_update、
 *   assistant{message.content[]: text | thinking | tool_use}、user{tool_result}、
 *   result{subtype,is_error,result,session_id,duration_ms,...}
 */
let cachedExe: string | null = null;

export function resolveCodebuddyExe(): string {
  if (cachedExe) return cachedExe;
  const env = process.env.CODEBUDDY_CLI;
  if (env && existsSync(env)) return (cachedExe = env);
  try {
    const base = path.join(process.env.USERPROFILE || os.homedir(), '.workbuddy', 'binaries', 'node', 'versions');
    for (const v of readdirSync(base)) {
      const p = path.join(base, v, 'codebuddy.cmd');
      if (existsSync(p)) return (cachedExe = p);
    }
  } catch {}
  return 'codebuddy';
}

export const workbuddyAdapter: Adapter = {
  engine: 'workbuddy',
  // result 已输出即算完成（CLI 随后要 ~45-60s 才自行退出，实测）
  finishOnFinal: true,

  buildInvocation(req: TurnRequest) {
    const exe = req.member.exe ?? resolveCodebuddyExe();
    const args = ['/c', exe, '-p', '--output-format', 'stream-json'];
    // 非交互下要用工具必须由权限策略放行（-y 或 --permission-mode）
    if (req.member.permissionMode) args.push('--permission-mode', req.member.permissionMode);
    else args.push('--dangerously-skip-permissions');
    if (req.sessionId) args.push('--resume', req.sessionId);
    if (req.member.extraArgs?.length) args.push(...req.member.extraArgs);
    return { command: 'cmd.exe', args, cwd: req.member.cwd };
  },

  parseLine(line: string): NormalizedEvent | null {
    const o = safeParseJson(line);
    if (!o || typeof o !== 'object') return { kind: 'raw', text: line };
    switch (o.type) {
      case 'system':
        if (o.subtype === 'init' && o.session_id) return { kind: 'session', sessionId: String(o.session_id) };
        return null;
      case 'assistant': {
        const content = o.message?.content;
        if (Array.isArray(content)) {
          const text = content.find((c: any) => c?.type === 'text' && c.text);
          if (text) return { kind: 'text', text: String(text.text) };
          const think = content.find((c: any) => c?.type === 'thinking');
          if (think) return { kind: 'thought', text: String(think.thinking ?? '') };
          const tu = content.find((c: any) => c?.type === 'tool_use');
          if (tu) return { kind: 'tool_start', callId: tu.id ? String(tu.id) : undefined, name: String(tu.name ?? 'tool'), input: tu.input };
        }
        return null;
      }
      case 'user': {
        const content = o.message?.content;
        if (Array.isArray(content)) {
          const tr = content.find((c: any) => c?.type === 'tool_result');
          if (tr) return { kind: 'tool_end', callId: tr.tool_use_id ? String(tr.tool_use_id) : undefined, ok: !tr.is_error };
        }
        return null;
      }
      case 'result':
        if (o.is_error) {
          const msg = typeof o.result === 'string' ? o.result : JSON.stringify(o.errors ?? o.subtype ?? 'error');
          return { kind: 'error', message: msg };
        }
        return { kind: 'text', text: String(o.result ?? ''), final: true };
      default:
        return null;
    }
  },

  extractFinal(events: NormalizedEvent[]): string {
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i];
      if (e.kind === 'text' && e.final) return e.text;
    }
    return '';
  },
};
