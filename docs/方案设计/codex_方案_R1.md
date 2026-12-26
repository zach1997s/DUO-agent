# 方案_R1（Codex 独立方案）

## 0. 一句话结论

**可行。推荐路线是“自建为薄、CLI 拼装为实”**：自建一个本地 Windows 桌面聊天壳和调度内核，把 `dsh headless`、`codex exec` 当作可替换的黑盒执行器；不引入完整的开源多智能体框架，也不自动操作 WorkBuddy 桌面端。MVP 先交付 dsh、codex 两种成员，满足同框、定向/广播、独立上下文、并行、流式观测、文件结果、历史与恢复。协调者作为核心 MVP 通过后的加分项，不让它拖住基本盘。

MVP 的成功线不是“agent 能自己互相聊天”，而是用户能在一个窗口里把任务可靠地交给两个或更多成员，并看清谁在做什么、是否完成、改了哪些文件，重启后还能接着问。第一条可验收链路是：同一对话加入 dsh 和 codex，用户 `@all` 后产生两个独立任务，两者并行运行，日志逐段出现；取消一个不影响另一个；两者的会话上下文互不可见；重启后可分别续问。

边界也先说清：

- 不自动操作 WorkBuddy 桌面界面，因为需求中的已知事实是没有受支持的“外部 exe 注册为成员”入口。只有它以后提供稳定 API/CLI 时才实现适配器。
- 不驱动交互式 TUI，不让 agent 无休止互聊，不自动合并多个 agent 对同一项目目录的修改。
- 不做多用户、远程访问、账号权限、手机端和插件市场；应用退出后不承诺任务继续在后台运行。
- “本地运行”不等于“数据不离机”。提示、上下文和文件内容会由对应 CLI 发送给其模型服务；本调度台只承诺不增加遥测、不把日志上传给第三方。

## 1. 整体架构

### 1.1 组件

1. **Electron 主进程兼调度内核（常驻）**：唯一写入业务数据库的进程，负责消息路由、任务队列、成员会话绑定、子进程生命周期、流解析、工作区租约、结果扫描和恢复。MVP 不单独常驻 HTTP 服务，避免本机端口鉴权和第二个进程。
2. **React 渲染进程（随窗口存在）**：显示对话总览、成员页签、输入框、成员状态、任务日志和文件。它没有 Node 权限，只通过受类型约束的 Electron IPC 调主进程。
3. **持久化层**：SQLite 保存消息、任务、会话绑定和任务状态；任务原始 stdout/stderr 与事件按 JSONL 文件落盘，避免大日志把数据库撑大。
4. **调度器**：把一条输入解析成零到一个任务；每个目标各建一个任务。不同成员可并行，同一成员的同一个外部会话默认串行，防止多个 CLI 进程同时改写一份上下文。
5. **Agent 适配器**：`dsh`、`codex` 各有一个适配器。适配器只负责拼命令、解析事件、提取外部会话 ID、续跑和声明能力。UI 和调度器不识别某家 CLI 的私有 JSON。
6. **工作区管理器**：为任务建私有临时目录，也可把用户明确选择的项目仅以只读方式附着。需要改动已有项目时，一次只给一个成员独占写租约。
7. **结果定位器**：在任务开始和结束时扫描获准目录的路径、大小、修改时间；只把新增/变化的文件列为产物。界面可打开所在文件夹。

每个 CLI 任务都是 **主进程启动的子进程，执行一轮即退出**。没有“每个 agent 一个常驻进程”；长期上下文由后端会话 ID 保存，不靠常驻模型进程保存。Electron 主进程是整个调度台唯一常驻进程。

```text
┌──────────── Electron 窗口 ────────────┐
│ React：会话 / 成员页签 / @输入 / 日志 / 文件 │
└──────────────── IPC（仅本机）─────────────┘
                    │
┌────────────── Electron 主进程（常驻）──────────────┐
│ @路由 → 消息入库 → 每成员 FIFO / 跨成员并行队列       │
│ 会话绑定 → 工作区租约 → Adapter.start/resume         │
│ stdout/stderr → 行切分 → 原始落盘 → 归一化 → UI批推    │
│ 完成/失败/取消 → 文件扫描 → SQLite持久化 → 恢复流程    │
└───────────────┬───────────────────────┬─────────────┘
                │                       │
       dsh headless 子进程       codex exec 子进程
       一轮结束即退出              一轮结束即退出
                │                       │
      外部会话、日志/文件         外部会话、日志/文件
```

