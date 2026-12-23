/**
 * dsh-timesense — a DeepSeek Harness plugin.
 *
 * Before every model step it appends one context message at the end of what
 * the model sees: the time left before the deadline, then every unfinished
 * task with the minutes it still needs and whether it still fits. Three
 * model-facing tools keep it current: `timesense_deadline` sets this session's
 * deadline, `timesense_plan` adds or updates tasks, `timesense_done` marks them
 * finished. Without any deadline (none configured, none set) nothing is injected.
 *
 * Durable state: the task list is rebuilt from the session log. Each tool call
 * stores the complete list after the call in its `tool/result.meta`
 * (`output.presentationMeta`); a session projection folds the latest one, so
 * resume and fork see the same list. The plugin declares no session event type
 * of its own.
 *
 * @module dsh-timesense
 */

import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { z as zod } from 'zod'
import type { PreStepDecision } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type ContextFormed } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import { defineTool, ToolArgsError, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-session-projection'
import { clock } from './render.ts'
import {
  applyDeadline,
  applyDone,
  applyPlan,
  EMPTY_STATE,
  PlanError,
  renderBlock,
  type DeadlineInput,
  type PlanInput,
  type TimesenseState,
} from './state.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    timesense: { kind: 'timesense' } & ContextFormed
  }
}

export { render, clock, formatG4 } from './render.ts'
export { applyPlan, applyDone, applyDeadline, renderBlock } from './state.ts'

/** Cordis plugin name; also the message source kind of the injected block. */
export const name = 'timesense'
/** `agents` emits `agent/pre-step`; `tools` hosts the two tools; `sessionProjections` folds durable state. */
export const inject = ['agents', 'tools', 'sessionProjections']

export const PLAN_TOOL = 'timesense_plan'
export const DONE_TOOL = 'timesense_done'
export const DEADLINE_TOOL = 'timesense_deadline'
const TOOL_NAMES: ReadonlySet<string> = new Set([PLAN_TOOL, DONE_TOOL, DEADLINE_TOOL])

export interface Config {
  /**
   * Default absolute deadline for every session, ISO 8601 with an offset, e.g.
   * `2026-12-31T21:54:00+08:00`. A deadline set in the chat (`timesense_deadline`) overrides it.
   */
  deadline?: string
  /** Default budget in minutes from each session's first turn. Set at most one of `deadline` / `minutes`; neither = no default. */
  minutes?: number
  /** Safety factor: a task fits when time left >= estimate x factor. Defaults to 1. */
  factor: number
  /** Wording of the block. `zh` reproduces the experiment's text exactly. */
  language: 'zh' | 'en'
  /** Maximum characters of block text; extra tasks are summarised in one line. */
  maxChars: number
  /**
   * While no task is registered, add one line asking the model to register its tasks.
   * Defaults to true; set false to reproduce the experiment's text exactly.
   */
  nudge: boolean
}

/** What `cordis.yml` may supply; omitted fields take the schema defaults. */
export type ConfigInput = Partial<Config>

export const Config: Schema<ConfigInput, Config> = Schema.object({
  deadline: Schema.string().description('Default absolute deadline (ISO 8601 with offset); a chat-set deadline overrides it.'),
  minutes: Schema.number().description('Default budget in minutes from each session\'s first turn; at most one of deadline/minutes.'),
  factor: Schema.number().default(1).description('Safety factor applied to every estimate.'),
  language: Schema.union(['zh', 'en'] as const).default('zh').description('Wording of the injected block.'),
  maxChars: Schema.natural().default(4000).description('Upper bound on the injected block text.'),
  nudge: Schema.boolean().default(true).description('While no task is registered, ask the model to register its tasks.'),
})

/**
 * Resolve the configured default deadline once, failing plugin load on a bad
 * configuration. The rule yields undefined when no default is configured.
 */
