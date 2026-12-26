// 调度台 S1 运行内核 —— 公共类型

export type EngineId = 'dsh' | 'codex' | 'doubao' | 'workbuddy' | 'custom';

export type NormalizedEvent =
  | { kind: 'session'; sessionId: string }
  | { kind: 'text'; text: string; final?: boolean; partial?: boolean }
  | { kind: 'thought'; text: string }
  | { kind: 'tool_start'; callId?: string; name: string; input?: unknown }
  | { kind: 'tool_end'; callId?: string; ok?: boolean; output?: string }
  | { kind: 'status'; text: string }
  | { kind: 'usage'; data: unknown }
  | { kind: 'error'; message: string }
  | { kind: 'raw'; text: string };

export interface MemberConfig {
  /** 成员 ID，如 dsh / codex / doubao / workbuddy */
  id: string;
  /** 显示名 */
  name: string;
  engine: EngineId;
  /** 成员专属持久工作目录（沙箱根） */
  cwd: string;
  /** 可执行文件绝对路径（不配则用适配器默认路径 / PATH） */
  exe?: string;
  /** 追加到命令行的额外参数（少用） */
  extraArgs?: string[];
  /** 可选权限模式（目前 doubao 适配器使用：ask_always|ask_risky|always_allow） */
  permissionMode?: string;
  /** 是否启用（默认 true；workbuddy 等未通成员设 false） */
  enabled?: boolean;
  /** 软截止毫秒（到点只提示不杀），默认 30 分钟 */
  softTimeoutMs?: number;
}

export interface TurnRequest {
  member: MemberConfig;
  prompt: string;
  /** 续跑用的原生会话 ID；null/缺省 = 新会话 */
  sessionId?: string | null;
  /** 原始事件日志目录（每 turn 一个 <turnId>.jsonl） */
  logDir: string;
  /** 可选的固定 turnId（不传则随机生成） */
  turnId?: string;
}

export type TurnStatus = 'done' | 'failed' | 'cancelled';

export interface TurnResult {
  turnId: string;
  status: TurnStatus;
  exitCode: number | null;
  sessionId: string | null;
  finalText: string;
  error?: string;
  /** 软截止是否触发过（仅提示，不杀进程） */
  softTimedOut: boolean;
  durationMs: number;
  /** 原始事件日志文件路径 */
  logFile: string;
  events: NormalizedEvent[];
  rawLineCount: number;
}

export interface Invocation {
  command: string;
  args: string[];
  cwd: string;
  env?: Record<string, string | undefined>;
}

export interface Adapter {
  engine: EngineId;
  /** 可选：收到 final 文本事件即视为完成（如 codebuddy 打印 result 后还要磨蹭 ~50s 才退出） */
  finishOnFinal?: boolean;
  /** 把一次 turn 变成具体命令行（prompt 一律走 stdin） */
  buildInvocation(req: TurnRequest): Invocation;
  /** 解析一行 stdout（非 JSON / 未知事件 → raw，不抛） */
  parseLine(line: string): NormalizedEvent | null;
  /** 从已归一化事件里取最终回答 */
  extractFinal(events: NormalizedEvent[]): string;
}

export const DEFAULT_SOFT_TIMEOUT_MS = 30 * 60 * 1000;

export function safeParseJson(line: string): any | null {
  const t = line.trim();
  if (!t.startsWith('{') && !t.startsWith('[')) return null;
  try {
    return JSON.parse(t);
  } catch {
    return null;
  }
}
