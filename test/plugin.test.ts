// Wiring test: runs the real apply() against a minimal stand-in for the dsh
// services it injects (tools, sessionProjections, agent/pre-step). The tool
// definitions come from the real defineTool and the injected message from the
// real createUserMessage (published @deepseek-ai packages, 0.3.0-rc.4).
// It does not exercise the dsh agent loop itself.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { apply, Config, DEADLINE_TOOL, DONE_TOOL, foldEvent, PLAN_TOOL } from '../src/index.ts'

type Event = { type: string; time: number; seq: number; data: Record<string, unknown> }
type Listener = (payload: Record<string, unknown>, next: () => Promise<unknown>) => Promise<unknown>

function harness() {
  const tools = new Map<string, any>()
  const listeners: Array<{ name: string; fn: Listener; options: unknown }> = []
  let unit: any
  const session = { events: [] as Event[] }
  const ctx: any = {
    tools: { register: (def: any) => { tools.set(def.name, def) } },
    sessionProjections: {
      register: async (def: any) => {
        unit = def
        return {
          stateOf: (s: typeof session) => s.events.reduce((state, e) => def.apply(state, e), def.init()),
        }
      },
    },
    on: (name: string, fn: Listener, options: unknown) => { listeners.push({ name, fn, options }) },
    fiber: { assertActive: () => {} },
  }
  let seq = 0
  const append = (type: string, time: number, data: Record<string, unknown>) => {
    session.events.push({ type, time, seq: seq++, data })
  }
  /** What the agent loop does around one tool call: log the call, execute, log the result with meta. */
  const call = async (name: string, args: Record<string, unknown>, time: number) => {
    const def = tools.get(name)
    const callId = `c${seq}`
    append('tool/call', time, { turn: 1, step: 1, callId, name, arguments: JSON.stringify(args) })
    const value = await def.execute(args, { agent: { session }, signal: new AbortController().signal })
    const meta = def.output.presentationMeta(args, value)
    append('tool/result', time, { turn: 1, step: 1, message: { role: 'tool', toolCallId: callId, isError: false }, meta })
    return { value, content: def.output.render(args, value) }
  }
  const preStep = async (messages: unknown[]) => {
    const listener = listeners.find(l => l.name === 'agent/pre-step')!
    return listener.fn(
      { agent: { session }, messages, turn: 1, step: 1, signal: new AbortController().signal },
      async () => ({ kind: 'enter', messages }),
    ) as Promise<{ kind: string; messages: any[] }>
  }
  return { ctx, tools, listeners, session, append, call, preStep, unit: () => unit }
}

test('Config schema fills defaults; at most one default deadline; none is allowed', async () => {
  assert.deepEqual(Config({ minutes: 30 }), { minutes: 30, factor: 1, language: 'zh', maxChars: 4000, nudge: true })
  await apply(harness().ctx, Config({}))
  await assert.rejects(apply(harness().ctx, Config({ minutes: 5, deadline: '2026-12-31T21:54:00+08:00' })), /at most one of/)
  await assert.rejects(apply(harness().ctx, Config({ deadline: 'soon' })), /cannot parse/)
})

test('registers three tools and one prepended pre-step listener', async () => {
  const h = harness()
  await apply(h.ctx, Config({ minutes: 60 }))
  assert.deepEqual([...h.tools.keys()], [PLAN_TOOL, DONE_TOOL, DEADLINE_TOOL])
  assert.equal(h.listeners.length, 1)
  assert.equal(h.listeners[0]!.name, 'agent/pre-step')
  assert.deepEqual(h.listeners[0]!.options, { prepend: true })
})

