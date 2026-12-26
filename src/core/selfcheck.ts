import { existsSync, statSync } from 'node:fs';
import type { MemberConfig } from './types.ts';
import { validateWorkspaceDir } from './workspace.ts';
import { resolveCodexExe } from './adapters/codex.ts';
import { resolveCodebuddyExe } from './adapters/workbuddy.ts';
import { DEFAULT_DOUBAO_EXE } from './adapters/doubao.ts';

export interface SelfCheckItem {
  id: string;
  name: string;
  engine: string;
  ok: boolean;
  messages: string[];
}

const DEFAULT_EXE: Record<string, string | undefined> = {
  doubao: DEFAULT_DOUBAO_EXE,
};

/** 启动自检（纯函数，便于测试）：工作区合法性 / 工作区存在性 / 可执行文件存在性 */
export function selfCheckMembers(members: MemberConfig[]): SelfCheckItem[] {
  return members.map((m) => {
    if (m.enabled === false) {
      return { id: m.id, name: m.name, engine: m.engine, ok: true, messages: ['未启用'] };
    }
    const messages: string[] = [];
    const w = validateWorkspaceDir(m.cwd);
    if (!w.ok) messages.push(`工作区非法：${w.reason}`);
    else if (!existsSync(m.cwd)) messages.push(`工作区不存在（启动时会自动创建）：${m.cwd}`);

    const exe = m.exe ?? (m.engine === 'codex' ? resolveCodexExe() : m.engine === 'workbuddy' ? resolveCodebuddyExe() : DEFAULT_EXE[m.engine]);
    if (exe) {
      let exists = false;
      try {
        exists = existsSync(exe) && statSync(exe).isFile();
      } catch {}
      if (!exists) messages.push(`可执行文件不存在：${exe}`);
    }
    const ok = messages.length === 0;
    return { id: m.id, name: m.name, engine: m.engine, ok, messages };
  });
}
