# End-to-end check — 2026-12-23

dsh `0.3.0-rc.4` from npm, installed locally (not globally), Node v24.15.0 (dsh declares
`^24.22.3 || >=26.13.1`; npm warned `EBADENGINE`, the runs below worked anyway), Windows 11.
Isolated `DSH_HOME` (no user credentials or profiles), keyless scripted model
(`e2e/script-model.js`), session-log upload / title model / telemetry rows disabled.
Upstream source read at commit `9e7a0955611d0ce6ad198b8b750cbb90ee1d120b` (2026-12-17).

The scripted model calls `timesense_plan` (T1 写引言 30 min; T2 跑实验 15 min + 20 machine
min, queued), then `timesense_done` (T1), then answers. Below: the **last message of each
model request**, copied from what the adapter received (`GenerateOptions.messages`).

## Run 1 — plugin mounted with `--patch` (`lib/index.js`), `minutes: 60`

```
request 1 (5 messages)  last = user, source=timesense
<system-reminder>
剩余 00:59:59
</system-reminder>

request 2 (8 messages)  [5] assistant tool-call timesense_plan  [6] tool result  [7] last = source=timesense
<system-reminder>
剩余 00:59:59
T1 写引言 30分 来得及
T2 跑实验 35分 来得及
</system-reminder>

request 3 (11 messages) [8] assistant tool-call timesense_done  [9] tool result  [10] last = source=timesense
<system-reminder>
剩余 00:59:59
T2 跑实验 35分 来得及
</system-reminder>
```

(At this first run the tool result repeated the whole block; it now returns one line,
e.g. `timesense：已记录，未完成：T1、T2。`, because the block always follows it.)

Persisted session log (`session.v4.jsonl.zstd`): each block is a `user/message` with
`source.kind = "timesense"`, `form = "snapshot"`; each tool result carries the list:

```
17 tool/result meta= {"timesense":{"tasks":[{"id":"T1","title":"写引言","minutes":30,"status":"todo"},{"id":"T2","title":"跑实验","minutes":15,"status":"todo","machine":20,"job":"queued"}]}}
23 tool/result meta= {"timesense":{"tasks":[{"id":"T1",...,"status":"done"},{"id":"T2",...}]}}
```

## Run 2 — resume in a new process (`--session-id`), model only answers

First request of the resumed run: 14 messages, 4 timesense blocks in history (the
earlier ones stay: the log is append-only), the last message is the new block, rebuilt
from the log and counted from the session's first turn about 69 s earlier:

```
<system-reminder>
剩余 00:58:51
T2 跑实验 35分 来得及
</system-reminder>
```

## Run 3 — installed as a bundle

`dsh plugin --profile tshead add <this folder>` on a profile created from the `headless`
template → bundles `[@deepseek-ai/dsh-base, @deepseek-ai/dsh-headless, dsh-timesense]`,
config from this package's `cordis.patch.yml`. Same script, same three blocks as run 1,
each the last message of its request. Exit code 0.

## Run 4 — `timesense_deadline` (added later the same day), installed bundle, no configured deadline

The bundle patch now sets no default deadline. Script: `timesense_deadline {minutes: 45}`
→ `timesense_plan` → `timesense_done` → answer. Tail of each model request:

```
request 1 (4 msgs)   no timesense message: no deadline in effect yet, plugin silent
request 2 (7 msgs)   [4] call timesense_deadline {"minutes":45}
                     [5] tool: timesense：已记录；没有未完成任务；截止 2026-12-23T08:53:57Z（本会话设定），剩余 00:45:00。
                     [6] timesense: <system-reminder>\n剩余 00:44:59\n</system-reminder>
request 3 (10 msgs)  [7] call timesense_plan {...}
                     [9] timesense: <system-reminder>\n剩余 00:44:59\nT1 写引言 30分 来得及\nT2 跑实验 35分 来得及\n</system-reminder>
request 4 (13 msgs)  [10] call timesense_done {"ids":["T1"]}
                     [12] timesense: <system-reminder>\n剩余 00:44:59\nT2 跑实验 35分 来得及\n</system-reminder>
```

