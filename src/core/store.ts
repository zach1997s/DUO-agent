import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export interface Room {
  id: string;
  name: string;
  createdAt: number;
}

export interface StoredMessage {
  id: string;
  roomId: string;
  sender: 'user' | 'member';
  memberId?: string | null;
  text: string;
  ts: number;
  targets?: string[] | null;
  turnId?: string | null;
  status?: string | null;
  durationMs?: number | null;
  /** 仅在读取时附加（来自 artifacts 表） */
  artifacts?: Artifact[];
}

export interface StoredDelivery {
  turnId: string;
  roomId: string | null;
  memberId: string;
  messageId: string | null;
  status: string;
  text: string | null;
  tool: string | null;
  ts: number | null;
  endedAt: number | null;
  durationMs: number | null;
}

export interface Artifact {
  path: string;
  size: number;
  mtimeMs: number;
}

/**
 * S3 持久化：SQLite（node:sqlite，零依赖）。
 * 表：rooms / messages / deliveries / sessions / artifacts
 */
export class DeskStore {
  private db: DatabaseSync;

  constructor(file: string) {
    mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS rooms (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY, room_id TEXT NOT NULL, sender TEXT NOT NULL, member_id TEXT,
        text TEXT NOT NULL, ts INTEGER NOT NULL, targets TEXT, turn_id TEXT,
        status TEXT, duration_ms INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_messages_room_ts ON messages(room_id, ts);
      CREATE TABLE IF NOT EXISTS deliveries (
        turn_id TEXT PRIMARY KEY, room_id TEXT, member_id TEXT, message_id TEXT,
        status TEXT NOT NULL, text TEXT, tool TEXT, ts INTEGER, ended_at INTEGER, duration_ms INTEGER
      );
      CREATE TABLE IF NOT EXISTS sessions (
        room_id TEXT NOT NULL, member_id TEXT NOT NULL, session_id TEXT NOT NULL, updated_at INTEGER,
        PRIMARY KEY (room_id, member_id)
      );
      CREATE TABLE IF NOT EXISTS artifacts (
        id INTEGER PRIMARY KEY AUTOINCREMENT, turn_id TEXT NOT NULL, path TEXT NOT NULL,
        size INTEGER, mtime_ms INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_artifacts_turn ON artifacts(turn_id);
    `);
  }

  close() {
    try {
      this.db.close();
    } catch {}
  }

  // ---------- rooms ----------
  listRooms(): Room[] {
    const rows = this.db.prepare('SELECT id, name, created_at FROM rooms ORDER BY created_at ASC, rowid ASC').all() as any[];
    return rows.map((r) => ({ id: String(r.id), name: String(r.name), createdAt: Number(r.created_at) }));
  }

  createRoom(name: string): Room {
    const r: Room = { id: randomUUID(), name: name.trim() || '新房间', createdAt: Date.now() };
    this.db.prepare('INSERT INTO rooms(id, name, created_at) VALUES (?, ?, ?)').run(r.id, r.name, r.createdAt);
    return r;
  }

  ensureDefaultRoom(): Room {
    const list = this.listRooms();
    if (list.length) return list[0];
    return this.createRoom('默认房间');
  }

  /** 重命名房间；名称为空或房间不存在返回 null */
  renameRoom(id: string, name: string): Room | null {
    const nm = name.trim().slice(0, 60);
    if (!nm) return null;
    const res = this.db.prepare('UPDATE rooms SET name=? WHERE id=?').run(nm, id);
    if (!Number(res.changes)) return null;
    return this.listRooms().find((r) => r.id === id) ?? null;
  }

  /** 删除房间及其消息、投递记录、成员会话绑定、产物登记（只清库，不动磁盘文件）；房间不存在返回 false */
  deleteRoom(id: string): boolean {
    const turns = (this.db.prepare('SELECT DISTINCT turn_id FROM messages WHERE room_id=? AND turn_id IS NOT NULL').all(id) as any[]).map((r) =>
      String(r.turn_id),
    );
    this.db.exec('BEGIN');
    try {
      for (let i = 0; i < turns.length; i += 200) {
        const chunk = turns.slice(i, i + 200);
        this.db.prepare(`DELETE FROM artifacts WHERE turn_id IN (${chunk.map(() => '?').join(',')})`).run(...chunk);
      }
      this.db.prepare('DELETE FROM messages WHERE room_id=?').run(id);
      this.db.prepare('DELETE FROM deliveries WHERE room_id=?').run(id);
      this.db.prepare('DELETE FROM sessions WHERE room_id=?').run(id);
      const res = this.db.prepare('DELETE FROM rooms WHERE id=?').run(id);
      this.db.exec('COMMIT');
      return Number(res.changes) > 0;
    } catch (e) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw e;
    }
  }

  // ---------- messages ----------
  addMessage(m: StoredMessage) {
    this.db
      .prepare(
        'INSERT INTO messages(id, room_id, sender, member_id, text, ts, targets, turn_id, status, duration_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        m.id,
        m.roomId,
        m.sender,
        m.memberId ?? null,
        m.text,
        m.ts,
        m.targets ? JSON.stringify(m.targets) : null,
        m.turnId ?? null,
        m.status ?? null,
        m.durationMs ?? null,
      );
  }

  private mapMessage(r: any): StoredMessage {
    return {
      id: String(r.id),
      roomId: String(r.room_id),
      sender: r.sender,
      memberId: r.member_id ?? null,
      text: String(r.text),
      ts: Number(r.ts),
      targets: (() => {
        if (!r.targets) return null;
        try {
          const v = JSON.parse(String(r.targets));
          return Array.isArray(v) ? v : null;
        } catch {
          return null;
        }
      })(),
      turnId: r.turn_id ?? null,
      status: r.status ?? null,
      durationMs: r.duration_ms ?? null,
    };
  }

  listMessages(roomId: string): StoredMessage[] {
    const rows = this.db.prepare('SELECT * FROM messages WHERE room_id = ? ORDER BY ts ASC, rowid ASC').all(roomId) as any[];
    return rows.map((r) => this.mapMessage(r));
  }

  listAllMessages(): StoredMessage[] {
    const rows = this.db.prepare('SELECT * FROM messages ORDER BY ts ASC, rowid ASC').all() as any[];
    return rows.map((r) => this.mapMessage(r));
  }

  // ---------- deliveries ----------
  upsertDelivery(d: StoredDelivery) {
    this.db
      .prepare(
        `INSERT INTO deliveries(turn_id, room_id, member_id, message_id, status, text, tool, ts, ended_at, duration_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(turn_id) DO UPDATE SET status=excluded.status, text=excluded.text, tool=excluded.tool,
           ended_at=excluded.ended_at, duration_ms=excluded.duration_ms`,
      )
      .run(d.turnId, d.roomId, d.memberId, d.messageId, d.status, d.text, d.tool, d.ts, d.endedAt, d.durationMs);
  }

  private mapDelivery(r: any): StoredDelivery {
    return {
      turnId: String(r.turn_id),
      roomId: r.room_id ?? null,
      memberId: String(r.member_id),
      messageId: r.message_id ?? null,
      status: String(r.status),
      text: r.text ?? null,
      tool: r.tool ?? null,
      ts: r.ts != null ? Number(r.ts) : null,
      endedAt: r.ended_at != null ? Number(r.ended_at) : null,
      durationMs: r.duration_ms != null ? Number(r.duration_ms) : null,
    };
  }

  listActiveDeliveries(): StoredDelivery[] {
    const rows = this.db.prepare("SELECT * FROM deliveries WHERE status IN ('queued','running')").all() as any[];
    return rows.map((r) => this.mapDelivery(r));
  }

  /** 启动时调用：把上次遗留的 queued/running 一律标 interrupted（不自动重跑） */
  markStaleAsInterrupted(): StoredDelivery[] {
    const rows = this.db.prepare("SELECT * FROM deliveries WHERE status IN ('queued','running')").all() as any[];
    if (!rows.length) return [];
    this.db.prepare("UPDATE deliveries SET status='interrupted', ended_at=? WHERE status IN ('queued','running')").run(Date.now());
    return rows.map((r) => this.mapDelivery(r));
  }

  // ---------- sessions（按 房间 × 成员）----------
  getSession(roomId: string, memberId: string): string | null {
    const r = this.db.prepare('SELECT session_id FROM sessions WHERE room_id=? AND member_id=?').get(roomId, memberId) as any;
    return r ? String(r.session_id) : null;
  }

  setSession(roomId: string, memberId: string, sessionId: string) {
    this.db
      .prepare(
        `INSERT INTO sessions(room_id, member_id, session_id, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(room_id, member_id) DO UPDATE SET session_id=excluded.session_id, updated_at=excluded.updated_at`,
      )
      .run(roomId, memberId, sessionId, Date.now());
  }

  clearSession(roomId: string, memberId: string) {
    this.db.prepare('DELETE FROM sessions WHERE room_id=? AND member_id=?').run(roomId, memberId);
  }

  // ---------- artifacts ----------
  addArtifacts(turnId: string, list: Artifact[]) {
    const stmt = this.db.prepare('INSERT INTO artifacts(turn_id, path, size, mtime_ms) VALUES (?, ?, ?, ?)');
    for (const a of list) stmt.run(turnId, a.path, a.size, Math.floor(a.mtimeMs));
  }

  listArtifacts(turnId: string): Artifact[] {
    const rows = this.db.prepare('SELECT path, size, mtime_ms FROM artifacts WHERE turn_id=? ORDER BY id ASC').all(turnId) as any[];
    return rows.map((r) => ({ path: String(r.path), size: Number(r.size), mtimeMs: Number(r.mtime_ms) }));
  }

  /** S6：openArtifact 白名单——只允许打开登记过的产物路径 */
  isKnownArtifact(p: string): boolean {
    if (!p) return false;
    const r = this.db.prepare('SELECT 1 AS x FROM artifacts WHERE path = ? LIMIT 1').get(p) as any;
    return !!r;
  }

  listArtifactsForTurns(turnIds: string[]): Record<string, Artifact[]> {
    const out: Record<string, Artifact[]> = {};
    if (!turnIds.length) return out;
    // S7：每 500 个 turnId 分一批查询（防超 SQLite 变量上限）
    const uniq = [...new Set(turnIds)];
    const CHUNK = 500;
    for (let i = 0; i < uniq.length; i += CHUNK) {
      const part = uniq.slice(i, i + CHUNK);
      const ph = part.map(() => '?').join(',');
      const rows = this.db.prepare(`SELECT turn_id, path, size, mtime_ms FROM artifacts WHERE turn_id IN (${ph}) ORDER BY id ASC`).all(...part) as any[];
      for (const r of rows) {
        const k = String(r.turn_id);
        (out[k] ||= []).push({ path: String(r.path), size: Number(r.size), mtimeMs: Number(r.mtime_ms) });
      }
    }
    return out;
  }
}
