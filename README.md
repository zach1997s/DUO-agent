# DUO-agent · 调度台（本地多 agent 聊天调度台）

> 把多个 CLI agent（dsh / codex / 豆包 …）拉进同一个聊天窗口：`@` 派活、并行干活、各自独立会话与工作目录。
> 设计方案见 `docs/方案设计/最终方案_v1.md`（含三方独立方案、交叉评审、Stage0 实测）
>
> 作者：**AHzhangke**
>
> 数据目录（v0.8.1 起）：打包版默认 **<exe 所在目录>\data**（绿色便携，跟着安装目录走）；安装目录不可写时回退 `%APPDATA%\duo-agent-desk\data`；首次升级会自动把旧 `%APPDATA%\duo-agent-desk\data` 拷到新位置（拷完清空 `desk.db` 的 `sessions` 表：工作区路径已变，原生会话实体不在数据目录里，旧绑定续接会被原生 CLI 拒绝；各成员在新工作区开新会话）。

## 安装与运行

环境：Windows 10/11 + Node.js ≥ 22（实测 v24.14.0）

```bash
npm install        # 国内可加 --registry=https://registry.npmmirror.com
npm run build      # 编译内核（tsc → dist/）+ 构建界面（vite → dist-ui/）
npm start          # 打开 Electron 窗口
npm test           # 53 条单测（node --test test/*.test.ts）
```

## 现状

- **S1 运行内核**：完成（见下）
- **S2 聊天界面**：完成（Electron 45 + React 19 + Vite 8；主进程路由、斥候队列、成员页签、流式事件推送）
- **S3 持久化与恢复**：完成（SQLite `node:sqlite`：`data/desk.db`；重启把 queued/running 标 interrupted 不重跑；产物扫描+定位；日志查看器；多房间）
- **S4 安全加固与安装包**：完成（工作区校验；启动自检；codex 路径自动解析；electron-builder NSIS → `release\DUO-agent-Setup-0.3.0.exe`）
- **S5 协调者**：完成（「规划」按钮 → 协调者 dsh 出计划 JSON → 界面确认卡 → 逐条派发；`src/core/planner.ts`）
- **S6 狗粮修复**：完成（按三方代码评审修 8 个 P0：onStart/onFinish 时机、workspace realpath、IPC 来源校验/产物白名单、单实例锁+退出清理、取消兜底、runner 健壮性、doubao result、turnId；复评新回归已再修）
- **S7 P1 修复**：完成（async 快照、events 上限、IN 分片、AppData 拒入、doubao 权限可配、规划可取消；版本 0.4.1）
- **S8 WorkBuddy 成员接入**：完成（官方 WorkBuddy Code CLI 2.192.0 登录后可用；`src/core/adapters/workbuddy.ts` 真实现；成员 enabled；版本 0.5.0）
- **S10 对话修正**：完成（@提及剥离后再发给成员——修 dsh「子代理树」怪回复；WorkBuddy 收到 result 即收尾——64s→几秒；版本 0.5.3）
- **S11 轻量群聊共享上下文**：完成（发消息给成员时自动附上「其他成员近期发言」最近 6 条/每条 ≤500 字，供参考不必回应；版本 0.6.0）
- **S12 派发→收结果→协调者汇总**：完成（「确认派发」改为一次性 IPC：逐条派发 → 等全部 turn 结束 → 收各成员回执 → 协调者 dsh 出一段「协调者汇总」消息；版本 0.7.0）
- **v0.8 UI 重做（亮色科技风）**：完成（impeccable：浅冷灰底+细网格+深青点缀+等宽数字/编号；`design_ui/mockup_variants.html` 样片、`.impeccable.md` 设计上下文；版本 0.8.0）
- **v0.9 房间管理**：完成（房间悬停出 ✎/×：行内重命名（Enter 提交、Esc 取消）、删除（confirm 确认，级联清该房间消息/投递/会话绑定/产物登记，不动工作区文件）；只剩 1 个房间不给删，房间有运行中任务不给删；`desk:rename-room` / `desk:delete-room`；版本 0.9.0）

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

