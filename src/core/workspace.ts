import path from 'node:path';
import os from 'node:os';
import { realpathSync } from 'node:fs';

export interface WorkspaceCheckOptions {
  homedir?: string;
  platform?: string;
  /** 测试可注入；默认取 SystemRoot / ProgramFiles / ProgramFiles(x86) / ProgramData */
  systemDirs?: string[];
}

export interface WorkspaceCheckResult {
  ok: boolean;
  reason?: string;
}

function defaultSystemDirs(): string[] {
  return [
    process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows',
    process.env.ProgramFiles || 'C:\\Program Files',
    process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
    process.env.ProgramData || 'C:\\ProgramData',
  ];
}

function tryReal(p: string): string | null {
  try {
    return realpathSync.native(p);
  } catch {
    return null;
  }
}

/**
 * S4/S6 安全校验：成员工作目录不能是
 *  - 相对路径 / 空 / UNC 网络路径
 *  - 磁盘根目录（D:\）
 *  - 用户主目录（含 realpath）
 *  - Windows 系统目录：SystemRoot / ProgramFiles / ProgramFiles(x86) / ProgramData（环境变量取，含 realpath）
 * 同时检查原路径与 realpath（防符号链接 / junction / 8.3 短名绕过）。
 */
export function validateWorkspaceDir(dir: string, opts: WorkspaceCheckOptions = {}): WorkspaceCheckResult {
  const platform = opts.platform ?? process.platform;
  const home = opts.homedir ?? os.homedir();
  if (!dir || !dir.trim()) return { ok: false, reason: '路径为空' };
  if (!path.isAbsolute(dir)) return { ok: false, reason: '不是绝对路径' };
  if (/^[\\/]{2}/.test(dir)) return { ok: false, reason: '不支持网络路径（UNC）' };

  const candidates: string[] = [path.resolve(dir)];
  const real = tryReal(dir);
  if (real && !candidates.some((c) => c.toLowerCase() === real.toLowerCase())) candidates.push(real);

  const homeResolved = path.resolve(home);
  const homes = new Set<string>([homeResolved.toLowerCase()]);
  const homeReal = tryReal(homeResolved);
  if (homeReal) homes.add(homeReal.toLowerCase());

  const sysDirs: string[] = [];
  for (const f of opts.systemDirs ?? defaultSystemDirs()) {
    if (!f) continue;
    sysDirs.push(path.resolve(f).toLowerCase());
    const fr = tryReal(f);
    if (fr) sysDirs.push(fr.toLowerCase());
  }

  for (const c of candidates) {
    const low = c.toLowerCase();
    const parsedRoot = path.parse(c).root;
    if (low === parsedRoot.toLowerCase()) return { ok: false, reason: '不能把磁盘根目录作为工作区' };
    if (homes.has(low)) return { ok: false, reason: '不能把用户主目录作为工作区' };
    // S7/S8：拒主目录下的 AppData；本应用自己的数据目录 %APPDATA%\duo-agent-desk 例外（打包版默认工作区就在这）
    let ownData = '';
    try {
      ownData = path.resolve(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'duo-agent-desk').toLowerCase();
    } catch {}
    for (const h of homes) {
      const prefix = h + path.sep + 'appdata';
      if (low === prefix || low.startsWith(prefix + path.sep)) {
        if (ownData && (low === ownData || low.startsWith(ownData + path.sep))) continue;
        return { ok: false, reason: '不能把用户主目录下的应用数据目录作为工作区' };
      }
    }
    if (platform === 'win32') {
      for (const ff of sysDirs) {
        if (low === ff || low.startsWith(ff + path.sep)) {
          return { ok: false, reason: `不能把系统目录作为工作区: ${ff}` };
        }
      }
    }
  }
  return { ok: true };
}