### 1.2 一次 `@all` 的真实数据流

1. 输入框把 `@dsh`、`@codex` 保存为成员 ID，而不是只保存显示名。`@all` 不向模型发送神秘指令，只展开成当前对话所有已启用成员。
2. 用户消息只存一份；调度器为每个目标建一份投递记录和任务。广播内容是同一段用户文本，各成员得到各自独立任务，不收到其他成员的答案。
3. 调度器先落库，再启动进程。任务在进程启动前已有稳定 ID，崩溃时不会凭空丢任务。
4. 每个适配器传入本成员的会话绑定和获准工作目录。不同成员不共用会话 ID，也不由调度台把别家聊天记录拼入提示。
5. 子进程事件按行读取。原始字节先写入本次任务的日志，再解析 JSON；无法识别的结构作为“原始日志”显示，不能静默丢弃。
6. 事件经约 100 ms 合并后推送 UI；状态变化和最终结果立即落库。成员页只显示该成员的任务和消息，总览只做索引。
7. 一轮结束后保存退出码、最终答案、外部会话 ID和文件变化。下一个 @ 才开启同一会话的下一轮。

### 1.3 路由规则

- 输入中显式 `@成员` 时，发给每个被点名的成员；`@all` 展开为当前对话所有启用成员。输入框和发送按钮始终显示实际目标，避免误解。
- 没有 @ 时，只有在“与某成员对话”的成员页内才发给当前成员；在总览里则要求选目标或写 @。系统不猜测“最相关的人”。
- 成员显示名在对话内唯一。输入框插入的是带成员 ID 的原子标签，持久化也用 ID，避免中文名、空格和重名造成正则误切。
- 一条消息给了多个成员，是多个并列任务，不是一串任务。MVP 不自动把 A 的结果发给 B。

## 2. 关键设计决策与取舍

| 决策 | 选择什么 | 为什么 | 代价 / 反方意见 |
| --- | --- | --- | --- |
| 产品与框架 | 自建薄桌面壳，直接驱动两套现成 CLI；不引入完整 agent 框架 | 需求只要求聊天调度、流日志和进程控制，框架常自带另一套 agent 抽象、工具循环、数据库和服务部署，调试成本大于本轮省下的代码 | 适配器和一些调度逻辑要自己维护；后续要复杂工作流时可能需要重构，但接口隔离后可替换 |
| 进程模型 | 桌面主进程内调度；每轮启动一个短命 CLI 子进程 | 单人本机、低并发，省掉常驻后端、端口和额外鉴权；CLI 退出码、取消和故障边界清楚 | UI 与调度同进程，渲染卡顿理论上可能影响日志；因此解析、数据库、文件扫描都在主进程或异步队列，渲染进程不直接做重活 |
| 会话隔离 | “一个成员在一个对话里一份后端会话绑定”；广播也不共享上下文 | 这是各成员上下文不污染的直接保证；UI 能准确重建各成员记录 | 用户想把 A 的结论给 B 时必须显式引用/转发；MVP 不做自动共享，这会多一步人工操作 |
| 并行模型 | 同成员同一会话 FIFO；不同成员并行；全局限并发 | 同一外部会话若同时跑两个进程，发送顺序、上下文和文件都会不确定；跨成员并行正是主要价值 | 同一成员连续两条消息会排队，不是每条都立即并行；可通过多个独立会话支持，但 MVP 不做复杂分支 |
| CLI 接入 | 只用公开 headless/exec 与 JSON 模式，输出严格归一到适配器接口 | 不猜内部协议，不依赖实验性 app-server，升级影响被收在一层 | JSON 事件结构未稳定时适配器需随版本更新；先把版本和样例固化成测试，失败就明确报“不兼容” |
| 会话恢复 | dsh 由调度台生成并复用 ID；codex 从首轮事件提取真实 ID；不采用全局 `--last` | `--last` 可能续到别的对话，是多上下文产品里最危险的捷径 | codex 首轮若没识别到 ID，就只能显式新建，不能假装恢复成功 |
| 工作区 | 默认每任务私有临时目录；项目目录默认只读；项目写入使用单成员独占租约 | 防止两个 agent 同时改同一文件；也避免 UI 一选“桌面”就让 CLI 获得过宽写权限 | 两个成员不能同时修改同一项目；牺牲一部分并行度换取可解释结果。跨工作区真正的 OS 隔离仍依赖 CLI 自身沙箱 |
| 文件结果 | 以指定工作区的前后变化为准，再结合结构化工具事件；不解析自然语言猜“交付物” | 路径可信、可定位；即使答案没提文件名也能发现文件 | CLI 写到授权区外时调度台看不到，也不能宣称已审计全盘；只读工具产生的临时文件要排除 |
| 取消与恢复 | 运行中按进程树取消；应用异常退出后一律标“已中断”，不自动猜 PID 杀进程，也不自动重试 | 避免 PID 复用误杀和重复执行有副作用的命令；用户决定续跑还是新开 | 崩溃后当前任务不一定立即停止，可能成孤儿进程；MVP 要在风险提示中明说，后续用 Job Object 加强 |
| 安全默认值 | 不暴露 `danger-full-access`；禁止 shell 拼接；共享项目写入必须确认并持锁 | 本机 CLI 真能执行命令，危险能力不能只有“忽略此警告”；参数数组也避免提示内容进入 shell | 有些工具因审批策略被拒绝，体验更保守；用户可在受控目录里明确选择写入，而不是全局放权 |
| 协调者 | 列为可选第二阶段，由调度器执行结构化派单，协调者模型不直接持有任意 shell 调度权 | 模型产出的“命令”不可直接信；调度器能限制人数、轮次和重复派单 | 自动协作不如完全自治框架灵活；但先把人工 @ 调度做可靠，收益/风险比更好 |

