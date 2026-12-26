import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { catalogue } from '../e2e/beacon/catalogue.ts'
import { mutations } from '../e2e/beacon/mutations.ts'
import { patches } from '../e2e/beacon/patches.ts'
import { localCheckIds, relayCheckIds } from '../e2e/beacon/run-checks.ts'
import { beaconLanes, compareWithConsumerPin, lanePackages, loadRemotePin, parseRemotePin, type BeaconLane } from '../e2e/beacon/support/lanes.ts'
import { knownToFail } from '../scripts/beacon-verdict.ts'

const read = (file: string) => JSON.parse(readFileSync(new URL('../' + file, import.meta.url), 'utf8'))
const released = ['historical', 'stable', 'candidate'] as const

test('the catalogue lists exactly the implemented checks, once each', () => {
  const implemented = [...localCheckIds, ...relayCheckIds]
  assert.equal(new Set(implemented).size, implemented.length)
  assert.deepEqual(catalogue.map(entry => entry.id).sort(), [...implemented].sort())
})

const lanes = ['historical', 'stable', 'candidate', 'remote'] as const
// A pattern may stand for a number that varies between runs, never for text.
const narrow = (problem: string | RegExp) => typeof problem === 'string' || !/\.[*+?{]|\[\^|\\[sSwWD]|\|/.test(problem.source)

test('every check must pass on the remote lane, or names the upstream fix it waits for', () => {
  for (const entry of catalogue) {
    const remote = entry.outcomes.remote
    if (entry.knownFailure) {
      // A known failure is a check that fails, or one that passes while a peer has an uncaught error.
      assert.ok(remote.status === 'fail' || (remote.status === 'pass' && remote.uncaught?.length), entry.id)
      assert.match(entry.knownFailure.pull, /^https:\/\/github\.com\/ecadlabs\/beacon-sdk-taquito-patches\/pull\/\d+$/, entry.id)
      assert.ok(entry.knownFailure.note.length > 60, entry.id + ' needs a note that says what fails')
    } else assert.deepEqual(remote, { status: 'pass' }, entry.id)
    // No released version is on record with an uncaught error: there it is always a finding.
    for (const lane of released) assert.equal(entry.outcomes[lane].uncaught, undefined, entry.id + ' on ' + lane)
    if (released.some(lane => entry.outcomes[lane].status !== 'fail')) assert.ok(entry.note && entry.note.length > 40, entry.id + ' needs a note')
    assert.ok(entry.claim.length > 30, entry.id)
  }
})

test('every recorded outcome that is not a pass carries its reason', () => {
  for (const entry of catalogue) {
    for (const lane of lanes) {
      const outcome = entry.outcomes[lane]
      if (outcome.status === 'fail') {
        assert.ok(outcome.problems.length > 0, entry.id + ' on ' + lane + ' names no problem')
        for (const problem of outcome.problems) {
          assert.ok(typeof problem === 'string' ? problem.length > 10 : problem.source.length > 10, entry.id + ' on ' + lane + ': a problem is too short to tell failures apart')
          assert.ok(narrow(problem), entry.id + ' on ' + lane + ': a pattern may only stand for numbers: ' + String(problem))
        }
      } else if (outcome.status === 'not-applicable') assert.match(outcome.detail, /^This version has no /, entry.id + ' on ' + lane)
      else if (outcome.status === 'timeout') assert.match(outcome.reason, /quadratic time/, entry.id + ' on ' + lane)
    }
    assert.ok(!['timeout', 'not-applicable'].includes(entry.outcomes.candidate.status), entry.id + ': 4.9.0 can run every check')
  }
  // Only the two serializer bounds are recorded as not finishing, and only on 4.8.x.
  assert.deepEqual(catalogue.filter(entry => lanes.some(lane => entry.outcomes[lane].status === 'timeout')).map(entry => entry.id), ['serializer.decode-bound', 'serializer.encode-bound'])
})

test('every security check fails or cannot finish on the newest release that can run it', () => {
  for (const entry of catalogue.filter(candidate => candidate.kind === 'security')) {
    assert.equal(entry.outcomes.candidate.status, 'fail', entry.id + ' does not show the problem on 4.9.0-ecad')
  }
})

test('the patch list is the 22 commits and each shipped commit is checked or explained', () => {
  assert.equal(patches.length, 22)
  assert.equal(new Set(patches.map(patch => patch.id)).size, 22)
  assert.equal(patches.at(-1)!.id, loadRemotePin().commit.slice(0, 8))
  const named = new Set(catalogue.flatMap(entry => entry.patches))
  for (const id of named) assert.ok(patches.some(patch => patch.id === id), 'unknown commit ' + id)
  for (const patch of patches) {
    const covered = named.has(patch.id)
    if (!patch.shipped) assert.ok(!covered && !patch.uncovered, patch.id + ' ships nothing and needs no check')
    else assert.ok(covered !== Boolean(patch.uncovered), patch.id + ' needs either a check or a reason')
  }
})

test('every check has a mutation control and every control targets known checks', () => {
  assert.equal(new Set(mutations.map(mutation => mutation.id)).size, mutations.length)
  for (const mutation of mutations) {
    assert.ok(mutation.kills.length > 0, mutation.id)
    assert.notEqual(mutation.find, mutation.replace, mutation.id)
    assert.match(mutation.file, /^dist\/cjs\/.+\.js$/, mutation.id)
    assert.ok(lanePackages.some(name => mutation.package === '@ecadlabs/' + name), mutation.id)
    assert.equal(new Set(mutation.kills.map(kill => kill.id)).size, mutation.kills.length, mutation.id)
    for (const kill of mutation.kills) {
      assert.ok(catalogue.some(entry => entry.id === kill.id), mutation.id + ' targets unknown check ' + kill.id)
      assert.ok(kill.problems.length > 0, mutation.id + ' does not say how ' + kill.id + ' must fail')
      for (const problem of kill.problems) assert.ok(narrow(problem), mutation.id + ': a pattern may only stand for numbers: ' + String(problem))
    }
  }
  for (const entry of catalogue) assert.ok(mutations.some(mutation => mutation.kills.some(kill => kill.id === entry.id)), entry.id + ' has no mutation control')
  // A check that is known to fail does so without any edit, so its control must also target a check that passes.
  const failing = knownToFail(catalogue)
  for (const mutation of mutations.filter(candidate => candidate.kills.some(kill => failing.includes(kill.id)))) {
    assert.ok(mutation.kills.some(kill => !failing.includes(kill.id)), mutation.id + ' targets known failures only')
  }
  assert.deepEqual(failing, ['wc.account-change.fast-answer', 'wc.account-change.dapp-offline'])
  assert.deepEqual(catalogue.filter(entry => entry.knownFailure).map(entry => entry.id), ['wc.account-change.fast-answer', 'wc.account-change.dapp-offline', 'wc.account-change.relay-refuses'])
})

test('the documentation names every commit and every check', () => {
  const page = readFileSync(new URL('../docs/beacon-patches.md', import.meta.url), 'utf8')
  for (const patch of patches) assert.ok(page.includes('`' + patch.id + '`'), 'docs/beacon-patches.md does not mention ' + patch.id)
  for (const entry of catalogue) assert.ok(page.includes('`' + entry.id + '`'), 'docs/beacon-patches.md does not mention ' + entry.id)
})

test('lane manifests install one exact Beacon version and lock every package by SHA-512', () => {
  const pin = loadRemotePin()
  for (const lane of Object.keys(beaconLanes) as BeaconLane[]) {
    const manifest = read('e2e/beacon/lanes/' + lane + '/package.json') as { dependencies: Record<string, string>; overrides: Record<string, unknown> }
    const lock = read('e2e/beacon/lanes/' + lane + '/package-lock.json') as { packages: Record<string, { version?: string; resolved?: string; integrity?: string }> }
    assert.deepEqual(Object.keys(manifest.dependencies).sort(), [...lanePackages.map(name => '@ecadlabs/' + name), 'fake-indexeddb'].sort())
    for (const name of lanePackages) {
      const file = 'ecadlabs-' + name + '-' + pin.version + '.tgz'
      const entry = lock.packages['node_modules/@ecadlabs/' + name]!
      assert.equal(entry.version, beaconLanes[lane])
      if (lane === 'remote') {
        assert.equal(manifest.dependencies['@ecadlabs/' + name], 'file:.remote-sdk/' + file)
        assert.equal(manifest.overrides['@ecadlabs/' + name], 'file:.remote-sdk/' + file)
        assert.equal(entry.resolved, 'file:.remote-sdk/' + file)
        assert.equal(entry.integrity, pin.tarballs[file])
      } else {
        assert.equal(manifest.dependencies['@ecadlabs/' + name], beaconLanes[lane])
        assert.match(entry.resolved!, /^https:\/\/registry\.npmjs\.org\/@ecadlabs\//)
      }
    }
    for (const [location, entry] of Object.entries(lock.packages)) {
      if (location) assert.match(entry.integrity ?? '', /^sha512-/, lane + ' ' + location)
    }
    assert.equal(Object.keys(lock.packages).filter(location => /beacon-core$/.test(location)).length, 1, lane + ' installs one beacon-core')
  }
})

test('the remote pin is validated field by field', () => {
  const pin = loadRemotePin()
  assert.equal(parseRemotePin(structuredClone(pin)).commit, pin.commit)
  const broken = (change: (copy: typeof pin) => void) => { const copy = structuredClone(pin); change(copy); return () => parseRemotePin(copy) }
  assert.throws(broken(copy => { copy.commit = copy.commit.slice(0, 12) }), /commit is missing or malformed/)
  assert.throws(broken(copy => { copy.repo = 'http://example.org/x/y' }), /repo is missing or malformed/)
  assert.throws(broken(copy => { copy.packages = copy.packages.slice(1) }), /packages must be/)
  assert.throws(broken(copy => { delete copy.tarballs[Object.keys(copy.tarballs)[0]!] }), /tarballs must name exactly/)
  assert.throws(broken(copy => { copy.tarballs[Object.keys(copy.tarballs)[0]!] = 'sha1-abc' }), /needs a SHA-512 integrity value/)
})

test('the suite pin is compared with the consumer remote lane', () => {
  const pin = loadRemotePin()
  const same = compareWithConsumerPin(pin, { commit: pin.commit, version: pin.version, tarballs: { ...pin.tarballs } })
  assert.deepEqual(same, { sameCommit: true, problems: [] })
  const name = Object.keys(pin.tarballs)[0]!
  const differentBytes = compareWithConsumerPin(pin, { commit: pin.commit, version: pin.version, tarballs: { [name]: 'sha512-other' } })
  assert.equal(differentBytes.sameCommit, true)
  assert.match(differentBytes.problems[0]!, new RegExp('^' + name.replaceAll('.', '\\.') + ' differs between'))
  const otherCommit = compareWithConsumerPin(pin, { commit: '1'.repeat(40), version: pin.version, tarballs: {} })
  assert.equal(otherCommit.sameCommit, false)
  assert.match(otherCommit.problems[0]!, /the consumer remote lane installs 1{40}$/)
})
