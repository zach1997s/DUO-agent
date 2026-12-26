import { readdirSync, statSync, promises as fsp } from 'node:fs';
import path from 'node:path';

export interface FileSnap {
  path: string;
  size: number;
  mtimeMs: number;
}

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'dist-ui',
  '.next',
  '__pycache__',
  '.venv',
  'venv',
  '.idea',
  '.vscode',
  '$RECYCLE.BIN',
]);

export function snapshotDir(root: string, maxDepth = 4, maxFiles = 5000): Map<string, FileSnap> {
  const out = new Map<string, FileSnap>();
  const walk = (dir: string, depth: number) => {
    if (out.size >= maxFiles) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (out.size >= maxFiles) return;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) continue;
        if (depth < maxDepth) walk(p, depth + 1);
      } else if (e.isFile()) {
        try {
          const st = statSync(p);
          out.set(p, { path: p, size: st.size, mtimeMs: Math.floor(st.mtimeMs) });
        } catch {}
      }
    }
  };
  walk(root, 0);
  return out;
}

/** 前后快照差分：新增或修改的文件（按修改时间倒序，最多 maxArtifacts 条） */
export function diffSnapshots(before: Map<string, FileSnap>, after: Map<string, FileSnap>, maxArtifacts = 200): FileSnap[] {
  const out: FileSnap[] = [];
  for (const [p, a] of after) {
    const b = before.get(p);
    if (!b || b.mtimeMs !== a.mtimeMs || b.size !== a.size) out.push(a);
  }
  out.sort((x, y) => y.mtimeMs - x.mtimeMs);
  return out.slice(0, maxArtifacts);
}

/** 异步版快照（S7：不阻塞 Electron 主进程事件循环；配合 queue 异步 onStart/onFinish 使用） */
export async function snapshotDirAsync(root: string, maxDepth = 4, maxFiles = 5000): Promise<Map<string, FileSnap>> {
  const out = new Map<string, FileSnap>();
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (out.size >= maxFiles) return;
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (out.size >= maxFiles) return;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) continue;
        if (depth < maxDepth) await walk(p, depth + 1);
      } else if (e.isFile()) {
        try {
          const st = await fsp.stat(p);
          out.set(p, { path: p, size: st.size, mtimeMs: Math.floor(st.mtimeMs) });
        } catch {}
      }
    }
  };
  await walk(root, 0);
  return out;
}
