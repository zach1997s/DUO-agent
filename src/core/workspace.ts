import path from 'node:path';
import os from 'node:os';

export interface WorkspaceCheckOptions {
  homedir?: string;
  platform?: string;
}

export interface WorkspaceCheckResult {
  ok: boolean;
  reason?: string;
}

/**
 * S4 安全校验：成员工作目录不能是
 *  - 相对路径 / 空
 *  - 磁盘根目录（D:\）
 *  - 用户主目录
 *  - Windows 系统目录（SystemRoot、Program Files、ProgramData）
 */
export function validateWorkspaceDir(dir: string, opts: WorkspaceCheckOptions = {}): WorkspaceCheckResult {
  const platform = opts.platform ?? process.platform;
  const home = opts.homedir ?? os.homedir();
  if (!dir || !dir.trim()) return { ok: false, reason: '路径为空' };
  if (!path.isAbsolute(dir)) return { ok: false, reason: '不是绝对路径' };

  const norm = path.resolve(dir);
  const parsed = path.parse(norm);
  if (norm === parsed.root) return { ok: false, reason: '不能把磁盘根目录作为工作区' };

  if (home && norm.toLowerCase() === path.resolve(home).toLowerCase()) {
    return { ok: false, reason: '不能把用户主目录作为工作区' };
  }

  if (platform === 'win32') {
    const forbidden = [
      process.env.SystemRoot || 'C:\\Windows',
      'C:\\Program Files',
      'C:\\Program Files (x86)',
      'C:\\ProgramData',
    ];
    const nlow = norm.toLowerCase();
    for (const f of forbidden) {
      const ff = path.resolve(f).toLowerCase();
      if (nlow === ff || nlow.startsWith(ff + path.sep)) {
        return { ok: false, reason: `不能把系统目录作为工作区: ${f}` };
      }
    }
  }
  return { ok: true };
}