MVP 的“上下文隔离”指产品层面不串历史，不等于恶意 agent 的操作系统强隔离。所有 CLI 与用户同一 Windows 账户运行；即使命令中不给某目录，权限仍由后端沙箱保证。对话中要把“调度台不传”与“OS 拒绝访问”区分开。

## 3. 技术选型与理由

| 层 | 选型 | 理由与边界 |
| --- | --- | --- |
| 桌面壳 | Electron（固定主版本） | 该产品需要托盘/文件选择/打开资源管理器/可靠 IPC，Node 又适合管理 CLI 管道；一个 TS 技术栈减少人员成本。代价是安装包较大，不能把它描述成轻量原生应用 |
| UI | React + TypeScript + Vite | 页签、流式列表、状态机和表单都适合组件化；只维护一棵从主进程推送来的状态树，不引入跨端服务层。大日志用虚拟列表 |
| 后端语言 | Node.js/TypeScript，运行在 Electron 主进程 | `child_process.spawn`、UTF-8 流、文件系统监听和 IPC 可直接用；避免为一个桌面小工具再部署语言运行时或本地服务 |
| 子进程 | `spawn(executable, args, {shell:false, windowsHide:true})` | 可执行文件和每个参数分开传，能把用户正文当作数据而非命令解释；不通过 PowerShell 或 `cmd.exe /c` 拼一整条字符串 |
| 事件解析 | 流式字节缓冲 + 行切分；JSON 行交给适配器，非 JSON 留作文本 | `--json` 的实际格式尚未在本设计沙箱完整实测，所以不把某种字段名写死为真。适配器用脱敏样例测试，未知事件保留并显示“未知事件/原始日志” |
| 本地数据库 | SQLite（WAL、外键；由成熟 Node 驱动接入并随 Electron 重编译） | 消息、任务状态和会话映射需要事务与不变量，JSON 文件在崩溃和并发更新下容易半写；日志不入库，按文件保存 |
| IPC | Electron `contextBridge` 暴露少量明确 API；主进程向渲染进程推事件 | 不开放任意 Node API，也不用回环 HTTP 端口，减少 CORS、令牌和端口冲突 |
| 打包 | `electron-builder` 生成 Windows 安装包 | 这是常规配套。第一版不做自动更新；CLI 不由安装包捆绑，用户机器上的 dsh/codex 路径显式配置并检测 |
| 测试 | Vitest 做状态机/适配器；Playwright Electron 做关键界面流程 | 先用假适配器稳定证明并发、取消、重启；再固定脱敏真实事件。真实 CLI 的冒烟测试只在获准的临时目录执行 |

不选浏览器网页 + 独立 Express 服务，是因为单用户本机不需要第二个服务和安全边界；不选 Tauri，是因为当前任务的关键复杂度是 Node 子进程与事件适配，不是安装包体积。未来若证明 Electron 太重，适配器和调度器是纯 TypeScript，可迁后端而不用改产品规则。

