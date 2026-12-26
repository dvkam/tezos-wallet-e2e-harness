import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { compareWireBudget, describeWire, parseWireBudget, recordWireBudget, savedMeasurement } from '../scripts/wire-budget.ts'
import recorded from '../fixtures/wire-budget.json' with { type: 'json' }

const load = (path: string, totalBytes: number) => ({ path, sentBytes: 1000, receivedBytes: totalBytes - 1000, totalBytes, requests: [] })
const measurement = (root: number, sandbox: number, shadownet: number) =>
  ({ scope: 'browser-to-preview TCP payload', loads: [load('/', root), load('/sandbox.html', sandbox), load('/shadownet.html', shadownet)] })
const budget = parseWireBudget({
  schemaVersion: 1,
  lanes: {
    candidate: {
      recordedAt: '2026-12-25', harnessCommit: 'a'.repeat(40),
      routes: { '/': { recordedBytes: 380_000, budgetBytes: 388_000 }, '/sandbox.html': { recordedBytes: 372_000, budgetBytes: 380_000 }, '/shadownet.html': { recordedBytes: 372_500, budgetBytes: 380_000 } }
    }
  }
})

test('a load within budget passes and reports before and after for each route', () => {
  const result = compareWireBudget(budget, 'candidate', measurement(381_200, 372_000, 371_000))
  assert.equal(result.status, 'within-budget')
  assert.deepEqual(result.routes, [
    { path: '/', status: 'within-budget', recordedBytes: 380_000, measuredBytes: 381_200, deltaBytes: 1200, deltaPercent: 0.32, budgetBytes: 388_000, headroomBytes: 6800 },
    { path: '/sandbox.html', status: 'within-budget', recordedBytes: 372_000, measuredBytes: 372_000, deltaBytes: 0, deltaPercent: 0, budgetBytes: 380_000, headroomBytes: 8000 },
    { path: '/shadownet.html', status: 'within-budget', recordedBytes: 372_500, measuredBytes: 371_000, deltaBytes: -1500, deltaPercent: -0.4, budgetBytes: 380_000, headroomBytes: 9000 }
  ])
  assert.deepEqual(result.reasons, [])
  assert.deepEqual(describeWire(result), [
    'Wire bytes, candidate lane: within budget',
    '/ before 380000, after 381200 (+1200, +0.32%), budget 388000, headroom 6800: within budget',
    '/sandbox.html before 372000, after 372000 (+0, +0.00%), budget 380000, headroom 8000: within budget',
    '/shadownet.html before 372500, after 371000 (-1500, -0.40%), budget 380000, headroom 9000: within budget'
  ])
})

test('a lane other than stable also shows its distance from the recorded stable lane', () => {
  const both = parseWireBudget({ schemaVersion: 1, lanes: {
    ...budget.lanes,
    stable: { recordedAt: '2026-12-25', harnessCommit: 'a'.repeat(40), routes: { '/': { recordedBytes: 300_000, budgetBytes: 306_000 } } }
  } })
  const result = compareWireBudget(both, 'candidate', measurement(381_200, 372_000, 371_000))
  assert.equal(result.status, 'within-budget')
  assert.deepEqual(result.routes.map(route => 'againstStable' in route ? route.againstStable : null),
    [{ recordedBytes: 300_000, deltaBytes: 81_200, deltaPercent: 27.07 }, null, null])
  assert.equal(describeWire(result)[1], '/ before 380000, after 381200 (+1200, +0.32%), budget 388000, headroom 6800: within budget; stable recorded 300000 (+81200, +27.07%)')
  assert.equal(compareWireBudget(both, 'stable', { loads: [load('/', 300_000)] }).routes.some(route => 'againstStable' in route), false)
})

test('one byte over a budget fails and names the route', () => {
  assert.equal(compareWireBudget(budget, 'candidate', measurement(388_000, 372_000, 371_000)).status, 'within-budget')
  const result = compareWireBudget(budget, 'candidate', measurement(388_001, 372_000, 371_000))
  assert.equal(result.status, 'over-budget')
  assert.equal(result.routes[0]!.status, 'over-budget')
  assert.equal(result.routes[0]!.headroomBytes, -1)
  assert.deepEqual(result.reasons, ['/ is 1 bytes over its budget of 388000'])
  assert.equal(describeWire(result)[0], 'Wire bytes, candidate lane: over budget')
})

test('a load far below its record fails, because part of the page may be missing', () => {
  assert.equal(compareWireBudget(budget, 'candidate', measurement(342_000, 372_000, 371_000)).status, 'within-budget')
  const result = compareWireBudget(budget, 'candidate', measurement(341_999, 372_000, 371_000))
  assert.equal(result.status, 'far-below')
  assert.deepEqual(result.routes.map(route => route.status), ['far-below', 'within-budget', 'within-budget'])
  assert.deepEqual(result.reasons, ['/ is more than 10% below its recorded 380000 bytes. Check that the page loaded fully, then record a new budget'])
  assert.ok(describeWire(result).includes(result.reasons[0]!))
  assert.equal(compareWireBudget(budget, 'candidate', measurement(0, 0, 0)).status, 'far-below')
  assert.equal(compareWireBudget(budget, 'candidate', measurement(0, 400_000, 0)).status, 'over-budget')
})

