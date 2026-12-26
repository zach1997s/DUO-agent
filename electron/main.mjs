import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, cpSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { Scheduler } from '../dist/core/queue.js';
import { DeskStore } from '../dist/core/store.js';
import { parseMentions, stripMentions } from '../dist/core/router.js';
import { snapshotDirAsync, diffSnapshots } from '../dist/core/artifacts.js';
import { validateWorkspaceDir } from '../dist/core/workspace.js';
import { selfCheckMembers } from '../dist/core/selfcheck.js';
import { buildPlannerPrompt, parsePlan, buildSummaryPrompt } from '../dist/core/planner.js';
import { withGroupContext } from '../dist/core/context.js';

// Electron 的 ESM 主进程不提供具名导出 —— 用 createRequire 拿 CJS 的 electron API
const require = createRequire(import.meta.url);
const { app, BrowserWindow, ipcMain, shell, Menu, dialog } = require('electron');

// S6：单实例锁——拿不到锁立刻退出，避免第二实例把 running 改成 interrupted、共用同一 db 与工作区
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  // 同步硬退出：绝不让第二实例继续执行后面的初始化（markStaleAsInterrupted 等）
  process.exit(0);
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PACKAGED = app.isPackaged;

// S13：打包版数据跟着安装目录走（<安装目录>\data，绿色便携）；安装目录不可写则回退 userData
function resolveDataDir() {
  if (!PACKAGED) return path.join(ROOT, 'data');
  const portable = path.join(path.dirname(app.getPath('exe')), 'data');
  try {
    mkdirSync(path.join(portable, 'logs'), { recursive: true });
    return portable;
  } catch {
    return path.join(app.getPath('userData'), 'data');
  }
}
const DATA = resolveDataDir();
const LOGS = path.join(DATA, 'logs');
const DB_FILE = path.join(DATA, 'desk.db');

mkdirSync(LOGS, { recursive: true });

// 首次升级：新数据目录还没有 desk.db 时，把老位置（%APPDATA%\duo-agent-desk\data）的数据拷过来
try {
  if (PACKAGED) {
    const legacy = path.join(app.getPath('userData'), 'data');
    if (legacy.toLowerCase() !== DATA.toLowerCase() && !existsSync(DB_FILE) && existsSync(path.join(legacy, 'desk.db'))) {
      cpSync(legacy, DATA, { recursive: true });
      // 工作区路径随数据目录变了（旧 %APPDATA%\...\workspaces → 新 <安装目录>\data\workspaces），
      // 原生会话（如 dsh 在 ~/.dsh/sessions 下按 workspace 路径归档）仍绑定旧路径：
      // 绑定照搬过去会让续接 --session-id 被原生 CLI 拒绝（"session was recorded in ... not ..."，exit 1）。
      // 迁移时清空 sessions 绑定，让各成员在新工作区开新会话（旧会话实体保留在原生目录，不删）。
      try {
        const db = new DatabaseSync(DB_FILE);
        try {
          db.exec('DELETE FROM sessions');
        } finally {
          db.close();
        }
        console.log('[migrate] 已清空 sessions 绑定（工作区路径已变更，各成员重新开新会话）');
      } catch (e) {
        console.warn('[migrate] 清空 sessions 失败（忽略）', e && e.message);
      }
      console.log('[migrate] 已把旧数据拷到', DATA);
    }
  }
} catch (e) {
  console.warn('[migrate] 旧数据迁移失败（忽略）', e && e.message);
}
console.log('[data]', DATA);

// S6：members.json 容错（缺失/截断时回退内置默认成员，不再闪退）
function loadMembersConfig() {
  try {
    const cfg = JSON.parse(readFileSync(path.join(ROOT, 'config', 'members.json'), 'utf8'));
    if (cfg && Array.isArray(cfg.members) && cfg.members.length) return cfg.members;
  } catch (e) {
    console.error('[config] 读取 config/members.json 失败，回退默认成员：', e?.message ?? e);
  }
  return ['dsh', 'codex', 'doubao'].map((id) => ({ id, name: id === 'doubao' ? '豆包' : id, engine: id }));
}
const members = loadMembersConfig()
  .filter((m) => m && m.id)
  .map((m) => {
    const cwd = PACKAGED || !m.cwd ? path.join(DATA, 'workspaces', m.id) : m.cwd;
    return { ...m, cwd, enabled: m.enabled !== false };
  });