**S2 收尾注意**：持久化用 JSON（`data/desk-store.json`）；SQLite 放到 S3 再做。WorkBuddy 成员 `enabled:true`（S8 起接入官方 codebuddy CLI）。

## S3 结构（2026-12-27）

| 文件 | 说明 |
|---|---|
| `src/core/store.ts` | `DeskStore`（`node:sqlite`，零依赖）：表 rooms / messages / deliveries / sessions / artifacts；`markStaleAsInterrupted()`；sessions 按「房间×成员」 |
| `src/core/artifacts.ts` | `snapshotDir()` / `diffSnapshots()`：turn 前后对成员工作目录做快照差分（跳过 node_modules/.git/dist…），产物列表 |
| `electron/main.mjs` | 启动恢复：queued/running → interrupted 并补一条「（上次运行被中断）」消息；新 IPC：`desk:create-room` `desk:get-log` `desk:open-artifact`；每轮起止快照 → 落 artifacts |
| `src/ui/App.tsx` | 左栏房间列表 + 新建；成员消息加「日志」按钮（原始 JSONL 弹窗）与产物 chip（点击 → 资源管理器定位）；`已中断` 状态 |

**S3 实测（2026-12-27 00:30–00:33）**

- 单测 29/29：新增 store 5 条 + artifacts 2 条（rooms/messages/sessions/deliveries/artifacts + 快照差分）
- 真机：`@dsh 用工具在当前工作目录创建文件 test_artifact.txt…` → 7.6s 完成，产物 chip `test_artifact.txt · 6B` → `shots/s3_artifacts.png`；`data/desk.db` 落盘（rooms 1 / messages 2 / artifacts 1 / deliveries 1 / sessions 1）
- 重启恢复：往库中塞一条 running delivery 后重启 → 旧消息+产物仍在、新增「codex 已中断（上次运行被中断）」→ `shots/s3_restart.png`；未自动重跑、未杀进程
- 已知限制：`data/desk-store.json`（S2 遗留）不再使用；旧 sessions.json 不迁移（新库 sessions 从零开始）；`scripts/smoke.ts` 仍用 JSON 会话存储（独立于 App）

**S4 结构（2026-12-27 00:35–00:44）**

| 文件 | 说明 |
|---|---|
| `src/core/workspace.ts` | `validateWorkspaceDir()`：拒绝磁盘根目录 / 用户主目录 / `C:\Windows`、`Program Files`、`ProgramData` / 相对路径 |
| `src/core/selfcheck.ts` | `selfCheckMembers()`：启动自检（工作区合法性与存在性、可执行文件存在性）→ 结果进 `desk:init`，UI 顶部横幅告警 |
| `src/core/adapters/codex.ts` | `resolveCodexExe()`：Codex 更新会换 hash 目录（实测 `6345be…`→`d4f3af…`），改为扫描 `%LOCALAPPDATA%\OpenAI\Codex\bin\*\codex.exe` 取最新；可用 `CODEX_EXE` 覆盖 |
| `electron/main.mjs` | 打包态：数据目录改为 `%APPDATA%\duo-agent-desk\data`（userData/data）、成员 cwd 用 `data\workspaces\<id>`；非打包态仍用项目内 `data/`；非法工作区成员自动停用 |
| `package.json` | `build` 配置：appId `com.duoagent.desk`，productName `DUO-agent`，NSIS（可改安装目录、桌面/开始菜单快捷方式），artifact `release\DUO-agent-Setup-<ver>.exe` |

**S4 实测**

