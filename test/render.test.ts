// Parity with the Python original: test/golden.json was produced by running
// render() from the experiment's timesense/core.py on these exact inputs
// (generator script described in README, section "Tests").
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { clock, EN, formatG4, render, type MachineInfo, type Task } from '../src/render.ts'

interface GoldenCase {
  name: string
  minutes: number
  start: number
  now: number
  factor: number
  machine: MachineInfo | null
  tasks: Task[]
  expected: string
}

const cases = JSON.parse(readFileSync(new URL('./golden.json', import.meta.url), 'utf8')) as GoldenCase[]

for (const c of cases) {
  test(`core.py parity: ${c.name}`, () => {
    assert.equal(render(c.minutes, c.start, c.tasks, c.factor, c.now, c.machine ?? undefined), c.expected)
  })
}

test('clock clamps negatives and truncates fractions', () => {
  assert.equal(clock(-5), '00:00:00')
  assert.equal(clock(59.99), '00:00:59')
  assert.equal(clock(3661), '01:01:01')
})

test('formatG4 matches Python .4g on representative values', () => {
  const expected: Array<[number, string]> = [
    [0, '0'], [30, '30'], [12.5, '12.5'], [1 / 3, '0.3333'], [12345, '1.234e+04'],
    [0.0001, '0.0001'], [0.00001234, '1.234e-05'], [9999.6, '1e+04'], [1e6, '1e+06'], [2.5, '2.5'],
  ]
  for (const [x, s] of expected) assert.equal(formatG4(x), s, String(x))
})

test('factor <= 0 is rejected like core.py', () => {
  assert.throws(() => render(10, 0, [], 0, 0), RangeError)
})

test('English labels keep the same structure', () => {
  const text = render(10, 0, [{ id: 'T1', title: 'write intro', minutes: 4, status: 'todo' }], 1, 0, undefined, EN)
  assert.equal(text, 'Time left 00:10:00\nT1 write intro 4 min fits')
})

test('formatG4 agrees with Python on 2,000+ values, including exact ties', () => {
  const pairs = JSON.parse(readFileSync(new URL('./golden-g4.json', import.meta.url), 'utf8')) as Array<[number, string]>
  const mismatches = pairs.filter(([x, s]) => formatG4(x) !== s).map(([x, s]) => `${x}: ${formatG4(x)} != ${s}`)
  assert.deepEqual(mismatches.slice(0, 10), [])
  assert.ok(pairs.length > 2000)
})
