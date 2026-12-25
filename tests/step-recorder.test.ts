import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createStepRecorder } from '../e2e/wallet-adapter.ts'
import { stepResultSchema } from '../scripts/verdict-core.ts'

function steppedClock(start: number) {
  let now = start
  return { clock: () => now, advance: (milliseconds: number) => { now += milliseconds } }
}

test('a recorded step carries its start time and duration whether it passes or fails', async () => {
  const start = Date.parse('2026-12-25T08:00:00.000Z')
  const { clock, advance } = steppedClock(start)
  const loads = [0.514, 31.276]
  const recorder = createStepRecorder(clock, () => loads.shift()!)
  await recorder.run('first', async () => { advance(1500) })
  advance(250)
  await assert.rejects(recorder.run('second', async () => { advance(30_000); throw new Error('timeout') }), /timeout/)
  assert.deepEqual(recorder.stepResults(), [
    { step: 'first', status: 'passed', startedAt: '2026-12-25T08:00:00.000Z', durationMs: 1500, loadAverage: 0.51 },
    { step: 'second', status: 'failed', error: 'Error: timeout', startedAt: '2026-12-25T08:00:01.750Z', durationMs: 30_000, loadAverage: 31.28 }
  ])
  assert.deepEqual(recorder.steps(), ['first'])
  // The verdict reads the step, its status and its timing. The load figure stays in the raw measurement.
  for (const { loadAverage: _, ...result } of recorder.stepResults() as (ReturnType<typeof recorder.stepResults>[number] & { loadAverage?: number })[]) {
    assert.deepEqual(stepResultSchema.parse(result), result)
  }
})

test('the default clock records a real start time and a non-negative duration', async () => {
  const before = Date.now()
  const recorder = createStepRecorder()
  await recorder.run('timed', () => new Promise(resolve => setTimeout(resolve, 20)))
  const [result] = recorder.stepResults()
  assert.ok(result?.status === 'passed' && result.startedAt && result.durationMs !== undefined)
  assert.ok(Date.parse(result.startedAt) >= before && Date.parse(result.startedAt) <= Date.now())
  assert.ok(result.durationMs >= 15 && result.durationMs < 5000, 'duration ' + result.durationMs)
  const { loadAverage } = result as typeof result & { loadAverage?: number }
  assert.ok(typeof loadAverage === 'number' && loadAverage >= 0, 'load ' + loadAverage)
})

test('step evidence rejects a malformed start time or a negative duration', () => {
  const step = { step: 'first', status: 'passed' }
  assert.equal(stepResultSchema.safeParse(step).success, true)
  assert.equal(stepResultSchema.safeParse({ ...step, startedAt: 'yesterday', durationMs: 1 }).success, false)
  assert.equal(stepResultSchema.safeParse({ ...step, startedAt: '2026-12-25T08:00:00.000Z', durationMs: -1 }).success, false)
})
