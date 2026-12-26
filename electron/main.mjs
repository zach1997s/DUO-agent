import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { Scheduler } from '../dist/core/queue.js';
import { SessionStore } from '../dist/core/session-store.js';
import { parseMentions } from '../dist/core/router.js';

// Electron 的 ESM 主进程不提供具名导出 —— 用 createRequire 拿 CJS 的 electron API
const require = createRequire(import.meta.url);
const { app, BrowserWindow, ipcMain } = require('electron');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const LOGS = path.join(DATA, 'logs');
const STORE_FILE = path.join(DATA, 'desk-store.json');

mkdirSync(LOGS, { recursive: true });

const cfg = JSON.parse(readFileSync(path.join(ROOT, 'config', 'members.json'), 'utf8'));
const members = cfg.members.map((m) => ({ ...m, enabled: m.enabled !== false }));
const sessions = new SessionStore(path.join(DATA, 'sessions.json'));
const scheduler = new Scheduler({ maxConcurrent: 4 });

function loadStore() {
  try {
    if (existsSync(STORE_FILE)) {
      const j = JSON.parse(readFileSync(STORE_FILE, 'utf8'));
      if (j && Array.isArray(j.rooms) && Array.isArray(j.messages)) return j;
    }
  } catch {}
  return { rooms: [{ id: 'default', name: '默认房间', createdAt: Date.now() }], messages: [] };
}
const store = loadStore();
function saveStore() {
  try {
    writeFileSync(STORE_FILE, JSON.stringify(store, null, 2), 'utf8');
  } catch {}
}

/** turnId -> delivery 状态（运行中/落定） */
const deliveries = new Map();
/** turnId -> Submission */
const subs = new Map();
let win = null;

function broadcast(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

ipcMain.handle('desk:init', () => ({
  rooms: store.rooms,
  members: members.map((m) => ({ id: m.id, name: m.name, engine: m.engine, enabled: m.enabled })),
  messages: store.messages,
  deliveries: [...deliveries.values()].filter((d) => d.status === 'queued' || d.status === 'running'),
}));

ipcMain.handle('desk:send', (_e, payload) => sendMessage(payload));

function sendMessage(payload) {
  const text = String(payload?.text ?? '').trim();
  const roomId = payload?.roomId ?? store.rooms[0].id;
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
  store.messages.push(userMsg);
  saveStore();
  broadcast('desk:message', userMsg);

  const turns = [];
  for (const m of targets) {
    const turnId = randomUUID();
    const d = { turnId, memberId: m.id, messageId: userMsg.id, status: 'queued', text: '', tool: null, ts: Date.now() };
    deliveries.set(turnId, d);
    broadcast('desk:delivery', d);

    const sub = scheduler.submit(
      { member: m, prompt: text, sessionId: sessions.get(m.id), logDir: LOGS, turnId },
      {
        onEvent: (ev) => {
          const cur = deliveries.get(turnId);
          if (!cur) return;
          if (cur.status === 'queued') {
            cur.status = 'running';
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
      if (res.sessionId) sessions.set(m.id, res.sessionId);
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
      };
      store.messages.push(memberMsg);
      saveStore();
      broadcast('desk:message', memberMsg);
      const cur = deliveries.get(turnId);
      if (cur) {
        cur.status = res.status;
        cur.text = body;
        cur.durationMs = res.durationMs;
        broadcast('desk:delivery', { ...cur, done: true });
      }
    });
  }
  return { ok: true, messageId: userMsg.id, turns };
}

ipcMain.handle('desk:cancel', (_e, turnId) => {
  const sub = subs.get(String(turnId));
  if (!sub) return { ok: false, error: '没有这个运行中的任务' };
  sub.cancel();
  return { ok: true };
});

ipcMain.handle('desk:reset-session', (_e, memberId) => {
  sessions.clear(String(memberId));
  return { ok: true };
});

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
          const r = sendMessage({ text: process.env.DESK_AUTO });
          console.log('[auto] send ->', JSON.stringify(r));
        } catch (e) {
          console.error('[auto] send failed', e);
        }
      }, 800);
    }
    if (process.env.DESK_SHOT) {
      const t0 = Date.now();
      const tick = setInterval(async () => {
        const busy = [...deliveries.values()].filter((d) => d.status === 'queued' || d.status === 'running').length;
        const waited = Date.now() - t0;
        const base = process.env.DESK_AUTO ? 2500 : 1500;
        if ((waited > base && busy === 0) || waited > 150000) {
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