export function deadlineRule(config: Config): (sessionStart: number) => number | undefined {
  const hasDeadline = config.deadline !== undefined && config.deadline !== ''
  const hasMinutes = config.minutes !== undefined
  if (hasDeadline && hasMinutes) {
    throw new TypeError('timesense: set at most one of `deadline` (ISO time) or `minutes` (from session start)')
  }
  if (!(config.factor > 0)) throw new TypeError(`timesense: factor must be > 0, got ${String(config.factor)}`)
  if (!hasDeadline && !hasMinutes) return () => undefined
  if (hasDeadline) {
    const at = Date.parse(config.deadline!)
    if (Number.isNaN(at)) throw new TypeError(`timesense: cannot parse deadline ${JSON.stringify(config.deadline)}`)
    return () => at
  }
  const minutes = config.minutes!
  if (!Number.isFinite(minutes) || minutes <= 0) throw new TypeError(`timesense: minutes must be > 0, got ${String(minutes)}`)
  return sessionStart => sessionStart + minutes * 60_000
}

// ---- durable state -------------------------------------------------------

const jobSchema = zod.union([zod.literal('queued'), zod.literal('running'), zod.literal('ready')])
const taskSchema = zod.object({
  id: zod.string(),
  title: zod.string(),
  minutes: zod.number(),
  remaining: zod.number().optional(),
  machine: zod.number().optional(),
  job: jobSchema.optional(),
  jobEndsAt: zod.number().optional(),
  status: zod.union([zod.literal('todo'), zod.literal('done')]),
})
const snapshotSchema = zod.object({ tasks: zod.array(taskSchema), deadline: zod.number().optional() })
const projectionSchema = zod.object({
  /** Time of the session's first `turn/start`, epoch ms. */
  start: zod.number().nullable(),
  /** Call ids of this plugin's tools still waiting for a result. */
  pending: zod.array(zod.string()),
  /** Latest list stored by a successful tool result. */
  snapshot: snapshotSchema.nullable(),
})
type ProjectionState = zod.infer<typeof projectionSchema>

/** Marker key inside `tool/result.meta`. */
const META_KEY = 'timesense'

/** Pure fold over committed session events (exported for tests). */
export function foldEvent(state: ProjectionState, event: { type: string; time: number; data: unknown }): ProjectionState {
  if (event.type === 'turn/start') {
    return state.start === null ? { ...state, start: event.time } : state
  }
  if (event.type === 'tool/call') {
    const data = event.data as { name: string; callId: string }
    return TOOL_NAMES.has(data.name) ? { ...state, pending: [...state.pending, data.callId] } : state
  }
  if (event.type === 'tool/result') {
    const data = event.data as { message: { toolCallId: string; isError?: boolean }; meta?: unknown }
    const callId = data.message.toolCallId
    if (!state.pending.includes(callId)) return state
    const pending = state.pending.filter(id => id !== callId)
    const meta = data.meta as Record<string, unknown> | undefined
    const parsed = data.message.isError === true || meta === undefined || meta === null || typeof meta !== 'object'
      ? undefined
      : snapshotSchema.safeParse(meta[META_KEY])
    return parsed?.success === true ? { ...state, pending, snapshot: parsed.data } : { ...state, pending }
  }
  return state
}

// ---- plugin --------------------------------------------------------------

const TASK_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    title: { type: 'string', required: true },
    minutes: { type: 'number', required: true },
    remaining: { type: 'number' },
    machine: { type: 'number' },
    job: { type: 'string', enum: ['queued', 'running', 'ready'] },
    jobEndsAt: { type: 'number' },
    status: { type: 'string', required: true, enum: ['todo', 'done'] },
  },
} as const

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    block: { type: 'string', required: true },
    state: {
      type: 'object',
      required: true,
      additionalProperties: false,
      properties: {
        tasks: { type: 'array', required: true, items: TASK_OUTPUT },
        deadline: { type: 'number' },
      },
    },
    /** Call time and the deadline in effect after the call (epoch ms); `deadlineSource` says where it came from. */
    at: { type: 'number', required: true },
    deadline: { type: 'number' },
    deadlineSource: { type: 'string', required: true, enum: ['session', 'config', 'none'] },
  },
} as const

/**
 * Model-facing tool result: one line. The full block is not repeated here
 * because the next pre-step appends it right after this result anyway.
 */
