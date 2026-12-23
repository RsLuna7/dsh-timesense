/**
 * Pure task-list state for one session (tasks + optional chat-set deadline) and its model-driven updates.
 * No dsh imports: everything here is unit-testable with plain Node.
 */
import { type MachineInfo, type Task } from './render.ts';
/** Lifecycle of a task's unattended machine/job time (one shared queue, as in the experiment). */
export type JobState = 'queued' | 'running' | 'ready';
export interface TrackedTask {
    id: string;
    title: string;
    /** First estimate of hands-on minutes. */
    minutes: number;
    /** Latest estimate of hands-on minutes still needed; set by later updates. */
    remaining?: number;
    /** Machine/job minutes the task needs (while queued) or had left when it started running. */
    machine?: number;
    job?: JobState;
    /** Epoch ms when the running job is expected to finish. */
    jobEndsAt?: number;
    status: 'todo' | 'done';
}
export interface TimesenseState {
    tasks: TrackedTask[];
    /** Deadline set for this session from the chat (epoch ms); overrides the configured one. */
    deadline?: number;
}
/** Arguments of the deadline tool: exactly one field. */
export interface DeadlineInput {
    /** Minutes from now. */
    minutes?: number;
    /** Absolute time, ISO 8601 with an explicit offset or Z. */
    at?: string;
    /** Drop this session's deadline and fall back to the configured one (if any). */
    clear?: boolean;
}
/** One entry of the plan tool's `tasks` argument. */
export interface PlanInput {
    id: string;
    title?: string;
    minutes?: number;
    machineMinutes?: number;
    job?: JobState;
}
export declare const EMPTY_STATE: TimesenseState;
/** Problems found in a tool call; thrown so the tool can turn them into a ToolArgsError. */
export declare class PlanError extends Error {
    readonly violations: string[];
    constructor(violations: string[]);
}
/** Single line, no markup that could close the reminder frame, bounded length. */
export declare function cleanText(text: string): string;
/**
 * Add new tasks or update existing ones (matched by id). A new task needs a
 * title and minutes; on an existing task, `minutes` becomes the updated
 * remaining estimate. Planning a done task again reopens it.
 * @returns a new state; the input is not mutated.
 * @throws PlanError when any entry is invalid (nothing is applied).
 */
export declare function applyPlan(state: TimesenseState, inputs: readonly PlanInput[], now: number): TimesenseState;
/**
 * Mark tasks done.
 * @throws PlanError when an id is unknown (nothing is applied).
 */
export declare function applyDone(state: TimesenseState, ids: readonly string[]): TimesenseState;
/**
 * Set or clear this session's deadline.
 * @param now - epoch ms of the call.
 * @throws PlanError unless exactly one of minutes / at / clear is given and valid (nothing is applied).
 */
export declare function applyDeadline(state: TimesenseState, input: DeadlineInput, now: number): TimesenseState;
/** Translate tracked tasks into core.py's task list and machine snapshot. */
export declare function toRenderInputs(state: TimesenseState, now: number): {
    tasks: Task[];
    machine: MachineInfo;
};
export interface BlockOptions {
    /** Absolute deadline, epoch ms. */
    deadline: number;
    factor: number;
    language: 'zh' | 'en';
    /** Upper bound on the text between the reminder tags. */
    maxChars: number;
    /** Add one line asking the model to register its tasks while none are registered. */
    nudge?: boolean;
}
/** Shown under the time line while the session has no tasks at all (not in core.py). */
export declare const NUDGE: {
    readonly zh: "（还没有登记任务：先用 timesense_plan 登记要做的每件事和预计分钟数，之后每一步都会显示哪件还来得及。）";
    readonly en: "(No tasks registered yet: first record each piece of work with its estimated minutes using timesense_plan; every step will then show which ones still fit.)";
};
/**
 * The model-facing block: core.py's text, bounded, inside a reminder frame.
 * @param now - epoch ms.
 */
export declare function renderBlock(state: TimesenseState, now: number, options: BlockOptions): string;
