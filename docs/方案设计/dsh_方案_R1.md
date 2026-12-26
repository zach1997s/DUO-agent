# 方案_R1（lead）

> 依据：`需求描述.md`（下称“需求”）、`任务书_R1.md`。本方案独立完成，未读取其它方案。
>
> 核实说明：本次执行环境无法运行本机命令（`pwsh` 报 `sandbox-local: windows-acl workspace grant failed ... Win32Error 5`），因此没有取得 `dsh --help` / `codex --help` 的输出。文中凡标“待核实”的 CLI 参数顺序、事件名、会话行为，都必须在 M0 用本机 help 和 1 次真实调用确认；需求文件已经写明的事实，标“需求 §3”。

## 0. 一句话结论

**可行。推荐自建一个 Windows 本地单用户“薄调度台”：Electron 主进程 + React 聊天界面 + SQLite；把 dsh/codex 当作一次性黑盒子进程驱动，每个成员绑定独立工作目录与独立原生会话。不采用完整开源多 agent 框架拼装。**

- 必做 MVP 估算 **7.5 人·天**（含风险预留约 8–8.5 人·天）；加“协调者”加分项和缓冲约 **9.5–10.5 人·天**，一个人加 AI 辅助，2 周内可交付。
- 我们不造“又一个 agent 框架”，只做**进程适配层 + 聊天调度壳**：核心难点是可靠驱动 CLI、上下文隔离、取消/超时和重启恢复，不是模型编排。
- WorkBuddy 桌面端没有“注册外部 exe 为成员”的入口（需求 §3），因此 **MVP 不把 WorkBuddy 作为成员**；用 dsh + codex 满足“至少 2 个成员”。WorkBuddy 只作为人工使用的上游/下游，不做 GUI 自动化。
- 最大前提：CLI 的真实参数、事件流格式和会话续跑行为必须先实测；当前未取得 help 输出，详见 §5 和 §7。

## 1. 整体架构

### 1.1 组件与职责

| 组件 | 形态 | 职责 |
|---|---|---|
| Electron 主进程 | 常驻、单实例 | 拥有数据库、文件、子进程；提供房间/成员/消息服务、@ 路由、队列调度、CLI 进程运行器、事件归一化、产物扫描 |
| Renderer | 常驻窗口（React） | 群聊/成员独聊、@ 选择器、成员状态、流式事件详情、产物列表；不直接访问文件系统或启动进程 |
| SQLite | 本地文件（WAL） | 会话、成员、消息、投递、任务、事件索引、产物索引的权威存储 |
| CLI 子进程 | 每次投递启动一个，结束即退出 | `dsh headless` 或 `codex exec`；黑盒执行，只通过 stdout/stderr 和会话 ID 交互 |
| 日志/工作区 | 本地文件 | 每轮原始 JSONL 日志；每个成员独立工作目录和产物 |

**没有常驻 agent 进程，没有本地 HTTP 监听端口。** 前后端通过 Electron `contextBridge` + IPC 通信，减少单机暴露面。

### 1.2 架构图

```text
┌────────────────────── Electron 主进程（常驻、单实例） ──────────────────────┐
│  RoomService   Router   Scheduler   TurnRunner   ArtifactTracker   EventBus  │
│       │          │          │            │              │              │      │
│       └────── SQLite(WAL) ──┴──── AdapterRegistry ── Normalizer ───────┘      │
│                                    │                                  │      │
│                             contextBridge IPC                  spawn() 子进程 │
└────────────────────────────────────┼──────────────────────────────────┼──────┘
                                     │                                  │
                           Renderer(React)                     dsh / codex
                                                          每次投递 1 个子进程
                                                          cwd = 成员独立工作区
                                                          stdout/stderr = JSONL
```

### 1.3 进程模型

- **常驻**：Electron 主进程、一个 Renderer 窗口、SQLite 连接。
- **非常驻**：每个成员的每次投递各起一个 CLI 子进程；空闲时没有 CLI 进程。这样可以避免“长驻协议”复杂化，也天然支持不同成员并行。
- **并发**：全局最多 4 个运行中的子进程（可配置）；同一成员同一时刻只跑 1 个，其余按 FIFO 排队；不同成员可并行。
- **崩溃/退出**：正常退出时尽力杀掉所有子进程树；应用启动时把上次遗留的 `running` / `queued` 投递标为 `interrupted`，不自动重跑，避免重复副作用；用户看到“上次中断”，可手动重试。

### 1.4 一次“@成员派活”的数据流

1. 用户在输入框选择 `@成员`（或 `@all`），前端把原始文本和当前选中的成员发给主进程 `message.send`。
2. 主进程解析提及：已知成员名或 `all` 才是提及；未知 `@xxx` 当普通文本保留。**没有 @ 时默认发给当前选中的成员，不默认广播**。发送前 UI 显示“将发送给：A、B”。
3. 主进程落一条用户消息，并为每个目标成员各建一条 `delivery`（投递）。`@all` 是“各发一份独立副本”，不是共享上下文。
4. `Scheduler` 检查该成员是否已有运行中的投递、全局并发是否已满；能跑则启动，否则排队。
5. `TurnRunner` 组装该成员自己的 prompt，在当前成员工作区里 `spawn` CLI；`stdin` 忽略，避免黑盒 CLI 等待输入；stdout/stderr 逐行读，原始行写 JSONL 文件，同时送 `Normalizer` 归一化成事件。
6. 事件写入 SQLite（只存生命周期、工具调用、最终结果等关键事件），并通过 IPC 批量推给 Renderer（例如每 50ms 或每 20 条合并一次），避免刷爆 UI。
7. 进程退出/超时/被取消后：写最终状态、保存最终消息、扫描工作区前后差异生成产物列表；调度器继续下一个队列项。
8. UI 的“群聊”视图合并展示所有消息；点击某个成员进入“成员独聊”视图，只看发给该成员的消息、该成员自己的回复和它这一轮的事件。成员之间看不到彼此的回复，除非用户在汇总时显式带入。

### 1.5 上下文隔离规则（硬规则）

- 每个成员在一个房间内只有一条独立 `conversation`，对应一个 CLI 原生会话 ID 或应用侧历史重放。
- 发给 A 的消息只进入 A 的 prompt；B 的回复不会自动进入 A 的上下文。
- `@all` 发给每个人的是同一段用户文本，但各自独立运行、独立会话、独立工作区。
- “群聊视图”只是 UI 投影，不是共享上下文；它不会把所有群消息回灌给某个成员。
- 协调者做汇总时，是用户点击“汇总”后，把选中的成员结果显式发给协调者；这是唯一受控的跨成员信息带入，并在 UI 中标明。
- 首轮用系统说明/角色说明（只含该成员自身信息）建立身份；续跑优先使用 CLI 原生 session，CLI 不可续时只重放该成员自己的历史，绝不重放别人的。

### 1.6 明确不做（MVP 边界）

