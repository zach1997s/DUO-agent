import test from 'node:test';
import assert from 'node:assert/strict';
import { validateWorkspaceDir } from '../src/core/workspace.ts';
import { selfCheckMembers } from '../src/core/selfcheck.ts';

const O = {
  homedir: 'C:\\Users\\tester',
  platform: 'win32',
  systemDirs: ['C:\\Windows', 'C:\\Program Files', 'C:\\Program Files (x86)', 'C:\\ProgramData'],
};

test('workspace: 普通子目录通过', () => {
  assert.equal(validateWorkspaceDir('C:\\Users\\tester\\proj\\ws', O).ok, true);
  assert.equal(validateWorkspaceDir('D:\\work\\ws', O).ok, true);
});

test('workspace: 拒绝磁盘根目录', () => {
  assert.equal(validateWorkspaceDir('C:\\', O).ok, false);
  assert.equal(validateWorkspaceDir('D:/', O).ok, false);
});

test('workspace: 拒绝用户主目录', () => {
  assert.equal(validateWorkspaceDir('C:\\Users\\tester', O).ok, false);
  assert.equal(validateWorkspaceDir('c:\\users\\TESTER', O).ok, false);
});

test('workspace: 拒绝系统目录', () => {
  assert.equal(validateWorkspaceDir('C:\\Windows', O).ok, false);
  assert.equal(validateWorkspaceDir('C:\\Windows\\System32', O).ok, false);
  assert.equal(validateWorkspaceDir('C:\\Program Files', O).ok, false);
  assert.equal(validateWorkspaceDir('C:\\ProgramData\\x', O).ok, false);
});

test('workspace: 拒绝相对路径 / 空 / UNC 网络路径', () => {
  assert.equal(validateWorkspaceDir('workspace/ws', O).ok, false);
  assert.equal(validateWorkspaceDir('', O).ok, false);
  assert.equal(validateWorkspaceDir('\\\\server\\share\\ws', O).ok, false);
  assert.equal(validateWorkspaceDir('//server/share/ws', O).ok, false);
});

test('selfcheck: 未启用成员跳过；路径非法/可执行不存在报出来', () => {
  const members: any[] = [
    { id: 'workbuddy', name: 'WorkBuddy', engine: 'workbuddy', cwd: 'C:\\x', enabled: false },
    { id: 'dsh', name: 'dsh', engine: 'dsh', cwd: 'C:\\', enabled: true },
    { id: 'codex', name: 'codex', engine: 'codex', cwd: 'C:\\ws', exe: 'C:\\no\\such\\codex.exe' },
  ];
  const res = selfCheckMembers(members);
  assert.equal(res[0].ok, true);
  assert.deepEqual(res[0].messages, ['未启用']);
  assert.equal(res[1].ok, false);
  assert.match(res[1].messages.join(' '), /工作区非法/);
  assert.equal(res[2].ok, false);
  assert.match(res[2].messages.join(' '), /可执行文件不存在/);
});

test('workspace: 拒绝主目录下的 AppData（含子目录）；主目录其它子目录放行', () => {
  assert.equal(validateWorkspaceDir('C://Users//tester//AppData', O).ok, false);
  assert.equal(validateWorkspaceDir('C://Users//tester//AppData//Roaming//x', O).ok, false);
  assert.equal(validateWorkspaceDir('C://Users//tester//proj//AppData', O).ok, true);
});

test('workspace: 本应用自己的数据目录（%APPDATA%/duo-agent-desk）例外放行（打包版默认工作区）', () => {
  const ad = process.env.APPDATA;
  if (!ad) return;
  // 动态 import path 避免顶部再改
  // @ts-ignore
  const p = ad + '\\\\duo-agent-desk\\\\data\\\\workspaces\\\\dsh';
  assert.equal(validateWorkspaceDir(p, O).ok, true);
});
