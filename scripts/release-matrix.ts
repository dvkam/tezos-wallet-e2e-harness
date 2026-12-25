import { createHash } from 'node:crypto'
import { readFileSync, realpathSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { isDesktopWallet } from '../lib/desktop-wallets.ts'
import { adapterWallet, installedGraphSha256, releaseEvidence, releasePlan, releaseRows, releaseVerdict } from './release-verdict.ts'

const root = fileURLToPath(new URL('../', import.meta.url))
const digest = (contents: string | Buffer) => createHash('sha256').update(contents).digest('hex')
const sha256 = (file: string) => digest(readFileSync(file))
function rawJson(file: string) {
  const stats = statSync(file)
  if (!stats.isFile() || stats.size > 8 * 1024 * 1024) throw new Error('Expected a JSON file of at most 8 MiB')
  const raw = readFileSync(file)
  try { return { contents: JSON.parse(raw.toString('utf8')), sha256: digest(raw) } }
  catch { throw new Error('Unable to read a valid JSON evidence file: ' + path.basename(file)) }
}
const json = (file: string) => rawJson(file).contents

export function adapterSourceHashes(file: string, readConfig: (name: string) => Buffer) {
  const { contents, sha256 } = rawJson(file)
  const files = z.record(z.string().min(1), releasePlan.shape.sourceSha256).parse(contents)
  const serialize = (values: typeof files) => JSON.stringify(Object.fromEntries(Object.entries(values).sort()), null, 2) + '\n'
  if (digest(serialize(files)) !== sha256) throw new Error('Expected an unmodified consumer source-files.json')
  return Object.fromEntries(adapterWallet.options.map(wallet => {
    const config = 'playwright.' + (wallet === 'kukai' ? 'kukai' : 'desktop') + '.config.ts'
    if (Object.hasOwn(files, config)) throw new Error('Use source-files.json from consumer:check, not an adapter run')
    return [wallet, digest(serialize({ ...files, [config]: digest(readConfig(config)) }))]
  }))
}
function inside(directory: string, file: string) {
  const resolved = realpathSync(path.join(directory, file))
  const relative = path.relative(directory, resolved)
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    throw new Error('Evidence must stay inside its run directory')
  }
  return resolved
}
const singleArtifacts: Record<string, { prefix: string, file: string }> = {
  'Temple requests': { prefix: 'temple-requests-', file: 'requests.json' },
  'Temple shadownet-network': { prefix: 'temple-shadownet-', file: 'shadownet.json' },
  'Temple network': { prefix: 'temple-sandbox-', file: 'sandbox.json' },
  'Temple transfer': { prefix: 'temple-sandbox-', file: 'sandbox.json' }
}

export function loadReport(directory: string) {
  const result = json(inside(directory, 'result.json'))
  const graph = json(inside(directory, 'installed-graph.json'))
  if (sha256(inside(directory, 'source-files.json')) !== result.sourceSha256 ||
      sha256(inside(directory, 'package-lock.json')) !== graph.lockSha256 ||
      sha256(inside(directory, 'package.json')) !== graph.manifestSha256) {
    throw new Error('Saved source or lock evidence does not match the runner report')
  }
  const adapter = adapterWallet.safeParse(result.wallet)
  if (result.scope === 'Temple lifecycle' || (adapter.success && result.stage === 'lifecycle')) {
    const wallet = adapter.success ? adapter.data : 'temple'
    const artifacts = inside(directory, 'artifacts')
    const candidates = readdirSync(artifacts, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && entry.name.startsWith(wallet + '-'))
      .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
    if (candidates.length !== 3) throw new Error('Expected three lifecycle runner evidence directories')
    const artifactFile = (name: string, file: string) => inside(directory, path.join('artifacts', name, file))
    const artifact = candidates.map(entry => json(artifactFile(entry.name, 'measurement.json')))
    const kukaiManifests = wallet === 'kukai' ? candidates.map(entry => rawJson(artifactFile(entry.name, 'artifact.json'))) : undefined
    return { result, graph, artifact, kukaiManifests }
  }
  if (adapter.success && isDesktopWallet(adapter.data) && result.stage === 'transfer') {
    // A desktop wallet Tezbox transfer keeps one raw measurement, written by <wallet>-tezbox.spec.ts.
    const artifacts = inside(directory, 'artifacts')
    const candidates = readdirSync(artifacts, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && entry.name.startsWith(adapter.data + '-tezbox-'))
    const [candidate] = candidates
    if (!candidate || candidates.length !== 1) throw new Error('Expected one Tezbox transfer evidence directory')
    const artifactPath = inside(directory, path.join('artifacts', candidate.name, 'measurement.json'))
    return { result, graph, artifact: [json(artifactPath)], artifactPath }
  }
  const scope: unknown = result.scope
  const single = typeof scope === 'string' ? singleArtifacts[scope] : undefined
  if (!single) return { result, graph }
  const artifacts = inside(directory, 'artifacts')
  const candidates = readdirSync(artifacts, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && entry.name.startsWith(single.prefix))
  const [candidate] = candidates
  if (!candidate || candidates.length !== 1) throw new Error('Expected one runner evidence directory')
  const artifactPath = inside(directory, path.join('artifacts', candidate.name, single.file))
  return { result, graph, artifact: json(artifactPath), artifactPath }
}

function isMainModule() {
  if (!process.argv[1]) return false
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)) }
  catch { return false }
}

if (isMainModule()) {
  const [command, input, manifest, ...rest] = process.argv.slice(2)
  try {
    if (!input || rest.length || (command === 'evaluate' ? !manifest : manifest)) {
      throw new Error('Use declare PLAN.json, graph-hash installed-graph.json, adapter-source-hashes source-files.json, or evaluate PLAN.json EVIDENCE.json')
    }
    if (command === 'graph-hash') {
      console.log(installedGraphSha256(json(input).packages))
    } else if (command === 'adapter-source-hashes') {
      console.log(JSON.stringify(adapterSourceHashes(input, name => readFileSync(path.join(root, name))), null, 2))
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
        if (entry.artifact && (!loaded.artifactPath || inside(entry.directory, entry.artifact) !== loaded.artifactPath)) {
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
}