## 4. 数据模型 / 核心接口

下面字段是最小稳定模型；时间均存 UTC，界面按本地时区显示。JSON 字段带 `schema_version`，迁移不破坏旧任务。

```sql
conversation(
  id TEXT PRIMARY KEY, title TEXT, created_at INTEGER, updated_at INTEGER
)

member_profile(                         -- 本机可复用的 member 定义
  id TEXT PRIMARY KEY,
  adapter TEXT NOT NULL,                -- dsh | codex | 后续适配器
  name TEXT NOT NULL,
  executable TEXT NOT NULL,
  default_workspace TEXT,
  policy_json TEXT NOT NULL,
  enabled INTEGER NOT NULL
)

conversation_member(                    -- 某对话中的成员实例
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  enabled INTEGER NOT NULL,
  UNIQUE(conversation_id, display_name)
)

session_binding(
  id TEXT PRIMARY KEY,
  conversation_member_id TEXT NOT NULL,
  adapter TEXT NOT NULL,
  external_session_id TEXT,             -- codex 首轮后才知道
  state TEXT NOT NULL,                  -- ready | unknown | needs_reset
  adapter_version TEXT,
  policy_json TEXT,
  created_at INTEGER, last_used_at INTEGER
)

message(                                -- 对话中的可见消息，不复制 N 份
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  author_kind TEXT NOT NULL,            -- user | member | system
  author_id TEXT,
  body TEXT NOT NULL,
  mention_ids_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
)

task(                                   -- 一次成员执行，也是一条投递
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  conversation_member_id TEXT NOT NULL,
  source_message_id TEXT NOT NULL,
  session_binding_id TEXT NOT NULL,
  prompt_text TEXT NOT NULL,
  workspace_policy_json TEXT NOT NULL,
  status TEXT NOT NULL,                 -- queued/running/cancelling/succeeded/
                                        -- failed/cancelled/interrupted
  exit_code INTEGER,
  error_code TEXT,
  started_at INTEGER, ended_at INTEGER,
  soft_deadline INTEGER,
  raw_stdout_path TEXT, raw_stderr_path TEXT,
  final_text TEXT,
  output_json_path TEXT                  -- 如后端支持独立最终答案文件
)

task_event(
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL, seq INTEGER NOT NULL,
  ts INTEGER NOT NULL,
  kind TEXT NOT NULL,                   -- message/tool/progress/error/final/raw...
  payload_json TEXT NOT NULL,
  source TEXT NOT NULL,                 -- stdout | stderr | app
  UNIQUE(task_id, seq)
)

artifact(
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL,
  path TEXT NOT NULL, change_kind TEXT NOT NULL, -- added/modified/deleted
  size_before INTEGER, size_after INTEGER,
  mtime_before INTEGER, mtime_after INTEGER,
  sha256 TEXT                           -- 仅在任务完成或按需定位时计算
)

workspace_lease(
  root_path TEXT PRIMARY KEY, task_id TEXT NOT NULL,
  mode TEXT NOT NULL, acquired_at INTEGER,
  expires_at INTEGER
)

delivery(
  message_id TEXT NOT NULL, task_id TEXT NOT NULL,
  target_member_id TEXT NOT NULL,
  PRIMARY KEY(message_id, target_member_id)
)
```

`conversation_member` 与 `member_profile` 分开：同一台机器上的“dsh”模板可被多个对话使用，但每个对话的 dsh 是独立成员、独立会话、独立取消范围。`message` 只记用户原文；成员答案由 succeeded task 的 final 事件投影生成一条 member 消息并关联任务。

核心接口如下，语言无关地表达不变量：

```ts
type AgentAdapter = {
  probe(executable: string): Promise<AdapterCapabilities>;
  buildExec(req: TurnRequest): SpawnSpec;          // 新会话首轮/续跑
  normalizeLine(line: string, ctx: ParseContext): NormalizedEvent[];
  extractSessionId(events: NormalizedEvent[]): string | null;
  classifyExit(exit: ExitInfo, events: NormalizedEvent[]): TaskResult;
};

type TurnRequest = {
  taskId: string;
  memberId: string;
  prompt: string;                                  // 单个参数，绝不拼 shell
  cwd: string;
  writableRoots: string[];
  readOnlyRoots: string[];
  binding: {
    externalSessionId: string | null;
    isFirstTurn: boolean;
  };
  policy: {
    sandboxMode: "read-only" | "workspace-write";
    approvalMode: string;                          // 经probe确认的枚举，不猜值
    deadlineMs: number;
  };
  outputPath: string | null;
};
```

