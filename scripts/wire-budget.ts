import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { laneVersions } from './consumer-workspace.ts'

// First-load wire bytes per route, checked against budgets recorded per lane.
//   node scripts/run-temple.ts wire --lane candidate          install the lane, build, measure and check
//   node scripts/wire-budget.ts check <lane> [measurement]    check a saved measurement, or one on standard input
//   node scripts/wire-budget.ts record <lane> <measurement> [headroom percent]   print a lane entry for fixtures/wire-budget.json
// check and record refuse a saved run of another lane.

type RouteBudget = { recordedBytes: number; budgetBytes: number }
type LaneBudget = { recordedAt: string; harnessCommit: string; headroomPercent?: number; routes: Record<string, RouteBudget> }
export type WireBudget = { schemaVersion: 1; lanes: Record<string, LaneBudget> }
export type WireRoute =
  | { path: string; status: 'no-budget'; measuredBytes: number }
  | { path: string; status: 'not-measured'; recordedBytes: number; budgetBytes: number }
  | {
    path: string; status: 'within-budget' | 'over-budget' | 'far-below'
    recordedBytes: number; measuredBytes: number; deltaBytes: number; deltaPercent: number; budgetBytes: number; headroomBytes: number
    // How this lane's load compares with the recorded stable lane. Information only: each lane has its own budget.
    againstStable?: { recordedBytes: number; deltaBytes: number; deltaPercent: number }
  }

const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}
const bytes = (value: unknown) => typeof value === 'number' && Number.isInteger(value) && value >= 0
// A load this much smaller than its record either misses something or has outgrown its budget. Both need a look.
const farBelowPercent = 10
const percent = (delta: number, base: number) => base ? Math.round(delta / base * 10_000) / 100 : 0

export function parseWireBudget(input: unknown): WireBudget {
  const file = record(input)
  if (file.schemaVersion !== 1) throw new Error('Unexpected wire budget schemaVersion')
  const lanes: WireBudget['lanes'] = {}
  for (const [name, value] of Object.entries(record(file.lanes))) {
    if (!Object.hasOwn(laneVersions, name)) throw new Error('Unknown lane in the wire budget: ' + name)
    const lane = record(value)
    const routes = Object.entries(record(lane.routes))
    if (typeof lane.recordedAt !== 'string' || typeof lane.harnessCommit !== 'string' || routes.length === 0) {
      throw new Error('The ' + name + ' wire budget needs recordedAt, harnessCommit and at least one route')
    }
    for (const [route, entry] of routes) {
      const { recordedBytes, budgetBytes } = record(entry)
      if (!route.startsWith('/') || !bytes(recordedBytes) || !bytes(budgetBytes)) throw new Error('Malformed wire budget for ' + name + ' ' + route)
      // A budget below what was measured when it was recorded could never have passed.
      if ((budgetBytes as number) < (recordedBytes as number)) throw new Error('The ' + name + ' budget for ' + route + ' is below its recorded bytes')
    }
    lanes[name] = value as LaneBudget
  }
  return { schemaVersion: 1, lanes }
}

// The measurement in a file saved by "run", or a bare measurement. A file that names its lane is only good for that lane.
export function savedMeasurement(input: unknown, lane: string) {
  const saved = record(input)
  if (saved.lane !== undefined && saved.lane !== lane) throw new Error('This measurement is from the ' + String(saved.lane) + ' lane, not ' + lane)
  return saved.measurement ?? input
}

function totals(measurement: unknown) {
  const loads = record(measurement).loads
  if (!Array.isArray(loads) || loads.length === 0) throw new Error('Unexpected wire measurement: no loads')
  const measured = new Map<string, number>()
  for (const item of loads.map(record)) {
    if (typeof item.path !== 'string' || !bytes(item.totalBytes)) throw new Error('Unexpected wire measurement for ' + String(item.path))
    if (measured.has(item.path)) throw new Error('The measurement lists ' + item.path + ' twice')
    measured.set(item.path, item.totalBytes as number)
  }
  return measured
}

export function compareWireBudget(budget: WireBudget, lane: string, measurement: unknown) {
  const measured = totals(measurement)
  const recorded = budget.lanes[lane]
  const reasons: string[] = []
  if (!recorded) reasons.push('No wire budget is recorded for the ' + lane + ' lane')
  const paths = [...new Set([...Object.keys(recorded?.routes ?? {}), ...measured.keys()])].sort()
  const routes = paths.map((path): WireRoute => {
    const entry = recorded?.routes[path]
    const measuredBytes = measured.get(path)
    if (!entry) {
      if (recorded) reasons.push(path + ' was measured but has no budget')
      return { path, status: 'no-budget', measuredBytes: measuredBytes! }
    }
    if (measuredBytes === undefined) {
      reasons.push(path + ' has a budget but was not measured')
      return { path, status: 'not-measured', recordedBytes: entry.recordedBytes, budgetBytes: entry.budgetBytes }
    }
    const deltaBytes = measuredBytes - entry.recordedBytes
    const over = measuredBytes > entry.budgetBytes
    if (over) reasons.push(path + ' is ' + (measuredBytes - entry.budgetBytes) + ' bytes over its budget of ' + entry.budgetBytes)
    const farBelow = deltaBytes < -entry.recordedBytes * farBelowPercent / 100
    if (farBelow) reasons.push(path + ' is more than ' + farBelowPercent + '% below its recorded ' + entry.recordedBytes +
      ' bytes. Check that the page loaded fully, then record a new budget')
    const stable = lane === 'stable' ? undefined : budget.lanes.stable?.routes[path]
    return {
      path, status: over ? 'over-budget' : farBelow ? 'far-below' : 'within-budget',
      recordedBytes: entry.recordedBytes, measuredBytes, deltaBytes, deltaPercent: percent(deltaBytes, entry.recordedBytes),
      budgetBytes: entry.budgetBytes, headroomBytes: entry.budgetBytes - measuredBytes,
      ...(stable ? { againstStable: {
        recordedBytes: stable.recordedBytes, deltaBytes: measuredBytes - stable.recordedBytes,
        deltaPercent: percent(measuredBytes - stable.recordedBytes, stable.recordedBytes)
      } } : {})
    }
  })
  const has = (status: string) => routes.some(route => route.status === status)
  const status = !recorded || has('no-budget') ? 'no-budget' as const
    : has('not-measured') ? 'not-measured' as const
    : has('over-budget') ? 'over-budget' as const
    : has('far-below') ? 'far-below' as const
    : 'within-budget' as const
  return {
    lane, status, reasons, routes,
    ...(recorded ? { recorded: { recordedAt: recorded.recordedAt, harnessCommit: recorded.harnessCommit } } : {})
  }
}
export type WireResult = ReturnType<typeof compareWireBudget>

