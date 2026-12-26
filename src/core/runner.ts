import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createWriteStream, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { getAdapter } from './adapters/index.ts';
import type { Adapter, NormalizedEvent, TurnRequest, TurnResult } from './types.ts';
import { DEFAULT_SOFT_TIMEOUT_MS } from './types.ts';

export interface RunOptions {
  /** 测试/扩展可注入适配器，默认按 member.engine 取 */
  adapter?: Adapter;
  /** 每个归一化事件回调（SSE 前身） */
  onEvent?: (ev: NormalizedEvent) => void;
  /** 覆盖成员的软截止毫秒 */
  softTimeoutMs?: number;
}

export interface TurnHandle {
  turnId: string;
  promise: Promise<TurnResult>;
  cancel: () => void;
  isDone: () => boolean;
}

/**
 * 一次 turn = 起一个短命子进程（prompt 走 stdin），逐行读 stdout → 归一化事件，
 * 原始 stdout 落 JSONL / stderr 落文本；支持软截止（只提示）与取消（taskkill /T /F）。
 */
export function runTurn(req: TurnRequest, opts: RunOptions = {}): TurnHandle {
  const turnId = req.turnId ?? randomUUID();
  const events: NormalizedEvent[] = [];
  let rawLineCount = 0;
  let softTimedOut = false;
  let cancelRequested = false;
  let done = false;
  let child: ChildProcess | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let rl: ReturnType<typeof createInterface> | null = null;
  let logStream: ReturnType<typeof createWriteStream> | null = null;
  let resolveFn!: (r: TurnResult) => void;

  const startedAt = Date.now();
  mkdirSync(req.logDir, { recursive: true });
  const logFile = path.join(req.logDir, `${turnId}.jsonl`);
  const stderrFile = path.join(req.logDir, `${turnId}.stderr.txt`);

  const finish = (partial: Partial<TurnResult> & Pick<TurnResult, 'status'>) => {
    if (done) return;
    done = true;
    if (timer) clearTimeout(timer);
    try {
      rl?.close();
    } catch {}
    try {
      logStream?.end();
    } catch {}
    const result: TurnResult = {
      turnId,
      status: partial.status,
      exitCode: partial.exitCode ?? null,
      sessionId: partial.sessionId ?? lastSessionId(events),
      finalText: partial.finalText ?? '',
      error: partial.error,
      softTimedOut,
      durationMs: Date.now() - startedAt,
      logFile,
      events,
      rawLineCount,
    };
    resolveFn(result);
  };

  const promise = new Promise<TurnResult>((resolve) => {
    resolveFn = resolve;

    let adapter: Adapter;
    let inv;
    try {
      adapter = opts.adapter ?? getAdapter(req.member.engine);
      inv = adapter.buildInvocation(req);
    } catch (e: any) {
      finish({ status: 'failed', error: String(e?.message ?? e) });
      return;
    }

    try {
      logStream = createWriteStream(logFile, { flags: 'a', encoding: 'utf8' });
    } catch {
      logStream = null;
    }

    try {
      child = spawn(inv.command, inv.args, {
        cwd: inv.cwd,
        env: { ...process.env, ...inv.env },
        windowsHide: true,
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (e: any) {
      finish({ status: 'failed', error: `spawn 失败: ${e?.message ?? e}` });
      return;
    }

    // prompt 走 stdin（避免 argv 转义/长度问题）
    child.stdin?.on('error', () => {});
    try {
      child.stdin?.write(req.prompt, 'utf8');
      child.stdin?.end();
    } catch {}

    // stdout → 行 → 归一化事件
    if (child.stdout) {
      rl = createInterface({ input: child.stdout });
      rl.on('line', (line: string) => {
        rawLineCount++;
        try {
          logStream?.write(line + '\n');
        } catch {}
        let ev: NormalizedEvent | null = null;
        try {
          ev = adapter.parseLine(line);
        } catch {
          ev = { kind: 'raw', text: line };
        }
        if (ev) {
          events.push(ev);
          try {
            opts.onEvent?.(ev);
          } catch {}
        }
      });
    }

    // stderr → 原样落文件（诊断用，不进事件流）
    const stderrChunks: string[] = [];
    child.stderr?.on('data', (d: Buffer) => stderrChunks.push(d.toString('utf8')));

    // 软截止：只提示，不杀
    const timeoutMs = opts.softTimeoutMs ?? req.member.softTimeoutMs ?? DEFAULT_SOFT_TIMEOUT_MS;
    timer = setTimeout(() => {
      if (done) return;
      softTimedOut = true;
      const ev: NormalizedEvent = {
        kind: 'status',
        text: `soft-timeout: 已超过 ${Math.round(timeoutMs / 60000)} 分钟，任务仍在运行（可继续等或点取消）`,
      };
      events.push(ev);
      try {
        opts.onEvent?.(ev);
      } catch {}
    }, timeoutMs);

    child.on('error', (err: Error) => {
      try {
        writeFileSync(stderrFile, stderrChunks.join(''), 'utf8');
      } catch {}
      finish({ status: 'failed', error: `子进程错误: ${err.message}` });
    });

    child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      try {
        writeFileSync(stderrFile, stderrChunks.join(''), 'utf8');
      } catch {}
      const status = cancelRequested ? 'cancelled' : code === 0 ? 'done' : 'failed';
      let error: string | undefined;
      if (status === 'failed') {
        const tail = stderrChunks.join('').trim().split(/\r?\n/).filter(Boolean).slice(-3).join(' | ');
        error = `exit code ${code}${signal ? `, signal ${signal}` : ''}${tail ? ` — ${tail.slice(0, 300)}` : ''}`;
      }
      const finalText = adapter.extractFinal(events);
      finish({
        status,
        exitCode: code,
        finalText,
        error,
        sessionId: lastSessionId(events),
      });
    });
  });

  const cancel = () => {
    if (done) return;
    cancelRequested = true;
    const pid = child?.pid;
    if (!pid) {
      finish({ status: 'cancelled' });
      return;
    }
    if (process.platform === 'win32') {
      try {
        spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      } catch {
        try {
          child?.kill();
        } catch {}
      }
    } else {
      try {
        child?.kill('SIGKILL');
      } catch {}
    }
  };

  return { turnId, promise, cancel, isDone: () => done };
}

function lastSessionId(events: NormalizedEvent[]): string | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.kind === 'session') return e.sessionId;
  }
  return null;
}
