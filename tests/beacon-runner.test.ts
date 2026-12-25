import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { catalogue } from '../e2e/beacon/catalogue.ts'
import { summarisePeers, type Environment, type Tls } from '../e2e/beacon/checks/scenario.ts'
import { localOutcome, runRelayCheck } from '../e2e/beacon/run-checks.ts'
import { installedBeaconProblems, lanePackages, loadRemotePin, remotePackageProblems } from '../e2e/beacon/support/lanes.ts'
import { describeUncaught } from '../e2e/beacon/support/uncaught.ts'
import { applyMutation, parseBeaconArgs, sourceState, withMutatedFile } from '../scripts/run-beacon.ts'

const scratch = () => mkdtemp(path.join(os.tmpdir(), 'beacon-runner-test-'))
const noTls: Tls = { key: '', cert: '', certPath: '' }

test('runner arguments name one mode, one lane and known checks', () => {
  assert.deepEqual(parseBeaconArgs(['acquire']), { mode: 'acquire' })
  assert.deepEqual(parseBeaconArgs(['regression', '--lane', 'remote']), { mode: 'regression', lane: 'remote', only: undefined, noMutations: false })
  assert.deepEqual(parseBeaconArgs(['regression', '--lane', 'stable', '--only', 'serializer.wire-format', '--no-mutations']),
    { mode: 'regression', lane: 'stable', only: ['serializer.wire-format'], noMutations: true })
  assert.throws(() => parseBeaconArgs(['regression']), /Use --lane/)
  assert.throws(() => parseBeaconArgs(['regression', '--lane', 'nightly']), /Unknown or incomplete option: --lane/)
  assert.throws(() => parseBeaconArgs(['regression', '--lane', 'remote', '--only', 'nope']), /Unknown check: nope/)
  assert.throws(() => parseBeaconArgs(['acquire', 'now']), /Use: run-beacon.ts/)
  assert.throws(() => parseBeaconArgs([]), /Use: run-beacon.ts/)
})

test('a mutation applies only when its text occurs the expected number of times', () => {
  assert.deepEqual(applyMutation('if (ok) { run() }', { find: 'if (ok) {', replace: 'if (false) {' }, 'pkg/file.js'), { applied: true, text: 'if (false) { run() }' })
  assert.deepEqual(applyMutation('a; a;', { find: 'a;', replace: 'b;', count: 2 }, 'pkg/file.js'), { applied: true, text: 'b; b;' })
  assert.deepEqual(applyMutation('a; a;', { find: 'a;', replace: 'b;' }, 'pkg/file.js'), { applied: false, detail: 'pkg/file.js contains the expected text 2 times, not 1' })
  assert.deepEqual(applyMutation('refactored', { find: 'if (ok) {', replace: 'if (false) {' }, 'pkg/file.js'), { applied: false, detail: 'pkg/file.js contains the expected text 0 times, not 1' })
})

