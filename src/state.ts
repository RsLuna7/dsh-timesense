/**
 * Pure task-list state for one session (tasks + optional chat-set deadline) and its model-driven updates.
 * No dsh imports: everything here is unit-testable with plain Node.
 */

import { EN, render, ZH, type MachineInfo, type Task } from './render.ts'

/** Lifecycle of a task's unattended machine/job time (one shared queue, as in the experiment). */
export type JobState = 'queued' | 'running' | 'ready'

export interface TrackedTask {
  id: string
  title: string
  /** First estimate of hands-on minutes. */
  minutes: number
  /** Latest estimate of hands-on minutes still needed; set by later updates. */
  remaining?: number
  /** Machine/job minutes the task needs (while queued) or had left when it started running. */
  machine?: number
  job?: JobState
  /** Epoch ms when the running job is expected to finish. */
  jobEndsAt?: number
  status: 'todo' | 'done'
}

export interface TimesenseState {
  tasks: TrackedTask[]
  /** Deadline set for this session from the chat (epoch ms); overrides the configured one. */
  deadline?: number
}

/** Arguments of the deadline tool: exactly one field. */
export interface DeadlineInput {
  /** Minutes from now. */
  minutes?: number
  /** Absolute time, ISO 8601 with an explicit offset or Z. */
  at?: string
  /** Drop this session's deadline and fall back to the configured one (if any). */
  clear?: boolean
}

/** One entry of the plan tool's `tasks` argument. */
export interface PlanInput {
  id: string
  title?: string
  minutes?: number
  machineMinutes?: number
  job?: JobState
}

export const EMPTY_STATE: TimesenseState = Object.freeze({ tasks: [] }) as TimesenseState

/** Problems found in a tool call; thrown so the tool can turn them into a ToolArgsError. */
export class PlanError extends Error {
  readonly violations: string[]
  constructor(violations: string[]) {
    super(violations.join('; '))
    this.violations = violations
  }
}

const MAX_TEXT = 200

/** Single line, no markup that could close the reminder frame, bounded length. */
export function cleanText(text: string): string {
  return text.replace(/\s+/g, ' ').replace(/[<>]/g, '').trim().slice(0, MAX_TEXT)
}

function validMinutes(value: number | undefined): boolean {
  return value === undefined || (Number.isFinite(value) && value >= 0)
}

/**
 * Add new tasks or update existing ones (matched by id). A new task needs a
 * title and minutes; on an existing task, `minutes` becomes the updated
 * remaining estimate. Planning a done task again reopens it.
 * @returns a new state; the input is not mutated.
 * @throws PlanError when any entry is invalid (nothing is applied).
 */
export function applyPlan(state: TimesenseState, inputs: readonly PlanInput[], now: number): TimesenseState {
  const tasks = state.tasks.map(t => ({ ...t }))
  const violations: string[] = []
  const seen = new Set<string>()
  for (const [index, input] of inputs.entries()) {
    const where = `tasks[${index}]`
    const id = cleanText(input.id)
    if (id === '') { violations.push(`${where}.id must be non-empty`); continue }
    if (seen.has(id)) { violations.push(`${where}.id "${id}" appears twice`); continue }
    seen.add(id)
    if (!validMinutes(input.minutes)) violations.push(`${where}.minutes must be a non-negative number`)
    if (!validMinutes(input.machineMinutes)) violations.push(`${where}.machineMinutes must be a non-negative number`)
    let task = tasks.find(t => t.id === id)
    if (task === undefined) {
      const title = input.title === undefined ? '' : cleanText(input.title)
      if (title === '') violations.push(`${where}: a new task needs a title`)
      if (input.minutes === undefined) violations.push(`${where}: a new task needs minutes (estimated hands-on minutes)`)
      task = { id, title, minutes: input.minutes ?? 0, status: 'todo' }
      tasks.push(task)
    } else {
      if (input.title !== undefined && cleanText(input.title) !== '') task.title = cleanText(input.title)
      if (input.minutes !== undefined) task.remaining = input.minutes
      task.status = 'todo'
    }
    const job = input.job ?? (input.machineMinutes !== undefined ? (task.job ?? 'queued') : undefined)
    if (input.machineMinutes !== undefined) task.machine = input.machineMinutes
    if (job !== undefined) {
      task.job = job
      if (job === 'running') {
        if (!task.machine) violations.push(`${where}: a running job needs machineMinutes (minutes left on the job)`)
        task.jobEndsAt = now + (task.machine ?? 0) * 60_000
      } else {
        delete task.jobEndsAt
      }
    }
  }
  const running = tasks.filter(t => t.status === 'todo' && t.job === 'running')
  if (running.length > 1) {
    violations.push(`only one job can run at a time (one shared machine queue); running: ${running.map(t => t.id).join(', ')}`)
  }
  if (violations.length > 0) throw new PlanError(violations)
  return { ...state, tasks }
}

/**
 * Mark tasks done.
 * @throws PlanError when an id is unknown (nothing is applied).
 */
