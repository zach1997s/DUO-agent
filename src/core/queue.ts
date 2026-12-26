import { randomUUID } from 'node:crypto';
import type { NormalizedEvent, TurnRequest, TurnResult } from './types.ts';
import { runTurn, type RunOptions, type TurnHandle } from './runner.ts';

export interface QueueOptions {
  /** 全局并发上限，默认 4 */
  maxConcurrent?: number;
  /** 可注入执行器（测试用），默认 runTurn */
  run?: typeof runTurn;
}

export interface SubmitOptions {
  onEvent?: (ev: NormalizedEvent) => void;
  adapter?: RunOptions['adapter'];
  softTimeoutMs?: number;
}

export interface Submission {
  turnId: string;
  promise: Promise<TurnResult>;
  cancel: () => void;
}

interface Job {
  turnId: string;
  req: TurnRequest;
  opts: SubmitOptions;
  resolve: (r: TurnResult) => void;
  handle?: TurnHandle;
  cancelled: boolean;
}

/**
 * 调度队列：
 *  - 同一成员同一时刻最多 1 条 running（同成员 FIFO）
 *  - 不同成员可并行
 *  - 全局并发上限（默认 4）
 *  - 排队中被取消 → 直接返回 cancelled，不启动子进程
 */
export class Scheduler {
  private queue: Job[] = [];
  private runningByMember = new Map<string, Job>();
  private active = 0;
  private maxConcurrent: number;
  private run: typeof runTurn;

  constructor(options: QueueOptions = {}) {
    this.maxConcurrent = options.maxConcurrent ?? 4;
    this.run = options.run ?? runTurn;
  }

  submit(req: TurnRequest, opts: SubmitOptions = {}): Submission {
    const turnId = req.turnId ?? randomUUID();
    let resolveFn!: (r: TurnResult) => void;
    const promise = new Promise<TurnResult>((resolve) => {
      resolveFn = resolve;
    });
    const job: Job = { turnId, req: { ...req, turnId }, opts, resolve: resolveFn, cancelled: false };
    this.queue.push(job);
    this.pump();
    return {
      turnId,
      promise,
      cancel: () => this.cancelJob(job),
    };
  }

  /** 当前快照（测试/调试用） */
  stats() {
    return {
      active: this.active,
      queued: this.queue.length,
      runningMembers: [...this.runningByMember.keys()],
    };
  }

  private pump() {
    while (this.active < this.maxConcurrent) {
      const idx = this.queue.findIndex((j) => !this.runningByMember.has(j.req.member.id));
      if (idx === -1) break;
      const job = this.queue.splice(idx, 1)[0];
      if (job.cancelled) continue;
      this.start(job);
    }
  }

  private start(job: Job) {
    const memberId = job.req.member.id;
    this.runningByMember.set(memberId, job);
    this.active++;

    let handle: TurnHandle;
    try {
      handle = this.run(job.req, {
        onEvent: job.opts.onEvent,
        adapter: job.opts.adapter,
        softTimeoutMs: job.opts.softTimeoutMs,
      });
    } catch (e: any) {
      this.finishJob(job);
      job.resolve({
        turnId: job.turnId,
        status: 'failed',
        exitCode: null,
        sessionId: null,
        finalText: '',
        error: String(e?.message ?? e),
        softTimedOut: false,
        durationMs: 0,
        logFile: '',
        events: [],
        rawLineCount: 0,
      });
      return;
    }
    job.handle = handle;

    handle.promise.then(
      (res) => {
        this.finishJob(job);
        job.resolve(res);
      },
      (err) => {
        this.finishJob(job);
        job.resolve({
          turnId: job.turnId,
          status: 'failed',
          exitCode: null,
          sessionId: null,
          finalText: '',
          error: String(err?.message ?? err),
          softTimedOut: false,
          durationMs: 0,
          logFile: '',
          events: [],
          rawLineCount: 0,
        });
      },
    );
  }

  private finishJob(job: Job) {
    const memberId = job.req.member.id;
    if (this.runningByMember.get(memberId) === job) this.runningByMember.delete(memberId);
    this.active = Math.max(0, this.active - 1);
    this.pump();
  }

  private cancelJob(job: Job) {
    if (job.handle) {
      job.handle.cancel();
      return;
    }
    // 还在排队：直接取消
    const i = this.queue.indexOf(job);
    if (i >= 0) this.queue.splice(i, 1);
    job.cancelled = true;
    job.resolve({
      turnId: job.turnId,
      status: 'cancelled',
      exitCode: null,
      sessionId: null,
      finalText: '',
      softTimedOut: false,
      durationMs: 0,
      logFile: '',
      events: [],
      rawLineCount: 0,
    });
  }
}