const signed = (value: number, digits?: number) => (value >= 0 ? '+' : '') + (digits === undefined ? value : value.toFixed(digits))

export function describeWire(result: WireResult) {
  return [
    'Wire bytes, ' + result.lane + ' lane: ' + result.status.replace('-', ' '),
    ...result.routes.map(route => 'deltaBytes' in route
      ? route.path + ' before ' + route.recordedBytes + ', after ' + route.measuredBytes + ' (' + signed(route.deltaBytes) + ', ' +
        signed(route.deltaPercent, 2) + '%), budget ' + route.budgetBytes + ', headroom ' + route.headroomBytes + ': ' + route.status.replace('-', ' ') +
        (route.againstStable ? '; stable recorded ' + route.againstStable.recordedBytes + ' (' + signed(route.againstStable.deltaBytes) + ', ' +
          signed(route.againstStable.deltaPercent, 2) + '%)' : '')
      : route.path + ': ' + route.status.replace('-', ' ')),
    ...result.reasons.filter(() => result.status !== 'within-budget' && result.status !== 'over-budget')
  ]
}

export function recordWireBudget(measurement: unknown, options: { harnessCommit: string; recordedAt: string; headroomPercent: number }) {
  const { headroomPercent } = options
  if (!(headroomPercent >= 0 && headroomPercent <= 25)) throw new Error('Headroom must be between 0 and 25 percent')
  return {
    recordedAt: options.recordedAt, harnessCommit: options.harnessCommit, headroomPercent,
    routes: Object.fromEntries([...totals(measurement)].sort(([a], [b]) => a < b ? -1 : 1).map(([path, recordedBytes]) =>
      [path, { recordedBytes, budgetBytes: Math.ceil(recordedBytes * (1 + headroomPercent / 100) / 1024) * 1024 }]))
  }
}

const recordedBudget = () => parseWireBudget(JSON.parse(readFileSync(new URL('../fixtures/wire-budget.json', import.meta.url), 'utf8')))

function isMainModule() {
  try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]!) === realpathSync(fileURLToPath(import.meta.url)) }
  catch { return false }
}
if (isMainModule()) {
  const [command, lane, file, extra] = process.argv.slice(2)
  try {
    if (!lane || !Object.hasOwn(laneVersions, lane)) throw new Error('Use: wire-budget.ts run|check|record <lane> ...')
    if (command === 'run' && file) {
      // Measure this build and write the measurement with its comparison, whatever the outcome.
      const { measureWireBytes } = await import('./measure-wire-bytes.mjs')
      const measurement = await measureWireBytes()
      const result = compareWireBudget(recordedBudget(), lane, measurement)
      writeFileSync(file, JSON.stringify({ ...result, measurement }, null, 2) + '\n')
      console.log(describeWire(result).join('\n'))
      if (result.status !== 'within-budget') process.exitCode = 1
    } else if (command === 'check') {
      const saved = JSON.parse(readFileSync(file ?? 0, 'utf8'))
      const result = compareWireBudget(recordedBudget(), lane, savedMeasurement(saved, lane))
      console.log(describeWire(result).join('\n'))
      if (result.status !== 'within-budget') process.exitCode = 1
    } else if (command === 'record' && file) {
      const saved = JSON.parse(readFileSync(file, 'utf8'))
      const harnessCommit = process.env.WIRE_HARNESS_COMMIT ?? ''
      if (!/^[a-f0-9]{40}$/.test(harnessCommit)) throw new Error('Set WIRE_HARNESS_COMMIT to the commit that produced the measurement')
      console.log(JSON.stringify({ [lane]: recordWireBudget(savedMeasurement(saved, lane), {
        harnessCommit, recordedAt: new Date().toISOString().slice(0, 10), headroomPercent: extra === undefined ? 1 : Number(extra)
      }) }, null, 2))
    } else {
      throw new Error('Use: wire-budget.ts run <lane> <out.json> | check <lane> [measurement.json] | record <lane> <measurement.json> [headroom percent]')
    }
  } catch (error) {
    console.error(String(error))
    process.exitCode = 2
  }
}