- 不做多用户、云端、账号/权限体系、手机端、插件市场。
- 不做 WorkBuddy 桌面端的 GUI 自动化，也不假装 WorkBuddy 有外部 CLI；不把 WorkBuddy 注册为成员。
- 不做 API-key 管理、模型网关、通用 HTTP API agent；MVP 只做本地 CLI agent（dsh、codex、配置化 custom CLI）。
- 不做全自动多 agent 循环、自动辩论、自动任务图、自动把成员结果互相转发；协调者只做“用户确认后的拆解/派发/汇总”。
- 不做共享工作区的并发写入、自动合并、git worktree 管理；默认一人一目录，共享目录写锁放到 P1。
- 不在界面暴露 `danger-full-access`；不提供远程访问；不做遥测/云同步。
- 不做 IDE/文件编辑器、完整 diff/合并工具、语音/图片、RAG/长期记忆。
- 不删除 CLI 自己的原生会话数据；卸载/删除房间只删本应用数据。
- 不做多窗口、多实例；不自动安装 dsh/codex，也不替用户完成登录。

### 1.7 安全边界（摘要）

- 本应用**不是操作系统级沙箱**。真正的文件/命令边界由 CLI 的沙箱参数（`-s` / `--permission-mode`）和 Windows 当前用户权限决定；本应用的成员目录隔离主要用于**防误伤和防串写**，不能宣称能阻止恶意命令。
- 默认 `workspace-write`，每个成员一个独立目录；MVP 不开放 `danger-full-access`；`--approval-policy` 选非交互策略，若 CLI 仍会卡在审批/登录提示，超时失败并提示，不做自动审批。
- 只走本机 IPC，不监听端口；Renderer 开 `contextIsolation`、关 `nodeIntegration`、开 CSP，不加载远程脚本；外链交给系统浏览器。
- 产物打开前做路径校验：只允许成员工作区内的路径，只“在资源管理器中定位”，不执行产物文件。
- 详细安全设计见 §5.7；残余风险见 §7。

## 2. 关键设计决策与取舍（≥4 条）

| # | 选什么 | 为什么 | 代价 / 反方意见 |
|---|---|---|---|
| D1 | **自建薄调度台**，只复用开源库（Electron/React/SQLite），不整套采用开源多 agent 框架 | 需求的核心是驱动 Windows 本地黑盒 CLI、@ 定向、每成员独立会话、进程取消和文件定位；现成框架多面向 API/云端 agent 与工作流编排，适配 CLI 生命周期和本地会话的成本不低于自建，还会引入不可控依赖 | 自己维护进程、解析、UI；没有框架生态。反方：如果未来要做很多 API agent、复杂工作流和自动编排，框架的生态有价值；但 MVP 用不上，属于提前复杂化 |
| D2 | **Electron 主进程承载全部本地能力，Renderer 只做 UI，IPC 通信**；不做本地 Web 服务 + 浏览器 | 一个人用 TypeScript 写前后端；用户是非程序员，需要双击 exe；不开放端口，避免本机其他程序调用；Electron 自带 Node，子进程/文件操作现成 | 安装包大（Electron 量级）、内存占用高于 Tauri；原生 SQLite 模块需按 Electron ABI 重编。反方：Tauri 更小，但 Rust + sidecar 增加实现面；纯浏览器方案免打包，但要用户手动起服务且更不安全 |
| D3 | **每次投递启动一次性 CLI 子进程**，不做常驻进程或 TUI 自动操作 | `dsh headless` / `codex exec` 本来就是单轮非交互接口（需求 §3）；一次性进程崩溃隔离好、并行简单、不依赖终端模拟；续跑靠原生 session | 每轮有启动开销；CLI 不提供的中途细粒度状态拿不到；取消只能杀进程，可能留下半成品。反方：常驻进程启动快、可支持人工审批，但非交互 CLI 没有稳定的常驻协议，PTY 自动化更脆 |
| D4 | **成员上下文私有，群聊只是视图；@all 是独立副本** | 直接满足“各自独立上下文、不被污染”；并行结果可预测；调试时能明确每个成员看到了什么 | 成员不会自动知道别人的发现，协同感弱；需要用户复制或协调者显式汇总。反方：共享群聊上下文更“像群”，但会违反隔离要求、造成 prompt 膨胀和相互干扰 |
| D5 | **显式 @ 路由；无 @ 发给当前选中成员；每成员 1 个运行中投递 + FIFO 队列** | 避免误广播；同一成员的消息顺序确定，防止同一原生 session 并发写乱；不同成员仍可并行 | 忙碌成员要排队，不能“打断并插入”；用户可能误以为已发送。反方：支持 mid-turn steer 体验更好，但黑盒 CLI 没有可靠的插入接口，做了也不可控 |
| D6 | **自写 JSONL 归一化器：关键事件入 DB，未知事件保留 raw，最终结果显式提取** | CLI 版本会变，不能把 UI 绑死在未验证的事件名上；任何无法识别的事件显示原文，不丢日志、不崩 UI | 工具调用视图只能做到“尽量结构化”，不同 CLI 表现不一致；需要为每个 CLI 版本留 fixture 回归。反方：严格 schema 的 UI 更漂亮，但一个字段变化就全红 |
| D7 | **SQLite 为权威数据，原始 JSONL 日志按轮落文件** | 历史、恢复、状态查询需要事务和索引；原始日志用于审计和解析器排障；逐 token 不写 DB，避免数据库膨胀 | 两个存储需要一致性约定；备份/清理稍复杂；SQLite 是原生依赖。反方：纯 JSONL 更简单，但队列、状态、筛选和并发读取会很快失控 |
| D8 | **默认每个成员一个独立工作目录；共享目录 P1 再加写锁；不开放全权限** | 产物归属清楚，前后扫描能准确列出本轮产物；避免两个 agent 同时改同一文件；非程序员默认安全 | 成员不能直接共享文件，需要用户复制路径或通过协调者汇总；做同一项目时要来回搬。反方：共享工作区更符合“协同干活”，但并发冲突和误删风险高，MVP 不冒险 |
| D9 | **协调者采用“计划 JSON + 用户确认派发 + 手动汇总”**，不做自主工具调用循环 | 不需要改 dsh/codex，也不依赖未验证的 MCP/工具回调；用户保留控制权；实现量约 1 人·天，正好作为加分项 | 多一次点击；计划解析失败时要重试；不能自动重新规划。反方：真正的自动编排更惊艳，但需要跨进程工具协议和更多失败路径，不适合 1–2 周 MVP |

## 3. 技术选型与理由

