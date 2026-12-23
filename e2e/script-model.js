// Keyless scripted model for the end-to-end check (test fixture, not part of the plugin).
// Registers provider `script` / model `script`. Each call appends the request it
// received to `logFile` (JSON lines) and answers by script:
//   timesense_deadline (45 min) -> timesense_plan -> timesense_done -> a plain text answer.
// Place this file where `@deepseek-ai/dsh-llm` resolves to the running dsh's copy.
import { appendFileSync } from 'node:fs'
import Schema from '@deepseek-ai/schemastery'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'

export const name = 'script-model'
export const inject = ['llm']
export const Config = Schema.object({
  logFile: Schema.string().required(),
  /** Index into SCRIPT for the first call; 3 = answer in text only (used for the resume run). */
  start: Schema.natural().default(0),
})

const SCRIPT = [
  { name: 'timesense_deadline', args: { minutes: 45 } },
  { name: 'timesense_plan', args: { tasks: [
    { id: 'T1', title: '写引言', minutes: 30 },
    { id: 'T2', title: '跑实验', minutes: 15, machineMinutes: 20 },
  ] } },
  { name: 'timesense_done', args: { ids: ['T1'] } },
]

class ScriptAdapter extends LlmAdapter {
  constructor(logFile, start) { super(); this.logFile = logFile; this.calls = start }
  providerInfo(provider) { return { id: provider, name: 'Script' } }
  listModels(provider) { return Promise.resolve([{ provider, id: 'script', name: 'Script model', inputModalities: ['text'] }]) }
  async * stream(options) {
    options.signal?.throwIfAborted()
    const call = this.calls++
    appendFileSync(this.logFile, JSON.stringify({ call, messages: options.messages, tools: (options.tools ?? []).map(t => t.name) }) + '\n')
    const step = SCRIPT[call]
    if (step) {
      const id = `call_${call}`
      const args = JSON.stringify(step.args)
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id, name: step.name, argumentsDelta: args }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: step.name, arguments: args } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    const text = '计划已登记，T1 已完成。'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

export function apply(ctx, config) {
  ctx.llm.registerAdapter(['script'], new ScriptAdapter(config.logFile, config.start))
}
