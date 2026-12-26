import type { Adapter, NormalizedEvent, TurnRequest } from '../types.ts';
import { safeParseJson } from '../types.ts';

export const DEFAULT_DOUBAO_EXE = 'C:\\Users\\Lenovo\\AppData\\Local\\doubao_cli\\app\\current\\doubao.exe';

/**
 * 豆包 Doubao CLI 2.41.1（已实测）
 * 调用：doubao -C <cwd> -p - --output-format stream-json
 *              [--permission-mode always_allow] [--resume <session_id>]   (prompt 走 stdin)
 * 实测事件：system(init) / assistant(text|tool_use) / user(tool_result) / stream_event / result
 * 注意：首次运行会拉 runtime（实测约 81 秒）；服务端偶发 internal_error，可重试。
 */
export const doubaoAdapter: Adapter = {
  engine: 'doubao',

  buildInvocation(req: TurnRequest) {
    const exe = req.member.exe ?? DEFAULT_DOUBAO_EXE;
    // S7：权限模式可配（默认 always_allow 保证 headless 可用；可用 member.permissionMode 或环境变量收紧）
    const permMode = req.member.permissionMode ?? process.env.DOUBAO_PERMISSION_MODE ?? 'always_allow';
    const args = ['-C', req.member.cwd, '-p', '-', '--output-format', 'stream-json', '--permission-mode', permMode];
    if (req.sessionId) args.push('--resume', req.sessionId);
    if (req.member.extraArgs?.length) args.push(...req.member.extraArgs);
    return { command: exe, args, cwd: req.member.cwd };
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
          // 一帧可能同时含文本与 tool_use；这里取首个有意义块（后续可扩展多块）
          for (const c of content) {
            if (c?.type === 'text' && c.text) return { kind: 'text', text: String(c.text) };
            if (c?.type === 'tool_use') {
              return { kind: 'tool_start', callId: c.id ? String(c.id) : undefined, name: String(c.name ?? 'tool'), input: c.input };
            }
          }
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
      case 'stream_event': {
        const d = o.event?.delta;
        if (d?.type === 'text_delta' && typeof d.text === 'string') return { kind: 'text', text: d.text, partial: true };
        return null;
      }
      case 'result':
        if (o.is_error) {
          const msg = typeof o.result === 'string' ? o.result : JSON.stringify(o.result ?? o.subtype ?? 'error');
          return { kind: 'error', message: msg };
        }
        // S6：result 可能是字符串，也可能是 {content} 对象
        const rt: any = o.result;
        const rtxt = typeof rt === 'string' ? rt : String(rt?.content ?? '');
        return { kind: 'text', text: rtxt, final: true };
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
