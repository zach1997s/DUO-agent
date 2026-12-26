# Stage 0 探测报告（2026-12-26 21:05–21:10）

- 目的：把《最终方案 v1》里标「未验证」的 CLI 契约先行实测，作为 S0 退出依据
- 方式：本机真实调用（`dsh --profile headless --json`、`codex exec --json`），样例取自本轮 R1/R2 的真实运行日志 + 3 组小样例（session/resume）
- 结论：**dsh、codex、豆包 三端契约已确认（含会话 ID 与续跑）；codebuddy 待环境验证** → S0 完成约 85%，可以开工 S1

## 1. dsh（0.3.0-rc.5）——已确认

**调用形态（实测通过）**

```
cmd /c dsh --profile headless --permission-mode workspace-write --approval-policy never --json -  < prompt(UTF-8 stdin)
```

- `dsh headless …` 与 `dsh --profile headless …` 两种写法等价（都打印 `Usage: dsh --profile headless`）
- prompt 走 stdin：`-` 即从 stdin 读（R1/R2/résume 共 5 次实跑成功）
- 参数：`--json`、`--session-id <id>`、`--permission-mode <preset>`、`--approval-policy <ask|never>`、`--add-dir <path>`
- `dsh` 是 `.cmd` 垫片（`ELECTRON_RUN_AS_NODE=1` 起 `cli.js`），Node 里要 `cmd /c` 起；stdout=事件流，stderr=诊断

**`--json` 事件（从 R1 日志 89 行归纳）**

| type | 字段 | 说明 |
|---|---|---|
| `session` | `sessionId: "session-<uuid>"`, `cwd` | 首个事件；**session id 由服务端给**（不是客户端生成） |
| `status` | `phase: turn_start / step_start / step_end / turn_end`, `turn`, `step`, `usage{...}` | 阶段/用量 |
| `thinking` | `text` | 思考文本 |
| `tool_call` | `callId`, `tool`, `input{}` | 工具调用 |
| `tool_result` | `callId`, `status`, `result` | 工具返回（可能是字符串） |
| `text` | `text` | 助手文本 |
| `final` | `sessionId`, `reason:{kind:"completed"}`, `text` | 终局事件（取最终答案看它，不看最后一行） |

**会话续跑：已验证**
- 第一轮小会话 `session-4cb6a043-47d8-4639-a863-0e8e18b57c1c` 记住数字 741 → 第二轮 `--session-id session-4cb6... -` 问「数字是多少」→ 正确回复 `741`
- 未知 id 会报错（help 原文：`an unknown id is an error`）→ 先 `session` 事件拿 id，再续跑

**stderr 噪声（要吞掉 / 只做诊断日志）**：`[llm-deepseek-api-key] model listing from https://api.deepseek.com/models loaded 2 model(s), skipped 0 row(s)`

## 2. codex（0.179.0-alpha.5.1）——已确认

**调用形态（实测通过）**

```
codex.exe exec -s workspace-write -C <cwd> --skip-git-repo-check --color never --json ^
  -c windows.sandbox="unelevated" -c approval_policy="never" -o <lastmsg.txt> -   < prompt(stdin)
```

- **本机必须加** `-c windows.sandbox="unelevated"`（本机 config `[windows] sandbox="elevated"`，非交互 exec 起沙箱 helper 报 `ShellExecuteExW: 5`）+ `-c approval_policy="never"`；**不带 `-s workspace-write` 时默认继承 config 的 sandbox_mode，同样会走 elevated 报错**（第一次 R1 失败即此原因）
- codex 不在 PATH → 绝对路径 `C:\Users\Lenovo\AppData\Local\OpenAI\Codex\bin\6345be12207e4cb0\codex.exe`
- `-C <DIR>` 工作根；`-o` 写最终消息；prompt 走 stdin（`-`）
- **resume**：`codex exec resume <thread_id> --skip-git-repo-check --json -c windows.sandbox="unelevated" -c approval_policy="never" -`（resume 没有 `-s`/`-C` 选项，cwd 用当前目录，sandbox 走 config/`-c`）
- **会话续跑：已验证**：thread `01a2b275-ff09-7b03-9b3a-1cebeff18d69` 首轮「只回复好」→ resume 问「上一轮发生过什么」→ 正确复述

**`--json` 事件（从 R1 日志 40 行归纳）**

| type | 字段 | 说明 |
|---|---|---|
| `thread.started` | `thread_id` | **首个事件，session/thread id 来源** |
| `turn.started` | — | 开始 |
| `item.started` / `item.completed` | `item{id, type, ...}` | 载体事件；`item.type` 见下 |
| — `agent_message` | `text`, `phase`（`commentary` / `final_answer`） | 助手文本；最终答案取 `phase=="final_answer"` 的最后一条 |
| — `command_execution` | `command`, `aggregated_output`, `exit_code`, `status` | 命令执行 |
| — `file_change` | `changes[{path, kind: add|...}]`, `status` | 文件改动 |
| — `error` | `message`, `severity` | 警告/错误（含 config 警告） |
| `turn.completed` | `usage{input_tokens, cached_input_tokens, output_tokens, reasoning_output_tokens}` | 结束（无独立 final 文本事件，答案在 `agent_message`） |

