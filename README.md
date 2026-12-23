# dsh-timesense

[中文](#中文) | [English](#english)

A [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (dsh) plugin. Before
every model step it puts one short block at the end of what the model sees: the time
left before the deadline, then every unfinished task with the minutes it still needs
and whether it still fits.

```
<system-reminder>
剩余 00:40:00
T1 写引言 30分 来得及
T2 跑实验 45分 来不及
</system-reminder>
```

> **Status: prototype.** Built against dsh `0.3.0-rc.4`, a developer preview whose plugin
> APIs still change between releases. Only a few trial runs with a real model so far.
>
> The paper's experiments, data and audit scripts are in
> [timesense-experiments](https://github.com/RsLuna7/timesense-experiments).
> Those experiments used the Codex hook version, not this port.

---

## 中文

### 它做什么

- **每一步都重新列一遍**：在 `agent/pre-step` 里，每次模型请求前都在上下文**末尾**追加一条
  时间块（剩余时间 + 每个未完成任务还需多少分钟 + 来得及/来不及）。不是只在会话开头说一次。
- **三个给模型用的工具**：
  - `timesense_deadline`：在对话里给**当前会话**设截止时间。三选一：`minutes`（从现在起多少分钟）、
    `at`（绝对时间，ISO 8601，必须带时区，如 `2026-12-31T21:54:00+08:00`）、`clear: true`（取消，
    退回配置里的默认值）。它优先于配置。用户说"30 分钟内做完"时，模型调用 `{"minutes": 30}`。
  - `timesense_plan`：添加或更新任务（`id`、`title`、`minutes` = 自己还要干多少分钟；
    可选 `machineMinutes` + `job`：`queued` 排队 / `running` 运行中 / `ready` 结果已出）。
    对已有任务再传 `minutes`，表示"还剩多少分钟"。
  - `timesense_done`：按 id 标记完成。
- 文字与课程实验里的 `core.py` 逐字一致（`language: zh`），也可以切到英文。

### 安装

需要能运行 dsh 的环境（dsh 声明 Node `^24.22.3 || >=26.13.1`）。

从本地目录安装到某个 profile：

```sh
dsh plugin --profile <你的profile> add ./dsh-timesense
```

开发时也可以不安装，用覆盖层直接挂载（路径必须是绝对路径）：

```yaml
# my-overlay.yml
- insert:
    - id: timesense
      name: '/absolute/path/to/dsh-timesense/lib/index.js'
      config:
        minutes: 60
```

```sh
dsh web --patch ./my-overlay.yml
```

### 配置

| 字段 | 默认 | 说明 |
|---|---|---|
| `deadline` | — | 绝对截止时间，ISO 8601 带时区，如 `2026-12-31T21:54:00+08:00` |
| `minutes` | — | 从每个会话第一轮开始计时的分钟数 |
| `factor` | 1 | 安全系数：剩余时间 ≥ 估计 × factor 才算"来得及" |
| `language` | `zh` | `zh` 与实验原文一致；`en` 英文 |
| `maxChars` | 4000 | 时间块正文上限，超出的任务合并成一行"另有 N 项未列出" |
| `nudge` | `true` | 还没登记任何任务时，在时间块里加一行提示模型先用 `timesense_plan` 登记；设 `false` 则与实验原文逐字一致 |

`deadline` 和 `minutes` 是所有会话的**默认**截止时间，**最多设一个**（两个都设则加载失败）。
都不设也可以：这时插件保持安静，直到对话里用 `timesense_deadline` 给某个会话设了截止时间才开始
注入时间块。包里自带的补丁就是不设默认值。

截止时间的优先级：本会话用工具设的 > 配置默认值 > 没有（不注入）。用工具设的截止时间和任务表一起
存在会话日志里，恢复会话后仍然有效。

要改配置，在 profile 的 `cordis.patch.yml` 里重写整行 `id: timesense`（dsh 的补丁按行整体替换
`config`）。

### 成本：上下文会变长

dsh 的原则是"模型看到的都要记日志"，会话日志只追加不删除。所以每一步的时间块都会留在历史里：
两三个任务时一块约 80 个字符，每次模型请求多一块。旧块**没有**被替换或删掉，原因：

- 删改已有消息要声明自定义会话事件并注册 message projection；装了插件的会话在没装插件的地方
  就读不出来，而且每一步都会让前缀缓存失效，反而更贵。
- 只追加时，前面的内容可以命中前缀缓存，新增成本只有最新一块。

长会话靠 dsh 自带的上下文压缩（`dsh-compaction-basic`）收拢。工具结果只回一行确认
（如 `timesense：已记录，未完成：T1、T2。`），不重复整块，因为下一步开头必然会追加。

### 与论文实验的关系（重要）

论文《大模型智能体在限时决策中缺的不是时钟，而是任务状态》里的实验用的是 **Codex hook 版本**
（`UserPromptSubmit`/`PostToolUse` + `additionalContext`，由实验程序写状态文件驱动），
**不是这个 dsh 移植版**。论文里的数字不能当作本移植版效果的证据。实验代码、逐场数据和核算脚本在
[timesense-experiments](https://github.com/RsLuna7/timesense-experiments)。两者还有一个实质区别：
实验里任务状态由实验程序自动更新（检测提交、机器状态）；这里要靠模型自己调用工具更新，
所以"任务表保持最新"取决于模型是否按时调用 `timesense_plan` / `timesense_done`。

### 真实模型试跑（DeepSeek v4.1 flash，单次，不是实验）

简单任务上模型不登记任务，加了提示也不登记；较大的四项任务上，它在第 2 步按提示登记了任务，但完成后
一次性全部标记完成，而不是做完一项标一项。详见 [`e2e/RESULT.md`](e2e/RESULT.md)。

### 已知限制

- 机器时间按实验的模型处理：**一条共享队列**，同时只能有一个 `running`；排队的任务要等运行中的
  那个跑完。还没有"多个任务并行跑"的模式。
- `at` 需要模型知道当前日期、时间和用户时区；dsh 默认不告诉模型当前时间（`dsh-time-context`
  是可选插件）。不确定时让模型用 `minutes`。工具结果里的截止时间以 UTC（`Z`）显示，另附剩余时间。
- 子代理（subagent）很可能也会收到时间块（它们有自己的会话和任务表）；未验证。
- PTC 模式下嵌套调用不写 `presentationMeta`，那种调用的任务变化在恢复会话后会丢失。
- 如果别的插件也用 `prepend` 注册 `agent/pre-step` 且注册得更晚，它的内容会排在时间块之后。

### 测试

```sh
pnpm install
pnpm test        # node --test，Node 自带 TypeScript 类型擦除，无需构建
pnpm typecheck   # 对照已发布的 @deepseek-ai/* 0.3.0-rc.4 类型检查
pnpm build       # 生成 lib/
```

`test/golden.json` 与 `test/golden-g4.json` 是直接运行实验原版 `core.py` 生成的期望输出
（生成脚本在 `scripts/`）。端到端验证记录见 [`e2e/RESULT.md`](e2e/RESULT.md)。

---

## English

### What it does

- **Re-lists the tasks at every step.** In `agent/pre-step`, before each model request,
  it appends one block at the **end** of the context: time left, each unfinished task's
  remaining minutes, and whether it still fits. Not only once at session start.
- **Three model-facing tools**:
  - `timesense_deadline` — set the deadline for **this session** from the chat. Exactly one
    of `minutes` (from now), `at` (absolute ISO 8601 with an explicit offset, e.g.
    `2026-12-31T21:54:00+08:00`) or `clear: true` (drop it, fall back to the configured
    default). It overrides the configuration. When the user says "finish within 30
    minutes", the model calls it with `{"minutes": 30}`.
  - `timesense_plan` — add or update tasks (`id`, `title`, `minutes` = minutes of own
    work still needed; optional `machineMinutes` + `job`: `queued` / `running` /
    `ready`). Passing `minutes` for an existing id replaces the remaining estimate.
  - `timesense_done` — mark tasks finished by id.
- With `language: zh` the text is identical to the course experiment's `core.py`;
  `language: en` gives English wording.

### Install

Requires a working dsh (dsh declares Node `^24.22.3 || >=26.13.1`).

```sh
dsh plugin --profile <profile> add ./dsh-timesense
```

For development, mount it with an overlay instead (absolute path required):

```yaml
- insert:
    - id: timesense
      name: '/absolute/path/to/dsh-timesense/lib/index.js'
      config:
        minutes: 60
```

```sh
dsh web --patch ./my-overlay.yml
```

### Configuration

| Field | Default | Meaning |
|---|---|---|
| `deadline` | — | Absolute deadline, ISO 8601 with offset |
| `minutes` | — | Budget counted from each session's first turn |
| `factor` | 1 | Safety factor: fits when time left ≥ estimate × factor |
| `language` | `zh` | `zh` (experiment wording) or `en` |
| `maxChars` | 4000 | Cap on block text; extra tasks are summarised in one line |
| `nudge` | `true` | While no task is registered, add one line asking the model to register its tasks with `timesense_plan`; `false` reproduces the experiment text exactly |

`deadline` and `minutes` are a **default** for every session; set **at most one** (both
fails the load). Setting neither is fine: the plugin then stays silent until a deadline
is set for a session with `timesense_deadline`. The bundled patch sets no default.

Precedence: deadline set in this session's chat > configured default > none (no block).
A chat-set deadline is stored in the session log with the task list, so it survives
resume.

To change the configuration, restate the whole `id: timesense` row in your profile's
`cordis.patch.yml` (dsh patches replace a row's `config` as a whole).

### Cost: the context grows

dsh logs everything the model sees, and the session log is append-only, so every
step's block stays in history: roughly 80 characters per block with two or three tasks,
one block per model request. Old blocks are **not** replaced, because rewriting existing
messages needs a custom session event with a registered message projection (sessions
then fail to open where the plugin is missing) and would invalidate the prompt prefix
cache every step. Appending keeps the prefix cacheable; long sessions rely on dsh's
compaction. Tool results return a single confirmation line instead of repeating the
block, since the block always follows them.

### Relation to the paper (important)

The experiments in the course paper used the **Codex hook version** of this idea
(`UserPromptSubmit`/`PostToolUse` + `additionalContext`, driven by a state file written
by the experiment harness), **not this dsh port**. The paper's numbers are not evidence
for this port. Experiment code, per-game data and audit scripts:
[timesense-experiments](https://github.com/RsLuna7/timesense-experiments). One substantive difference: in the experiment the harness updated task
status itself; here the model must call the tools, so whether the list stays current
depends on the model calling `timesense_plan` / `timesense_done`.

### Real-model trial (DeepSeek v4.1 flash, single runs, not an experiment)

On an easy task the model did not register tasks, with or without the nudge; on a larger
four-part task it registered them at step 2 after the nudge, but marked them all done at
once at the end rather than one by one. See [`e2e/RESULT.md`](e2e/RESULT.md).

### Known limitations

- Machine time follows the experiment's model: **one shared serial queue**, at most one
  job `running`; queued tasks wait for it. No parallel-jobs mode yet.
- `at` requires the model to know the current date, time and the user's time zone; dsh
  does not give the model the time by default (`dsh-time-context` is opt-in). When unsure,
  the model should use `minutes`. Tool results show the deadline in UTC (`Z`) plus the
  time left.
- Subagents probably also receive a block (with their own session and task list); not verified.
- Nested PTC calls do not record `presentationMeta`, so task changes made that way are
  lost on resume.
- Another plugin that registers a prepended `agent/pre-step` listener later can place
  its context after the block.

### Tests

```sh
pnpm install
pnpm test        # node --test (Node's built-in type stripping; no build needed)
pnpm typecheck   # against the published @deepseek-ai/* 0.3.0-rc.4 typings
pnpm build       # emits lib/
```

`test/golden.json` and `test/golden-g4.json` were produced by running the experiment's
original `core.py` (generators in `scripts/`). The end-to-end record is in
[`e2e/RESULT.md`](e2e/RESULT.md).

## License

MIT, see [LICENSE](LICENSE).