export function confirmation(
  value: { state: { tasks: ReadonlyArray<{ id: string; status: string }> }; at: number; deadline?: number; deadlineSource: string },
  language: 'zh' | 'en',
): string {
  const open = value.state.tasks.filter(t => t.status !== 'done').map(t => t.id)
  const left = value.deadline === undefined ? undefined : clock((value.deadline - value.at) / 1000)
  const iso = value.deadline === undefined ? '' : new Date(value.deadline).toISOString().replace(/\.\d{3}Z$/, 'Z')
  if (language === 'en') {
    const tasks = open.length === 0 ? 'no unfinished tasks' : `unfinished: ${open.join(', ')}`
    const due = left === undefined
      ? `no deadline set (call ${DEADLINE_TOOL} when the user gives a time limit)`
      : `deadline ${iso} (${value.deadlineSource === 'session' ? 'set for this session' : 'default'}), ${left} left`
    return `timesense: recorded; ${tasks}; ${due}.`
  }
  const tasks = open.length === 0 ? '没有未完成任务' : `未完成：${open.join('、')}`
  const due = left === undefined
    ? `尚未设置截止时间（用户给出时限时调用 ${DEADLINE_TOOL}）`
    : `截止 ${iso}（${value.deadlineSource === 'session' ? '本会话设定' : '默认配置'}），剩余 ${left}`
  return `timesense：已记录；${tasks}；${due}。`
}

const PLAN_DESCRIPTION = [
  'Record the tasks you must finish before the deadline, with how many minutes of your own work each still needs.',
  'Call it once at the start with every task, and again whenever an estimate changes (pass only the changed tasks;',
  'for an existing id, `minutes` replaces the estimate of what is still left).',
  'For a task that also waits on unattended machine time (a build, a training run, a long test), give `machineMinutes`',
  'and `job`: `queued` (not started), `running` (started now; machineMinutes = minutes left), or `ready` (result available).',
  'Machine jobs share one queue: at most one can be running.',
  'Before every step you will see the time left and, for each unfinished task, whether it still fits.',
].join(' ')

const DONE_DESCRIPTION = 'Mark tasks as finished by id, so they leave the time-left list shown before every step.'

const DEADLINE_DESCRIPTION = [
  'Set the deadline for this session when the user gives a time limit (e.g. "within 30 minutes", "by 21:54").',
  'Give exactly one of: `minutes` (from now), `at` (absolute ISO 8601 time with an explicit offset, e.g.',
  '2026-12-31T21:54:00+08:00; only when you know the current date, time and the user\'s time zone), or',
  '`clear: true` to remove it. It overrides any configured default. Once a deadline is in effect, every step',
  'shows the time left and whether each unfinished task still fits.',
].join(' ')

