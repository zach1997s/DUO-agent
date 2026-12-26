/**
 * S11：轻量群聊共享上下文。
 * 每次 @某成员时，把它"其他成员最近 N 条回复（纯文本）"附在 prompt 前面作参考，
 * 让成员之间能"接得上话"（但自己会话仍独立，不共享原生 session）。
 */
export interface OtherReply {
  name: string;
  text: string;
}

export function withGroupContext(basePrompt: string, others: OtherReply[], maxOthers = 6, maxChars = 500): string {
  const list = (others || []).slice(-maxOthers);
  if (!list.length) return basePrompt;
  const lines = list.map((o) => `- ${o.name}：${String(o.text || '').replace(/\s+/g, ' ').trim().slice(0, maxChars)}`);
  return `【群聊背景：以下是同房间其他成员近期的发言，仅供参考，不必逐条回应】\n${lines.join('\n')}\n\n【你收到的消息】\n${basePrompt}`;
}