适配器输出只使用一组调度语义：`started`、`activity`、`tool`、`assistant_delta`、`final`、`warning`、`failure`、`raw`。具体 CLI 的 JSON 对象永远留在 `raw_json`。如果某后端不能提供稳定的“思考中”事件，就显示“运行中”，不得靠文本关键词伪装成精确阶段；只有收到可确认的工具事件才显示“执行中”。

关键不变量由调度器和数据库共同保证：

- 同一 `session_binding_id` 同时最多一个 running task；不同绑定可并行。
- 一条消息对每个目标只产生一个任务，重复点击由 `client_request_id` 幂等约束拦住。
- 每个任务只有一个独占写租约；申请的写根路径若有重叠，后到任务排队，只写私有目录的任务不受影响。
- 任务状态只能沿状态机转换。`running → succeeded/failed/cancelled`；启动后发现上次遗留的 `running/queued` 记录只能变 `interrupted`，不能悄悄重跑。
- 应用用单实例锁启动；第二个实例只唤起已有窗口，避免两个调度器争同一数据库。

## 5. 与 dsh / codex 的对接细节

### 5.1 先做能力探测，再固化命令

本设计只做了受沙箱限制的只读帮助核查，不能把需求里的能力描述冒充已在本机完整验证：

- `dsh --help` 成功。它说明 `dsh headless "run the tests"` 是单任务后退出，但把**应用参数**的提示指向 `dsh --profile headless --help`。
- 在本设计命令环境执行 `dsh headless --help` 时，启动器尝试准备 `$DSH_HOME/profiles/headless/cordis.yml`，因沙箱不允许写该目录而报 `EPERM`，故没有取得 headless 帮助。
- 本设计命令环境的 `PATH` 中找不到 `codex`，因此没有取得本机 codex 帮助或版本。需求描述明确列出了 `--json`、`-C`、`-s`、`-o`、resume/fork 等能力；这些是设计输入，不是本次帮助输出的实测记录。

因此应用第一次运行必须走“能力探测”页，而不是直接硬编码后失败。探测器先找用户在设置中指定的真实可执行文件，再运行不执行任务的版本/帮助查询；若帮助命令本身会改用户配置，应在用户确认后运行，或让用户粘贴对应帮助。结果包含可执行文件绝对路径、版本、帮助摘要和允许参数，保存在本机。只有探测通过的适配器能接收任务。

适配器版本与命令模板由脱敏样例驱动。最低样例集：普通回答、工具调用开始/结束、长工具、最终答案、非零退出、stdout/stderr 交错、非法 UTF-8/超长行、取消、续跑成功、续跑 ID 失效。样例不带真实路径、提示词或令牌。

### 5.2 dsh

需求已经提供的参数面是 `dsh headless`、`--json`、`--session-id`、`--permission-mode`、`--approval-policy`、`--add-dir`。适配器传给操作系统的应是一个参数数组，形态如下；尖括号中**不是默认答案**，而是必须在目标机器由帮助或能力探测确定的枚举值：

```text
dsh headless --json --session-id <appBindingId>
  --permission-mode <probed-mode>
  --approval-policy <probed-noninteractive-policy>
  --add-dir <explicitly-approved-read-root>
  <prompt-as-one-argument>
```

上述是依据需求所列 flag 形成的对接模板，没有声称已验证 flag 组合、先后次序或枚举值。第一次探测要回答四个问题：`--json` 是否按行输出、最终答案在哪个事件、给定 `--session-id` 在第二轮是否接同一会话、非交互审批策略是否会在无人值班时拒绝而没有挂起。任一关键能力过不了，适配器停在“不兼容”，不允许一边挂起一边假装运行。

调度台为新绑定生成不可猜测的 ID（如 UUID），首轮与下轮使用同一值。若该版 dsh 要求由后端返回 ID 或使用显式 resume 参数，则以真实帮助为准调整适配器并保存 `adapter_version`；不能凭经验编一个 `--resume`。同一绑定不并发调用。续跑失败时保留原绑定和失败日志，提示用户选“新开会话”；不静默换新会话导致用户以为仍有旧上下文。

### 5.3 codex

