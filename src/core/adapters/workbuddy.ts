import type { Adapter, NormalizedEvent, TurnRequest } from '../types.ts';

/**
 * WorkBuddy 成员（待接入占位）
 *
 * 现状（2026-12-26 实测）：
 *  - 桌面端内置 codebuddy CLI 2.185.0（...\WorkBuddy\versions\<v>\resources\app.asar.unpacked\cli\bin\codebuddy）
 *    必须 CODEBUDDY_FORCE_LITE_WB_BUNDLE=1 且用 node 绝对路径才能起来
 *  - headless 返回 Authentication required（不认桌面登录态）；-p "/login" 被认证门拦；
 *    无 TUI bundle；无独立安装的 codebuddy.exe
 *  - 已抓到的事件格式（Claude Code 风格）：system init / assistant / result
 * 待认证打通（CODEBUDDY_API_KEY 或官方开放 CLI）后，按下面 sketch 实现：
 *   args: ['-p','-','--output-format','stream-json']  + --resume <id>
 *   parse: system/init → session(session_id); assistant.content[].text → text;
 *          result{result:content} → text(final) / is_error → error
 */
export const workbuddyAdapter: Adapter = {
  engine: 'workbuddy',

  buildInvocation(_req: TurnRequest) {
    throw new Error('WorkBuddy 成员待接入：内置 codebuddy CLI 认证未通（详见 Stage0 报告 §4）');
  },

  parseLine(_line: string): NormalizedEvent | null {
    return null;
  },

  extractFinal(_events: NormalizedEvent[]): string {
    return '';
  },
};