test('a saved run is only good for its own lane', () => {
  const saved = { lane: 'stable', status: 'within-budget', measurement: measurement(1, 2, 3) }
  assert.equal(savedMeasurement(saved, 'stable'), saved.measurement)
  assert.throws(() => savedMeasurement(saved, 'candidate'), /from the stable lane, not candidate/)
  assert.equal(savedMeasurement(saved.measurement, 'candidate'), saved.measurement)
})

test('check and record refuse a saved run of another lane on the command line', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'wire-budget-'))
  try {
    const file = path.join(root, 'wire.json')
    const loads = Object.entries(recorded.lanes.stable.routes).map(([route, { recordedBytes }]) => load(route, recordedBytes))
    const cli = (command: string, lane: string, saved: unknown) => {
      writeFileSync(file, JSON.stringify(saved))
      return spawnSync(process.execPath, ['scripts/wire-budget.ts', command, lane, file],
        { encoding: 'utf8', env: { ...process.env, WIRE_HARNESS_COMMIT: 'a'.repeat(40) } })
    }
    const saved = { lane: 'stable', measurement: { loads } }
    for (const command of ['check', 'record']) {
      assert.equal(cli(command, 'stable', saved).status, 0, command)
      const other = cli(command, 'candidate', saved)
      assert.deepEqual([other.status, other.stdout], [2, ''], command)
      assert.match(other.stderr, /from the stable lane, not candidate/)
    }
    // A bare measurement names no lane.
    assert.equal(cli('record', 'candidate', saved.measurement).status, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a lane or route without a recorded budget cannot pass, and neither can a missing measurement', () => {
  const unknown = compareWireBudget(budget, 'remote', measurement(1, 1, 1))
  assert.equal(unknown.status, 'no-budget')
  assert.deepEqual(unknown.reasons, ['No wire budget is recorded for the remote lane'])
  const extra = compareWireBudget(budget, 'candidate', { scope: 'x', loads: [...measurement(380_000, 372_000, 372_500).loads, load('/requests.html', 5)] })
  assert.equal(extra.status, 'no-budget')
  assert.deepEqual(extra.reasons, ['/requests.html was measured but has no budget'])
  const missing = compareWireBudget(budget, 'candidate', { scope: 'x', loads: measurement(380_000, 372_000, 372_500).loads.slice(0, 2) })
  assert.equal(missing.status, 'not-measured')
  assert.deepEqual(missing.reasons, ['/shadownet.html has a budget but was not measured'])
  assert.throws(() => compareWireBudget(budget, 'candidate', { loads: [{ path: '/', totalBytes: -1 }] }), /measurement/)
  assert.throws(() => compareWireBudget(budget, 'candidate', { loads: [load('/', 1), load('/', 2)] }), /twice/)
})

test('a budget file must be explicit and can never sit below its own recording', () => {
  const lane = { recordedAt: '2026-12-25', harnessCommit: 'a'.repeat(40), routes: { '/': { recordedBytes: 10, budgetBytes: 9 } } }
  assert.throws(() => parseWireBudget({ schemaVersion: 1, lanes: { stable: lane } }), /below its recorded bytes/)
  assert.throws(() => parseWireBudget({ schemaVersion: 2, lanes: {} }), /schemaVersion/)
  assert.throws(() => parseWireBudget({ schemaVersion: 1, lanes: { nightly: { ...lane, routes: { '/': { recordedBytes: 1, budgetBytes: 1 } } } } }), /Unknown lane/)
  assert.throws(() => parseWireBudget({ schemaVersion: 1, lanes: { stable: { ...lane, routes: {} } } }), /at least one route/)
})

test('recording keeps the measured bytes and adds the stated headroom, rounded up to a kibibyte', () => {
  const lane = recordWireBudget(measurement(380_001, 372_000, 371_754), { harnessCommit: 'b'.repeat(40), recordedAt: '2026-12-25', headroomPercent: 2 })
  assert.deepEqual(lane, {
    recordedAt: '2026-12-25', harnessCommit: 'b'.repeat(40), headroomPercent: 2,
    routes: {
      '/': { recordedBytes: 380_001, budgetBytes: 388_096 },
      '/sandbox.html': { recordedBytes: 372_000, budgetBytes: 379_904 },
      '/shadownet.html': { recordedBytes: 371_754, budgetBytes: 379_904 }
    }
  })
  for (const route of Object.values(lane.routes)) assert.equal(route.budgetBytes % 1024, 0)
})

test('the recorded budgets cover the three measured routes for every recorded lane', () => {
  const parsed = parseWireBudget(recorded)
  assert.ok(Object.keys(parsed.lanes).length >= 1)
  for (const [name, lane] of Object.entries(parsed.lanes)) {
    assert.deepEqual(Object.keys(lane.routes).sort(), ['/', '/sandbox.html', '/shadownet.html'], name)
    assert.match(lane.harnessCommit, /^[a-f0-9]{40}$/)
  }
})
