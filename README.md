# DUO-agent · 调度台（本地多 agent 聊天调度台）

> 把多个 CLI agent（dsh / codex / 豆包 …）拉进同一个聊天窗口：`@` 派活、并行干活、各自独立会话与工作目录。
> 设计方案见 `docs/方案设计/最终方案_v1.md`（含三方独立方案、交叉评审、Stage0 实测）

## 安装与运行

环境：Windows 10/11 + Node.js ≥ 22（实测 v24.14.0）

```bash
npm install        # 国内可加 --registry=https://registry.npmmirror.com
npm run build      # 编译内核（tsc → dist/）+ 构建界面（vite → dist-ui/）
npm start          # 打开 Electron 窗口
npm test           # 22 条单测（node --test test/*.test.ts）
```

## 现状

- **S1 运行内核**：完成（见下）
- **S2 聊天界面**：完成（Electron 45 + React 19 + Vite 8；主进程路由、斥候队列、成员页签、流式事件推送）

## S2 结构

| 文件 | 说明 |
|---|---|
| `electron/main.mjs` | 主进程：IPC 处理（init/send/cancel/reset-session）、@ 路由（`parseMentions`）、Scheduler 调度、`data/desk-store.json` 存房间/消息、事件广播（desk:message / desk:delivery / desk:event） |
| `electron/preload.cjs` | contextBridge 只暴露 `window.desk` 白名单 API |
| `src/ui/` | React 单页：左栏成员状态 / 页签（群聊 + 各成员）/ 消息流 / 运行中占位（含取消按钮） / `@` 补全 / 发送 |
| `src/core/router.ts` | `parseMentions(text, members)` → targets/all/disabled |
| `scripts/smoke.ts` | 真实 CLI 冒烟（同 S1） |

**运行**：`npm run build` → `npm start`（Electron 窗口）；UI 构建产物在 `dist-ui/`，内核编译产物在 `dist/core/`。
**测试**：`node --test test/*.test.ts` → 22/22 通过（含 adapter/runner/queue/router）。

**S2 实测（2026-12-26 22:44–22:46）**

- 启动主窗口（空态）→ `shots/s2_shot.png`：左栏成员状态（dsh/codex/豆包 + WorkBuddy 未启用）、页签（群聊/dsh/codex/豆包）、输入框
- `@dsh 只回复两个字：好的` → 7.9s 回「好的」→ `shots/s2_chat.png`
- `@all 只回复一个字：好` → 三个成员并行回复：dsh 8.1s / codex 18.6s / 豆包 23.8s → `shots/s2_all.png`
- 坑：从 WorkBuddy 的 shell 里启动时环境中带 `ELECTRON_RUN_AS_NODE=1`（electron.exe 变普通 node 跑），要 `env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS electron.exe .`；普通 cmd 里 `npm start` 即可
- 数据：消息 `data/desk-store.json`，会话 `data/sessions.json`，原始日志 `data/logs/`

**S2 收尾注意**：持久化用 JSON（`data/desk-store.json`）；SQLite 放到 S3 再做。WorkBuddy 成员 `enabled:false`（@all 会跳过它）。

## S1 原始内容（保留）

> 本地多 agent 聊天调度台 —— 方案见 `..\方案设计\最终方案_v1.md`；本目录是 **S1 运行内核**（无 UI，Node 直接跑）。

## 现状（S1 完成）

| 模块 | 文件 | 说明 |
|---|---|---|
| 类型 | `src/core/types.ts` | 归一化事件（9 类）、成员/请求/结果类型 |
| 适配器 | `src/core/adapters/dsh.ts` `codex.ts` `doubao.ts` | 三家真实事件解析 + 命令行拼装；`workbuddy.ts` 占位（认证未通） |
| 运行器 | `src/core/runner.ts` | 一次 turn 一个短命子进程：prompt 走 stdin、stdout 逐行解析、原始 JSONL 落盘、**软截止**（只提示不杀）、取消 `taskkill /pid /T /F` |
| 调度队列 | `src/core/queue.ts` | 同成员 FIFO（同成员同时只 1 条 running）、跨成员并行、全局并发上限 4、排队/运行中都可取消 |
| 会话存储 | `src/core/session-store.ts` | `data/sessions.json`：memberId → 原生 sessionId（S3 换 SQLite） |
| 冒烟脚本 | `scripts/smoke.ts` | `node scripts/smoke.ts <memberId> "<prompt>" [--new]`（真调 CLI，消耗额度） |
| 成员配置 | `config/members.json` | 4 个成员（workbuddy 占位） |

**不依赖任何 npm 包**：Node 24 直接跑 `.ts`（type stripping），`node:test` 做测试。

## 怎么跑

```bash
# 单测（16 条，全部通过）
node --test test/adapters.test.ts test/runner.test.ts test/queue.test.ts

# 真实冒烟（会调 CLI 消耗额度）
node scripts/smoke.ts dsh   "只回复两个字：好的"
node scripts/smoke.ts codex "只回复两个字：好的"
node scripts/smoke.ts doubao "只回复两个字：好的"
# 续跑（自动用 data/sessions.json 里的 session id）
node scripts/smoke.ts dsh "上一轮我让你回复什么字？"
# 强制新会话
node scripts/smoke.ts dsh "..." --new
```

## S1 实测记录（2026-12-26 晚）

- 单测：16/16 通过（适配器 7、runner 5、队列 4）
- 真机冒烟（经内核端到端）：
  - dsh：7.8s → `session-6016dd8a-…`，finalText「好的」；续跑复述「好的」✅
  - codex：17.8s → `01a2b29a-…`，finalText「好的」；续跑复述「好的」✅
  - 豆包：18.2s → `38462080806686978`，finalText「好的」；续跑复述「好的」✅
- 踩到并修掉的坑：**codex `exec resume` 不接受 `--color`**（首轮 exec 可以）；`resume` 也无 `-s`/`-C`，sandbox 由 `-c windows.sandbox="unelevated"` + 当前 cwd 决定
- 日志：`data/logs/<turnId>.jsonl`（原始 stdout）+ `<turnId>.stderr.txt`

## 还没做（S3+）

- **S3**：SQLite 持久化、重启恢复（running/queued → interrupted，不自动重跑）、产物扫描与定位、日志查看器、多房间
- **S4**：安全加固（工作区校验）、NSIS 安装包、启动自检
- WorkBuddy 成员接入（等 `CODEBUDDY_API_KEY` 或官方开放 CLI）
