import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { runTurn } from '../src/core/runner.ts';
import { dshAdapter } from '../src/core/adapters/dsh.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeCli = path.join(here, 'fixtures', 'fake-cli.mjs');

const fakeAdapter = {
  engine: 'custom' as const,
  buildInvocation(req: any) {
    return { command: process.execPath, args: [fakeCli, req.member.extraArgs?.[0] ?? 'ok'], cwd: req.member.cwd };
  },
  parseLine: dshAdapter.parseLine,
  extractFinal: dshAdapter.extractFinal,
};

function makeReq(mode: string, extra: any = {}) {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'desk-cwd-'));
  const logDir = mkdtempSync(path.join(os.tmpdir(), 'desk-log-'));
  return {
    member: { id: 'fake', name: 'fake', engine: 'custom' as const, cwd, extraArgs: [mode] },
    prompt: 'hello',
    logDir,
    ...extra,
  };
}

test('runner ok: 事件归一化 / 终局文本 / sessionId / 原始日志落盘', async () => {
  const req = makeReq('ok');
  const h = runTurn(req, { adapter: fakeAdapter });
  const r = await h.promise;
  assert.equal(r.status, 'done');
  assert.equal(r.exitCode, 0);
  assert.equal(r.finalText, 'echo:hello');
  assert.equal(r.sessionId, 'session-fake-1');
  assert.equal(r.softTimedOut, false);
  assert.ok(r.events.some((e: any) => e.kind === 'raw')); // 非 JSON 行兜底
  assert.ok(existsSync(r.logFile));
  const lines = readFileSync(r.logFile, 'utf8').trim().split(/\r?\n/);
  assert.equal(lines.length, r.rawLineCount);
  assert.ok(r.rawLineCount >= 4);
});

test('runner fail: 非零退出 → failed + 错误带 exit code 与 stderr 尾', async () => {
  const r = await runTurn(makeReq('fail'), { adapter: fakeAdapter }).promise;
  assert.equal(r.status, 'failed');
  assert.equal(r.exitCode, 3);
  assert.match(String(r.error), /exit code 3/);
  assert.match(String(r.error), /boom/);
});

test('runner cancel: 运行中取消 → cancelled（taskkill /T /F 见效）', async () => {
  let sawText = false;
  const req = makeReq('slow');
  const h = runTurn(req, {
    adapter: fakeAdapter,
    onEvent: (ev) => {
      if (ev.kind === 'text' && ev.text === 'working') sawText = true;
    },
  });
  await waitFor(() => sawText, 10000);
  h.cancel();
  const r = await h.promise;
  assert.equal(r.status, 'cancelled');
  assert.equal(r.sessionId, 'session-fake-2');
});

test('runner soft-timeout: 到点只提示不杀；之后可取消，结果标记 softTimedOut', async () => {
  let sawSoft = false;
  const h = runTurn(makeReq('slow'), {
    adapter: fakeAdapter,
    softTimeoutMs: 250,
    onEvent: (ev) => {
      if (ev.kind === 'status' && ev.text.includes('soft-timeout')) sawSoft = true;
    },
  });
  await waitFor(() => sawSoft, 5000);
  assert.equal(h.isDone(), false); // 软截止不杀进程
  h.cancel();
  const r = await h.promise;
  assert.equal(r.status, 'cancelled');
  assert.equal(r.softTimedOut, true);
  assert.ok(r.events.some((e: any) => e.kind === 'status' && String(e.text).includes('soft-timeout')));
});

test('runner buildInvocation 抛错（workbuddy 占位）→ failed，不抛异常', async () => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'desk-cwd-'));
  const logDir = mkdtempSync(path.join(os.tmpdir(), 'desk-log-'));
  const r = await runTurn(
    { member: { id: 'workbuddy', name: 'WorkBuddy', engine: 'workbuddy', cwd }, prompt: 'hi', logDir },
    {},
  ).promise;
  assert.equal(r.status, 'failed');
  assert.match(String(r.error), /待接入/);
});

function waitFor(pred: () => boolean, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const t = setInterval(() => {
      if (pred()) {
        clearInterval(t);
        resolve();
      } else if (Date.now() - t0 > timeoutMs) {
        clearInterval(t);
        reject(new Error('waitFor timeout'));
      }
    }, 20);
  });
}
