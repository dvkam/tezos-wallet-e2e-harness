import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createBundle, scanEvidence, SecretsFound, verifyBundle, zipEntries } from '../scripts/evidence-bundle.ts'

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const longName = 'artifacts/temple-Temple-stable-permission-signing-and-disconnect-repeat2/attachments/measurement-602b0443fa77b33382272ee170fc3bded3601d78.json'

// A run directory shaped like a real Temple lifecycle report, with a deflated trace archive.
function runDirectory(files: Record<string, string> = {}, trace: Record<string, string> = { 'trace.trace': '{"type":"before"}', 'resources/page.html': '<html>' + 'x'.repeat(5000) + '</html>' }) {
  const root = mkdtempSync(path.join(tmpdir(), 'evidence-'))
  const run = path.join(root, 'temple-lifecycle-TEST')
  const all: Record<string, string> = {
    'result.json': JSON.stringify({ status: 'workflow-passed-with-wallet-findings', runId: 'dc8410d8-0d90-45f9-964d-4b2029f50eb8', lane: 'candidate',
      scope: 'Temple lifecycle', harnessCommit: 'a'.repeat(40), sourceSha256: 'b'.repeat(64), startedAt: '2026-12-25T08:08:45.598Z', endedAt: '2026-12-25T08:13:13.221Z', temporaryWorkspace: '/tmp/x' }),
    'run.log': '[2026-12-25T08:08:45.606Z] Report directory\nnpm ci output\n',
    'artifacts/temple-attempt-0/measurement.json': '{"attempt":0}',
    [longName]: '{"attempt":2}',
    'empty.txt': '',
    ...files
  }
  for (const [name, content] of Object.entries(all)) {
    mkdirSync(path.dirname(path.join(run, name)), { recursive: true })
    writeFileSync(path.join(run, name), content)
  }
  const zip = path.join(run, 'artifacts/temple-attempt-0/trace.zip')
  const made = spawnSync('python3', ['-c', 'import json,sys,zipfile\nwith zipfile.ZipFile(sys.argv[1],"w",zipfile.ZIP_DEFLATED) as z:\n  [z.writestr(k,v) for k,v in json.load(sys.stdin).items()]', zip], { input: JSON.stringify(trace), encoding: 'utf8' })
  assert.equal(made.status, 0, made.stderr)
  return { root, run, out: path.join(root, 'bundles'), cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

test('a bundle is named after its bytes, lists every file hash and verifies', () => {
  const { run, out, cleanup } = runDirectory()
  try {
    const created = createBundle(run, out)
    assert.equal(path.basename(created.bundle), created.sha256 + '.tar')
    assert.equal(sha256(readFileSync(created.bundle)), created.sha256)
    assert.equal(created.files, 6)
    assert.deepEqual(created.run, { runId: 'dc8410d8-0d90-45f9-964d-4b2029f50eb8', status: 'workflow-passed-with-wallet-findings', lane: 'candidate',
      scope: 'Temple lifecycle', harnessCommit: 'a'.repeat(40), sourceSha256: 'b'.repeat(64), startedAt: '2026-12-25T08:08:45.598Z', endedAt: '2026-12-25T08:13:13.221Z' })
    const verified = verifyBundle(created.bundle)
    assert.deepEqual({ sha256: verified.sha256, files: verified.files, manifestSha256: verified.manifestSha256 },
      { sha256: created.sha256, files: 6, manifestSha256: created.manifestSha256 })
    assert.equal(verified.secretScan.status, 'passed')
    // GNU tar reads the archive and gives back the same bytes, long path included.
    const listed = spawnSync('tar', ['-tf', created.bundle], { encoding: 'utf8' })
    assert.equal(listed.status, 0, listed.stderr)
    // Files follow the manifest in byte order of their paths.
    assert.deepEqual(listed.stdout.trim().split('\n'), ['manifest.json', longName, 'artifacts/temple-attempt-0/measurement.json', 'artifacts/temple-attempt-0/trace.zip', 'empty.txt', 'result.json', 'run.log'])
    const extracted = spawnSync('tar', ['-xOf', created.bundle, longName], { encoding: 'utf8' })
    assert.equal(extracted.stdout, '{"attempt":2}')
    const manifest = JSON.parse(spawnSync('tar', ['-xOf', created.bundle, 'manifest.json'], { encoding: 'utf8' }).stdout)
    assert.deepEqual(manifest.files.find((file: { path: string }) => file.path === 'run.log'),
      { path: 'run.log', sha256: sha256(readFileSync(path.join(run, 'run.log'))), bytes: readFileSync(path.join(run, 'run.log')).length })
  } finally { cleanup() }
})

test('the same run gives the same bundle and any change gives another', () => {
  const first = runDirectory()
  const second = runDirectory()
  try {
    const a = createBundle(first.run, first.out)
    const b = createBundle(second.run, second.out)
    assert.equal(a.sha256, b.sha256)
    assert.equal(createBundle(first.run, first.out).sha256, a.sha256)
    writeFileSync(path.join(second.run, 'run.log'), readFileSync(path.join(second.run, 'run.log'), 'utf8') + 'one more line\n')
    assert.notEqual(createBundle(second.run, second.out).sha256, a.sha256)
  } finally { first.cleanup(); second.cleanup() }
})

test('a secret anywhere in the run stops the bundle and is never printed', () => {
  const mnemonic = 'legal winner thank year wave sausage worth useful legal winner thank yellow'
  const key = 'edsk' + '3'.repeat(50)
  const cases: [string, ReturnType<typeof runDirectory>, string[], { file: string; entry?: string; pattern: string }[]][] = [
    ['supplied secret in the log', runDirectory({ 'run.log': 'fill("' + mnemonic + '")' }), [mnemonic], [{ file: 'run.log', pattern: 'supplied-secret' }]],
    ['supplied secret inside a deflated trace entry', runDirectory({}, { 'resources/snapshot.html': '<input value="' + mnemonic + '">' }), [mnemonic],
      [{ file: 'artifacts/temple-attempt-0/trace.zip', entry: 'resources/snapshot.html', pattern: 'supplied-secret' }]],
    ['secret key shape without a supplied list', runDirectory({ 'artifacts/temple-attempt-0/measurement.json': '{"leak":"' + key + '"}' }), [],
      [{ file: 'artifacts/temple-attempt-0/measurement.json', pattern: 'tezos-secret-key' }]],
    ['token and key block shapes', runDirectory({ 'run.log': 'gho_' + 'A'.repeat(36) + '\n-----BEGIN OPENSSH PRIVATE KEY-----\n' + 'b3BlbnNzaC1rZXktdjEA'.repeat(5) + '\n' }), [],
      [{ file: 'run.log', pattern: 'private-key-block' }, { file: 'run.log', pattern: 'github-token' }]]
  ]
  for (const [name, directory, secrets, expected] of cases) {
    try {
      assert.deepEqual(scanEvidence(directory.run, secrets), expected, name)
      assert.throws(() => createBundle(directory.run, directory.out, secrets), (error: unknown) => {
        assert.ok(error instanceof SecretsFound, name)
        assert.ok(error.message.startsWith('Secret scan failed. No bundle was written. '), name)
        assert.equal(error.message.includes(mnemonic) || error.message.includes(key), false, name)
        return true
      })
      assert.equal(existsSync(directory.out), false, name + ': something was written')
    } finally { directory.cleanup() }
  }
  // Public values that only look close are not secrets: an address, a public key, a signature, a key header without a body.
  const clean = runDirectory({ 'run.log': 'tz1VQA4RP4fLjEEMW2FR4pE9kAg5abb5h5GL edpku4US3ZykcZifjzSGFCmFr3zRgCKndE82estE4irj4d5oqDNDvf ' +
    'edsigu4QgRjMBRfXuoMVfXDpM8uoQcBaNnjRzeAwpbNCAsKjBKkMrFu6WLud8dATuCmffABZJdT8VvnNbUFWtR2bVuty9mSPN7k "-----BEGIN PRIVATE KEY-----" edskip' })
  try { assert.deepEqual(scanEvidence(clean.run, ['']), []) } finally { clean.cleanup() }
})

test('verify refuses a renamed, altered, extended or reordered archive', () => {
  const { run, out, cleanup } = runDirectory()
  try {
    const created = createBundle(run, out)
    const original = readFileSync(created.bundle)
    const renamed = path.join(out, 'f'.repeat(64) + '.tar')
    writeFileSync(renamed, original)
    assert.throws(() => verifyBundle(renamed), /archive bytes do not match its name/)
    // An attacker who also renames the file to its new digest still fails on the manifest.
    const rehash = (bytes: Buffer) => { const file = path.join(out, sha256(bytes) + '.tar'); writeFileSync(file, bytes); return file }
    const flipped = Buffer.from(original)
    const position = original.indexOf('npm ci output')
    flipped[position] = flipped[position]! ^ 1
    assert.throws(() => verifyBundle(rehash(flipped)), /File does not match its manifest hash: run\.log/)
    // The first file entry after the manifest, header and data blocks.
    const blocks = (size: number) => Math.ceil(size / 512) * 512
    const second = 512 + blocks(Number.parseInt(original.toString('utf8', 124, 135), 8))
    const entry = original.subarray(second, second + 512 + blocks(Number.parseInt(original.toString('utf8', second + 124, second + 135), 8)))
    const appended = Buffer.concat([original.subarray(0, original.length - 1024), entry, Buffer.alloc(1024)])
    assert.throws(() => verifyBundle(rehash(appended)), /archive holds 7 files, its manifest lists 6/)
    const removed = Buffer.concat([original.subarray(0, second), original.subarray(second + entry.length)])
    assert.throws(() => verifyBundle(rehash(removed)), /archive holds 5 files, its manifest lists 6/)
    const touched = Buffer.from(original)
    touched.write('00000000001\0', second + 136)
    assert.throws(() => verifyBundle(rehash(touched)), /Unexpected archive entry at byte/)
    assert.throws(() => verifyBundle(rehash(original.subarray(0, original.length - 512))), /Unexpected data after the archive end|no end marker/)
    assert.equal(verifyBundle(created.bundle).sha256, created.sha256)
  } finally { cleanup() }
})

test('a bundle holds only regular files from inside the run directory', () => {
  const { run, out, root, cleanup } = runDirectory()
  try {
    writeFileSync(path.join(root, 'outside.txt'), 'not part of the run')
    symlinkSync(path.join(root, 'outside.txt'), path.join(run, 'link.txt'))
    assert.throws(() => createBundle(run, out), /Evidence must be regular files: link\.txt/)
    rmSync(path.join(run, 'link.txt'))
    renameSync(path.join(run, 'result.json'), path.join(root, 'result.json'))
    assert.throws(() => createBundle(run, out), /no result\.json/)
    renameSync(path.join(root, 'result.json'), path.join(run, 'result.json'))
    const deep = 'a'.repeat(120) + '/' + 'b'.repeat(101)
    mkdirSync(path.join(run, 'a'.repeat(120)))
    writeFileSync(path.join(run, deep), 'x')
    assert.throws(() => createBundle(run, out), /Path too long for the archive/)
    assert.equal(existsSync(out) ? readdirSync(out).length : 0, 0)
  } finally { cleanup() }
})

test('the ZIP reader returns stored and deflated entries', () => {
  const { run, cleanup } = runDirectory({}, { 'a.txt': 'alpha', 'dir/b.txt': 'beta'.repeat(1000) })
  try {
    const entries = zipEntries(readFileSync(path.join(run, 'artifacts/temple-attempt-0/trace.zip')))
    assert.deepEqual(entries?.map(entry => [entry.name, entry.data.toString()]), [['a.txt', 'alpha'], ['dir/b.txt', 'beta'.repeat(1000)]])
    assert.equal(zipEntries(Buffer.from('not a zip')), undefined)
  } finally { cleanup() }
})