// S4：工作区安全校验——非法工作区的成员直接停用；合法工作区自动创建
for (const m of members) {
  if (m.enabled && !validateWorkspaceDir(m.cwd).ok) m.enabled = false;
  if (m.enabled) {
    try {
      mkdirSync(m.cwd, { recursive: true });
    } catch {}
  }
}
const selfcheck = selfCheckMembers(members);
for (const s of selfcheck) if (!s.ok) console.warn('[selfcheck]', s.id, s.messages.join('; '));

const store = new DeskStore(DB_FILE);
store.ensureDefaultRoom();

// 启动恢复（S3）：上次遗留的 queued/running → interrupted；不自动重跑，不按旧 PID 杀
const stale = store.markStaleAsInterrupted();
for (const s of stale) {
  const roomId = s.roomId || store.listRooms()[0].id;
  store.addMessage({
    id: randomUUID(),
    roomId,
    sender: 'member',
    memberId: s.memberId,
    text: '（上次运行被中断）',
    ts: Date.now(),
    turnId: s.turnId,
    status: 'interrupted',
  });
}

const scheduler = new Scheduler({ maxConcurrent: 4 });
/** 运行中/排队中的 delivery（内存镜像，落盘在 deliveries 表）*/
const deliveries = new Map();
/** turnId -> Submission */
const subs = new Map();
/** 当前协调者规划 turn 的 submission（可取消） */
let planSub = null;
let win = null;
let quitting = false;

app.on('second-instance', () => {
  if (win) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
});

