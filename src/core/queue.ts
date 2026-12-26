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
  /** 真正拿到执行槽、启动子进程之前调用（此时读 session / 拍基线快照才是对的）；可 async */
  onStart?: () => void | Promise<void>;
  /** turn 结束（成功或失败）时、释放成员槽位之前调用（用于落 session / 产物 / 消息）；可 async */
  onFinish?: (res: TurnResult) => void | Promise<void>;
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
    // S6：保留调用方 req 对象引用（onStart 里可以补 sessionId，runner 才能拿到）
    req.turnId = turnId;
    const job: Job = { turnId, req, opts, resolve: resolveFn, cancelled: false };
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

    // S6/S7：拿到执行槽的这一刻才通知（读 session / 拍快照在这里做）；允许 async
    const failResult = (msg: string): TurnResult => ({
      turnId: job.turnId,
      status: 'failed',
      exitCode: null,
      sessionId: null,
      finalText: '',
      error: msg,
      softTimedOut: false,
      durationMs: 0,
      logFile: '',
      events: [],
      rawLineCount: 0,
    });

    const runNow = () => {
      let handle: TurnHandle;
      try {
        handle = this.run(job.req, {
          onEvent: job.opts.onEvent,
          adapter: job.opts.adapter,
          softTimeoutMs: job.opts.softTimeoutMs,
        });
      } catch (e: any) {
        this.settle(job, failResult(String(e?.message ?? e)));
        return;
      }
      job.handle = handle;

      handle.promise.then(
        (res) => this.settle(job, res),
        (err) => this.settle(job, failResult(String(err?.message ?? err))),
      );
    };

    let r: any;
    try {
      r = job.opts.onStart?.();
    } catch (e) {
      console.error('[scheduler] onStart error', e);
    }
    if (r && typeof r.then === 'function') {
      r.then(runNow, (e: any) => {
        console.error('[scheduler] onStart error', e);
        runNow();
      });
    } else {
      runNow();
    }
  }

  /** 统一收尾：先等待 onFinish（可 async：落 session / 产物 / 消息），再释放槽位并 resolve */
  private settle(job: Job, res: TurnResult) {
    const fin = () => {
      this.finishJob(job);
      job.resolve(res);
    };
    let p: any;
    try {
      p = job.opts.onFinish?.(res);
    } catch (e) {
      console.error('[scheduler] onFinish error', e);
    }
    if (p && typeof p.then === 'function') {
      p.then(fin, (e: any) => {
        console.error('[scheduler] onFinish error', e);
        fin();
      });
    } else {
      fin();
    }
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
    // 还在排队：直接取消（S6）：也要走 onFinish，否则上层 delivery/消息永远停在 queued
    const i = this.queue.indexOf(job);
    if (i >= 0) this.queue.splice(i, 1);
    job.cancelled = true;
    const res: TurnResult = {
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
    };
    try {
      job.opts.onFinish?.(res);
    } catch (e) {
      console.error('[scheduler] onFinish error', e);
    }
    job.resolve(res);
  }
}
