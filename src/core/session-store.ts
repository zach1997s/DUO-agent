import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * 极简会话绑定存储（S1）：memberId -> 原生 sessionId。
 * S3 换成 SQLite 的 sessions 表（同接口）。
 */
export class SessionStore {
  private file: string;
  private data: Record<string, string> = {};

  constructor(file: string) {
    this.file = file;
    try {
      if (existsSync(file)) {
        const j = JSON.parse(readFileSync(file, 'utf8'));
        if (j && typeof j === 'object') this.data = j;
      }
    } catch {
      this.data = {};
    }
  }

  get(memberId: string): string | null {
    return this.data[memberId] ?? null;
  }

  set(memberId: string, sessionId: string) {
    this.data[memberId] = sessionId;
    this.save();
  }

  clear(memberId: string) {
    delete this.data[memberId];
    this.save();
  }

  private save() {
    try {
      mkdirSync(path.dirname(this.file), { recursive: true });
      writeFileSync(this.file, JSON.stringify(this.data, null, 2), 'utf8');
    } catch {}
  }
}