test('every step ends with a fresh block that follows the tools', async (t) => {
  const h = harness()
  const t0 = Date.parse('2026-12-23T10:00:00+08:00')
  t.mock.timers.enable({ apis: ['Date'], now: t0 })
  await apply(h.ctx, Config({ minutes: 60 }))
  h.append('turn/start', t0, { turn: 1 })

  const user = createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } })
  let decision = await h.preStep([user])
  assert.equal(decision.messages.length, 2)
  assert.equal(decision.messages[0], user, 'claimed input is preserved and comes first')
  const first = decision.messages[1]
  assert.equal(first.source.kind, 'timesense')
  assert.equal(first.source.form, 'snapshot')
  assert.equal(first.content[0].text, '<system-reminder>\n剩余 01:00:00\n（还没有登记任务：先用 timesense_plan 登记要做的每件事和预计分钟数，之后每一步都会显示哪件还来得及。）\n</system-reminder>', 'no tasks yet: nudge line')

  const planned = await h.call(PLAN_TOOL, { tasks: [{ id: 'T1', title: '写引言', minutes: 30 }, { id: 'T2', title: '跑实验', minutes: 45 }] }, t0)
  assert.equal(planned.content[0].text, 'timesense：已记录；未完成：T1、T2；截止 2026-12-23T03:00:00Z（默认配置），剩余 01:00:00。')
  assert.match(planned.value.block, /T2 跑实验 45分 来得及/, 'the full block stays available in the canonical value')

  t.mock.timers.setTime(t0 + 20 * 60_000)
  decision = await h.preStep([])
  assert.equal(decision.messages.length, 1, 'a tool-continuation step still gets the block')
  assert.equal(decision.messages[0].content[0].text,
    '<system-reminder>\n剩余 00:40:00\nT1 写引言 30分 来得及\nT2 跑实验 45分 来不及\n</system-reminder>')

  await h.call(DONE_TOOL, { ids: ['T1'] }, t0 + 20 * 60_000)
  decision = await h.preStep([])
  assert.equal(decision.messages[0].content[0].text, '<system-reminder>\n剩余 00:40:00\nT2 跑实验 45分 来不及\n</system-reminder>')
})

test('the list survives a resume: a new Session object rebuilds it from tool/result meta', async () => {
  const h = harness()
  const t0 = Date.parse('2026-12-23T10:00:00+08:00')
  await apply(h.ctx, Config({ deadline: '2026-12-23T11:00:00+08:00', language: 'en' }))
  h.append('turn/start', t0, { turn: 1 })
  await h.call(PLAN_TOOL, { tasks: [{ id: 'A', title: 'draft', minutes: 5 }] }, t0)
  await h.call(DONE_TOOL, { ids: ['A'] }, t0)
  await h.call(PLAN_TOOL, { tasks: [{ id: 'B', title: 'review', minutes: 7 }] }, t0)
  // Replay the committed log through the pure fold, as the projection does after resume.
  const def = h.unit()
  const state = h.session.events.reduce((s: any, e) => foldEvent(s, e), def.init())
  assert.deepEqual(state.pending, [])
  assert.deepEqual(state.snapshot.tasks.map((x: any) => [x.id, x.status]), [['A', 'done'], ['B', 'todo']])
  assert.equal(state.start, t0)
})

test('failed or foreign tool results do not change the list', () => {
  const init = { start: null, pending: [], snapshot: null }
  let s = foldEvent(init, { type: 'tool/call', time: 1, data: { name: 'bash', callId: 'x' } })
  assert.equal(s, init, 'foreign tools return the same reference')
  s = foldEvent(s, { type: 'tool/call', time: 1, data: { name: PLAN_TOOL, callId: 'p' } })
  s = foldEvent(s, { type: 'tool/result', time: 2, data: { message: { toolCallId: 'p', isError: true }, meta: { timesense: { tasks: [] } } } })
  assert.equal(s.snapshot, null)
  assert.deepEqual(s.pending, [])
})

test('a rejected step stays rejected and gets no block', async () => {
  const h = harness()
  await apply(h.ctx, Config({ minutes: 10 }))
  const listener = h.listeners[0]!
  const decision = await listener.fn(
    { agent: { session: h.session }, messages: [], turn: 1, step: 1, signal: new AbortController().signal },
    async () => ({ kind: 'reject' }),
  )
  assert.deepEqual(decision, { kind: 'reject' })
})

test('bad tool arguments surface as ToolArgsError and leave the list unchanged', async () => {
  const h = harness()
  await apply(h.ctx, Config({ minutes: 10 }))
  await assert.rejects(h.call(PLAN_TOOL, { tasks: [{ id: 'N' }] }, 0), (e: any) => e.name === 'ToolArgsError')
  await assert.rejects(h.call(DONE_TOOL, { ids: ['missing'] }, 0), (e: any) => e.name === 'ToolArgsError')
})