## Run 5 — resume of run 4 in a new process

First request of the resumed run (16 messages); last message, counted from the
chat-set deadline about a minute later:

```
<system-reminder>
剩余 00:44:04
T2 跑实验 35分 来得及
</system-reminder>
```

## Real-model attempt — 2026-12-23, not completed

Same installed-bundle profile, dsh default route `deepseek-official` / `deepseek-flash`, an
existing dsh credentials file read by dsh (`credentials` row `path`; the headless
profile disables that row by default, so the overlay re-enables it). Session-log upload,
telemetry and the title model disabled. Prompt gave a 20-minute limit without naming the tools.
Result: model listing succeeded, the first chat request was refused with
`QUOTA: Insufficient Balance`. No model behaviour observed yet.

## Real model via a local OpenAI-compatible gateway — 2026-12-23

Route added with `llm-pi-ai` (`api: openai-completions`, `baseURL: http://127.0.0.1:<port>/v1`,
model `deepseek-v4.1-flash`; pi-ai demands a key, so a placeholder string is passed —
the local gateway needs none). Installed-bundle profile, upload/telemetry/title model disabled.
Task: write fizzbuzz.py, test_fizzbuzz.py, README.md.

**Run A — prompt says "给你 20 分钟", no configured deadline.** Step 1: the model wrote all three
files in one parallel step and did **not** call `timesense_deadline`, so no block was ever
injected. Step 2 failed with a 401 from the gateway's upstream, unrelated to the plugin.

**Run B — configured default `minutes: 20`, prompt without a time limit.** Completed (exit 0),
4 steps. The block was the last context message of every step and counted down
(`剩余 00:19:59` → `00:19:54` → `00:19:52` → `00:19:50`), with no task lines because the model
**never called `timesense_plan`**. It wrote the files, tried to run the tests twice (blocked by
the dsh Windows sandbox in the scratch folder, not by the plugin), and reported honestly that
the tests had not run.

Takeaway: with a real model on an easy task (finished in ~10 s of a 20-min budget) the tools
were not used spontaneously. In the paper's experiment the harness registered and updated the
tasks; in this port the model has to, and here it didn't.

## Real model with the no-tasks nudge — 2026-12-23

The block now adds one line while no task is registered (`nudge`, default on):
`（还没有登记任务：先用 timesense_plan 登记要做的每件事和预计分钟数，之后每一步都会显示哪件还来得及。）`
Gateway upstream returns 401 on roughly one request in three (bare curl: 200/401/200), so
runs are retried whole; dsh does not retry auth errors.

**Run C — same as run B (fizzbuzz, 20 min) plus the nudge.** Completed, 4 steps. The model saw
the nudge at every step and ignored it: wrote all three files in step 1, tried to run tests
(sandbox), reported. No `timesense_plan`.

**Run D — larger task (todo.py / test_todo.py / stats.py / README.md, "能做多少做多少，先做重要的"),
default 8 min, nudge.** Completed, 24 steps.
- Step 1: looked around (glob, pwsh — sandbox error). Block: `剩余 00:07:59` + nudge.
- Step 2: **called `timesense_plan`** with four tasks (2, 2, 1, 1 min), then wrote todo.py.
- Steps 3–5: block listed all four with `来得及`; T1 stayed listed after todo.py was written
  (the model did not mark tasks done one by one).
- Step 5: `timesense_done` for all four at once, after writing the files; then 19 more steps of
  edits and failed test attempts with a block showing only the time left.
- All four files written; tests never ran (dsh Windows sandbox in the scratch folder).

Caveats: one run each; run D differs from run C in task size and wording, so the change in
behaviour cannot be attributed to the nudge alone. No time pressure was actually reached
(the model used about 45 s of 8 min), so nothing here speaks to deadline decisions.