| 层次 | 选型 | 理由 |
|---|---|---|
| 桌面壳 | **Electron + electron-builder（NSIS 安装包）**；只做 Windows x64，先不做自动更新 | 用户双击即用；Node 生态直接管理 `child_process`、文件和 SQLite；团队语言统一为 TypeScript。安装包体积是已知代价 |
| UI | **React + TypeScript + Vite + Zustand**；样式用 Tailwind CSS 或 CSS Modules；Markdown 用 `react-markdown` + `rehype-sanitize` | 聊天流、成员状态、过滤视图都是组件状态；Zustand 足够轻；禁用 raw HTML，降低 XSS/注入面。不引入重型 UI 框架 |
| 后端 | **Electron main 进程内的 TypeScript 服务层**；IPC 入参用 `zod` 校验 | 不需要独立服务进程；单实例内直接调用 SQLite/子进程；统一类型和错误码 |
| 进程管理 | **Node `child_process.spawn`，参数用数组，`shell:false`，`windowsHide:true`，`stdin:'ignore'`**；取消用 `taskkill /PID <pid> /T /F`，失败再 `child.kill()` | 避免 shell 注入和 Windows 引号/中文转义问题；直接拿到 stdout/stderr；进程树终止能覆盖 CLI 启动的子进程 |
| 事件流解析 | **`readline` 逐行读取 + 每适配器一个 Normalizer**；JSON 解析失败或未知事件降级为 raw | dsh/codex 都是黑盒 CLI，事件格式未在本机核实；先保证“不丢日志、不崩 UI”，再逐步增强工具调用展示 |
| 存储 | **SQLite（优先 `better-sqlite3`，WAL 模式）** + 每轮 `stdout.jsonl` / `stderr.log` 原文件 | 事务、索引、历史查询、恢复状态都合适；原始日志便于回放；`better-sqlite3` 是同步 API，主进程使用简单。若打包遇 ABI 问题，改用 Electron 内置 `node:sqlite`（需实测）或独立进程方案，作为 M0 风险项 |
| 测试 | **Vitest** 测纯函数（@ 路由、状态机、路径校验、解析器）；**fake CLI** 产出可控 JSONL；真实 dsh/codex 只做少量冒烟；可选 Playwright Electron E2E | 不依赖真实模型就能稳定测取消/超时/未知事件；真实 CLI 测参数和会话，避免 mock 假绿 |
| 数据位置 | DB/日志：`%APPDATA%\AgentDesk\`；默认工作区：`%USERPROFILE%\AgentDesk\workspaces\<roomId>\<memberSlug>\` | 与项目源码分离；非程序员可通过“打开工作区”按钮定位；卸载不误删用户项目目录（工作区可配置到用户指定目录） |
| 不选 | 不选完整 LangChain/AutoGen 类编排框架；不选 Tauri；不选浏览器 + 手工启动 Node 服务；不选 `codex app-server/exec-server` 实验接口 | 前两者增加实现面；浏览器方案暴露端口且用户体验差；实验接口未验证，需求也标注为实验性，MVP 不依赖 |

开发前提：Node.js LTS + npm/pnpm、Windows 10/11 x64、已安装并登录的 dsh/codex。用户运行打包后的应用不要求另装 Node（Electron 自带）。生产构建不监听任何本地端口；开发期 Vite dev server 只绑定 `127.0.0.1`。

## 4. 数据模型 / 核心接口（schema 或伪代码）

### 4.1 实体关系

```text
Room 1─n Member 1─1 Conversation 1─n Delivery 1─n Event
Room 1─n Message 1─n MessageTarget
Delivery 1─n Artifact
Task 1─n TaskAssignment 1─1 Delivery
```

- 一个房间内，每个成员一条 `conversation`（独立上下文）。
- 一条用户消息可以指向多个成员（`message_targets`）；`@all` 就是多条 target。
- 一次成员执行是一条 `delivery`；消息正文和事件分开存，`delivery.result_message_id` 指回最终消息。
- 成员状态不单独落库，由该成员最新一条 `delivery` 推导。

### 4.2 SQLite schema（MVP 核心表）

```sql
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE rooms (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE members (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  name TEXT NOT NULL,                 -- 房间内唯一显示名，如 dsh、codex、dsh-2
  adapter TEXT NOT NULL,              -- dsh | codex | custom
  config_json TEXT NOT NULL,          -- 可执行路径、附加参数、环境变量白名单
  workspace_path TEXT NOT NULL,       -- 该成员专属工作目录（绝对路径）
  permission_mode TEXT NOT NULL,      -- read-only | workspace-write
  archived_at INTEGER,                -- 软删除；历史仍可看
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX ux_member_active_name
  ON members(room_id, name) WHERE archived_at IS NULL;

CREATE TABLE conversations (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  native_session_id TEXT,             -- dsh session id / codex thread id
  resume_mode TEXT NOT NULL DEFAULT 'native', -- native | replay
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(room_id, member_id)
);

CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  coordinator_member_id TEXT REFERENCES members(id),
  plan_json TEXT,                     -- 用户确认后的计划
  status TEXT NOT NULL,               -- draft | dispatched | done | cancelled
  created_at INTEGER NOT NULL
);

CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  conversation_id TEXT REFERENCES conversations(id), -- 成员回复填；群聊用户消息可为空
  sender_type TEXT NOT NULL,          -- user | member | system
  sender_member_id TEXT REFERENCES members(id),
  kind TEXT NOT NULL,                 -- chat | result | plan | system
  body_md TEXT NOT NULL,
  reply_to_id TEXT REFERENCES messages(id),
  task_id TEXT REFERENCES tasks(id),
  created_at INTEGER NOT NULL
);

CREATE TABLE message_targets (
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  member_id TEXT NOT NULL REFERENCES members(id),
  PRIMARY KEY (message_id, member_id)
);

CREATE TABLE deliveries (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL REFERENCES conversations(id),
  member_id TEXT NOT NULL REFERENCES members(id),
  trigger_message_id TEXT NOT NULL REFERENCES messages(id),
  prompt_text TEXT NOT NULL,
  status TEXT NOT NULL,               -- queued | running | completed | failed | cancelled | timeout | interrupted
  queued_at INTEGER NOT NULL,
  started_at INTEGER,
  ended_at INTEGER,
  exit_code INTEGER,
  error_code TEXT,
  error_message TEXT,
  native_session_before TEXT,
  native_session_after TEXT,
  raw_stdout_path TEXT,
  raw_stderr_path TEXT,
  result_message_id TEXT REFERENCES messages(id),
  timeout_ms INTEGER NOT NULL,
  cancel_requested INTEGER NOT NULL DEFAULT 0, -- 0/1
  retry_of TEXT REFERENCES deliveries(id),
  warning TEXT
);

CREATE UNIQUE INDEX ux_delivery_running
  ON deliveries(conversation_id) WHERE status = 'running';
CREATE INDEX ix_delivery_queue ON deliveries(member_id, status, queued_at);
CREATE INDEX ix_delivery_room ON deliveries(room_id, queued_at);

CREATE TABLE task_assignments (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  step_no INTEGER NOT NULL,
  member_id TEXT NOT NULL REFERENCES members(id),
  instruction TEXT NOT NULL,
  delivery_id TEXT REFERENCES deliveries(id),
  status TEXT NOT NULL DEFAULT 'pending' -- pending | dispatched | completed | failed | skipped
);

