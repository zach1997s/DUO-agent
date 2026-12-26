export interface PlanAssignment {
  member: string;
  task: string;
}

export interface Plan {
  summary: string;
  assignments: PlanAssignment[];
}

export interface PlanMember {
  id: string;
  name: string;
  enabled?: boolean;
}

export const MAX_ASSIGNMENTS = 4;

/** 构造给协调者（某个成员 CLI）的规划 prompt：要求只输出一个 JSON */
export function buildPlannerPrompt(goal: string, members: PlanMember[]): string {
  const avail = members
    .filter((m) => m.enabled !== false)
    .map((m) => `${m.id}（${m.name}）`)
    .join('、');
  return [
    '你是调度台的任务协调者。请把下面的用户目标拆解成分派计划。',
    `可用成员：${avail}`,
    '要求：',
    '- 只输出一个 JSON 对象，不要输出解释或任何额外文字（可放在 ```json 代码块里）',
    '- 格式：{"summary":"一句话概括","assignments":[{"member":"成员id","task":"给该成员的具体任务"}]}',
    `- assignments 1–${MAX_ASSIGNMENTS} 条；member 必须是可用成员的 id；task 必须自成一体（各成员互相看不到上下文）`,
    '',
    '用户目标：',
    goal,
  ].join('\n');
}

/** 从模型输出里解析计划 JSON 并校验（成员合法 / 非空 / 条数上限） */
export function parsePlan(text: string, members: PlanMember[]): { ok: boolean; plan?: Plan; error?: string } {
  let s = String(text ?? '').trim();
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(s);
  if (fence) s = fence[1].trim();
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start < 0 || end <= start) return { ok: false, error: '输出里没有 JSON' };
  s = s.slice(start, end + 1);

  let raw: any;
  try {
    raw = JSON.parse(s);
  } catch {
    return { ok: false, error: '计划 JSON 解析失败' };
  }
  const list = Array.isArray(raw?.assignments) ? raw.assignments : null;
  if (!list || !list.length) return { ok: false, error: '计划里没有 assignments' };

  const enabled = members.filter((m) => m.enabled !== false);
  const ids = new Set(enabled.map((m) => m.id.toLowerCase()));
  const nameToId = new Map(enabled.map((m) => [m.name.toLowerCase(), m.id.toLowerCase()]));

  const out: PlanAssignment[] = [];
  for (const it of list) {
    let member = String(it?.member ?? '').trim().toLowerCase();
    if (!ids.has(member)) member = nameToId.get(member) ?? member;
    if (!ids.has(member)) return { ok: false, error: `未知成员：${it?.member}` };
    const task = String(it?.task ?? '').trim();
    if (!task) return { ok: false, error: '存在空任务' };
    out.push({ member, task });
    if (out.length > MAX_ASSIGNMENTS) return { ok: false, error: `分派条数超过上限 ${MAX_ASSIGNMENTS}` };
  }
  return { ok: true, plan: { summary: String(raw?.summary ?? '').trim(), assignments: out } };
}

/** S12：分派执行后的回执汇总 prompt（协调者把各成员结果合成一段结论） */
export interface SummaryReceipt {
  memberName: string;
  task: string;
  body: string;
}

export function buildSummaryPrompt(planSummary: string, receipts: SummaryReceipt[]): string {
  const parts = receipts.map((r) => `- ${r.memberName}（任务：${String(r.task || '').slice(0, 200)}）：\n${String(r.body || '').slice(0, 1500)}`);
  return [
    '你是调度台的任务协调者。下面是一次分派计划的执行回执，请用中文写一份简明总结（要点式，≤400 字）。',
    '要求：只依据下面的回执内容，不要虚构；指出主要结论、分歧与待办。',
    '',
    `计划概述：${String(planSummary || '').slice(0, 300)}`,
    '',
    '各成员回执：',
    ...parts,
  ].join('\n');
}