test('a mutated file is edited for the action only and restored afterwards, also after a failure', async () => {
  const directory = await scratch()
  const file = path.join(directory, 'module.js')
  try {
    await writeFile(file, 'const limit = 2;')
    const mutation = { find: 'const limit = 2;', replace: 'const limit = 6;' }
    const done = await withMutatedFile(file, mutation, 'module.js', () => readFile(file, 'utf8'))
    assert.deepEqual(done, { applied: true, value: 'const limit = 6;' })
    assert.equal(await readFile(file, 'utf8'), 'const limit = 2;')
    await assert.rejects(withMutatedFile(file, mutation, 'module.js', async () => { throw new Error('the checks crashed') }), /the checks crashed/)
    assert.equal(await readFile(file, 'utf8'), 'const limit = 2;')
    let ran = false
    const stale = await withMutatedFile(file, { find: 'const limit = 3;', replace: 'x' }, 'module.js', async () => { ran = true })
    assert.deepEqual(stale, { applied: false, detail: 'module.js contains the expected text 0 times, not 1' })
    assert.equal(ran, false)
    assert.equal(await readFile(file, 'utf8'), 'const limit = 2;')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('the source is dirty for any change except a linked node_modules', () => {
  const git = (status: string) => (...args: string[]) => args[0] === 'status' ? status : 'abc123'
  assert.deepEqual(sourceState(git('')), { harnessCommit: 'abc123', dirtySource: false })
  assert.deepEqual(sourceState(git('?? node_modules')), { harnessCommit: 'abc123', dirtySource: false })
  assert.deepEqual(sourceState(git('?? node_modules/')), { harnessCommit: 'abc123', dirtySource: false })
  assert.equal(sourceState(git(' M scripts/run-beacon.ts')).dirtySource, true)
  assert.equal(sourceState(git('?? node_modules\n?? e2e/beacon/new.ts')).dirtySource, true)
  assert.equal(sourceState(git('?? node_modules_copy')).dirtySource, true)
  assert.deepEqual(sourceState(() => undefined), { harnessCommit: undefined, dirtySource: false })
})

test('a local check process without a result is an error, and only a kill by the time limit is a timeout', () => {
  assert.deepEqual(localOutcome('noise\n{"status":"fail","detail":"a pong is accepted","observed":{"n":1}}\n', undefined, '', 1000), { status: 'fail', detail: 'a pong is accepted', observed: { n: 1 } })
  assert.deepEqual(localOutcome('{"status":"pass","detail":"ok"}', undefined, '', 1000), { status: 'pass', detail: 'ok' })
  assert.deepEqual(localOutcome('{"status":"error","detail":"The check threw: x"}', undefined, '', 1000), { status: 'error', detail: 'The check threw: x' })
  assert.deepEqual(localOutcome('', { killed: true, signal: 'SIGKILL', message: 'killed' }, '', 1000), { status: 'timeout', detail: 'The check did not finish within 1000 ms' })
  assert.deepEqual(localOutcome('', { killed: false, message: 'Command failed: exit 1' }, 'TypeError', 1000), { status: 'error', detail: 'The check process produced no result: Command failed: exit 1' })
  assert.deepEqual(localOutcome('', undefined, 'nothing printed', 1000), { status: 'error', detail: 'The check process produced no result: nothing printed' })
  // A result the runner cannot read is not a pass.
  assert.equal(localOutcome('{"status":"passed","detail":"ok"}', undefined, '', 1000).status, 'error')
  assert.equal(localOutcome('{"status":"pass"}', undefined, '', 1000).status, 'error')
})

test('a relay check that throws or loses a peer is an error, one that does not finish is a timeout, and none is a pass', async () => {
  const root = await scratch()
  const lanes = { dapp: root, wallet: root }
  try {
    const thrown = await runRelayCheck({ id: 'throws', run: async () => { throw new Error('Peer exited with code 1') } }, lanes, noTls, root)
    assert.equal(thrown.status, 'error')
    assert.equal(thrown.detail, 'The check threw: Peer exited with code 1')
    const stuck = await runRelayCheck({ id: 'never-ends', timeoutMs: 40, run: () => new Promise(() => undefined) }, lanes, noTls, root)
    assert.equal(stuck.status, 'timeout')
    assert.equal(stuck.detail, 'The check did not finish within 40 ms')
    const failed = await runRelayCheck({ id: 'fails', run: async () => ({ status: 'fail', detail: 'client requests use r0' }) }, lanes, noTls, root)
    assert.deepEqual({ id: failed.id, status: failed.status, detail: failed.detail }, { id: 'fails', status: 'fail', detail: 'client requests use r0' })
    const withDeadPeer = await runRelayCheck({
      id: 'loses-a-peer',
      run: async (environment: Environment) => {
        const peer = { refused: [], uncaught: [], died: () => 'exited with code 1' };
        (environment as unknown as { peers: { name: string; peer: unknown }[] }).peers.push({ name: 'Wallet', peer })
        return { status: 'pass', detail: 'Nothing was asked of the wallet again' }
      }
    }, lanes, noTls, root)
    assert.equal(withDeadPeer.status, 'error')
    assert.equal(withDeadPeer.detail, 'A peer died during the check: Wallet exited with code 1. The check had concluded: pass (Nothing was asked of the wallet again)')
    let closed = false
    await runRelayCheck({
      id: 'closes',
      run: async (environment: Environment) => { (environment as unknown as { closers: (() => Promise<void>)[] }).closers.push(async () => { closed = true }); throw new Error('x') }
    }, lanes, noTls, root)
    assert.equal(closed, true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('refused hosts and uncaught errors of the peers are collected by name', () => {
  assert.deepEqual(summarisePeers([]), { refusedHosts: [], peerErrors: [], deadPeers: [] })
  assert.deepEqual(summarisePeers([
    { name: 'Wallet', refused: [{ host: 'verify.walletconnect.org', port: 443 }, { host: 'verify.walletconnect.org', port: 443 }], uncaught: [] },
    { name: 'dApp', refused: [{ host: 'pulse.walletconnect.org', port: 443 }, { host: 'relay.example' }], uncaught: ['unhandled rejection: TypeError: x'] }
  ]), {
    refusedHosts: ['pulse.walletconnect.org:443', 'relay.example', 'verify.walletconnect.org:443'],
    peerErrors: ['dApp: unhandled rejection: TypeError: x'],
    deadPeers: []
  })
  assert.deepEqual(summarisePeers([{ name: 'Wallet', refused: [], uncaught: [], died: 'was ended by SIGSEGV' }, { name: 'dApp', refused: [], uncaught: [], died: undefined }]).deadPeers, ['Wallet was ended by SIGSEGV'])
})

test('an uncaught error is reported with its text and the package file that created it', () => {
  const timeout = Object.assign(new Error(''), {
    stack: 'Error\n    at Timeout._onTimeout (/tmp/beacon-suite-a1B2c3/beacon-lane-remote-Zz5V0d/node_modules/@walletconnect/utils/dist/index.cjs.js:1:4832)\n    at listOnTimeout (node:internal/timers:685:17)'
  })
  assert.equal(describeUncaught('unhandled rejection', timeout), 'unhandled rejection: Error: (from @walletconnect/utils/dist/index.cjs.js:1:4832)')
  // The first frame inside a package counts, wherever the installation lives.
  const nested = Object.assign(new TypeError('x is not\n  a function'), {
    stack: 'TypeError: x is not\n  a function\n    at run (node:internal/x:1:1)\n    at WalletClient.send (/home/u/lane/node_modules/@ecadlabs/beacon-wallet/dist/cjs/client/WalletClient.js:90:21)\n    at other (/home/u/lane/node_modules/b/index.js:1:1)'
  })
  assert.equal(describeUncaught('uncaught exception', nested), 'uncaught exception: TypeError: x is not a function (from @ecadlabs/beacon-wallet/dist/cjs/client/WalletClient.js:90:21)')
  const network = Object.assign(new TypeError('fetch failed'), { stack: 'TypeError: fetch failed' })
  assert.equal(describeUncaught('unhandled rejection', network), 'unhandled rejection: TypeError: fetch failed')
  assert.equal(describeUncaught('unhandled rejection', 'plain text'), 'unhandled rejection: plain text')
  assert.equal(describeUncaught('unhandled rejection', { errcode: 'M_UNKNOWN_TOKEN' }), 'unhandled rejection: {"errcode":"M_UNKNOWN_TOKEN"}')
  assert.equal(describeUncaught('unhandled rejection', undefined), 'unhandled rejection: undefined')
})

test('an installation with another Beacon version, a missing package or a second copy is refused', () => {
  const good = lanePackages.map(name => ({ name: '@ecadlabs/' + name, version: '4.9.0-ecad' }))
  assert.deepEqual(installedBeaconProblems('candidate', good), [])
  assert.deepEqual(installedBeaconProblems('remote', good), [])
  assert.match(installedBeaconProblems('stable', good)[0]!, /^Lane stable installed @ecadlabs\/beacon-core@4\.9\.0-ecad, .* instead of 4\.8\.5-ecad$/)
  const mixed = good.map((pkg, index) => index === 0 ? { ...pkg, version: '4.8.5-ecad' } : pkg)
  assert.deepEqual(installedBeaconProblems('candidate', mixed), ['Lane candidate installed @ecadlabs/beacon-core@4.8.5-ecad instead of 4.9.0-ecad'])
  assert.match(installedBeaconProblems('candidate', good.slice(1))[0]!, /instead of one copy of each of @ecadlabs\/beacon-core,/)
  assert.match(installedBeaconProblems('candidate', [...good, good[0]!])[0]!, /instead of one copy of each of/)
})

test('remote tarballs that are missing or differ from the pin are named', async () => {
  const pin = loadRemotePin()
  const directory = await scratch()
  try {
    const names = Object.keys(pin.tarballs)
    assert.equal(remotePackageProblems(pin, directory).length, names.length)
    assert.equal(remotePackageProblems(pin, directory)[0], names[0] + ' is missing from ' + directory)
    const bytes = Buffer.from('not the pinned tarball')
    await writeFile(path.join(directory, names[0]!), bytes)
    const actual = 'sha512-' + createHash('sha512').update(bytes).digest('base64')
    assert.equal(remotePackageProblems(pin, directory)[0], names[0] + ' has ' + actual + ', the pin says ' + pin.tarballs[names[0]!])
    const matching = { ...pin, packages: ['beacon-core'], tarballs: { [names[0]!]: actual } }
    assert.deepEqual(remotePackageProblems(matching, directory), [])
    assert.deepEqual(await readdir(directory), [names[0]])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('the outcome table in the documentation is the catalogue', async () => {
  const page = await readFile(new URL('../docs/beacon-patches.md', import.meta.url), 'utf8')
  const rows = new Map([...page.matchAll(/^\| `([a-z0-9.-]+)` \| ([^|]+) \| ([^|]+) \| ([^|]+) \| ([^|]+) \|$/gm)].map(match => [match[1]!, match.slice(2, 6).map(cell => cell.trim())]))
  const word = { pass: 'pass', fail: 'fail', timeout: 'timeout', 'not-applicable': 'not applicable' } as const
  for (const entry of catalogue) {
    const expected = (['historical', 'stable', 'candidate', 'remote'] as const).map(lane => word[entry.outcomes[lane].status] + (lane === 'remote' && entry.knownFailure ? ', known' : ''))
    assert.deepEqual(rows.get(entry.id), expected, entry.id)
  }
  assert.equal(rows.size, catalogue.length)
})

test('a run that cannot install its lane ends as failed with exit code 1 and leaves no scratch files', async () => {
  const sourceRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
  const directory = await scratch()
  try {
    // No npm on the path: the install fails before any network access.
    const run = spawnSync(process.execPath, ['scripts/run-beacon.ts', 'regression', '--lane', 'stable'], {
      cwd: sourceRoot, env: { ...process.env, PATH: directory, TMPDIR: directory }, encoding: 'utf8', timeout: 60_000
    })
    const report = /^Report directory: (.+)$/m.exec(run.stdout)?.[1]
    assert.ok(report, run.stdout + run.stderr)
    try {
      assert.equal(run.status, 1, run.stdout + run.stderr)
      assert.match(run.stdout, /^failed, exit 1$/m)
      const result = JSON.parse(await readFile(path.join(report, 'result.json'), 'utf8')) as { status: string; error: string; lane: string }
      assert.equal(result.status, 'failed')
      assert.equal(result.lane, 'stable')
      assert.match(result.error, /spawn npm ENOENT/)
      assert.deepEqual(await readdir(directory), [])
    } finally {
      await rm(report, { recursive: true, force: true })
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