依据需求输入，新任务的候选参数面如下：

```text
codex exec --json -C <task-working-directory>
  -s <read-only|workspace-write>
  -o <app-owned-final-output-file>
  <prompt-as-one-argument>
```

这是对接起点，真实模板及版本以目标机 `codex exec --help` 为准。应用只暴露 `read-only` 与 `workspace-write` 两个模式；不提供 `danger-full-access` 按钮。`-o` 文件由调度台创建在本次任务自己的输出目录，完成后与 JSON 事件中的 final 对照；若二者不同，界面同时保留，不擅自认为自然语言答案比输出文件更权威。

codex 新会话的真实 ID 通常要在首轮启动/结束的 JSON 事件中得到，**具体字段和事件名本次未验证**。适配器先用样例测试确认提取规则，首轮成功前把 `external_session_id` 记为 null。续跑必须使用这一个真实 ID，候选调用形态是 `codex exec resume <thread_id> ...`；resume 子命令是否接受与新会话相同的 `--json/-C/-s/-o` 组合、参数放在子命令前后哪里，都必须在探测中验证。不得用全局 `--last` 代替绑定 ID，因为这会续到其他对话。fork 不属于核心 MVP。

若进程已退出成功却未解析到会话 ID，任务可显示“本次完成、上下文未保存”，让用户看到真实状态；不能把任务标成已拥有可续会话。

### 5.4 流式输出和状态

1. `spawn` 后立刻绑定 stdout/stderr 管道，持续读，直到两边均关闭且子进程退出；不能等进程结束才 `readFile`，否则既不是流式，也可能被大输出卡住。
2. 管道按字节到行缓冲区切分，统一解为 UTF-8；处理跨块的中文和 CRLF。普通行超过阈值（建议 1 MiB）时不无限留在内存，完整写日志，数据库只留截断预览和日志偏移。
3. 原样追加原始 stdout/stderr；同一行再交给适配器。stdout 的 JSON 解析失败不等于进程失败，记作 raw，只有明确的退出失败或适配器确认的 failure 才结束为错误。
4. 给每个归一化事件分配任务内递增 `seq`。UI 用 `taskId + seq` 去重；渲染进程重开时按日志游标补齐，不依赖丢失过一次的推送。
5. 多行工具结果按行拆开后归并为可收起的一块；React 默认以文本显示，不用 `dangerouslySetInnerHTML`，不因日志里出现链接或命令就自动打开、执行。
6. 状态以事实为准：queued=排队；running 且尚无活动=运行中；收到确认的工具事件=执行中；退出成功=完成；非零退出/启动失败=出错；用户取消=已取消；应用重启遗留=已中断。

### 5.5 超时、取消和失败

- `soft_deadline` 默认 30 分钟，可全局/任务调整。到点先显示“可能卡住”，给“继续等待”和“取消”；**软超时不自动杀进程**，避免误杀慢构建。由于 UI 会持续显示时长和最后活动时间，长时间静默不必等 30 分钟才被发现。
- 用户取消时，主进程对仍在内存句柄中的子进程调用 Windows `taskkill.exe /PID <pid> /T /F`，终止该进程树。先杀进程树而不是只发一个 Node 信号，是为了避免 Windows 上父进程退出、工具子进程仍活着。这是强制取消，不给 CLI 清理时间；界面要保留已收到的部分日志，并把工作区文件标为“取消后的不完整结果”。
- 取消具有幂等性。若进程恰在取消前后结束，以实际退出和事件为准，但用户仍能看到“取消请求已发出”。取消只影响该任务和工作区租约，其他成员不取消。
- 启动失败（404、无权限、无效参数）归 `failed`，给出可执行路径、阶段和简短错误，不自动重试。业务失败与“适配器解析失败”分开显示，后者用 `error_code=adapter_incompatible`，不能把正常答案误当错误，也不能把错误 JSON 当成功。
- 已取消任务的会话是否还能续是未验证事项。下轮先尝试续跑；明确报会话无效时再让用户选新会话或只复制问题重开，不能静默清空上下文。

### 5.6 历史、重启和文件定位

应用启动时先取得单实例锁，再恢复 UI。所有上轮 `queued/running/cancelling` 任务改为 `interrupted`，原日志、外部会话 ID、工作区映射都保留。因为旧的 OS PID 可能已被复用，**不按数据库中的旧 PID 自动杀进程**；用户可选“继续同一会话”生成一个新任务，或“新开会话”。这避免自动重发有副作用的命令，但孤儿进程风险仍留在第 7 节，不能隐瞒。

