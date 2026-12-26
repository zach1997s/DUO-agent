# 方案_R1（WorkBuddy）

- 日期：2026-12-26
- 依据：`需求描述.md`（MVP 判定线、硬约束）+ 本机 `dsh --help`、`codex exec --help`、`codex exec resume --help` 等实查；未核实处已标「未验证」

## 0. 一句话结论

**可行。** 推荐**自建一个轻量本地 Web 调度台**（Node 后端 + 浏览器单页 + SSE），不引入 agent 框架；dsh / codex 以「一次 turn 起一个短命子进程 + 读 `--json` 事件流」的方式驱动。MVP 约 **5–8 人天**（一人 + AI 辅助）。

## 1. 整体架构

```mermaid
flowchart LR
  U[浏览器单页 UI] -- HTTP --> S[Node 本机服务 127.0.0.1:5178]
  S -- SSE 事件流 --> U
  S --- R[路由层<br/>@ 解析 / 并行 / 超时 / 取消]
  R --- T[Turn Runner<br/>child_process.spawn]
  T --> D[dsh --profile headless --json]
  T --> C[codex exec --json]
  T -. 可扩展 .-> X[任意 CLI/API 成员]
  S --- F[(data/<br/>rooms.json · messages.jsonl · events/*.jsonl)]
```

- **常驻**：只有一个 Node 服务进程；另开一个浏览器页面当 UI。
- **成员（agent）**：每次被 @ 时，起一个**短命子进程**跑完这一轮就退出；不做常驻会话进程。
- **输入走 stdin**（不走命令行参数，避免转义和长度坑）；**读 stdout 的 JSONL 事件流**逐行解析 → 经内存事件总线 → SSE 推到 UI。
- **工作目录隔离**：每个成员一个独立 cwd（沙箱根）；dsh 用 `--permission-mode workspace-write`，codex 用 `-s workspace-write -C <cwd>`。

## 2. 关键设计决策与取舍

| # | 决策 | 为什么 | 代价 / 反方 |
|---|---|---|---|
| D1 | 进程模型：**一次 turn 一个子进程**，不做常驻/交互式 TUI | dsh、codex 现成的非交互入口都是单轮退出型；TUI 不可脚本化；子进程崩了不拖累主服务 | 多轮语义要靠 session 续跑（dsh `--session-id`；codex `exec resume <id>`）；首轮要抓会话 id |
| D2 | 上下文隔离：**每个成员一条独立会话线程**，不做共享上下文 | 隔离天然由各家 CLI 自己维护；不会串味；事故面小 | 「让 B 看到 A 的输出」得显式引用（用户或协调者把 A 的文本贴进 @B 的消息）；不是自动同步 |
| D3 | 通信：**本地 HTTP + SSE**，不写 Electron | 零 UI 框架，浏览器即界面；SSE 单向推够用，比 WebSocket 简单；无打包问题 | MVP 启动要开终端敲 `node server.js`；做成双击 exe 要后期套壳（Electron/Tauri，+1–2 天） |
| D4 | 路由：**显式 @ 才派活**（`@dsh` / `@codex` / `@all`），无 @ 给默认成员；协调者（PM）是可选成员 | 透明可控，不会冒出意外花费；@all 并行 = 同时起多个 turn | 没有自动「派给最合适的成员」，需要用户或 PM 显式指派 |
| D5 | 成员可扩展：一份 `members.json` 描述**任意 CLI**；解析器分 `dsh-json` / `codex-json` / `raw` 三种 | 新增成员只改配置不改代码；未知事件原样保留展示，不丢数据 | 不同 CLI 的事件 schema 要各自适配；某个 CLI 改事件格式要跟着改解析器 |
| D6 | 安全与止损：**绑 127.0.0.1、spawn 不走 shell 拼接、prompt 走 stdin、每成员独立 cwd、turn 级超时 + 取消、默认不做成员间自动互聊** | 防命令注入、防越权写别人目录、防无限互聊烧钱 | 成员共享同一目录的场景要用户自己配置并承担碰撞风险；权限边界最终靠 CLI 自己的 sandbox 实现 |

## 3. 技术选型与理由

