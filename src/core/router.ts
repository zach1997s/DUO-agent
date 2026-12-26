import type { MemberConfig } from './types.ts';

export interface MentionResult {
  /** 显式匹配到的成员（含 enabled=false 的，由调用方提示不可用） */
  targets: MemberConfig[];
  /** 是否出现 @all */
  all: boolean;
  /** 命中了 @all 但被禁用的成员 */
  disabled: MemberConfig[];
}

/**
 * 解析文本里的 @提及：@all 广播；@成员id 或 @成员名 定向。
 * 纯文本兜底（UI 的原子标签也是生成 "@id " 文本）。
 */
export function parseMentions(text: string, members: MemberConfig[]): MentionResult {
  const targets: MemberConfig[] = [];
  const disabled: MemberConfig[] = [];
  let all = false;
  const re = /@([A-Za-z0-9_\u4e00-\u9fa5-]+)/g;
  let m: RegExpExecArray | null;
  const seen = new Set<string>();
  while ((m = re.exec(text))) {
    const raw = m[1].toLowerCase();
    if (raw === 'all') {
      all = true;
      for (const mem of members) {
        if (mem.enabled === false) {
          if (!disabled.includes(mem)) disabled.push(mem);
        } else if (!seen.has(mem.id)) {
          seen.add(mem.id);
          targets.push(mem);
        }
      }
      continue;
    }
    const hit = members.find((x) => x.id.toLowerCase() === raw || x.name.toLowerCase() === raw);
    if (hit && !seen.has(hit.id)) {
      seen.add(hit.id);
      if (hit.enabled === false) disabled.push(hit);
      else targets.push(hit);
    }
  }
  return { targets, all, disabled };
}