CREATE TABLE events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  delivery_id TEXT NOT NULL REFERENCES deliveries(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  ts INTEGER NOT NULL,
  type TEXT NOT NULL,                 -- session.bound / tool.started / tool.finished / message.final / ...
  payload_json TEXT NOT NULL,
  UNIQUE(delivery_id, seq)
);

CREATE TABLE artifacts (
  id TEXT PRIMARY KEY,
  delivery_id TEXT NOT NULL REFERENCES deliveries(id) ON DELETE CASCADE,
  member_id TEXT NOT NULL REFERENCES members(id),
  path TEXT NOT NULL,                 -- 相对成员 workspace 的路径
  change_type TEXT NOT NULL,          -- created | modified | deleted
  size_bytes INTEGER,
  mtime_ms INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE(delivery_id, path)
);
```

补充约定：

- 时间统一用 Unix 毫秒整数；ID 用 UUID/ULID 字符串。
- `events` **不逐 token 存**；只存 `session.bound`、`tool.started/finished`、`message.final`、错误、状态等关键节点。完整逐行输出在 `raw_stdout_path` / `raw_stderr_path` 的 JSONL 里；这样既省 DB 又不丢审计。
- 产物识别：运行前后各扫描一次成员工作区，用相对路径、大小、修改时间对比出 `created/modified/deleted`；跳过 `.git`、`node_modules`、`dist`、`.venv` 等目录，超过 20,000 个文件时停止并提示“产物列表可能不完整”。同一秒内同大小的覆盖可能漏报，MVP 接受该限制（需要哈希可后续加）。
- `messages` 的用户消息没有 `conversation_id`，靠 `message_targets` 进入各成员视图；成员回复填自己的 `conversation_id`。
- 删除成员采用 `archived_at` 软删除：取消其 queued 投递、杀掉 running，历史保留；`@all` 只发给未归档成员。
- 成员名唯一性只约束未归档成员；归档后重新添加同名成员不会撞旧记录，旧成员历史仍可查。
- 重试不复制用户消息，新建一条 `delivery` 并填 `retry_of`，避免聊天记录里出现重复的用户气泡。
- `conversations.resume_mode` 创建时按适配器能力初始化：支持原生 session 的默认 `native`，不支持或 custom 纯文本适配器默认 `replay`；上表默认值仅示意。

### 4.3 核心 TypeScript 接口

```ts
type PermissionMode = 'read-only' | 'workspace-write';

type DeliveryStatus =
  | 'queued' | 'running' | 'completed' | 'failed'
  | 'cancelled' | 'timeout' | 'interrupted';

type NormalizedEvent =
  | { type: 'session.bound'; sessionId: string }
  | { type: 'status'; phase: 'thinking' | 'executing' }
  | { type: 'message.delta'; text: string }
  | { type: 'message.final'; text: string }
  | { type: 'tool.started'; name: string; summary: string }
  | { type: 'tool.finished'; name: string; status: 'ok' | 'error'; summary: string }
  | { type: 'error'; message: string }
  | { type: 'raw'; stream: 'stdout' | 'stderr'; text: string; json?: unknown };

interface TurnContext {
  deliveryId: string;
  roomId: string;
  memberId: string;
  workspacePath: string;
  prompt: string;
  permissionMode: PermissionMode;
  timeoutMs: number;
  binaryPath: string;
  extraArgs: string[];       // 用户配置的附加参数，仍以数组传递
  finalFilePath?: string;    // codex -o 的落点
}

interface AgentAdapter {
  kind: 'dsh' | 'codex' | 'custom';
  buildFirstTurn(ctx: TurnContext): string[];
  buildResumeTurn(ctx: TurnContext, nativeSessionId: string): string[];
  parseLine(line: string, stream: 'stdout' | 'stderr'): NormalizedEvent[];
  extractFinal(events: NormalizedEvent[], finalFilePath?: string): string | undefined;
}
```

`custom` CLI 适配器的最小配置：`{ binary, argsTemplate, promptMode: 'arg' | 'stdin', streamMode: 'jsonl' | 'text', sessionMode: 'none' | 'template', finalStrategy: 'lastText' | 'regex', permissionArgs }`。`argsTemplate` 是数组，支持 `{prompt}`、`{cwd}`、`{sessionId}` 占位；没有原生会话时默认走 replay。MVP 不实现 HTTP API agent；若以后要接 API，只需新增一种 adapter，不改聊天层和存储层。

路由伪代码：

```ts
function routeMentions(text: string, members: Member[], activeMemberId?: string) {
  const names = members.filter(m => !m.archived_at).map(m => m.name);
  const hit = parseKnownMentions(text, names); // 只识别已知成员名与 all；长名优先
  if (hit.all) return { targets: activeMembers(members), cleanText: stripMention(text, hit.all) };
  if (hit.named.length > 0) return { targets: hit.named, cleanText: stripMentions(text, hit.named) };
  const active = members.find(m => m.id === activeMemberId);
  if (!active) throw new AppError('NO_TARGET', '请选择一个成员，或用 @成员 指定');
  return { targets: [active], cleanText: text };
}
```

### 4.4 IPC / 核心接口

| 通道 | 入参 | 返回 / 说明 |
|---|---|---|
| `room.create` / `room.list` | 标题、可选默认工作区根 | 房间记录；单实例 |
| `member.add` | 名称、adapter、可执行路径、工作区、权限 | 创建对话与成员；校验名称唯一、目录可写、无 `danger-full-access` |
| `member.update` / `member.archive` | 成员 ID、字段 | 归档时先取消/终止该成员投递；历史保留 |
| `message.send` | `{ roomId, text, activeMemberId? }` | 创建消息与 deliveries；返回目标成员和排队状态；未知 `@` 不阻塞但 UI 提示 |
| `delivery.cancel` | `{ deliveryId }` | queued 立即取消；running 杀进程树；返回取消受理状态 |
| `delivery.retry` | `{ deliveryId, newSession?: boolean }` | 创建新 delivery；`newSession` 时清空原生 ID 并用新会话重试 |
| `conversation.history` | `{ conversationId, before?, limit? }` | 该成员自己的消息、投递状态、关键事件 |
| `delivery.events` | `{ deliveryId, afterSeq? }` | 增量事件或从 DB 回放关键事件；原始日志另取 |
| `artifact.list` / `artifact.reveal` | `{ deliveryId }` / `{ artifactId }` | 列出本轮产物；仅在资源管理器定位，路径必须在工作区内 |
| `task.plan` / `task.dispatch` / `task.summarize` | 目标、成员、计划 JSON | 协调者加分项：拆解、用户确认后派发、汇总 |
| `preflight.check` | `{ memberId? }` | 检查可执行文件、版本、权限、登录态提示；不自动装 CLI |
| 主进程 → Renderer | `delivery.eventBatch` | `{ deliveryId, events, seq }` 批量推送；可按 seq 去重 |

协调者（加分项）接口流程：`task.plan` 把目标、成员名册和输出 JSON 约定发到协调者自己的会话；解析回复中的 fenced JSON，用 `zod` 校验 `steps[].assignee` 必须是当前房间未归档成员；校验失败只展示原文并允许重试，不自动派发。用户确认/改派后 `task.dispatch` 创建 `task_assignments` 和独立 `delivery`。`task.summarize` 只把用户勾选的结果（截断后）发给协调者，生成汇总消息；协调者上下文因此只混入它自己的结果和用户明确选择的摘要，不污染其他成员。

### 4.5 投递状态机与成员状态

```text
delivery:
  queued ──> running ──> completed
                    ├──> failed
                    ├──> cancelled
                    └──> timeout
  queued ──> cancelled
  running ──> interrupted   (应用启动时把上次遗留的 running 记录改成 interrupted)
