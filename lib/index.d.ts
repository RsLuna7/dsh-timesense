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
import type { Context } from '@deepseek-ai/cordis';
import Schema from '@deepseek-ai/schemastery';
import { z as zod } from 'zod';
import { type ContextFormed } from '@deepseek-ai/dsh-llm';
declare module '@deepseek-ai/dsh-llm' {
    interface MessageSourceMap {
        timesense: {
            kind: 'timesense';
        } & ContextFormed;
    }
}
export { render, clock, formatG4 } from './render.ts';
export { applyPlan, applyDone, applyDeadline, renderBlock } from './state.ts';
/** Cordis plugin name; also the message source kind of the injected block. */
export declare const name = "timesense";
/** `agents` emits `agent/pre-step`; `tools` hosts the two tools; `sessionProjections` folds durable state. */
export declare const inject: string[];
export declare const PLAN_TOOL = "timesense_plan";
export declare const DONE_TOOL = "timesense_done";
export declare const DEADLINE_TOOL = "timesense_deadline";
export interface Config {
    /**
     * Default absolute deadline for every session, ISO 8601 with an offset, e.g.
     * `2026-12-31T21:54:00+08:00`. A deadline set in the chat (`timesense_deadline`) overrides it.
     */
    deadline?: string;
    /** Default budget in minutes from each session's first turn. Set at most one of `deadline` / `minutes`; neither = no default. */
    minutes?: number;
    /** Safety factor: a task fits when time left >= estimate x factor. Defaults to 1. */
    factor: number;
    /** Wording of the block. `zh` reproduces the experiment's text exactly. */
    language: 'zh' | 'en';
    /** Maximum characters of block text; extra tasks are summarised in one line. */
    maxChars: number;
    /**
     * While no task is registered, add one line asking the model to register its tasks.
     * Defaults to true; set false to reproduce the experiment's text exactly.
     */
    nudge: boolean;
}
/** What `cordis.yml` may supply; omitted fields take the schema defaults. */
export type ConfigInput = Partial<Config>;
export declare const Config: Schema<ConfigInput, Config>;
/**
 * Resolve the configured default deadline once, failing plugin load on a bad
 * configuration. The rule yields undefined when no default is configured.
 */
export declare function deadlineRule(config: Config): (sessionStart: number) => number | undefined;
declare const projectionSchema: zod.ZodObject<{
    start: zod.ZodNullable<zod.ZodNumber>;
    pending: zod.ZodArray<zod.ZodString>;
    snapshot: zod.ZodNullable<zod.ZodObject<{
        tasks: zod.ZodArray<zod.ZodObject<{
            id: zod.ZodString;
            title: zod.ZodString;
            minutes: zod.ZodNumber;
            remaining: zod.ZodOptional<zod.ZodNumber>;
            machine: zod.ZodOptional<zod.ZodNumber>;
            job: zod.ZodOptional<zod.ZodUnion<readonly [zod.ZodLiteral<"queued">, zod.ZodLiteral<"running">, zod.ZodLiteral<"ready">]>>;
            jobEndsAt: zod.ZodOptional<zod.ZodNumber>;
            status: zod.ZodUnion<readonly [zod.ZodLiteral<"todo">, zod.ZodLiteral<"done">]>;
        }, zod.core.$strip>>;
        deadline: zod.ZodOptional<zod.ZodNumber>;
    }, zod.core.$strip>>;
}, zod.core.$strip>;
type ProjectionState = zod.infer<typeof projectionSchema>;
/** Pure fold over committed session events (exported for tests). */
export declare function foldEvent(state: ProjectionState, event: {
    type: string;
    time: number;
    data: unknown;
}): ProjectionState;
/**
 * Model-facing tool result: one line. The full block is not repeated here
 * because the next pre-step appends it right after this result anyway.
 */
export declare function confirmation(value: {
    state: {
        tasks: ReadonlyArray<{
            id: string;
            status: string;
        }>;
    };
    at: number;
    deadline?: number;
    deadlineSource: string;
}, language: 'zh' | 'en'): string;
export declare function apply(ctx: Context, config: Config): Promise<void>;