**stderr 噪声**：skills 扫描遍历上限 warning；首条 `item.completed` 常带 `disable_response_storage is ignored` 的 warning 级 error（要过滤，别当缺陷）

**观察到的稳定性问题（需在 S1 记录）**：R1/R2 期间个别 `command_execution` 报 `CreateProcessAsUserW failed: 5 (拒绝访问)`（unelevated 沙箱下 pwsh 启动偶发失败），但同轮其它命令和文件写入成功 → 视为必接「重试或报错可读」的处理项，不是阻断

## 3. 豆包 Doubao CLI（2.41.1）——已确认（21:15 登录后实测）

- Z哥 21:15 在 CLI 侧完成登录：`auth status` → 「登录成功，账号已通过验证」（用户 ID 2705233507791470）
- 调用形态（实测通过）：

```
doubao.exe -C <cwd> -p - --output-format stream-json [--permission-mode always_allow] [--resume <session_id>]
```

- prompt 走 stdin（`-p -`，实测）；`-p "文本"` 也行；`-C` 必带
- **stream-json 事件**：

| type | 字段 | 说明 |
|---|---|---|
| `system` | `subtype:"init"`, `session_id` | 首个事件；会话 ID 从这里拿 |
| `assistant` | `message.content[]`：`{type:"text",text}` 或 `{type:"tool_use",id,name,input}` | 文本 / 工具调用 |
| `user` | `message.content[]`：`{type:"tool_result",tool_use_id,is_error,content[]}` | 工具返回 |
| `stream_event` | `event.delta.text_delta.text` | 增量文本 |
| `result` | `subtype:"success"`, `is_error`, `session_id`, `result:{type:"text",content}`, `log_id`, `message_id`, `tool_calls_truncated` | 终局；取 `result.content` |

- **会话续跑：已验证**：首轮 `session_id=38462065008352002`（回复「好」）→ `--resume 38462065008352002` 问「刚才让你回复了什么字」→ 正确答「好」
- **工具：已验证**：`--permission-mode always_allow` 下 `Write` 工具创建 `t_doubao_probe.txt` 成功（content 一行 hello）
- stderr 噪声：`[cli-chat] {json}` 运行日志 + 「正在拉取必要资源，请稍后...」；**首次运行拉 runtime 实测约 81 秒**（`cli_runtime_update_completed duration:80962`）→ 首次启动要留长超时
- 观察到一次不带 `-C` 的 `-p` 报 `internal_error: 无法启动主任务`，随后带 `-C` 正常 → 用法一律带 `-C`，并做失败重试

## 4. WorkBuddy 内置 codebuddy CLI（2.185.0）——未完成：本会话沙箱拦截

- `--version` = 2.185.0；`--help` 正常输出（`-p/--print`、`--output-format`、`--resume`、`--permission-mode`、`--allowedTools`、`--add-dir`…）
- 运行它时会读取桌面端登录态 `…\CodeBuddyExtension\Data\Public\auth\workbuddy-desktop.info` 并调用 `reg.exe` —— 被本次会话的 Bash 沙箱拦了（不是产品不可用）
- 待办：在不受该沙箱限制的普通终端里跑一次 `node <WorkBuddy安装目录>\...\cli\bin\codebuddy -p "1+1=?" --output-format stream-json`，确认能复用桌面登录态并输出事件

## 5. 仍未验证（进 S1 后头两件事）

1. 两端 `workspace-write` 是否真能拦住写到工作区外（各做一次无害越界写测试）
2. 取消（`taskkill /T /F`）后进程树是否干净
3. 豆包、codebuddy 的事件 schema
4. 长 prompt（>20 KB）走 stdin 的稳定性、UTF-8 中文输出的编码

## 6. 样例文件索引

| 文件 | 内容 |
|---|---|
| `dsh\work\r1_stdout.jsonl` `r2_stdout.jsonl` | dsh 完整 --json 事件流（R1/R2） |
| `dsh\work\t_dsh_s1.jsonl` `t_dsh_resume.jsonl` | dsh 会话建立 + `--session-id` 续跑实测 |
| `codex\work\r1_stdout.jsonl` `r2_stdout.jsonl` | codex 完整 --json 事件流（R1/R2） |
| `codex\work\t_codex_s1.jsonl` `t_codex_resume.jsonl` | codex `thread.started` + resume 实测 |
| `doubao\work\t_doubao_s1.jsonl` `t_doubao_tool.jsonl` `t_doubao_resume.jsonl` `t_doubao_stdin.jsonl` | 豆包 stream-json 事件、工具调用（Write）、resume、stdin 实测 |