export async function apply(ctx: Context, config: Config): Promise<void> {
  const deadlineOf = deadlineRule(config)
  const blockOptions = { factor: config.factor, language: config.language, maxChars: config.maxChars, nudge: config.nudge }

  // Await registration before publishing consumers (tools, listener), as the
  // session-projection contract requires; every later read is synchronous.
  const projection = await ctx.sessionProjections.register({
    key: 'timesense',
    stateVersion: 2,
    stateSchema: projectionSchema,
    init: (): ProjectionState => ({ start: null, pending: [], snapshot: null }),
    apply: (state, event) => foldEvent(state, event),
  })
  ctx.fiber.assertActive()

  // Latest list per live Session, written synchronously by the tools so that two
  // calls in one step never read a stale log. The log stays the durable source:
  // a Session object not in this map (resume, fork) starts from its projection.
  const live = new WeakMap<Session, TimesenseState>()

  const current = (session: Session): TimesenseState =>
    live.get(session) ?? projection.stateOf(session).snapshot ?? EMPTY_STATE

  /** Deadline in effect: set in this session's chat, else the configured default, else none. */
  const effective = (session: Session, state: TimesenseState, now: number): { deadline?: number; source: 'session' | 'config' | 'none' } => {
    if (state.deadline !== undefined) return { deadline: state.deadline, source: 'session' }
    const configured = deadlineOf(projection.stateOf(session).start ?? now)
    return configured === undefined ? { source: 'none' } : { deadline: configured, source: 'config' }
  }

  /** The block, or undefined when no deadline is in effect. */
  const blockFor = (session: Session, state: TimesenseState, now: number): string | undefined => {
    const { deadline } = effective(session, state, now)
    return deadline === undefined ? undefined : renderBlock(state, now, { ...blockOptions, deadline })
  }

  const update = (
    session: Session,
    change: (state: TimesenseState, now: number) => TimesenseState,
  ): Promise<{ block: string; state: TimesenseState; at: number; deadline?: number; deadlineSource: 'session' | 'config' | 'none' }> => {
    const now = Date.now()
    let next: TimesenseState
    try {
      next = change(current(session), now)
    } catch (error) {
      if (error instanceof PlanError) return Promise.reject(new ToolArgsError(error.violations))
      return Promise.reject(error)
    }
    live.set(session, next)
    const { deadline, source } = effective(session, next, now)
    return Promise.resolve({
      block: blockFor(session, next, now) ?? '',
      state: next,
      at: now,
      ...(deadline === undefined ? {} : { deadline }),
      deadlineSource: source,
    })
  }

  ctx.tools.register(defineTool({
    name: PLAN_TOOL,
    host: 'independent',
    description: PLAN_DESCRIPTION,
    parameters: {
      tasks: {
        type: 'array',
        required: true,
        description: 'Tasks to add or update.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string', required: true, description: 'Short stable id, e.g. T1.' },
            title: { type: 'string', description: 'What the task is (required for a new task).' },
            minutes: { type: 'number', description: 'Minutes of your own work still needed (required for a new task).' },
            machineMinutes: { type: 'number', description: 'Unattended machine/job minutes still needed (left, if running).' },
            job: { type: 'string', enum: ['queued', 'running', 'ready'], description: 'State of the machine job.' },
          },
        },
      },
    },
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: confirmation(value, config.language) }],
      presentationMeta: (_args, value) => ({ [META_KEY]: value.state }),
    },
    execute(args, exec) {
      if (!exec.agent) throw new ToolContextUnavailableError(`${PLAN_TOOL} requires an owning agent session`)
      return update(exec.agent.session, (state, now) => applyPlan(state, args.tasks as PlanInput[], now))
    },
    presentCall: args => ({ card: 'generic', title: 'Update time plan', kind: 'other', rawInput: args.tasks }),
  }))

  ctx.tools.register(defineTool({
    name: DONE_TOOL,
    host: 'independent',
    description: DONE_DESCRIPTION,
    parameters: {
      ids: { type: 'array', required: true, description: 'Ids of the finished tasks.', items: { type: 'string' } },
    },
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: confirmation(value, config.language) }],
      presentationMeta: (_args, value) => ({ [META_KEY]: value.state }),
    },
    execute(args, exec) {
      if (!exec.agent) throw new ToolContextUnavailableError(`${DONE_TOOL} requires an owning agent session`)
      return update(exec.agent.session, state => applyDone(state, args.ids))
    },
    presentCall: args => ({ card: 'generic', title: 'Mark tasks done', kind: 'other', rawInput: args.ids }),
  }))

  ctx.tools.register(defineTool({
    name: DEADLINE_TOOL,
    host: 'independent',
    description: DEADLINE_DESCRIPTION,
    parameters: {
      minutes: { type: 'number', description: 'Minutes from now until the deadline.' },
      at: { type: 'string', description: 'Absolute deadline, ISO 8601 with offset, e.g. 2026-12-31T21:54:00+08:00.' },
      clear: { type: 'boolean', description: 'true: remove this session\'s deadline (fall back to the configured default).' },
    },
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: confirmation(value, config.language) }],
      presentationMeta: (_args, value) => ({ [META_KEY]: value.state }),
    },
    execute(args, exec) {
      if (!exec.agent) throw new ToolContextUnavailableError(`${DEADLINE_TOOL} requires an owning agent session`)
      return update(exec.agent.session, (state, now) => applyDeadline(state, args as DeadlineInput, now))
    },
    presentCall: args => ({ card: 'generic', title: 'Set session deadline', kind: 'other', rawInput: args }),
  }))

  // Outermost listener (prepend): it calls next() first and appends last, so the
  // block lands after every other listener's context, at the end of the request.
  ctx.on('agent/pre-step', async ({ agent, signal }, next): Promise<PreStepDecision> => {
    const decision = await next()
    if (decision.kind === 'reject' || signal.aborted) return decision
    const text = blockFor(agent.session, current(agent.session), Date.now())
    if (text === undefined) return decision
    return {
      ...decision,
      messages: [
        ...decision.messages,
        createUserMessage({
          content: [{ type: 'text', text }],
          source: { kind: name, form: 'snapshot', sections: [{ name, text }] },
        }),
      ],
    }
  }, { prepend: true })
}
