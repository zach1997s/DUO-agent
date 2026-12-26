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
  let lastFinalText = '';
  const MAX_EVENTS = 2000;
  let softTimedOut = false;
  let cancelRequested = false;
  let done = false;
  let child: ChildProcess | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let cancelWatchdog: ReturnType<typeof setTimeout> | null = null;
  let finalKillTimer: ReturnType<typeof setTimeout> | null = null;
  let rl: ReturnType<typeof createInterface> | null = null;
  let logStream: ReturnType<typeof createWriteStream> | null = null;
  let resolveFn!: (r: TurnResult) => void;

  const startedAt = Date.now();
  mkdirSync(req.logDir, { recursive: true });
  // S6：turnId 只允许安全字符当文件名（防 `..\` 路径穿越）
  const fileBase = /^[A-Za-z0-9_-]{1,64}$/.test(turnId) ? turnId : randomUUID();
  const logFile = path.join(req.logDir, `${fileBase}.jsonl`);
  const stderrFile = path.join(req.logDir, `${fileBase}.stderr.txt`);

  const finish = (partial: Partial<TurnResult> & Pick<TurnResult, 'status'>) => {
    if (done) return;
    done = true;
    if (timer) clearTimeout(timer);
    if (cancelWatchdog) clearTimeout(cancelWatchdog);
    if (finalKillTimer) clearTimeout(finalKillTimer);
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
      // S6：异步 error（磁盘满/权限）不能变成 uncaughtException 把主进程打崩
      logStream.on('error', () => {
        logStream = null;
      });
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
          // S7：events 内存上限（原始日志仍全量落盘）；最终答案用 lastFinalText 兜底
          if (ev.kind === 'text' && ev.final) lastFinalText = ev.text;
          events.push(ev);
          if (events.length > MAX_EVENTS) {
            const i = events.findIndex((e) => e.kind !== 'session' && !(e.kind === 'text' && e.final));
            if (i >= 0) events.splice(i, 1);
            else events.shift();
          }
          try {
            opts.onEvent?.(ev);
          } catch {}
          // S9：适配器声明 finishOnFinal（如 WorkBuddy：result 已出但仍要 ~50s 才退出）
          if (ev.kind === 'text' && ev.final && adapter.finishOnFinal && !finalKillTimer) {
            finalKillTimer = setTimeout(() => {
              if (done) return;
              try {
                const pid = child?.pid;
                if (process.platform === 'win32' && pid) {
                  spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
                } else {
                  child?.kill();
                }
              } catch {}
              finish({ status: 'done', exitCode: 0, finalText: lastFinalText, sessionId: lastSessionId(events) });
            }, 1200);
          }
        }
      });
    }

    // stderr → 原样落文件（诊断用，不进事件流）；S6：内存里最多留 512KB
    const stderrChunks: string[] = [];
    let stderrBytes = 0;
    child.stderr?.on('data', (d: Buffer) => {
      if (stderrBytes >= 512 * 1024) return;
      const s = d.toString('utf8');
      stderrChunks.push(s);
      stderrBytes += s.length;
    });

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
      let finalText = lastFinalText;
      if (!finalText) {
        try {
          finalText = adapter.extractFinal(events);
        } catch {
          finalText = '';
        }
      }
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
    try {
      if (process.platform === 'win32') {
        const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        killer.on('error', () => {
          try {
            child?.kill();
          } catch {}
        });
      } else {
        child?.kill('SIGKILL');
      }
    } catch {
      try {
        child?.kill();
      } catch {}
    }
    // S6 兜底：先升级强杀（3s 后 child.kill），仍不关再于 8s 后强行收尾，避免永久占用成员槽位
    if (!cancelWatchdog) {
      cancelWatchdog = setTimeout(() => {
        if (done) return;
        try {
          child?.kill();
        } catch {}
        cancelWatchdog = setTimeout(() => {
          if (!done) finish({ status: 'cancelled' });
        }, 5000);
      }, 3000);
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