test('no deadline anywhere: no block; the chat-set deadline turns it on, clear turns it off', async (t) => {
  const h = harness()
  const t0 = Date.parse('2026-12-23T10:00:00+08:00')
  t.mock.timers.enable({ apis: ['Date'], now: t0 })
  await apply(h.ctx, Config({}))
  h.append('turn/start', t0, { turn: 1 })
  const user = createUserMessage({ content: [{ type: 'text', text: '30 分钟内写完' }], source: { kind: 'user' } })
  let decision = await h.preStep([user])
  assert.deepEqual(decision.messages, [user], 'dormant without a deadline')

  const planned = await h.call(PLAN_TOOL, { tasks: [{ id: 'T1', title: '写引言', minutes: 20 }] }, t0)
  assert.match(planned.content[0].text, /尚未设置截止时间（用户给出时限时调用 timesense_deadline）/)
  assert.equal(planned.value.block, '')

  const set = await h.call(DEADLINE_TOOL, { minutes: 30 }, t0)
  assert.equal(set.content[0].text, 'timesense：已记录；未完成：T1；截止 2026-12-23T02:30:00Z（本会话设定），剩余 00:30:00。')
  t.mock.timers.setTime(t0 + 15 * 60_000)
  decision = await h.preStep([])
  assert.equal(decision.messages[0].content[0].text, '<system-reminder>\n剩余 00:15:00\nT1 写引言 20分 来不及\n</system-reminder>')

  await h.call(DEADLINE_TOOL, { clear: true }, t0 + 15 * 60_000)
  decision = await h.preStep([])
  assert.deepEqual(decision.messages, [])
})

test('a chat-set deadline overrides the configured default and survives resume', async (t) => {
  const h = harness()
  const t0 = Date.parse('2026-12-23T10:00:00+08:00')
  t.mock.timers.enable({ apis: ['Date'], now: t0 })
  await apply(h.ctx, Config({ minutes: 120, language: 'en' }))
  h.append('turn/start', t0, { turn: 1 })
  await h.call(DEADLINE_TOOL, { at: '2026-12-23T10:45:00+08:00' }, t0)
  let decision = await h.preStep([])
  assert.equal(decision.messages[0].content[0].text, '<system-reminder>\nTime left 00:45:00\n(No tasks registered yet: first record each piece of work with its estimated minutes using timesense_plan; every step will then show which ones still fit.)\n</system-reminder>')
  const state = h.session.events.reduce((s: any, e) => foldEvent(s, e), h.unit().init())
  assert.equal(state.snapshot.deadline, Date.parse('2026-12-23T10:45:00+08:00'))
  // clearing falls back to the configured 120 minutes from the first turn
  await h.call(DEADLINE_TOOL, { clear: true }, t0)
  decision = await h.preStep([])
  assert.equal(decision.messages[0].content[0].text, '<system-reminder>\nTime left 02:00:00\n(No tasks registered yet: first record each piece of work with its estimated minutes using timesense_plan; every step will then show which ones still fit.)\n</system-reminder>')
})

test('bad deadline arguments are rejected as ToolArgsError', async () => {
  const h = harness()
  await apply(h.ctx, Config({}))
  for (const args of [{}, { minutes: 5, clear: true }, { minutes: 0 }, { at: '2026-12-31T21:54:00' }, { at: '2000-01-01T00:00:00Z' }]) {
    await assert.rejects(h.call(DEADLINE_TOOL, args, 0), (e: any) => e.name === 'ToolArgsError', JSON.stringify(args))
  }
})

test('nudge: false reproduces the experiment text exactly; the nudge disappears once a task exists or all are done', async (t) => {
  const t0 = Date.parse('2026-12-23T10:00:00+08:00')
  t.mock.timers.enable({ apis: ['Date'], now: t0 })
  const plain = harness()
  await apply(plain.ctx, Config({ minutes: 60, nudge: false }))
  plain.append('turn/start', t0, { turn: 1 })
  assert.equal((await plain.preStep([])).messages[0].content[0].text, '<system-reminder>\n剩余 01:00:00\n</system-reminder>')

  const h = harness()
  await apply(h.ctx, Config({ minutes: 60 }))
  h.append('turn/start', t0, { turn: 1 })
  await h.call(PLAN_TOOL, { tasks: [{ id: 'A', title: 'a', minutes: 5 }] }, t0)
  assert.equal((await h.preStep([])).messages[0].content[0].text, '<system-reminder>\n剩余 01:00:00\nA a 5分 来得及\n</system-reminder>')
  await h.call(DONE_TOOL, { ids: ['A'] }, t0)
  assert.equal((await h.preStep([])).messages[0].content[0].text, '<system-reminder>\n剩余 01:00:00\n</system-reminder>', 'all done: no nudge')
})