```

- 失败/超时/取消/中断后，用户可“重试”；重试创建新 delivery，旧记录保留。
- 成员显示状态由最新 delivery 推导：`idle / queued / thinking / executing / done / error / cancelled / interrupted`。
- “思考中/执行中”是尽力而为：收到工具开始事件即 `executing`，工具结束后回到 `thinking`；如果 CLI 不提供任何工具事件，就显示“运行中（无细分事件）”，不伪造状态。

## 5. 与 dsh / codex 的对接细节

### 5.1 M0 先做核实（当前尚未完成）

本次无法执行本机命令，以下命令和检查**必须在写任何 UI 假设之前**由实现者补做，并把输出保存到 `work\probes\`：

```powershell
dsh --version
dsh headless --help
codex --version
codex exec --help
codex exec resume --help
```

再用一个只读小任务各跑一次，确认：

1. prompt 是位置参数、`--prompt` 还是 stdin；中文、换行、长文本怎么传。
2. `--json` 每行事件的实际字段：session ID 字段、assistant 文本/增量、工具调用、错误、结束事件。
3. dsh 的 `--permission-mode` 合法值、`--approval-policy` 的非交互值；`--add-dir` 是只读还是可写。
4. 原生会话怎么续：dsh 的 `--session-id` 是“首次指定”还是“续跑指定”；codex `exec resume` 的参数顺序和是否接受 `-C`、`-o`。
5. **Windows 上 `workspace-write` 是否真的阻止写入工作区之外**：在临时目录做无害写入测试；如果实际不阻止，必须关闭“隔离写入”的对外承诺并提示用户。
6. 登录过期、命令不存在、非零退出时，stdout/stderr 分别长什么样。

核实结果写成 JSONL fixture 和 adapter 配置；下面所有命令模板在没有核实前都按“候选”处理。

### 5.2 通用进程规则

```ts
const child = spawn(binaryPath, args, {
  cwd: workspacePath,
  shell: false,
  windowsHide: true,
  stdio: ['ignore', 'pipe', 'pipe'], // 默认不等待交互输入；若用 stdin 传 prompt，则用 pipe 写完即 end
  env: buildEnv(),                   // 继承 PATH、用户配置和 CLI 登录所需变量；不记录 env
});
```

- 所有参数用数组传递，不拼接 shell 字符串；路径含空格、中文、括号时也不做手工转义。
- 工作区目录在启动前用 `fs.mkdirSync(..., { recursive: true })` 逐级创建并检查可写；启动后把子进程 PID 记入内存和日志。
- 读流：`readline` 按 `\n` / `\r\n` 切行，UTF-8 解码；每行先写原文件，再尝试 `JSON.parse`。单行超过 1MB 时 UI 截断，但原文件保存完整。
- 环境：不主动清空用户的 `PATH`（CLI 认证和代理可能依赖它），不注入本应用密钥；日志不打印环境变量。
- 命令不存在（`ENOENT`）直接失败为 `ADAPTER_NOT_FOUND`，提示配置绝对路径；不静默重试。
- Windows 命令行有长度上限（约 32K 字符）。MVP 对 prompt 设 24,000 字符的硬保护，超限给出明确错误；如果 help 确认支持 stdin 或 prompt 文件，P1 改为从临时文件/ stdin 传入，避免长任务说明被截断。
- 读取完成、进程退出后，等待 stdout/stderr 关闭再落最终状态，避免最后一行 JSON 丢失。

### 5.3 dsh 对接

**候选命令模板（参数名来自需求 §2/§3；顺序、位置参数、取值待 help 核实）：**

```text
# 首轮：不传 session-id，期待事件或 stdout 返回会话 ID
dsh headless --json --permission-mode <preset> --approval-policy <non-interactive> [--add-dir <extraDir>] "<prompt>"

# 续跑：在首轮基础上加会话 ID（--session-id 还是其它 resume 形式，待核实）
dsh headless --json --session-id <native_session_id> --permission-mode <preset> --approval-policy <non-interactive> [--add-dir <extraDir>] "<prompt>"
```

- 需求 §3 明确：`dsh headless` 单轮后退出，stdout 输出最终答案，`--json` 输出事件流，有 session 续跑，权限 preset 与审批策略是参数。
- **会话 ID 有两种可能**：服务端在事件里返回，或客户端首次运行就要传 UUID。适配器用 `sessionIdMode: 'server' | 'client'` 配置：
  - `server`：首轮不传 `--session-id`，读到 `session.bound` 立即写 DB；之后续跑传它。
  - `client`：用 `crypto.randomUUID()` 生成，首轮传入，成功后写 DB；续跑传同一个。
  - 具体是哪种、`--session-id` 是否表示续跑，必须用 help 和真实调用确认。
- 权限：默认尝试 `workspace-write`；只读模式尝试 `read-only`；`--approval-policy` 默认尝试 `never`（需求未给出具体值，待核实）。如果 CLI 没有一个可用的非交互审批策略，写入任务不应在无人值守下启动，应失败并提示；不能靠自动点“允许”。
- `--add-dir` 默认不传。只有用户明确把某个额外目录加到成员配置时才传；它是否只读、是否允许写，未验证，因此不能拿它当“只读参考目录”的保证。
- 最终答案：`--json` 模式下不能简单取 stdout 最后一行；解析最后一个 `message.final`/assistant 文本事件。若找不到结构化答案但退出码为 0，状态记为 `completed` 并带 `warning: FINAL_NOT_FOUND`，UI 显示原始日志尾部并提示“未提取到最终答案”，不编造总结。
- 不使用 `dsh tui`、不带参数的交互式 CLI；这些不是程序接口（需求 §3）。

### 5.4 codex 对接

**候选命令模板（参数名来自需求 §2/§3；子命令与选项顺序待 help 核实）：**

```text
# 首轮
codex exec --json -C "<workspace>" -s read-only|workspace-write -o "<final-file>" "<prompt>"