export function applyDone(state: TimesenseState, ids: readonly string[]): TimesenseState {
  const wanted = ids.map(cleanText)
  const unknown = wanted.filter(id => !state.tasks.some(t => t.id === id))
  if (unknown.length > 0) throw new PlanError([`unknown task id(s): ${unknown.join(', ')}`])
  return { ...state, tasks: state.tasks.map(t => (wanted.includes(t.id) ? { ...t, status: 'done' as const } : { ...t })) }
}

const EXPLICIT_OFFSET = /(?:Z|[+-]\d{2}:?\d{2})$/i

/**
 * Set or clear this session's deadline.
 * @param now - epoch ms of the call.
 * @throws PlanError unless exactly one of minutes / at / clear is given and valid (nothing is applied).
 */
export function applyDeadline(state: TimesenseState, input: DeadlineInput, now: number): TimesenseState {
  const given = [input.minutes !== undefined, input.at !== undefined, input.clear === true].filter(Boolean).length
  if (given !== 1) throw new PlanError(['give exactly one of `minutes` (from now), `at` (ISO time with offset) or `clear: true`'])
  if (input.clear === true) {
    const { deadline: _dropped, ...rest } = state
    return { ...rest, tasks: state.tasks.map(t => ({ ...t })) }
  }
  let deadline: number
  if (input.minutes !== undefined) {
    if (!Number.isFinite(input.minutes) || input.minutes <= 0) throw new PlanError(['`minutes` must be a positive number'])
    deadline = now + input.minutes * 60_000
  } else {
    const at = input.at!.trim()
    if (!EXPLICIT_OFFSET.test(at)) throw new PlanError([`\`at\` needs an explicit UTC offset, e.g. 2026-12-31T21:54:00+08:00 (got ${JSON.stringify(at)})`])
    deadline = Date.parse(at)
    if (Number.isNaN(deadline)) throw new PlanError([`cannot parse \`at\`: ${JSON.stringify(at)}`])
    if (deadline <= now) throw new PlanError([`\`at\` is already past: ${JSON.stringify(at)}`])
  }
  return { ...state, tasks: state.tasks.map(t => ({ ...t })), deadline }
}

/** Translate tracked tasks into core.py's task list and machine snapshot. */
export function toRenderInputs(state: TimesenseState, now: number): { tasks: Task[]; machine: MachineInfo } {
  const tasks: Task[] = state.tasks.map(t => ({
    id: t.id,
    title: t.title,
    minutes: t.minutes,
    ...(t.remaining === undefined ? {} : { remaining: t.remaining }),
    ...(t.machine === undefined ? {} : { machine: t.machine }),
    status: t.status,
  }))
  const open = state.tasks.filter(t => t.status === 'todo')
  const running = open.find(t => t.job === 'running')
  const machine: MachineInfo = {
    ...(running === undefined
      ? {}
      : { running: running.id, left: Math.max(0, ((running.jobEndsAt ?? now) - now) / 60_000) }),
    ready: open.filter(t => t.job === 'ready').map(t => t.id),
  }
  return { tasks, machine }
}

export interface BlockOptions {
  /** Absolute deadline, epoch ms. */
  deadline: number
  factor: number
  language: 'zh' | 'en'
  /** Upper bound on the text between the reminder tags. */
  maxChars: number
  /** Add one line asking the model to register its tasks while none are registered. */
  nudge?: boolean
}

/** Shown under the time line while the session has no tasks at all (not in core.py). */
export const NUDGE = {
  zh: '（还没有登记任务：先用 timesense_plan 登记要做的每件事和预计分钟数，之后每一步都会显示哪件还来得及。）',
  en: '(No tasks registered yet: first record each piece of work with its estimated minutes using timesense_plan; every step will then show which ones still fit.)',
} as const

/**
 * The model-facing block: core.py's text, bounded, inside a reminder frame.
 * @param now - epoch ms.
 */
export function renderBlock(state: TimesenseState, now: number, options: BlockOptions): string {
  const { tasks, machine } = toRenderInputs(state, now)
  const labels = options.language === 'en' ? EN : ZH
  let text = render(0, options.deadline / 1000, tasks, options.factor, now / 1000, machine, labels)
  if (options.nudge === true && state.tasks.length === 0) text += `\n${NUDGE[options.language]}`
  return `<system-reminder>\n${truncate(text, options.maxChars, options.language)}\n</system-reminder>`
}

function truncate(text: string, maxChars: number, language: 'zh' | 'en'): string {
  if (text.length <= maxChars) return text
  const lines = text.split('\n')
  const kept = [lines[0]!]
  let length = kept[0]!.length
  let index = 1
  const reserve = 40
  while (index < lines.length && length + 1 + lines[index]!.length + reserve <= maxChars) {
    length += 1 + lines[index]!.length
    kept.push(lines[index]!)
    index += 1
  }
  const omitted = lines.length - index
  kept.push(language === 'en' ? `... ${omitted} more unfinished task(s) not shown` : `……另有 ${omitted} 项未完成任务未列出`)
  return kept.join('\n')
}