- 单测 **35/35**（新增 security 6 条：workspace 5 + selfcheck 1）
- 打包：`electron-builder --win nsis --x64` 成功，产物 `release\DUO-agent-Setup-0.3.0.exe`（121,586,507 B，**无签名**，安装时 SmartScreen 会提示）；`release\` 已加 .gitignore
- 打包版真机运行：`@codex 只回复一个字：好` → 17.8s 回「好」→ `shots/s4_packaged_chat.png`；数据落在 `%APPDATA%\duo-agent-desk\data`（desk.db/logs/workspaces）
- 自检生效案例：打包后首跑捕获到 Codex 更新换路径（原硬编码 6345be… 失效），随之加 `resolveCodexExe()`
- 构建依赖镜像：`ELECTRON_MIRROR` + `ELECTRON_BUILDER_BINARIES_MIRROR` 指向 npmmirror

**S5 协调者（2026-12-27 01:08–01:14）**

| 文件 | 说明 |
|---|---|
| `src/core/planner.ts` | `buildPlannerPrompt(goal, members)`（要求只输出 JSON）；`parsePlan(text, members)`（抽代码块/裸 JSON，成员 id 或中文名映射，校验 1–4 条、非空、成员必须启用） |
| `electron/main.mjs` | IPC `desk:plan`：用 dsh 当协调者跑一次无状态 turn → `parsePlan` → 返回计划（不落聊天记录、不建 delivery） |
| `src/ui/App.tsx` | 输入框旁「规划」按钮；计划卡片（summary + 各条 member/task + 「确认派发」/「放弃」）；确认后逐条 `@成员 task` 走正常发送链路 |

**S5 实测**

- 单测 **41/41**（+planner 6 条）
- 真机 UI 流程（`DESK_PLAN_AUTO` 模拟输入+点「规划」→ 卡片出现 → `DESK_PLAN_DISPATCH` 点「确认派发」）：
  - 目标「用 dsh 和 codex 分别用一句话解释什么是多线程」→ 协调者 dsh 输出计划「让 dsh 和 codex 各自用一句话解释多线程」2 条 → `shots/s5_plan.png`
  - 确认派发 → 生成两条 `@dsh …` / `@codex …` 消息 → dsh 6.5s、codex 17.6s 各自作答 → `shots/s5_dispatch.png`
- 约定：协调者固定用 dsh（`engine==='dsh'` 的第一个启用成员，找不到就取第一个启用的）；计划不自动执行、必须人工点确认；最多 4 条

## S6 狗粮修复（2026-12-27 01:38–01:52）

| 修复项 | 落点 |
|---|---|
| sessionId / 基线快照改在「真正拿到执行槽」时取 | `queue.ts` 新增 `onStart`/`onFinish` 钩子；main 的 `sendMessage` 用 `onStart` 读 session + `snapshotDir`，`onFinish` 里落库（`finalizeTurn`） |
| 工作区校验 | `workspace.ts`：`realpathSync.native` 双路径比 + 系统目录取环境变量 + 拒 UNC；main：spawn 前再校验一次（非法→记失败消息） |
| IPC 安全 | main：`handle()` 统一 `isTrustedSender`（file:// 仅 dist-ui；dev 严格 origin）；`openArtifact` 需在 artifacts 表 + 在成员工作区内；`sandbox:true`；`will-navigate`/`setWindowOpenHandler` 拒绝；`DESK_DEV_URL` 仅本机 |
| 单实例 + 退出清理 | `requestSingleInstanceLock`（拿不到锁 `process.exit(0)`，不进初始化）；`second-instance` 聚焦；`before-quit` 取消运行中 turn + `store.close()`（`quitting` 守卫防关闭后写库） |
| 取消兜底 | `runner.ts`：`taskkill` 挂 `error` 回退 `child.kill()`；watchdog 3s 升级强杀、8s 仍未关才 `finish`；`logStream.on('error')`；`extractFinal` try/catch；stderr 内存上限 512KB；turnId 安全文件名 |
| 其它 | `doubao` result 兼容 string；`store` targets JSON.parse 容错 + `isKnownArtifact`；`members.json` 容错回退；`desk:send` 校验 roomId；queue 排队取消也走 `onFinish`（复评抓到的回归） |

**测试**：43/43（+1 queue 排队取消 onFinish）。
**狗粮第 2 轮**：三家对照修复版复评 → P0 大多确认已修；指出新回归（排队取消不走 onFinish）→ 已修 + 加测试；另补 watchdog 升级、quitting 守卫、sender 严格 origin、openArtifact 工作区校验。
**仍未修（P1）**：`listArtifactsForTurns` 的 IN 分片、`events` 无上限、`snapshotDir` 同步 IO、doubao always_allow 可配置、planner 可取消、workspace 主目录子目录（AppData 等）拒入。

## S7 P1 修复（2026-12-27 01:52–01:58）

- `queue.ts`：`onStart`/`onFinish` 支持 async（`settle()` 统一收尾，等 onFinish 完成再释放成员槽位）
- `artifacts.ts`：新增 `snapshotDirAsync`（fs.promises）；main 的 onStart / finalizeTurn 改用异步快照，不再同步扫目录阻塞主进程
- `runner.ts`：`events` 内存上限 2000（原始 JSONL 仍全量落盘），最终答案额外用 lastFinalText 兜底
- `store.ts`：`listArtifactsForTurns` 按 500 个 turnId 分批查（防超 SQLite 变量上限）
- `workspace.ts`：拒主目录下的 AppData（含子目录）
- `doubao.ts`：`--permission-mode` 可配（`member.permissionMode` / `DOUBAO_PERMISSION_MODE` 环境变量，默认 always_allow）
- `main.mjs` + UI：协调者规划 turn 可取消（`desk:cancel-plan`；规划中按钮变「取消规划」）；goal 限 8000 字
- 测试 44/44；版本 0.4.1

## S8 WorkBuddy 成员接入（2026-12-27 02:24–02:32）

- **根因**：桌面版内嵌的 codebuddy 是 lite-wb 壳（无 TUI、不认桌面登录态）→ 改用官方 npm 包 `@tencent-ai/codebuddy-code`（2.192.0，全局安装）；`codebuddy` 交互里 `/login` → Chinese Site 浏览器授权成功
- `src/core/adapters/workbuddy.ts`（替换原占位）：
  - 命令：`cmd /c codebuddy.cmd -p --output-format stream-json [--dangerously-skip-permissions | --permission-mode X] [--resume <session_id>]`；prompt 走 stdin
  - 事件：`system/init{session_id}` → session；`assistant.content[]` 的 text / thinking / tool_use；`user{tool_result}`；`result{is_error,result}` → final text / error
  - `resolveCodebuddyExe()`：`CODEBUDDY_CLI` → `~/.workbuddy/binaries/node/versions/*/codebuddy.cmd`
- `selfcheck` + `members.json`：WorkBuddy `enabled:true`（`@all` 现在 4 个成员都能派）
- main：exit 0 但没有 finalText 且事件里有 error（如认证失败）时，记 failed 并把错误文案显示进气泡（不再显示空白「完成」）
- 样例 `test/fixtures/workbuddy_sample.jsonl`（用户 cmd 里的真实成功输出）；测试 **45/45**
- 注意：WorkBuddy 的沙箱会拦 `CodeBuddyExtension\Data\Public\auth\*.info` 读取，「从 WorkBuddy 里启动的 Electron」调 workbuddy 会认证失败；正常 cmd / 双击启动的打包版不受限 → 真机验证要在 cmd 里开打包版

## S10 对话修正（2026-12-27 03:16–03:25，v0.5.3）

- **dsh 回复怪异**（"`@workbuddy`…不在这个子代理树里"）：群消息带 @提及 被原样转发，dsh 把自己的 subagent 语法套上去了。修：`stripMentions()`（router.ts）发给成员前剥掉 `@id/@name/@all`（未知 @ 与邮箱不动；消息记录仍保留原文）；`main.sendMessage` 用剥后文本作 memberPrompt；router 单测 +1（5 断言）
- **WorkBuddy 慢（~64s）**：日志时间戳分解 —— 其 API 用时仅 3–4s，但 `result` 事件后 CLI 还要 ~45–60s 才退出 + 启动 ~14s。修：`Adapter.finishOnFinal`（类型）+ runner：收到 final 文本事件 1.2s 后 `taskkill /T /F` 收尾、按 done 结束；workbuddy 适配器置 `finishOnFinal: true`
- 测试 47/47

## S11 轻量群聊共享上下文（2026-12-27 03:23–03:30，v0.6.0）

- 需求：新建房间里四个 agent 原本互相看不见（各自独立会话）；选 A 方案「轻量共享」。
- `src/core/context.ts`：`withGroupContext(basePrompt, others, maxOthers=6, maxChars=500)` → 产出
  `【群聊背景：以下是同房间其他成员近期的发言，仅供参考，不必逐条回应】` + 逐行 `- 名字：文本` + `【你收到的消息】` + 原消息；
- `main.sendMessage`：取同房间历史里的 member 回复（排除目标成员自己的）→ 附上下文后作为该成员的 prompt；只带纯文本（不含思考/工具过程）；房间无他人回复时不附。
- 原生 session 仍各自独立（附的是摘要式背景，不是共享历史）。
- 测试 50/50（+context 3 条）。

## S12 派发→收结果→协调者汇总（2026-12-27 03:32–03:40，v0.7.0）

- `planner.ts`：新增 `buildSummaryPrompt(planSummary, receipts[])`（只依据回执、≤400 字、指出结论/分歧/待办；单条回执截 1500 字）
- `main.mjs`：新 IPC `desk:dispatch-plan`：逐条 `sendMessage('@member task')` → 收集各自 turnId → 等全部 `sub.promise` 结束 → 组装回执 → 用 dsh 跑一次汇总 turn（可被「取消规划」取消）→ 落一条 `memberId='coordinator'` 的消息（`【协调者汇总】…`，带 turnId 可看日志）
- `preload.cjs`：`dispatchPlan(payload)`；`App.tsx`：按钮改调新 API，派发中显示「派发中…（等回执并汇总）」并禁用；协调者消息名字/颜色特殊显示（深色「协调者」）
- 各成员仍各自独立会话，回执为纯文本 finalText；失败/取消以「（failed：…）」形式进入回执
- 测试 51/51（+planner summary 用例 1）

## v0.8 UI 重做 · 亮色科技风（2026-12-27 03:53–04:05）

- 依据 `impeccable` 技能：先出样片（`design_ui/mockup_variants.html`，截图 `shots/mockup_variants.png`）→ 用户选 B 亮色 → 写 `.impeccable.md` 设计上下文
- `src/ui/styles.css` 全量重写（浅冷灰 `#f2f5f8` + 白面板 + 28px 细网格 + 深青 `#0e7490`；Bahnschrift / Cascadia Mono / 微软雅黑 UI）
- `src/ui/App.tsx` 重排结构：侧栏 `DUO//AGENT` 品牌 + 版本号（来自 init.version）、`ROOMS · 房间` 编号 01/02、`AGENTS · 成员` 状态点（运行中脉冲）、底部 `x / y ONLINE` + `AHZHANGKE`；顶栏编号页签；方形等宽字头像 + 元信息行；协调者消息为左竖线 `COORDINATOR · 协调者汇总` 卡片；产物 chip；计划卡青色描边；输入区竖排「规划 / 发送」
- 窗口标题改 `DUO-agent 调度台`、背景 `#f2f5f8`；`desk:init` 增加 `version`
- 离线预览校验：`design_ui/_preview.cjs` + `_fakepreload.cjs`（假数据渲染 `dist-ui`）→ `shots/ui_v080.png`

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

## 还没做（后续）

- 代码签名（消除 SmartScreen 提示）、自动更新
