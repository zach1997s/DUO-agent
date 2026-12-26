import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync } from 'node:fs';
import { DeskStore } from '../src/core/store.ts';

function tmpStore() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'desk-db-'));
  return new DeskStore(path.join(dir, 'desk.db'));
}

test('rooms: 默认房间 + 新建', () => {
  const s = tmpStore();
  const r1 = s.ensureDefaultRoom();
  assert.equal(s.listRooms().length, 1);
  const r2 = s.createRoom('新房间');
  assert.equal(s.listRooms().length, 2);
  assert.notEqual(r1.id, r2.id);
  assert.equal(s.listRooms()[1].name, '新房间');
  s.close();
});

test('messages: 按房间存取 + targets/status 往返', () => {
  const s = tmpStore();
  const r = s.ensureDefaultRoom();
  s.addMessage({ id: 'm1', roomId: r.id, sender: 'user', text: 'hi @dsh', ts: 100, targets: ['dsh'] });
  s.addMessage({ id: 'm2', roomId: r.id, sender: 'member', memberId: 'dsh', text: '你好', ts: 101, turnId: 't1', status: 'done', durationMs: 1234 });
  s.addMessage({ id: 'm3', roomId: 'other', sender: 'user', text: '在别的房间', ts: 102, targets: [] });
  const list = s.listMessages(r.id);
  assert.equal(list.length, 2);
  assert.deepEqual(list[0].targets, ['dsh']);
  assert.equal(list[1].status, 'done');
  assert.equal(list[1].durationMs, 1234);
  assert.equal(s.listAllMessages().length, 3);
  s.close();
});

test('sessions: 按 房间×成员 独立', () => {
  const s = tmpStore();
  const a = s.ensureDefaultRoom();
  const b = s.createRoom('房间B');
  s.setSession(a.id, 'dsh', 'sess-1');
  s.setSession(b.id, 'dsh', 'sess-2');
  assert.equal(s.getSession(a.id, 'dsh'), 'sess-1');
  assert.equal(s.getSession(b.id, 'dsh'), 'sess-2');
  assert.equal(s.getSession(a.id, 'codex'), null);
  s.clearSession(a.id, 'dsh');
  assert.equal(s.getSession(a.id, 'dsh'), null);
  s.close();
});

test('deliveries: 活动列表 + 启动时把 running/queued 标 interrupted', () => {
  const s = tmpStore();
  s.upsertDelivery({ turnId: 't1', roomId: 'r', memberId: 'dsh', messageId: 'm1', status: 'running', text: '', tool: null, ts: 1, endedAt: null, durationMs: null });
  s.upsertDelivery({ turnId: 't2', roomId: 'r', memberId: 'codex', messageId: 'm1', status: 'queued', text: '', tool: null, ts: 1, endedAt: null, durationMs: null });
  s.upsertDelivery({ turnId: 't3', roomId: 'r', memberId: 'doubao', messageId: 'm0', status: 'done', text: 'ok', tool: null, ts: 1, endedAt: 2, durationMs: 1 });
  assert.equal(s.listActiveDeliveries().length, 2);

  const stale = s.markStaleAsInterrupted();
  assert.equal(stale.length, 2);
  assert.ok(stale.every((d) => d.status === 'running' || d.status === 'queued'));
  assert.equal(s.listActiveDeliveries().length, 0);
  // 幂等：第二次没有可标的
  assert.equal(s.markStaleAsInterrupted().length, 0);
  // done 的不被改
  const again = s.listActiveDeliveries();
  assert.equal(again.length, 0);
  s.close();
});

test('rooms: 重命名（去空格/空名拒绝/不存在返回 null）', () => {
  const s = tmpStore();
  const r = s.ensureDefaultRoom();
  const renamed = s.renameRoom(r.id, '  水文调度  ');
  assert.equal(renamed?.name, '水文调度');
  assert.equal(s.listRooms()[0].name, '水文调度');
  assert.equal(s.renameRoom(r.id, '   '), null);
  assert.equal(s.listRooms()[0].name, '水文调度');
  assert.equal(s.renameRoom('nope', 'x'), null);
  s.close();
});

test('rooms: 删除房间级联清消息/投递/会话/产物，保留其它房间', () => {
  const s = tmpStore();
  const a = s.ensureDefaultRoom();
  const b = s.createRoom('房间B');
  s.addMessage({ id: 'm1', roomId: a.id, sender: 'member', memberId: 'dsh', text: 'A', ts: 1, turnId: 'ta', status: 'done' });
  s.addMessage({ id: 'm2', roomId: b.id, sender: 'member', memberId: 'dsh', text: 'B', ts: 2, turnId: 'tb', status: 'done' });
  s.addArtifacts('ta', [{ path: 'C:\\w\\a.txt', size: 1, mtimeMs: 1 }]);
  s.addArtifacts('tb', [{ path: 'C:\\w\\b.txt', size: 1, mtimeMs: 1 }]);
  s.upsertDelivery({ turnId: 'ta', roomId: a.id, memberId: 'dsh', messageId: 'm1', status: 'done', text: 'x', tool: null, ts: 1, endedAt: 2, durationMs: 1 });
  s.setSession(a.id, 'dsh', 'sa');
  s.setSession(b.id, 'dsh', 'sb');
  assert.equal(s.deleteRoom(a.id), true);
  assert.deepEqual(
    s.listRooms().map((r) => r.id),
    [b.id],
  );
  assert.equal(s.listMessages(a.id).length, 0);
  assert.equal(s.listArtifacts('ta').length, 0);
  assert.equal(s.listArtifacts('tb').length, 1);
  assert.equal(s.getSession(a.id, 'dsh'), null);
  assert.equal(s.getSession(b.id, 'dsh'), 'sb');
  assert.equal(s.deleteRoom(a.id), false);
  s.close();
});

test('artifacts: 按 turn 存取 + 批量取', () => {
  const s = tmpStore();
  s.addArtifacts('t1', [{ path: 'C:\\w\\a.txt', size: 10, mtimeMs: 111 }, { path: 'C:\\w\\b.txt', size: 20, mtimeMs: 222 }]);
  s.addArtifacts('t2', [{ path: 'C:\\w\\c.txt', size: 30, mtimeMs: 333 }]);
  assert.equal(s.listArtifacts('t1').length, 2);
  const map = s.listArtifactsForTurns(['t1', 't2', 'nope']);
  assert.equal(map.t1.length, 2);
  assert.equal(map.t2[0].path, 'C:\\w\\c.txt');
  assert.equal(map.nope, undefined);
  s.close();
});