| 层 | 选型 | 理由 |
|---|---|---|
| 后端 | **Node.js 原生**（`http` + `child_process.spawn` + `fs`），不引框架 | 零依赖、本机现成；SSE 十几行；不引入 LangChain / AutoGen / LangGraph——我们只要「进程 + 事件流」编排，不需要 agent 抽象 |
| 前端 | **单页原生 HTML/CSS/JS**（无构建） | 三个面板：成员列表（状态点）、消息流（@ 着色）、实时日志抽屉 |
| 存储 | **JSON / JSONL 文件**（`data/rooms.json`、`messages.jsonl`、`events/<turnId>.jsonl`） | 零依赖、可读、可 grep；量级（单机个人）完全够；不用 SQLite 免原生模块坑 |
| 流式 | **SSE**（`EventSource`） | 单向、自动重连；事件同时落盘，重连后能回放 |
| 后期 | Electron 或 Tauri 套壳 / `.bat` 启动器 | P0 不做 |

## 4. 数据模型 / 核心接口

```jsonc
// data/members.json
{ "members": [
  { "id": "dsh", "name": "dsh", "engine": "dsh-json",
    "cmd": "dsh", "argsPrefix": ["--profile","headless","--permission-mode","workspace-write","--approval-policy","never","--json"],
    "cwd": "D:\\...\\rooms\\default\\dsh",
    "sessionId": null },
  { "id": "codex", "name": "codex", "engine": "codex-json",
    "cmd": "codex.exe", "argsPrefix": ["exec","-s","workspace-write","--skip-git-repo-check","--json"],
    "cwd": "D:\\...\\rooms\\default\\codex",
    "sessionId": null }
] }

// data/messages.jsonl（每行一条）
{"id":"m1","ts":1766...,"from":"user","text":"@dsh 回答 1+1","mentions":["dsh"]}
{"id":"m2","ts":...,"from":"dsh","turnId":"t1","text":"2"}

// data/events/<turnId>.jsonl  原始事件流逐行落盘；统一后的事件形如：
{"type":"turn.started","turnId":"t1","memberId":"dsh"}
{"type":"turn.delta","turnId":"t1","text":"2"}            // 增量文本
{"type":"tool","turnId":"t1","name":"exec","summary":"..."}
{"type":"turn.finished","turnId":"t1","status":"done","exitCode":0}
```

**HTTP 接口**（最小集）：

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/` | 单页 UI |
| GET | `/api/state` | 房间、成员、最近消息、活动 turn |
| POST | `/api/message` | `{roomId, text}` → 解析 mentions → 建 turn(s)（多个则并行启动） |
| POST | `/api/turn/:id/cancel` | `taskkill /PID <pid> /T /F` |
| GET | `/api/events?roomId=...` | SSE：`turn.delta` / `turn.state` / `member.status` |
| GET | `/api/turn/:id/events` | 事件回放（刷新页面后恢复） |

**事件归一化**：逐行 `JSON.parse(stdout)` → 判 `type` → 映射到统一 `kind`（text / tool / final / error / other / raw）；解析失败的行直接 `{kind:"raw"}` 保留原文展示。**dsh / codex 的 `--json` 具体事件名未逐一核实（未验证）**，P0 第一步先各跑一次抓样例定 schema。

## 5. 与 dsh / codex 的对接细节

**dsh**（已实查 `dsh headless --help`：有 `--json` / `--session-id` / `--permission-mode` / `--approval-policy` / `--add-dir`，任务文本可传 `-` 从 stdin 读）：

```bat
:: stdin 喂 prompt；首轮不带 --session-id；后续带上一轮抓到/存下的 session id
cmd /c dsh --profile headless --permission-mode workspace-write --approval-policy never --json [--session-id <id>] -
```
- 注意：`dsh` 是 `.cmd` 垫片（内部用 Electron `ELECTRON_RUN_AS_NODE=1` 起 `cli.js`）→ Node 里要 `spawn("cmd", ["/c","dsh", ...])`，不能直接 `spawn("dsh")`。
- 会话 id 在事件流的哪个字段：**未验证**，需抓一次样例。

**codex**（已实查 `codex exec --help` / `codex exec resume --help`）：

```bat
:: 首轮（本机实测：Windows 配置 [windows] sandbox="elevated" 时非交互 exec 起不了沙箱
::   helper —— ShellExecuteExW: 5；必须显式 -c windows.sandbox="unelevated" 才跑得通）
codex.exe exec -s workspace-write -C "<cwd>" --skip-git-repo-check --json ^
  -c windows.sandbox="unelevated" -c approval_policy="never" -o <lastmsg.txt> -
