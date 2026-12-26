import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { laneVersions } from '../../scripts/consumer-workspace.ts'
import { chainCases } from './cases/index.ts'
import { runCases } from './harness.ts'
import { installedSdk } from './sdk.ts'
import { chainSeed } from './seed.ts'

// Runs inside the isolated lane workspace. The runner in scripts/run-chain.ts starts it after
// the install and the installed-graph check, and judges the evidence it writes.

const lane = process.env.CHAIN_LANE ?? ''
const reportDirectory = process.env.CHAIN_REPORT_DIR
const runId = process.env.CHAIN_RUN_ID
if (!Object.hasOwn(laneVersions, lane) || !reportDirectory || !runId) {
  throw new Error('Run the chain suite through npm run sdk:chain')
}
const versions = laneVersions[lane as keyof typeof laneVersions]
const only = process.env.CHAIN_ONLY ? process.env.CHAIN_ONLY.split(',') : undefined
const selected = only
  ? chainCases.filter(entry => only.some(prefix => entry.id === prefix || entry.id.startsWith(prefix + '.')))
  : chainCases
if (!selected.length) throw new Error('No case matches ' + process.env.CHAIN_ONLY)

const installed = installedSdk(versions.taquito)
const { results, chain } = await runCases(selected, { runId, lane, concurrency: Number(process.env.CHAIN_CONCURRENCY ?? 4) })
writeFileSync(path.join(reportDirectory, 'chain.json'), JSON.stringify({
  schema: 1, lane, sandboxRun: runId, seed: chainSeed(), installed, chain,
  registered: chainCases.map(entry => entry.id),
  cases: results
}, null, 2) + '\n')
// Open handles of a case that timed out must not keep the process alive.
process.exit(0)
