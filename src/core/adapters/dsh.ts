import type { Adapter, NormalizedEvent, TurnRequest } from '../types.ts';
import { safeParseJson } from '../types.ts';

/**
 * dsh（DeepSeek Harness 0.3.0-rc.5）
 * 实测事件：session / status / thinking / tool_call / tool_result / text / final
 * 调用：cmd /c dsh --profile headless --permission-mode workspace-write
 *            --approval-policy never --json [--session-id <id>] -   (prompt 走 stdin)
 */
export const dshAdapter: Adapter = {
  engine: 'dsh',

  buildInvocation(req: TurnRequest) {
    const legacy = ['--profile', 'headless', '--permission-mode', 'workspace-write', '--approval-policy', 'never', '--json'];
    const args = ['/c', req.member.exe ?? 'dsh', ...legacy, ...(req.member.extraArgs ?? [])];
    if (req.sessionId) args.push('--session-id', req.sessionId);
    args.push('-');
    return { command: 'cmd.exe', args, cwd: req.member.cwd };
  },

  parseLine(line: string): NormalizedEvent | null {
    const o = safeParseJson(line);
    if (!o || typeof o !== 'object') return { kind: 'raw', text: line };
    switch (o.type) {
      case 'session':
        return o.sessionId ? { kind: 'session', sessionId: String(o.sessionId) } : { kind: 'raw', text: line };
      case 'thinking':
        return { kind: 'thought', text: String(o.text ?? '') };
      case 'tool_call':
        return { kind: 'tool_start', callId: o.callId ? String(o.callId) : undefined, name: String(o.tool ?? 'tool'), input: o.input };
      case 'tool_result':
        return {
          kind: 'tool_end',
          callId: o.callId ? String(o.callId) : undefined,
          ok: o.status === 'completed',
          output: typeof o.result === 'string' ? o.result : o.result !== undefined ? JSON.stringify(o.result) : undefined,
        };
      case 'text':
        return { kind: 'text', text: String(o.text ?? '') };
      case 'final':
        return { kind: 'text', text: String(o.text ?? ''), final: true };
      case 'status':
        if (o.phase === 'step_end' && o.usage) return { kind: 'usage', data: o.usage };
        return null;
      default:
        return { kind: 'raw', text: line };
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
