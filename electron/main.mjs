import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { Scheduler } from '../dist/core/queue.js';
import { DeskStore } from '../dist/core/store.js';
import { parseMentions } from '../dist/core/router.js';
import { snapshotDir, diffSnapshots } from '../dist/core/artifacts.js';
import { validateWorkspaceDir } from '../dist/core/workspace.js';
import { selfCheckMembers } from '../dist/core/selfcheck.js';
import { buildPlannerPrompt, parsePlan } from '../dist/core/planner.js';

// Electron 的 ESM 主进程不提供具名导出 —— 用 createRequire 拿 CJS 的 electron API
const require = createRequire(import.meta.url);
const { app, BrowserWindow, ipcMain, shell } = require('electron');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PACKAGED = app.isPackaged;
const DATA = PACKAGED ? path.join(app.getPath('userData'), 'data') : path.join(ROOT, 'data');
const LOGS = path.join(DATA, 'logs');
const DB_FILE = path.join(DATA, 'desk.db');

mkdirSync(LOGS, { recursive: true });

const cfg = JSON.parse(readFileSync(path.join(ROOT, 'config', 'members.json'), 'utf8'));
const members = cfg.members.map((m) => {
  const cwd = PACKAGED ? path.join(DATA, 'workspaces', m.id) : m.cwd;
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
let win = null;

function broadcast(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function attachArtifacts(msgs) {
  const turnIds = msgs.filter((m) => m.turnId).map((m) => m.turnId);
  const map = store.listArtifactsForTurns(turnIds);
  return msgs.map((m) => (m.turnId && map[m.turnId] ? { ...m, artifacts: map[m.turnId] } : m));
}

ipcMain.handle('desk:init', () => ({
  rooms: store.listRooms(),
  members: members.map((m) => ({ id: m.id, name: m.name, engine: m.engine, enabled: m.enabled })),
  messages: attachArtifacts(store.listAllMessages()),
  deliveries: [...deliveries.values()].filter((d) => d.status === 'queued' || d.status === 'running'),
  selfcheck,
}));

ipcMain.handle('desk:send', (_e, payload) => sendMessage(payload));

// ---------- S5 协调者：计划 JSON → 用户确认 → 派发 ----------
ipcMain.handle('desk:plan', (_e, payload) => planGoal(payload));

async function planGoal(payload) {
  const goal = String(payload?.goal ?? '').trim();
  if (!goal) return { ok: false, error: '空目标' };
  const planner = members.find((m) => m.enabled && m.engine === 'dsh') || members.find((m) => m.enabled);
  if (!planner) return { ok: false, error: '没有可用的成员来当协调者' };
  const promptText = buildPlannerPrompt(goal, members);
  const sub = scheduler.submit({ member: planner, prompt: promptText, sessionId: null, logDir: LOGS, turnId: randomUUID() });
  const res = await sub.promise;
  if (res.status !== 'done') return { ok: false, error: res.error || `协调者 ${planner.name} 调用失败（${res.status}）` };
  const parsed = parsePlan(res.finalText, members);
  if (!parsed.ok) return { ok: false, error: `计划解析失败：${parsed.error}`, raw: (res.finalText || '').slice(0, 600) };
  return { ok: true, plan: parsed.plan, planner: planner.id };
}

ipcMain.handle('desk:cancel', (_e, turnId) => {
  const sub = subs.get(String(turnId));
  if (!sub) return { ok: false, error: '没有这个运行中的任务' };
  sub.cancel();
  return { ok: true };
});

ipcMain.handle('desk:create-room', (_e, payload) => {
  const r = store.createRoom(String(payload?.name ?? '新房间'));
  broadcast('desk:room', r);
  return r;
});

ipcMain.handle('desk:reset-session', (_e, payload) => {
  store.clearSession(String(payload?.roomId ?? store.listRooms()[0].id), String(payload?.memberId ?? ''));
  return { ok: true };
});

ipcMain.handle('desk:get-log', (_e, payload) => {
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

ipcMain.handle('desk:open-artifact', (_e, payload) => {
  const p = String(payload?.path ?? '');
  if (p && existsSync(p)) {
    shell.showItemInFolder(p);
    return { ok: true };
  }
  return { ok: false, error: '文件不存在' };
});

function sendMessage(payload) {
  const text = String(payload?.text ?? '').trim();
  const roomId = payload?.roomId ?? store.listRooms()[0].id;
  if (!text) return { ok: false, error: '空消息' };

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
  store.addMessage(userMsg);
  broadcast('desk:message', userMsg);

  const turns = [];
  for (const m of targets) {
    const turnId = randomUUID();
    const d = { turnId, roomId, memberId: m.id, messageId: userMsg.id, status: 'queued', text: '', tool: null, ts: Date.now() };
    deliveries.set(turnId, d);
    store.upsertDelivery({ ...d, endedAt: null, durationMs: null });
    broadcast('desk:delivery', d);

    const before = snapshotDir(m.cwd);

    const sub = scheduler.submit(
      { member: m, prompt: text, sessionId: store.getSession(roomId, m.id), logDir: LOGS, turnId },
      {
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
      },
    );
    subs.set(turnId, sub);
    turns.push(turnId);

    sub.promise.then((res) => {
      subs.delete(turnId);
      if (res.sessionId) store.setSession(roomId, m.id, res.sessionId);

      let arts = [];
      try {
        arts = diffSnapshots(before, snapshotDir(m.cwd));
        if (arts.length) store.addArtifacts(turnId, arts);
      } catch {}

      const body =
        res.status === 'done'
          ? res.finalText
          : res.status === 'cancelled'
            ? res.finalText || '（已取消）'
            : `⚠️ ${res.error || '失败'}`;
      const memberMsg = {
        id: randomUUID(),
        roomId,
        sender: 'member',
        memberId: m.id,
        text: body,
        ts: Date.now(),
        turnId,
        status: res.status,
        durationMs: res.durationMs,
        artifacts: arts,
      };
      store.addMessage(memberMsg);
      broadcast('desk:message', memberMsg);

      const cur = deliveries.get(turnId);
      if (cur) {
        cur.status = res.status;
        cur.text = body;
        cur.durationMs = res.durationMs;
        store.upsertDelivery({ ...cur, endedAt: Date.now(), durationMs: res.durationMs });
        broadcast('desk:delivery', { ...cur, done: true });
        deliveries.delete(turnId);
      }
    });
  }
  return { ok: true, messageId: userMsg.id, turns };
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 960,
    minHeight: 600,
    title: '调度台',
    backgroundColor: '#f6f7f9',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  const devUrl = process.env.DESK_DEV_URL;
  if (devUrl) win.loadURL(devUrl);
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

app.whenReady().then(createWindow);
app.on('window-all-closed', () => app.quit());