:: 续跑（resume 支持会话 id 或名字；支持 --json）
codex.exe exec resume <session-id> --json -
```
- 首轮会话 id 从事件流/会话记录里抓：**具体字段未验证**，需跑一次样例确认。

**超时 / 取消**：turn 级 `timeoutMs`（默认 30 分钟）→ 到点 `taskkill /PID <pid> /T /F` → `status:"timeout"`；UI 停止按钮同路径。**不设 `approval` 交互**（两边均为 never 策略，否则会挂起等审批）。`--skip-git-repo-check` 必需（成员目录不是 git 仓库）。

## 6. MVP 分期与工作量（人·天，一人 + AI 辅助估计）

| 期 | 内容 | 估算 |
|---|---|---|
| **P0 骨架** | Node 服务 + 单页 UI；dsh、codex 两成员；`@定向` + `@all` 并行；turn 起子进程、事件流 SSE 上屏；消息/事件落盘 | 1.5–2 |
| **P1 会话与治理** | 会话续跑（抓 session id → `--session-id` / `resume`）；停止/超时；成员状态机；每成员独立 cwd；历史房间；导出 | 2–3 |
| **P2 协同增强** | 协调者（PM）成员：输出 JSON 计划 → 自动派活 → 汇总；任务看板；引用消息（把 A 的输出贴给 B）；产物/文件列表 | 2–3 |
| **P3 可选** | Electron/Tauri 壳、双击启动、托盘 | 1–2 |

**合计 P0–P2 约 5–8 人天；P3 另算。**

## 7. 风险与未决问题

| 编号 | 风险 | 状态 |
|---|---|---|
| R-1 | codex 首轮会话 id 的抓取位置（`--json` 事件里的字段名） | **未验证**（resume 子命令本身已存在，help 已见） |
| R-2 | dsh `--json` 事件 schema 未逐字段核对（只知道 `--json` 存在） | **未验证** |
| R-3 | dsh 是 `.cmd` 垫片（Electron 起的 node），spawn 要 `cmd /c` 包一层；对含空格路径、argv 转义要测 | 已知机制，细节待测 |
| R-4 | 多成员 `@all` 并行若共享同一 cwd 会互相踩文件 | 设计上默认每成员独立 cwd 规避 |
| R-5 | Windows 进程树终止要 `taskkill /T`；反之间接父进程被杀后孙进程可能残留 | 需在 P1 验证 |
| R-6 | 每个 turn 都是一次 API 消耗；PM 自动派活会放大 N 倍 | 默认不做成员自动互聊；PM 派活要显式开并设轮次上限 |
| R-7 | WorkBuddy 桌面端没有 CLI 入口（**未验证**是否有命令行）→ MVP 成员只纳入 CLI 类 agent | 暂不入自动路由；可作「人工」成员（复制粘贴） |
| R-8 | 长 turn（30 分钟）期间刷新页面/断 SSE → 需要从 `events/*.jsonl` 回放重建 | P0 落盘即已埋好，回放接口 P1 完成 |
| R-9 | **codex 非交互 exec 的 Windows 沙箱坑（实测）**：本机 `~/.codex/config.toml` 里 `[windows] sandbox="elevated"`，exec 模式起沙箱 helper 报 `ShellExecuteExW: 5`，读不了文件（首轮 R1 因此失败）；显式 `-c windows.sandbox="unelevated"` + `-c approval_policy="never"` 后通过 | **已验证**（2026-12-26 本机实测）；调度台必须在成员配置里写死这两个参数，否则 codex 成员不可用 |

## 8. 明确不做（MVP 边界）

- 不做多用户、云部署、权限体系；不做手机端；不做插件市场
- 不做成员间自主互聊（只在显式 @ 与 PM 编排下派活）
- 不自造沙箱：权限边界交给 CLI 自带（dsh/codex 的 workspace-write）
- 不引入 agent 编排框架（LangChain/AutoGen 等）