// S6：IPC 来源校验（严格 origin / 自身 dist-ui 文件）+ 统一注册入口
function isTrustedSender(event) {
  try {
    const raw = event?.senderFrame?.url || '';
    const u = new URL(raw);
    if (u.protocol === 'file:') {
      const p = decodeURIComponent(u.pathname).replace(/\\/g, '/').replace(/^\//, '').toLowerCase();
      const ui = path.join(ROOT, 'dist-ui').replace(/\\/g, '/').toLowerCase();
      return p.startsWith(ui);
    }
    const dev = process.env.DESK_DEV_URL;
    if (!dev) return false;
    try {
      return u.origin === new URL(dev).origin;
    } catch {
      return false;
    }
  } catch {
    return false;
  }
}
function handle(channel, fn) {
  ipcMain.handle(channel, (event, ...args) => {
    if (!isTrustedSender(event)) throw new Error('untrusted sender');
    return fn(event, ...args);
  });
}

function broadcast(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function attachArtifacts(msgs) {
  const turnIds = msgs.filter((m) => m.turnId).map((m) => m.turnId);
  const map = store.listArtifactsForTurns(turnIds);
  return msgs.map((m) => (m.turnId && map[m.turnId] ? { ...m, artifacts: map[m.turnId] } : m));
}

handle('desk:init', () => ({
  rooms: store.listRooms(),
  members: members.map((m) => ({ id: m.id, name: m.name, engine: m.engine, enabled: m.enabled })),
  messages: attachArtifacts(store.listAllMessages()),
  deliveries: [...deliveries.values()].filter((d) => d.status === 'queued' || d.status === 'running'),
  selfcheck,
  version: app.getVersion(),
}));

handle('desk:send', (_e, payload) => sendMessage(payload));

// ---------- S5 协调者：计划 JSON → 用户确认 → 派发 ----------
handle('desk:plan', (_e, payload) => planGoal(payload));

async function planGoal(payload) {
  const goal = String(payload?.goal ?? '').trim();
  if (!goal) return { ok: false, error: '空目标' };
  if (goal.length > 8000) return { ok: false, error: '目标太长（最多 8000 字）' };
  const planner = members.find((m) => m.enabled && m.engine === 'dsh') || members.find((m) => m.enabled);
  if (!planner) return { ok: false, error: '没有可用的成员来当协调者' };
  const promptText = buildPlannerPrompt(goal, members);
  const sub = scheduler.submit({ member: planner, prompt: promptText, sessionId: null, logDir: LOGS, turnId: randomUUID() });
  planSub = sub;
  let res;
  try {
    res = await sub.promise;
  } finally {
    planSub = null;
  }
  if (res.status !== 'done') return { ok: false, error: res.error || `协调者 ${planner.name} 调用失败（${res.status}）` };
  const parsed = parsePlan(res.finalText, members);
  if (!parsed.ok) return { ok: false, error: `计划解析失败：${parsed.error}`, raw: (res.finalText || '').slice(0, 600) };
  return { ok: true, plan: parsed.plan, planner: planner.id };
}

// ---------- S12：确认派发 → 自动等各成员回执 → 协调者汇总 ----------
handle('desk:dispatch-plan', async (_e, payload) => dispatchPlan(payload));

async function dispatchPlan(payload) {
  const roomId = payload?.roomId ?? store.listRooms()[0].id;
  const plan = payload?.plan;
  if (!plan || !Array.isArray(plan.assignments) || !plan.assignments.length) return { ok: false, error: '空计划' };
  if (!store.listRooms().some((r) => r.id === roomId)) return { ok: false, error: '房间不存在' };

  const items = [];
  for (const a of plan.assignments) {
    const r = sendMessage({ roomId, text: `@${a.member} ${a.task}` });
    if (!r.ok) return { ok: false, error: r.error || '派发失败' };
    for (const tid of r.turns || []) items.push({ memberId: a.member, task: a.task, turnId: tid });
  }

  // 等这批 turn 全部结束（失败/取消也算结束）
  const resByTurn = new Map();
  for (const it of items) {
    const sub = subs.get(it.turnId);
    if (!sub) continue;
    try {
      resByTurn.set(it.turnId, await sub.promise);
    } catch {}
  }

  const memberName = (id) => members.find((mm) => mm.id === id)?.name || id;
  const receipts = items.map((it) => {
    const res = resByTurn.get(it.turnId);
    const body = res
      ? res.status === 'done'
        ? res.finalText || '（无输出）'
        : `（${res.status}${res.error ? '：' + res.error : ''}）`
      : '（无结果）';
    return { memberName: memberName(it.memberId), task: it.task, body };
  });

  const planner = members.find((m) => m.enabled && m.engine === 'dsh') || members.find((m) => m.enabled);
  if (!planner) return { ok: true, summary: null, note: '没有可用的成员来汇总' };

  const summaryPrompt = buildSummaryPrompt(plan.summary || '', receipts);
  const sumTurn = randomUUID();
  const sub = scheduler.submit({ member: planner, prompt: summaryPrompt, sessionId: null, logDir: LOGS, turnId: sumTurn });
  planSub = sub; // 汇总阶段也允许「取消规划」取消
  let sres;
  try {
    sres = await sub.promise;
  } finally {
    if (planSub === sub) planSub = null;
  }
  const ok = sres.status === 'done' && !!sres.finalText;
  const text = ok ? sres.finalText : `（汇总失败：${sres.error || sres.status}）`;
  const msg = {
    id: randomUUID(),
    roomId,
    sender: 'member',
    memberId: 'coordinator',
    text: `【协调者汇总】\n${text}`,
    ts: Date.now(),
    turnId: sumTurn,
    status: ok ? 'done' : 'failed',
    durationMs: sres.durationMs,
    artifacts: [],
  };
  store.addMessage(msg);
  broadcast('desk:message', msg);
  return { ok: true, summary: text };
}

// S7：协调者规划可取消

handle('desk:cancel-plan', () => {
  if (!planSub) return { ok: false, error: '没有正在进行的规划' };
  planSub.cancel();
  return { ok: true };
});

handle('desk:cancel', (_e, turnId) => {
  const sub = subs.get(String(turnId));
  if (!sub) return { ok: false, error: '没有这个运行中的任务' };
  sub.cancel();
  return { ok: true };
});

handle('desk:create-room', (_e, payload) => {
  const r = store.createRoom(String(payload?.name ?? '新房间'));
  broadcast('desk:room', r);
  return r;
});

handle('desk:rename-room', (_e, payload) => {
  const roomId = String(payload?.roomId ?? '');
  const name = String(payload?.name ?? '').trim().slice(0, 60);
  if (!roomId) return { ok: false, error: '缺少房间 id' };
  if (!name) return { ok: false, error: '房间名不能为空' };
  const room = store.renameRoom(roomId, name);
  if (!room) return { ok: false, error: '房间不存在' };
  broadcast('desk:room-updated', { action: 'rename', room });
  return { ok: true, room };
});

handle('desk:delete-room', (_e, payload) => {
  const roomId = String(payload?.roomId ?? '');
  if (!roomId) return { ok: false, error: '缺少房间 id' };
  const rooms = store.listRooms();
  if (!rooms.some((r) => r.id === roomId)) return { ok: false, error: '房间不存在' };
  if (rooms.length <= 1) return { ok: false, error: '至少保留一个房间' };
  // 运行中的 turn 结束时会往库里写消息/产物，房间删了就成了孤儿记录：先拒绝，等取消或跑完再删
  const busy = [...deliveries.values()].filter((d) => d.roomId === roomId && (d.status === 'queued' || d.status === 'running'));
  if (busy.length) return { ok: false, error: `该房间还有 ${busy.length} 个任务在运行，先等它结束或取消后再删` };
  if (!store.deleteRoom(roomId)) return { ok: false, error: '删除失败' };
  const left = store.listRooms();
  broadcast('desk:room-updated', { action: 'delete', roomId });
  return { ok: true, rooms: left, fallbackRoomId: left[0]?.id ?? null };
});

handle('desk:reset-session', (_e, payload) => {
  store.clearSession(String(payload?.roomId ?? store.listRooms()[0].id), String(payload?.memberId ?? ''));
  return { ok: true };
});

handle('desk:get-log', (_e, payload) => {
  const turnId = String(payload?.turnId ?? '');
  if (!/^[0-9a-f-]{36}$/i.test(turnId)) return { ok: false, error: '非法 turnId' };
  const f1 = path.join(LOGS, `${turnId}.jsonl`);
  const f2 = path.join(LOGS, `${turnId}.stderr.txt`);
  let text = '';
  try {
    if (existsSync(f1)) text += readFileSync(f1, 'utf8');
    if (existsSync(f2)) text += (text ? '\n---- stderr ----\n' : '') + readFileSync(f2, 'utf8');
  } catch (e) {
    return { ok: false, error: String(e?.message ?? e) };
  }
  return { ok: true, text: text.slice(0, 300000) };
});

handle('desk:open-artifact', (_e, payload) => {
  const p = String(payload?.path ?? '');
  // S6：只允许打开登记在 artifacts 表里、且落在成员工作区内的产物路径
  if (!p || !store.isKnownArtifact(p)) return { ok: false, error: '未登记的产物路径' };
  const inWorkspace = members.some((m) => {
    try {
      return path.resolve(p).toLowerCase().startsWith(path.resolve(m.cwd).toLowerCase() + path.sep);
    } catch {
      return false;
    }
  });
  if (!inWorkspace) return { ok: false, error: '产物路径不在成员工作区内' };
  if (!existsSync(p)) return { ok: false, error: '文件不存在' };
  shell.showItemInFolder(p);
  return { ok: true };
});

function sendMessage(payload) {
  const text = String(payload?.text ?? '').trim();
  const roomId = payload?.roomId ?? store.listRooms()[0].id;
  if (!text) return { ok: false, error: '空消息' };
  if (!store.listRooms().some((r) => r.id === roomId)) return { ok: false, error: '房间不存在' };

  const { targets, disabled } = parseMentions(text, members);
  if (!targets.length) {
    const hint = disabled.length ? `（${disabled.map((m) => m.name).join('、')} 未启用）` : '';
    return { ok: false, error: `没有找到可用的成员，请用 @dsh / @codex / @豆包 / @all 指定${hint}` };
  }

  const userMsg = {
    id: randomUUID(),
    roomId,
    sender: 'user',
    text,
    ts: Date.now(),
    targets: targets.map((m) => m.id),
  };
  // S9：发给成员的正文去掉 @提及（@ 只是路由标记；原样给会把 dsh 带偏成"子代理"口径）
  const memberPrompt = stripMentions(text, members) || text;
  // S11：房间历史快照（用于给每个成员附上"其他成员近期发言"做参考）
  const roomHistory = store.listMessages(roomId);
  store.addMessage(userMsg);
  broadcast('desk:message', userMsg);

  const turns = [];
  for (const m of targets) {
    // S6：spawn 前再次校验工作区（配置/链接可能在运行期被改）
    const wsCheck = validateWorkspaceDir(m.cwd);
    if (!wsCheck.ok) {
      const failMsg = {
        id: randomUUID(),
        roomId,
        sender: 'member',
        memberId: m.id,
        text: `⚠️ 工作区非法：${wsCheck.reason}`,
        ts: Date.now(),
        turnId: '',
        status: 'failed',
        durationMs: 0,
        artifacts: [],
      };
      store.addMessage(failMsg);
      broadcast('desk:message', failMsg);
      continue;
    }

    const turnId = randomUUID();
    const d = { turnId, roomId, memberId: m.id, messageId: userMsg.id, status: 'queued', text: '', tool: null, ts: Date.now() };
    deliveries.set(turnId, d);
    store.upsertDelivery({ ...d, endedAt: null, durationMs: null });
    broadcast('desk:delivery', d);

    // S6：sessionId 与基线快照都改在「真正拿到执行槽」时再取（onStart），不再在入队时
    const others = roomHistory
      .filter((x) => x.sender === 'member' && x.memberId && x.memberId !== m.id)
      .map((x) => ({ name: members.find((mm) => mm.id === x.memberId)?.name || x.memberId, text: x.text || '' }));
    const req = { member: m, prompt: withGroupContext(memberPrompt, others), sessionId: null, logDir: LOGS, turnId };
    let before = null;

    const sub = scheduler.submit(req, {
      onStart: async () => {
        req.sessionId = store.getSession(roomId, m.id);
        try {
          before = await snapshotDirAsync(m.cwd);
        } catch {
          before = null;
        }
      },
      onEvent: (ev) => {
        const cur = deliveries.get(turnId);
        if (!cur) return;
        if (cur.status === 'queued') {
          cur.status = 'running';
          store.upsertDelivery({ ...cur, endedAt: null, durationMs: null });
          broadcast('desk:delivery', cur);
        }
        if (ev.kind === 'text' && !ev.partial) cur.text = ev.text;
        if (ev.kind === 'tool_start') cur.tool = ev.name;
        broadcast('desk:event', { turnId, memberId: m.id, ev });
      },
      onFinish: (res) => finalizeTurn({ res, m, roomId, turnId, before }),
    });
    subs.set(turnId, sub);
    turns.push(turnId);
  }
  return { ok: true, messageId: userMsg.id, turns };
}

async function finalizeTurn({ res, m, roomId, turnId, before }) {
  subs.delete(turnId);
  // S6：退出过程中 store 可能已关闭——只做内存清理，不再写库
  if (quitting) {
    deliveries.delete(turnId);
    return;
  }
  if (res.sessionId) store.setSession(roomId, m.id, res.sessionId);

  let arts = [];
  try {
    if (before) {
      arts = diffSnapshots(before, await snapshotDirAsync(m.cwd));
      if (arts.length) store.addArtifacts(turnId, arts);
    }
  } catch {}

  let status = res.status;
  let body;
  if (res.status === 'done') {
    body = res.finalText;
    if (!body) {
      // S8：exit 0 但没有最终回答时，看事件里有没有 error（如 codebuddy 认证失败也 exit 0）
      const errEv = [...res.events].reverse().find((e) => e.kind === 'error' && e.message);
      if (errEv) {
        status = 'failed';
        body = `⚠️ ${errEv.message}`;
      } else {
        body = '（无输出）';
      }
    }
  } else if (res.status === 'cancelled') {
    body = res.finalText || '（已取消）';
  } else {
    body = `⚠️ ${res.error || '失败'}`;
  }
  const memberMsg = {
    id: randomUUID(),
    roomId,
    sender: 'member',
    memberId: m.id,
    text: body,
    ts: Date.now(),
    turnId,
    status,
    durationMs: res.durationMs,
    artifacts: arts,
  };
  store.addMessage(memberMsg);
  broadcast('desk:message', memberMsg);

  const cur = deliveries.get(turnId);
  if (cur) {
    cur.status = status;
    cur.text = body;
    cur.durationMs = res.durationMs;
    store.upsertDelivery({ ...cur, endedAt: Date.now(), durationMs: res.durationMs });
    broadcast('desk:delivery', { ...cur, done: true });
    deliveries.delete(turnId);
  }
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 960,
    minHeight: 600,
    title: 'DUO-agent 调度台',
    backgroundColor: '#f2f5f8',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  // S6：禁止导航到外部页面 / 禁止开新窗口
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  // S6：DESK_DEV_URL 仅允许本机 dev server，避免加载远程页面
  const devUrl = process.env.DESK_DEV_URL;
  if (devUrl && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.test(devUrl)) win.loadURL(devUrl);
  else win.loadFile(path.join(ROOT, 'dist-ui', 'index.html'));

  win.webContents.once('did-finish-load', () => {
    if (process.env.DESK_AUTO) {
      setTimeout(() => {
        try {
          const r = sendMessage({ text: process.env.DESK_AUTO, roomId: process.env.DESK_ROOM || undefined });
          console.log('[auto] send ->', JSON.stringify(r));
        } catch (e) {
          console.error('[auto] send failed', e);
        }
      }, 800);
    }
    if (process.env.DESK_PLAN_AUTO) {
      const goal = process.env.DESK_PLAN_AUTO;
      setTimeout(async () => {
        try {
          const js = `(() => { const ta = document.querySelector('.composer textarea'); const s = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set; s.call(ta, ${JSON.stringify(goal)}); ta.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('.planbtn').click(); })()`;
          await win.webContents.executeJavaScript(js);
        } catch (e) {
          console.error('[plan_auto] err', e);
        }
      }, 900);
    }
    if (process.env.DESK_SHOT) {
      const t0 = Date.now();
      let fired = false;
      let dispatched = false;
      let clickedAt = 0;
      const tick = setInterval(async () => {
        if (fired) return;
        const waited = Date.now() - t0;
        let shoot = false;
        if (process.env.DESK_PLAN_AUTO) {
          if (waited > 2000) {
            let hasPlan = false;
            try {
              hasPlan = await win.webContents.executeJavaScript("!!document.querySelector('.plan-card')");
            } catch {}
            if (hasPlan && process.env.DESK_PLAN_DISPATCH && !dispatched) {
              dispatched = true;
              clickedAt = Date.now();
              try {
                await win.webContents.executeJavaScript("document.querySelector('.plan-go') && document.querySelector('.plan-go').click()");
              } catch {}
              return;
            }
            if (process.env.DESK_PLAN_DISPATCH) {
              shoot = dispatched && deliveries.size === 0 && Date.now() - clickedAt > 3000;
            } else {
              shoot = hasPlan;
            }
            if (waited > 150000) shoot = true;
          }
        } else {
          const busy = deliveries.size;
          const base = process.env.DESK_AUTO ? 2500 : 1500;
          shoot = (waited > base && busy === 0) || waited > 150000;
        }
        if (shoot) {
          fired = true;
          clearInterval(tick);
          try {
            const img = await win.webContents.capturePage();
            writeFileSync(process.env.DESK_SHOT, img.toPNG());
          } catch (e) {
            console.error('capture failed', e);
          }
          app.quit();
        }
      }, 500);
    }
  });
}

// 全中文菜单
function buildMenu() {
  const template = [
    { label: '文件', submenu: [{ label: '退出', role: 'quit' }] },
    {
      label: '编辑',
      submenu: [
        { label: '撤销', role: 'undo' },
        { label: '重做', role: 'redo' },
        { type: 'separator' },
        { label: '剪切', role: 'cut' },
        { label: '复制', role: 'copy' },
        { label: '粘贴', role: 'paste' },
        { label: '全选', role: 'selectAll' },
      ],
    },
    {
      label: '查看',
      submenu: [
        { label: '重新加载', role: 'reload' },
        { label: '开发者工具', role: 'toggleDevTools' },
        { type: 'separator' },
        { label: '实际大小', role: 'resetZoom' },
        { label: '放大', role: 'zoomIn' },
        { label: '缩小', role: 'zoomOut' },
        { type: 'separator' },
        { label: '全屏', role: 'togglefullscreen' },
      ],
    },
    {
      label: '窗口',
      submenu: [
        { label: '最小化', role: 'minimize' },
        { label: '关闭', role: 'close' },
      ],
    },
    {
      label: '帮助',
      submenu: [
        { label: '项目主页（GitHub）', click: () => shell.openExternal('https://github.com/zach1997s/DUO-agent') },
        {
          label: '关于 DUO-agent',
          click: () => {
            dialog.showMessageBox({
              type: 'info',
              title: '关于',
              message: `DUO-agent 调度台 v${app.getVersion()}`,
              detail: '本地多 agent 聊天调度台\n作者：AHzhangke',
              buttons: ['确定'],
            });
          },
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  if (process.env.DESK_DUMP_MENU) console.log('[menu]', template.map((m) => m.label + ': ' + m.submenu.map((x) => x.label || '—').join(' / ')).join(' | '));
}

app.whenReady().then(() => {
  buildMenu();
  createWindow();
});
app.on('window-all-closed', () => app.quit());
// S6：退出前取消所有运行中的 turn，并关闭 SQLite（WAL checkpoint）
app.on('before-quit', () => {
  quitting = true;
  for (const [, sub] of subs) {
    try {
      sub.cancel();
    } catch {}
  }
  try {
    store.close();
  } catch {}
});