# 续跑（MVP 只用 resume，不用 fork）
codex exec --json -C "<workspace>" -s read-only|workspace-write -o "<final-file>" resume "<thread_id>" "<prompt>"
```

- 需求 §3 明确：`codex exec` 单轮后退出，`--json` 输出事件流，`-C` 指定工作目录，`-s read-only|workspace-write|danger-full-access`，`-o` 输出，`resume/fork` 可续会话。
- `-o` 的最终结果文件放在应用临时/日志目录（如 `%APPDATA%\AgentDesk\logs\<deliveryId>.final.txt`），不要放在成员工作区里，避免被当成本轮产物；进程退出后优先读它。
- `resume` 的选项位置和是否接受 `-C`/`-o` 必须实测；如果 `resume` 不接受某些选项，适配器按 help 生成第二套参数，不猜。
- `--skip-git-repo-check` 是否必需取决于工作区是否为 git 仓库（未验证）。MVP 不默认初始化 git；如果 codex 要求 git 仓库，创建成员时给出明确提示，或经核实后加上该参数；不能假设它存在。
- `-s` 映射：`read-only` → `-s read-only`；`workspace-write` → `-s workspace-write`。**MVP 界面不提供 `danger-full-access`**，适配器也拒绝该值。
- 不使用 `fork`（MVP 不需要分叉）；不使用 `app-server/exec-server` 实验接口（需求 §3 标注实验性，未验证）。
- 若 Windows 上 `-s workspace-write` 不能按预期限制写范围，M0 必须暴露该问题：要么修配置，要么降级只读/拒绝写入，不能静默继续。

### 5.5 事件流解析

**解析原则：**

1. 每行只做“JSON 解析 → 适配器映射”；解析失败当 `raw` 日志，绝不让一行坏数据中断进程或 UI。
2. 未知 `type` 或未知字段结构 → `raw` 事件，保留 `type` 和原文摘要；UI 的“执行详情”里有“原始事件”开关。
3. 先保证 `session.bound`、`message.final`、`error`、进程退出这四类可靠，再增强工具调用展示；不要一开始就把 UI 绑在未验证的事件名上。
4. 事件序号 `seq` 由运行器按 delivery 单调递增；Renderer 用 `seq` 去重，断线重连可从 `afterSeq` 拉取。原始日志保留所有行，DB 只存关键事件。
5. 最终答案优先级：codex `-o` 文件 → 最后一个 `message.final` → 原始文本兜底（只展示，不冒充结构化答案）。

Codex 事件映射先按“常见形态”写，但**未在本机核实，必须用真实样本替换/确认**：

| 候选原始事件 | 归一化 | UI 表现 |
|---|---|---|
| `thread.started`，字段含 `thread_id` / `session_id` | `session.bound` | 记录并展示会话 ID |
| `turn.started` | `status(thinking)` | 思考中 |
| `item.started`，`item.type = command_execution` | `tool.started` | 执行中，显示命令摘要 |
| `item.completed`，`item.type = command_execution` | `tool.finished` | 工具结果、退出码 |
| `item.completed`，`item.type = file_change` / `mcp_tool_call` / `web_search` | `tool.started` / `tool.finished` | 工具卡片（字段按实际样本适配） |
| `item.completed`，`item.type = agent_message` | `message.final` | 最终回复 |
| `turn.completed` | 结束事件 | 完成；若带 usage 则记录 |
| `turn.failed` / `error` | `error` | 出错；显示 stderr 尾部 |
| 其它/解析失败 | `raw` | 原文折叠显示 |

dsh 的事件名本次没有样本，**不做硬编码猜测**。先按以下可配置规则采集，再由样本固化：

- 字段里出现 `session` 且值像 ID → `session.bound`。
- 类型名/字段名含 `assistant`、`message`、`delta`、`text` → 消息事件；含 `tool` → 工具事件；含 `error`、`failed` → 错误。
- 类型名含 `completed`、`done`、`result` → 结束；最终文本需要以样本确认到底在哪个字段。
- 无法判断就保留 raw；工具调用展示宁可少，不可错。

### 5.6 会话 ID 与续跑

| 适配器 | 首选会话来源 | 续跑方式 | 没有原生会话时的回退 |
|---|---|---|---|
| dsh | 首轮事件返回，或首轮传入 UUID（待核实） | `--session-id <id>`（或 help 给出的 resume 形式，待核实） | 只重放该成员自己的历史；若 CLI 也不支持长 prompt，则提示“无法续跑”，由用户决定新开会话 |
| codex | `thread.started` 的 thread ID（字段名待核实） | `exec ... resume <thread_id>`（顺序待核实） | 同上；不使用 fork 作为自动回退 |
| custom | 适配器配置的模板/Session 解析规则，可无 | 有则用，无则重放 | 纯文本 CLI 默认 replay |

流程：

1. 新会话 `native_session_id = NULL`，按 `buildFirstTurn` 启动。
2. 解析到会话 ID 时立刻 `UPDATE conversations` 并触发 `session.bound`，即使后面失败也能续。
3. 后续投递用 `buildResumeTurn`；如果 CLI 返回了新的 ID，更新并记录“会话已轮换”。
4. 续跑失败（session not found / invalid / 版本不兼容）时：状态 `failed`，错误码 `RESUME_FAILED`；**不自动新建会话**，UI 给“新会话重试”按钮；用户点了才清空 native ID 并用新会话重跑。
5. 应用重启后：`running` / `queued` → `interrupted`；历史照常展示；点“重试”时，若已有 native ID 就优先续跑，否则按新会话发送。
6. 原生会话数据由 dsh/codex 自己保存，本应用只存 ID，不复制、不编辑、不删除；卸载时也不会清理 CLI 的 session 存储。

### 5.7 超时、取消与长任务

- 默认单轮超时 **15 分钟**（成员级可配 1–120 分钟）；超时从 `running` 开始计，排队时间不算。
- 无输出 2 分钟只给 UI 警告“2 分钟无新输出，仍在运行”，**不自动杀**；有些命令本来就会安静跑很久。可选“无输出超时”默认关闭。
- 取消：
  - `queued`：直接标 `cancelled`，从队列移除。
  - `running`：先标 `cancel_requested=1`；Windows 执行 `taskkill /PID <pid> /T /F`，最多等 5 秒；仍存活则尝试 `child.kill()`，并记录 `KILL_FAILED`。状态按实际结果记 `cancelled` 或 `failed`，不谎报已停止。
  - 取消后保留已有日志和已扫描产物；UI 明确提示“取消可能留下半成品/部分文件”。
- 超时：走同一杀进程路径，状态 `timeout`，保留日志/产物；可重试。
- 应用退出：尝试杀掉所有运行中子进程树；启动时把遗留 `running` / `queued` 标为 `interrupted`，不自动续跑，防止重复执行命令。
- 长时间任务：持续显示已运行时间、最后一条事件、日志大小、取消按钮；日志按轮保存，UI 虚拟列表只渲染可见行；保留策略默认 30 天或总大小 200MB（可配），清理只删日志文件，不删消息/产物。

### 5.8 安全边界与防事故设计

1. **目录隔离不是安全沙箱**：给每个成员独立 `workspace_path`，默认 `workspace-write`，防止 A 误改 B 的文件；但 CLI 进程仍以当前 Windows 用户运行，能读到用户有权限读的文件。不能把“工作区隔离”宣传成恶意代码防护。
2. **不开放危险权限**：MVP 只允许 `read-only` / `workspace-write`；`danger-full-access` 在 UI 不出现，适配器拒绝。`--approval-policy` 必须用非交互值；如果 CLI 因审批或登录停住，超时失败并提示，不做自动同意。
3. **工作区登记**：默认建在 `%USERPROFILE%\AgentDesk\workspaces\...`；用户指定已有项目目录时，弹窗显示完整路径并确认。共享同一目录的多个成员在 P1 用工作区写锁串行化，MVP 默认不允许两个成员并行写同一目录。
4. **文件定位保护**：`artifact.reveal` 只接受 DB 中记录且 `realpath` 后仍在成员工作区内的路径；拒绝 `..`、符号链接/联接点逃逸到工作区外；只打开资源管理器定位，不执行文件。
5. **进程安全**：不经过 shell；`stdin` 忽略；`windowsHide`；可执行路径可由设置指定绝对路径（解决从资源管理器启动时 PATH 不全）；不把环境变量写入日志；不自动提权。
6. **界面安全**：Electron `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`（若兼容）；CSP 禁止远程脚本；Markdown 禁用 raw HTML；外链只通过 `shell.openExternal` 打开；不加载 CDN/远程字体/统计脚本。
7. **本地数据**：无遥测、无云同步；DB 不存 API key，认证交给 dsh/codex 自己的配置；日志可能含 prompt 和工具输出，提示用户不要在工作区放密钥，日志仅保存在本机。清理日志不等于清理 CLI 自己的 session 数据（在用户目录下，应用不碰）。
8. **提示注入**：成员会读工作区文件/工具输出，文件里可能有恶意指令；应用不转发未确认内容给其他成员，协调汇总由用户触发；但无法在应用层完全阻止，用户应只把需要交给 agent 的目录放进工作区。
9. **遗留进程**：正常退出会杀进程树；应用崩溃时可能留下孤儿进程继续写文件（MVP 残余风险）。P1 可把子进程放进 Windows Job Object 并设置“关闭即杀”；MVP 至少在启动时提示上次中断并保留日志。

### 5.9 启动自检

- 解析 dsh/codex 可执行文件：先查配置的绝对路径，再查 `PATH`；都找不到时显示明确的修复步骤，不创建投递。
- 检查工作区存在且可写；检查磁盘剩余空间；检查 CLI 版本并存入设置（版本变化时提示“事件解析可能不兼容”，并保留 raw 回退）。
- 提供“测试连接”按钮：用只读模式发一个极小 prompt（如“只回复 OK”），显示成功/失败、耗时、原始输出；不自动在启动时消耗额度。
- 登录态：如果错误输出含登录/认证提示，归类为 `AUTH_REQUIRED`，显示“请在终端运行 dsh/codex 完成登录”，不尝试代替登录。

## 6. MVP 分期路线 + 工作量估计（天）

### 6.1 分期

| 阶段 | 交付物 | 验收标准 | 人·天 |
|---|---|---|---|
| **M0 骨架与探针** | Electron + React + SQLite 骨架；房间/成员 CRUD；`work\probes\` 下的 help、真实 JSONL 样本、会话/取消/权限实测记录；adapter 接口定稿 | dsh、codex 各完成一次只读真实调用并把样本入库；确认 session 续跑和 prompt 传参方式；确认 Windows `workspace-write` 行为；未知问题有结论或明确标未验证 | 1.0 |
| **M1 运行内核** | `TurnRunner`、`AdapterRegistry`（dsh/codex/custom）、队列、并发、事件归一化、原始日志、超时/取消、会话 ID 捕获与续跑、错误分类 | 两个成员并行跑真实任务；中文 prompt + 含空格路径通过；取消/超时后进程树确实结束；续跑成功；未知事件不导致崩溃；fake CLI 覆盖失败路径 | 2.0 |
| **M2 聊天与路由** | 房间 UI、群聊/成员视图、`@` 补全、`@all`、目标预览、成员增删/归档、状态显示、排队管理 | `@dsh` 只跑 dsh；`@all` 两边都跑但上下文互不可见；切换成员能看到各自历史；忙碌成员排队且不阻塞另一成员；完成/出错/取消状态准确 | 2.0 |
| **M3 持久化与结果** | 历史加载、重启恢复、中断提示、重试、产物前后扫描、打开工作区/定位文件、原始日志查看器、日志清理 | 重启后消息/成员/会话仍在；重启时 running/queued 变 interrupted 且不自动跑；产物列表可定位；越界路径被拒；重试不重复用户消息 | 1.5 |
| **M4 安全与交付** | 权限模式（只读/工作区写）、工作区选择与确认、IPC/CSP 加固、启动自检、NSIS 安装包、首次使用说明 | 干净 Windows 机器（已装 dsh/codex）安装后可创建成员并完成一次对话；无端口监听；无 `danger-full-access` 入口；错误信息可操作 | 1.0 |
| **M5 协调者（加分，可后置）** | 拆解 prompt、计划 JSON 解析/编辑、一键派发、用户确认、结果汇总、无效计划不派发 | 协调者输出 2 步计划，用户改派后可派发；两步各自独立运行；汇总只包含用户选中的结果；计划非法时只显示原文并可重试 | 1.0–1.5 |
| **缓冲** | 真实 CLI 兼容、Windows 路径/编码、原生模块打包等返工 | 预留 | 1.0–1.5 |

**合计：**

- 必做 MVP（M0–M4）：**7.5 人·天**；
- 加协调者：**8.5–9.0 人·天**；
- 含缓冲：**9.5–10.5 人·天**。按一个人加 AI 辅助、每周 5 个有效工作日，约 **2 周**；如果砍掉协调者或复用更多现成组件，可压到 8–9 天。

### 6.2 测试与验收策略

- **纯函数单测（Vitest）**：@ 解析（中文名、长名优先、未知 @、@all、无 @）、状态机、路径校验、产物 diff、计划 JSON 校验。
- **fake CLI**：写一个 Node 小脚本，按参数输出可控 JSONL（含多字节中文、超长行、未知事件、慢输出、退出码非 0、忽略取消等），稳定覆盖超时、取消、事件顺序、日志截断；不依赖真实模型额度。
- **真实冒烟**：M0 起固定 3 条：只读问答、写一个文件、续跑问“上一轮你写了什么”；升级 CLI 后重跑，结果差异写回 fixture。
- **负向用例**：命令不存在、登录过期、工作区不可写、续跑 ID 失效、输出无最终答案、进程被杀、应用崩溃后重启、路径逃逸、并发写同一目录。
- **手工验收**：按 §6.3 判定线逐条勾；非程序员视角检查“能否不看命令行完成一次 @ 派活并找到文件”。

### 6.3 需求判定线对照

| 需求 | 方案落点 | 阶段 |
|---|---|---|
| 多成员同框、可增删 | 房间成员列表；dsh/codex 多实例；custom CLI 扩展 | M2/M4 |
| @ 定向与 @all | 路由 `routeMentions`；目标预览；@all 独立副本 | M2 |
| 各自独立上下文 | 每成员 `conversation`；原生 session/replay；群聊仅视图 | M1/M2 |
| 并行干活与状态 | 每成员 1 运行 + 全局 4；状态由 delivery 推导；队列 | M1/M2 |
| 流式可观测 | stdout/stderr 逐行 → 原始日志 + 归一化事件 + 批量 IPC；工具/日志详情面板 | M1 |
| 结果可见、可定位文件 | 最终消息 + 前后工作区扫描的 `artifacts` + 资源管理器定位 | M3 |
| 人工点名派活 | @ 成员消息 → 投递；无 @ 走当前选中成员 | M2 |
| 协调者（加分） | 计划 JSON + 用户确认派发 + 手动汇总 | M5 |
| 历史与恢复 | SQLite 历史、中断恢复、原生 session 续跑、重试 | M3 |

## 7. 风险与未决问题

### 7.1 风险清单

| 风险 | 影响 | 依据/状态 | 缓解 | 残余风险 |
|---|---|---|---|---|
| CLI 参数、JSONL 事件、session 行为与假设不一致 | 高：适配器写错，M1 返工 | **未验证**；help 未取得；需求只列能力 | M0 先实测并固化 fixture；参数用数组模板；未知事件 raw 降级；每个 CLI 版本留回归 | CLI 升级后事件/参数漂移，仍可能坏掉工具卡片 |
| Windows 上 codex/dsh 的 `workspace-write` 不能按预期限制写范围 | 高：安全承诺失真 | **未验证**；CLI 沙箱在 Windows 的实现未测 | M0 做工作区外无害写入测试；不达预期就降级只读/拒绝写入并在 UI 说明 | 用户仍可能以为目录隔离等于安全沙箱 |
| 取消/退出留下孤儿进程或半成品文件 | 中高：重复写、数据损坏 | CLI 无可靠优雅取消；Windows 进程树需杀 | `taskkill /T /F`；启动扫描标记 interrupted；工作区独立；P1 用 Job Object | 应用崩溃后短时间内仍可能有孤儿进程 |
| WorkBuddy 不能被集成为成员 | 中：若用户坚持要 WorkBuddy 同框，预期不符 | **已知事实**，需求 §3：无注册外部 exe 入口，Team 只和团长对话 | 明确 MVP 用 dsh/codex；WorkBuddy 人工使用；不逆向/不 GUI 自动化 | 用户可能仍要求 WorkBuddy 成员，需要产品澄清 |
| 原生会话 ID 不暴露或续跑失效 | 中：上下文断裂或重复 | **未验证**：dsh 的 `--session-id` 语义、codex thread ID 字段 | 先采集样本；`server/client` 双模式；失败不自动新建，给“新会话重试”；replay 兜底 | 超长历史 replay 会超上下文/命令行长度 |
| CLI 登录/审批提示导致进程卡住 | 中：任务不结束、用户困惑 | 未验证具体输出 | `stdin: ignore`、非交互策略、超时、`AUTH_REQUIRED` 分类、启动自检；不做自动审批 | 某些 CLI 可能在无 stdin 时行为异常，只能靠超时兜底 |
| 输出量/事件量过大 | 中：UI 卡、磁盘涨 | 未验证实际日志量 | 批量 IPC、虚拟列表、行截断、日志保留 30 天/200MB；DB 不存逐 token | 超大 JSON 行仍可能占内存，需限长 |
| Windows 路径、中文、长 prompt | 中：启动失败或内容截断 | 通用限制；未实测 | 参数数组、不拼 shell、UTF-8、24K 限制；测试中文路径 | 某些 CLI 对非 ASCII 参数处理有自身 bug |
| 非程序员配置 PATH、登录、工作区 | 中：装完不能用 | 需求用户为非程序员 | 安装包 + 启动自检 + 绝对路径设置 + 首次向导 + “测试连接” | 仍可能需要用户去终端完成一次登录 |
| Electron 原生 SQLite 模块打包/ABI | 低中：安装包无法启动 | 工程经验，未验证具体版本 | 锁定 Electron 版本；electron-builder 重建；M4 在干净机实测；准备 `node:sqlite`/独立进程备选 | 备选方案也需实测 |
| 未签名的 NSIS 安装包触发 Windows SmartScreen | 低：首次安装多一步警告，非程序员可能被吓退 | 未验证具体拦截表现 | README 给出校验和/安装说明；MVP 可先不签名，后续购买代码签名证书 | 无签名时用户仍可能误以为是病毒 |
| 提示注入/恶意工作区文件 | 高但难消除 | CLI agent 固有风险 | 不自动跨成员转发；不开放全权限；用户确认工作区；提醒不放密钥 | 应用层无法完全阻止 agent 执行恶意命令 |

### 7.2 未决问题（需要用户/实测回答）

1. dsh 0.3.0-rc.5 的 `--json` 事件具体格式是什么？会话 ID 是事件返回还是需要首轮传入？`--session-id` 是续跑还是指定新 ID？
2. dsh 的 prompt 用位置参数、`--prompt` 还是 stdin？`--permission-mode` 有哪些合法值？`--approval-policy` 的非交互值是什么？`--add-dir` 是只读还是可写？
3. codex `exec resume` 的选项顺序如何？`-C`、`-o` 是否对 resume 有效？工作区必须是 git 仓库吗？`thread_id` 字段名是什么？
4. Windows 上两个 CLI 的 `workspace-write` 是否真的能阻止写到工作区外？当前没有实测，不能当作已保证。
5. 用户是否必须把 WorkBuddy 当成员？如果是，需要 WorkBuddy 提供外部 CLI/API；否则本方案只能用 dsh/codex 作为成员。
6. 是否需要在 MVP 就支持“多个成员同时改同一个项目目录”？当前默认独立工作区；共享目录需 P1 的写锁/工作树设计。
7. 协调者是否必须全自动（不经用户确认）？当前设计是人工确认派发，先保证可控。
8. 数据保留与备份偏好：日志保留多久、是否需要房间导出、工作区默认放在用户目录还是用户指定项目目录。

### 7.3 开工前最小验证清单（P0）

- [ ] 取得并保存 `dsh headless --help`、`codex exec --help`、`codex exec resume --help`。
- [ ] 各跑通一次只读中文 prompt，保存 stdout/stderr 原始 JSONL。
- [ ] 确认两端会话 ID 的获取/续跑方式，并各做一次“第二轮续跑”验证。
- [ ] 各做一次“写文件”和“尝试写工作区外”的测试，确认沙箱行为。
- [ ] 各做一次“取消运行中的进程”，确认 `taskkill /T /F` 后无残留、UI 状态正确。
- [ ] 把以上结果写成 fixture 和 adapter 配置，再开始 M1 的 UI 绑定。

> 若上述任一项失败，优先降级为只读模式或缩小 MVP 承诺，不带病上线“可写工作区”的承诺。
