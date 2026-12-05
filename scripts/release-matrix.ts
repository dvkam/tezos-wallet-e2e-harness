import { createHash } from 'node:crypto'
import { readFileSync, realpathSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { installedGraphSha256, releaseEvidence, releasePlan, releaseRows, releaseVerdict } from './release-verdict.ts'

const root = fileURLToPath(new URL('../', import.meta.url))
const sha256 = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex')
function json(file: string) {
  const stats = statSync(file)
  if (!stats.isFile() || stats.size > 8 * 1024 * 1024) throw new Error('Expected a JSON file of at most 8 MiB')
  try { return JSON.parse(readFileSync(file, 'utf8')) }
  catch { throw new Error('Unable to read a valid JSON evidence file: ' + path.basename(file)) }
}
function inside(directory: string, file: string) {
  const resolved = realpathSync(path.join(directory, file))
  const relative = path.relative(directory, resolved)
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    throw new Error('Evidence must stay inside its run directory')
  }
  return resolved
}
function loadReport(directory: string) {
  const result = json(inside(directory, 'result.json'))
  const graph = json(inside(directory, 'installed-graph.json'))
  if (sha256(inside(directory, 'source-files.json')) !== result.sourceSha256 ||
      sha256(inside(directory, 'package-lock.json')) !== graph.lockSha256 ||
      sha256(inside(directory, 'package.json')) !== graph.manifestSha256) {
    throw new Error('Saved source or lock evidence does not match the runner report')
  }
  const filename = result.scope === 'Temple shadownet-network' ? 'shadownet.json'
    : ['Temple network', 'Temple transfer'].includes(result.scope) ? 'sandbox.json' : undefined
  if (!filename) return { result, graph }
  const artifacts = inside(directory, 'artifacts')
  const candidates = readdirSync(artifacts, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && entry.name.startsWith(filename === 'sandbox.json' ? 'temple-sandbox-' : 'temple-shadownet-'))
  const [candidate] = candidates
  if (!candidate || candidates.length !== 1) throw new Error('Expected one runner evidence directory')
  const artifactPath = inside(directory, path.join('artifacts', candidate.name, filename))
  return { result, graph, artifact: json(artifactPath), artifactPath }
}

const [command, input, manifest, ...rest] = process.argv.slice(2)
try {
  if (!input || rest.length || (command === 'evaluate' ? !manifest : manifest)) {
    throw new Error('Use declare PLAN.json, graph-hash installed-graph.json, or evaluate PLAN.json EVIDENCE.json')
  }
  if (command === 'graph-hash') {
    console.log(installedGraphSha256(json(input).packages))
  } else if (command === 'declare') {
    const plan = releasePlan.parse(json(input))
    const wallet = releasePlan.shape.pinnedWallet.parse(json(path.join(root, 'baseline.json')).wallet)
    if (JSON.stringify(plan.pinnedWallet) !== JSON.stringify(wallet)) throw new Error('Plan must use the pinned Temple archive')
    for (const target of plan.targets) {
      for (const lane of ['stable', 'candidate'] as const) {
        const graph = target.graphs[lane]
        const directory = path.join(root, 'consumers', lane)
        if (graph.lockSha256 !== sha256(path.join(directory, 'package-lock.json')) ||
            graph.manifestSha256 !== sha256(path.join(directory, 'package.json'))) {
          throw new Error('Plan does not match the locked ' + lane + ' graph')
        }
      }
    }
    console.log(JSON.stringify({ plan, rows: releaseRows(plan) }, null, 2))
  } else if (command === 'evaluate' && manifest) {
    const { plan } = json(input)
    const declared = releasePlan.parse(plan)
    const entries = releaseEvidence.parse(json(manifest)).map(entry => {
      if (entry.status !== 'reported') return entry
      const directory = path.resolve(path.dirname(manifest), entry.directory)
      let canonical = directory
      try { canonical = realpathSync(directory) } catch { /* The verdict records missing reports per row. */ }
      return { ...entry, directory: canonical }
    })
    const verdict = releaseVerdict(declared, entries, entry => {
      const loaded = loadReport(entry.directory)
      if (entry.artifact && inside(entry.directory, entry.artifact) !== loaded.artifactPath) {
        throw new Error('Evidence reference does not match the runner artifact')
      }
      return loaded
    })
    console.log(JSON.stringify(verdict, null, 2))
    if (verdict.status !== 'passed') process.exitCode = 1
  } else throw new Error('Unknown release matrix command')
} catch (error) {
  console.error(String(error))
  process.exitCode = 2
}
