import test from 'node:test';
import assert from 'node:assert/strict';
import { Scheduler } from '../src/core/queue.ts';
import type { TurnResult } from '../src/core/types.ts';

type Timing = Record<string, number>;

function makeFakeRun(timings: Timing, state: { starts: string[]; active: number; maxTotal: number; maxPerMember: number; activeBy: Map<string, number> }) {
  return ((req: any, _opts: any) => {
    const key = req.prompt as string;
    const member = req.member.id as string;
    state.starts.push(key);
    state.active++;
    state.maxTotal = Math.max(state.maxTotal, state.active);
    const cur = (state.activeBy.get(member) ?? 0) + 1;
    state.activeBy.set(member, cur);
    state.maxPerMember = Math.max(state.maxPerMember, cur);

    let done = false;
    let resolveFn!: (r: TurnResult) => void;
    const promise = new Promise<TurnResult>((res) => (resolveFn = res));
    const finish = (status: TurnResult['status']) => {
      if (done) return;
      done = true;
      state.active--;
      state.activeBy.set(member, (state.activeBy.get(member) ?? 1) - 1);
      resolveFn({
        turnId: req.turnId,
        status,
        exitCode: 0,
        sessionId: null,
        finalText: key,
        softTimedOut: false,
        durationMs: 0,
        logFile: '',
        events: [],
        rawLineCount: 0,
      });
    };
    setTimeout(() => finish('done'), timings[key] ?? 20);
    return {
      turnId: req.turnId,
      promise,
      cancel: () => finish('cancelled'),
      isDone: () => done,
    };
  }) as any;
}

function mkSched(timings: Timing, maxConcurrent = 4) {
  const state = { starts: [] as string[], active: 0, maxTotal: 0, maxPerMember: 0, activeBy: new Map<string, number>() };
  const s = new Scheduler({ maxConcurrent, run: makeFakeRun(timings, state) });
  return { s, state };
}

const req = (memberId: string, prompt: string) => ({
  member: { id: memberId, name: memberId, engine: 'custom' as const, cwd: 'C:\\tmp' },
  prompt,
  logDir: 'C:\\tmp\\logs',
});

test('同成员 FIFO + 跨成员并行', async () => {
  const { s, state } = mkSched({ A1: 40, A2: 10, B1: 20 }, 4);
  const p1 = s.submit(req('A', 'A1')).promise;
  const p2 = s.submit(req('A', 'A2')).promise;
  const p3 = s.submit(req('B', 'B1')).promise;
  const rs = await Promise.all([p1, p2, p3]);
  assert.deepEqual(rs.map((r) => r.finalText), ['A1', 'A2', 'B1']);
  assert.equal(state.maxPerMember, 1); // 同成员绝不并行
  assert.equal(state.maxTotal, 2); // A 与 B 可以并行
  const ia1 = state.starts.indexOf('A1');
  const ia2 = state.starts.indexOf('A2');
  assert.ok(ia1 < ia2); // A1 先于 A2
});

test('全局并发上限生效', async () => {
  const { s, state } = mkSched({ A1: 40, B1: 10 }, 1);
  await Promise.all([s.submit(req('A', 'A1')).promise, s.submit(req('B', 'B1')).promise]);
  assert.equal(state.maxTotal, 1);
  assert.deepEqual(state.starts, ['A1', 'B1']);
});

test('排队中取消：不启动子进程，直接返回 cancelled', async () => {
  const { s, state } = mkSched({ A1: 60, A2: 20 }, 4);
  const h1 = s.submit(req('A', 'A1'));
  const h2 = s.submit(req('A', 'A2')); // 同成员，排队
  h2.cancel(); // 排队中取消
  const r2 = await h2.promise;
  assert.equal(r2.status, 'cancelled');
  const r1 = await h1.promise;
  assert.equal(r1.status, 'done');
  assert.deepEqual(state.starts, ['A1']); // A2 从未启动
});

test('运行中取消透传给 runner', async () => {
  const { s } = mkSched({ A1: 5000 }, 4);
  const h1 = s.submit(req('A', 'A1'));
  await new Promise((r) => setTimeout(r, 50));
  h1.cancel();
  const r = await h1.promise;
  assert.equal(r.status, 'cancelled');
});

test('onStart 在真正启动前调用（改的 req 能被 run 看到）；onFinish 在 resolve 前调用', async () => {
  const order: string[] = [];
  const s = new Scheduler({
    maxConcurrent: 1,
    run: ((r: any) => {
      order.push('run:' + (r.sessionId ?? ''));
      return {
        turnId: r.turnId,
        promise: Promise.resolve({
          turnId: r.turnId, status: 'done', exitCode: 0, sessionId: r.sessionId, finalText: 'ok',
          softTimedOut: false, durationMs: 1, logFile: '', events: [], rawLineCount: 0,
        }),
        cancel: () => {},
        isDone: () => true,
      };
    }) as any,
  });
  const reqObj: any = { member: { id: 'm', name: 'm', engine: 'custom', cwd: 'x' }, prompt: 'p', sessionId: null, logDir: 'x' };
  const res = await s.submit(reqObj, {
    onStart: () => {
      order.push('start');
      reqObj.sessionId = 'sess-1';
    },
    onFinish: () => order.push('finish'),
  }).promise;
  assert.deepEqual(order.slice(0, 3), ['start', 'run:sess-1', 'finish']);
  assert.equal(res.sessionId, 'sess-1');
});

test('排队中取消：onFinish 也会被调用（cancelled）', async () => {
  const finished: string[] = [];
  let finishA1: any = null;
  const s = new Scheduler({
    maxConcurrent: 1,
    run: ((r: any) => {
      const promise = new Promise<any>((res) => {
        if (r.prompt === 'A1') {
          finishA1 = () =>
            res({ turnId: r.turnId, status: 'done', exitCode: 0, sessionId: null, finalText: 'ok', softTimedOut: false, durationMs: 1, logFile: '', events: [], rawLineCount: 0 });
        }
      });
      return { turnId: r.turnId, promise, cancel: () => {}, isDone: () => false };
    }) as any,
  });
  const h1 = s.submit(req('A', 'A1'));
  const h2 = s.submit(req('A', 'A2'), { onFinish: (r: any) => finished.push(r.status) });
  h2.cancel();
  const r2 = await h2.promise;
  assert.equal(r2.status, 'cancelled');
  assert.deepEqual(finished, ['cancelled']);
  finishA1();
  await h1.promise;
});