每轮前后只扫描本次授权的工作区。任务私有目录内新增/变化直接是产物；共享项目须持写租约后扫描。删除不进回收站也不自动恢复，只记录路径和前后大小/时间，并在取消或失败后明显提示结果不完整。SHA-256 对大目录逐个计算可能拖慢完成，所以默认对可读文本/最终产物按需算，或只对不超过配置上限的文件计算。点击文件先用规范的绝对路径校验其仍位于获准工作区，再用 Windows 资源管理器选中；不自动执行文件。

### 5.7 安全边界

- 默认任务是私有临时目录，提示和附件由调度台明确放入；用户可另选只读项目目录。只读使用适配器确认的权限参数。dsh 若探测不出真正可执行的只读/拒绝审批组合，就不允许挂共享项目，只在私有目录运行并标“可信模式”。
- 改已有项目必须明确显示路径和成员，申请独占写租约。重叠根路径的写入任务排队；读取或无写任务继续运行。租约绑定任务且在取消/失败/结束后释放；应用恢复时把遗留租约清成待确认，不盲目给新任务。
- 不允许把 `C:\`、磁盘根、用户主目录或 Windows 系统目录作为工作区；不自动扫描全盘。拒绝以管理员身份启动调度台；应用没有提权逻辑。
- 子进程需要继承 CLI 自己保存的认证环境，但不能把整份环境变量显示到 UI、写数据库或写错误日志。用户日志只存 stdin 的调度结果和 CLI 输出，不存环境。CLI 自己的凭据目录仍属于其信任边界。
- 需要模型生成的文件/命令均在用户选择的工作区内执行。网络不由本应用阻断，CLI 可能联网；本地调度台不是一个能约束恶意 CLI 的完整终点安全沙箱。

## 6. MVP 分期路线 + 工作量估计（天）

以下为一名熟悉 TypeScript/Electron 的设计实现者加上 AI 辅助的**人·天估算**，不是承诺工期；真实 CLI 兼容性未知，故单列缓冲。

| 阶段 | 可演示结果 | 估计 |
| --- | --- | --- |
| 0. 能力样机和规则冻结 | 在临时目录分别启动两套真实 CLI，保存脱敏成功/工具/错误/续跑样例；确定参数、事件和会话 ID，形成探测表 | 1.0 |
| 1. 桌面骨架与本地存储 | 可建/删对话和成员、消息/任务事务化、单实例、IPC、重启后仍看到历史 | 1.5 |
| 2. 调度与适配器 | @路由、@all、同成员串行/跨成员并行、每轮子进程、原始日志、归一化流、状态机 | 2.5 |
| 3. 聊天与可观测 UI | 总览与成员页签、原子 @、状态、流日志、最终答案、取消/软超时、错误定位 | 2.0 |
| 4. 工作区与结果 | 私有目录、只读附着、写租约、结束扫描、文件打开定位、写入确认 | 1.0 |
| 5. 恢复和取消 | 真实会话续跑、重启标中断、不自动重跑、取消进程树、失败修复 | 1.0 |
| 6. 验收、打包与交接 | 假适配器自动测试、真实 CLI 冒烟、Windows 安装、用户手册和版本限制 | 1.5 |
| **核心 MVP 小计** | 人工 @ 调度、完整可观测与恢复 | **10.5 人·天** |
| 7. 协调者（加分，独立开关） | 普通 coordinator 成员输出受限结构化派单草案；人工确认后由调度器建任务；最多一轮、人数和任务数有上限，结果只汇总一次 | 2–3 人·天 |
| 8. 更强隔离（后续） | Windows Job Object 监督器、任务崩后可控清理；多工作区硬隔离和差异合并 | 后续另估，不计入 10.5 天 |

建议先完成阶段 0 再承诺“1–2 周可跑”。若任一真实 CLI 的 JSON 不能可靠区分完成/工具/错误，仍可交付“文本日志 + 退出码”的基础版，但不能把无法确认的流标成精确状态；应先缩目标而不是编解析规则。核心先不塞 coordinator，避免同时解决会话、进程和自治编排三类问题。

验收必须可重复，至少覆盖：

1. 新对话加 dsh、codex，删一个不影响另一个；成员名重复被拒。
2. 一条 `@dsh @codex` 或 `@all` 只生成一份用户消息、各目标一个任务；不同成员确实重叠运行，同一个成员同一会话不并发。
3. 给两个成员分别设置不同探测上下文，互问时一方不能从调度台得到另一方历史；切换页签只显示各自记录。
4. 两边工具开始/进度/最终日志在进程结束前逐步可见；无需打开隐藏终端。
5. 取消一个慢任务后另一个继续成功；取消任务的残留工具进程在正常运行时能随进程树结束。
6. 两成员都产文件时路径能打开定位；拒绝根目录和外溢路径；同项目双写被租约阻止。
7. 关闭并重启后历史、答案、日志仍在；显式继续仍能保持各成员上下文；没有自动重复派单。
8. dsh/codex 路径错误、版本/帮助不匹配、无会话 ID、非零退出都不会卡死 UI，错误说明可操作。
9. 关掉网络后，本地调度、历史浏览和取消仍工作；模型请求按 CLI 自身行为报错，不伪装成功。

## 7. 风险与未决问题

| 风险 / 未决问题 | 当前证据与影响 | 处理门槛 |
| --- | --- | --- |
| dsh headless 组合参数未完整验证 | 只有顶层 `dsh --help` 成功；headless 帮助在受沙箱约束的环境写 profile 时失败，需求给出的 flags 尚不等于已验证命令 | 阶段 0 在目标机授权环境做真实探测；任一参数不明就阻塞该能力，不编枚举 |
| codex 不在本设计命令环境 PATH | 执行 `codex exec --help` 只得到“不识别”；可能在交互终端、不同用户或桌面环境中存在 | 应用设置真实路径并探测；启动时绝不让用户以为是通用“已安装” |
| `--json` 事件结构、最终事件、会话 ID 字段未知 | 需求描述只说明有 JSON/续跑能力，没有给 schema；错误映射会造成假状态或丢答案 | 用真实脱敏样例做契约测试；不认识的字段留 raw；版本变更先跑兼容检查。这是最大技术风险 |
| 长任务中审批策略可能等待输入 | 非交互子进程若请求审批而 stdin 没提供，会看似“卡住”；不同 CLI 的策略含义未验证 | 探测选择拒绝/禁止审批的枚举并实测；默认不授予危险模式。若要写共享区，明确拒绝时失败而不是挂住 |
| 取消只覆盖正常在线的进程树 | Windows 崩溃后可留孤儿；Job Object 能加强但增加原生监督部件，核心 10.5 天里不引入 | MVP 只对内存中活句柄安全取消，绝不凭旧 PID 自动杀；把该限制写入手册，后续补监督器 |
| CLI 权限并非调度台强制隔离 | codex 的目录沙箱行为仍需按实际版本冒烟；dsh 是否有可靠目录/审批沙箱未验证 | 默认私有目录与独占写租约只防误操作和并发冲突；不能宣称防恶意 agent。无可靠沙箱就只允许可信模式 |
| WorkBuddy 桌面端不能按普通成员接入 | 需求已知它没有外部 exe 注册入口，自建专家团是团长式 | 核心用 dsh+codex 已满足至少两成员；不做 UI 自动化，等有官方接口再写适配器 |
| 大日志、文件树和数据库造成界面/磁盘压力 | 每次扫描、哈希和每行 UI 更新都可能拖慢长任务；还没有真实体积数据 | 异步有界队列、事件批量推、日志分文件、虚拟列表、扫描排除应用日志目录；达到阈值时降级为“打开完整日志” |
| 用户对“共享上下文”和“本地”的预期可能不同 | 产品不自动串成员历史；模型服务可能联网接收内容 | 首次使用用一屏说明路由和隐私；成员页明确标识会话；文档称“本地调度”，不称“完全离机” |
| 总体工期取决于两套后端稳定性 | 10.5 人·天是在接口可用时；若事件/续跑不兼容，适配成本会增加 | 阶段 0 后重估；优先裁掉协调者、fork 和漂亮可视化，保聊天、隔离、取消、恢复与文件结果 |

建议的首个冻结决策是：**先把 dsh、codex 的真实命令与事件样例跑通，再写 UI 的大功能**。这条链路一旦有证据，剩余的聊天和调度价值可以在 1–2 周内形成稳定 MVP；链路没证据时，先做漂亮的群聊界面只会掩盖后端无法可靠续跑和取消的问题。
