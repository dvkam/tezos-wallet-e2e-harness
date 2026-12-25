import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { crc32, deflateRawSync } from 'node:zlib'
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
        assert.ok(error.message.startsWith('Secret scan failed. '), name)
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

// A ZIP file built by hand, so a test can leave parts out. `listed` picks the entries its directory names.
function zip(entries: [name: string, content: string | Buffer][], { listed = entries.map((_, index) => index), descriptor = false, tail = Buffer.alloc(0) } = {}) {
  const locals: Buffer[] = []
  const directory: Buffer[] = []
  let offset = 0
  for (const [index, [name, content]] of entries.entries()) {
    const data = Buffer.from(content)
    const body = Buffer.concat([deflateRawSync(data), tail])
    const fields = Buffer.alloc(26)
    fields.writeUInt16LE(20, 0)
    fields.writeUInt16LE(descriptor ? 8 : 0, 2)
    fields.writeUInt16LE(8, 4)
    const sizes = Buffer.alloc(12)
    sizes.writeUInt32LE(crc32(data), 0)
    sizes.writeUInt32LE(body.length, 4)
    sizes.writeUInt32LE(data.length, 8)
    if (!descriptor) sizes.copy(fields, 10)
    fields.writeUInt16LE(Buffer.byteLength(name), 22)
    const local = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), fields, Buffer.from(name), body, ...(descriptor ? [Buffer.from('PK\x07\x08', 'latin1'), sizes] : [])])
    if (listed.includes(index)) {
      const entry = Buffer.alloc(46)
      entry.write('PK\x01\x02', 0, 'latin1')
      fields.copy(entry, 6)
      sizes.copy(entry, 16)
      entry.writeUInt32LE(offset, 42)
      directory.push(Buffer.concat([entry, Buffer.from(name)]))
    }
    locals.push(local)
    offset += local.length
  }
  const central = Buffer.concat(directory)
  const end = Buffer.alloc(22)
  end.write('PK\x05\x06', 0, 'latin1')
  end.writeUInt16LE(directory.length, 8)
  end.writeUInt16LE(directory.length, 10)
  end.writeUInt32LE(central.length, 12)
  end.writeUInt32LE(offset, 16)
  return { file: Buffer.concat([...locals, central, end]), directoryAt: offset }
}
// Shaped like secrets, but made up.
const shapes: [pattern: string, value: string][] = [
  ['tezos-secret-key', 'edsk' + '3'.repeat(50)], ['tezos-secret-key', 'edsk' + '3'.repeat(94)], ['tezos-encrypted-secret-key', 'edesk' + '3'.repeat(83)],
  ['github-token', 'ghp_' + 'A'.repeat(36)], ['github-token', 'github_pat_' + 'A'.repeat(82)], ['npm-token', 'npm_' + 'A'.repeat(36)],
  ['aws-access-key', 'AKIA' + 'A'.repeat(16)], ['slack-token', 'xoxb-' + '1'.repeat(24)], ['bearer-token', 'Bearer ' + 'a1'.repeat(20)]
]

test('every secret shape is found wherever a trace can write it', () => {
  const contexts: [name: string, write: (value: string) => string][] = [
    ['plain text', value => 'value ' + value + '\n'],
    ['JSON string', value => JSON.stringify({ value })],
    ['after a line break in a JSON string', value => JSON.stringify({ text: 'first line\n' + value })],
    ['trace header', value => JSON.stringify({ headers: [{ name: 'authorization', value }] })],
    ['URL', value => 'https://example.test/?q=' + encodeURIComponent(JSON.stringify({ value }))],
    ['after an underscore', value => 'secret_' + value]
  ]
  for (const [pattern, value] of shapes) for (const [name, write] of contexts) {
    const directory = runDirectory({ 'run.log': write(value) })
    try { assert.deepEqual(scanEvidence(directory.run), [{ file: 'run.log', pattern }], pattern + ', ' + name) } finally { directory.cleanup() }
  }
  const body = 'b3BlbnNzaC1rZXktdjEA'.repeat(5)
  for (const block of ['-----BEGIN PGP PRIVATE KEY BLOCK-----\nVersion: Test 1.0\n\n' + body, '-----BEGIN RSA PRIVATE KEY-----\r\nProc-Type: 4,ENCRYPTED\r\n\r\n' + body]) {
    const directory = runDirectory({ 'run.log': block, 'copy.json': JSON.stringify({ block }) })
    try { assert.deepEqual(scanEvidence(directory.run).map(finding => [finding.file, finding.pattern]), [['copy.json', 'private-key-block'], ['run.log', 'private-key-block']]) } finally { directory.cleanup() }
  }
  // A supplied value is also found as JSON and as a URL write it.
  const password = 'made "up" pass word'
  for (const text of [JSON.stringify({ password }), 'p=' + encodeURIComponent(password), 'p=' + encodeURIComponent(password).replaceAll('%20', '+')]) {
    const directory = runDirectory({ 'run.log': text })
    try { assert.deepEqual(scanEvidence(directory.run, [password]), [{ file: 'run.log', pattern: 'supplied-secret' }], text) } finally { directory.cleanup() }
  }
  // Part of a longer word, such as base64 data, is not a key.
  const data = runDirectory({ 'run.log': 'data:font/woff2;base64,AAAA' + shapes[0]![1] })
  try { assert.deepEqual(scanEvidence(data.run), []) } finally { data.cleanup() }
})

test('the relay session of a Beacon peer is counted and every other bearer token refused', () => {
  const session = (user: string, suffix = 'abcdefghijKLMNOPqrst_0AbC12') => 'syt_' + Buffer.from(user).toString('base64').replace(/=+$/, '') + '_' + suffix
  const header = (value: string) => JSON.stringify({ name: 'authorization', value: 'Bearer ' + value }) + '\n'
  const [first, second] = [session('0123456789abcdef'.repeat(4)), session('f'.repeat(64))]
  const relayed = runDirectory({ 'run.log': header(first) }, { 'trace.network': header(first) + header(second) + header(first), 'resources/login.json': JSON.stringify({ access_token: second }) })
  try {
    assert.deepEqual(scanEvidence(relayed.run), [])
    const { bundle } = createBundle(relayed.run, relayed.out)
    assert.equal(verifyBundle(bundle).secretScan.beaconSessions, 2)
    // A manifest that hides a session does not verify.
    const forged = Buffer.from(readFileSync(bundle).toString('latin1').replace('"beaconSessions": 2', '"beaconSessions": 1'), 'latin1')
    const file = path.join(relayed.out, sha256(forged) + '.tar')
    writeFileSync(file, forged)
    assert.throws(() => verifyBundle(file), /holds 2 Beacon relay sessions, its manifest counts 1/)
  } finally { relayed.cleanup() }
  const login = (value: string) => JSON.stringify({ access_token: value, device_id: 'x' })
  // A person's Matrix session, a longer value and another token next to an allowed one, in a header, a body, a body inside JSON and a URL.
  for (const text of [login('a1'.repeat(20)), JSON.stringify({ body: login('a1'.repeat(20)) }), 'https://relay.test/sync?access_token=' + 'a1'.repeat(20), login(session('someone')),
    header(session('someone')), header(session('Z'.repeat(64))), header(first + 'x'), header(first) + header('a1'.repeat(20))]) {
    const directory = runDirectory({ 'run.log': text })
    try { assert.deepEqual(scanEvidence(directory.run), [{ file: 'run.log', pattern: 'bearer-token' }], text) } finally { directory.cleanup() }
  }
})

test('a secret in a path is found and the path is not printed', () => {
  const token = shapes[3]![1]
  const directory = runDirectory({ ['notes-' + token + '.txt']: 'clean' })
  try {
    const [finding, ...others] = scanEvidence(directory.run)
    assert.deepEqual([finding!.pattern, others.length], ['github-token', 0])
    assert.throws(() => createBundle(directory.run, directory.out), (error: unknown) => error instanceof SecretsFound && !error.message.includes(token))
  } finally { directory.cleanup() }
})

test('a ZIP file that cannot be read in full stops the bundle', () => {
  const secret = shapes[0]![1]
  const good = zip([['a.txt', 'alpha'], ['b.txt', secret]])
  assert.deepEqual(zipEntries(good.file).map(entry => entry.data.toString()), ['alpha', secret])
  assert.deepEqual(zipEntries(zip([['a.txt', 'alpha'], ['b.txt', 'beta']], { descriptor: true }).file).map(entry => entry.data.toString()), ['alpha', 'beta'])
  const wrongSum = zip([['a.txt', 'alpha']])
  wrongSum.file.writeUInt32LE(1, wrongSum.directoryAt + 16)
  // A second compressed stream behind the first one, inside the recorded size.
  const stream = deflateRawSync(Buffer.from('alpha'))
  const hidden = zip([['a.txt', 'alpha']], { tail: deflateRawSync(Buffer.from(secret)) })
  assert.ok(hidden.file.includes(stream))
  const encrypted = zip([['a.txt', 'alpha']])
  encrypted.file.writeUInt16LE(1, encrypted.directoryAt + 8)
  const broken: [name: string, file: Buffer, expected: RegExp][] = [
    // What a trace writer that was killed leaves behind.
    ['no directory', good.file.subarray(0, good.directoryAt), /Incomplete ZIP file/],
    ['an entry its directory leaves out', zip([['a.txt', 'alpha'], ['b.txt', secret]], { listed: [0] }).file, /Unlisted data/],
    ['a first entry its directory leaves out', zip([['b.txt', secret], ['a.txt', 'alpha']], { listed: [1] }).file, /Unlisted data/],
    ['data before it', Buffer.concat([Buffer.from('junk'), good.file]), /ZIP/],
    ['data after it', Buffer.concat([good.file, Buffer.from('junk')]), /Incomplete ZIP file, or data after its end/],
    ['a wrong checksum', wrongSum.file, /Damaged ZIP entry 1/],
    ['a second stream behind an entry', hidden.file, /Damaged ZIP entry 1/],
    ['an encrypted entry', encrypted.file, /Encrypted ZIP entry 1/]
  ]
  for (const [name, file, expected] of broken) for (const target of ['trace.zip', 'trace.bin']) {
    const directory = runDirectory()
    try {
      writeFileSync(path.join(directory.run, target), file)
      assert.throws(() => createBundle(directory.run, directory.out), expected, name + ' in ' + target)
      assert.equal(existsSync(directory.out), false, name + ': something was written')
    } finally { directory.cleanup() }
  }
  const nested = runDirectory()
  try {
    writeFileSync(path.join(nested.run, 'outer.zip'), zip([['inner.zip', good.file]]).file)
    assert.deepEqual(scanEvidence(nested.run), [{ file: 'outer.zip', entry: 'inner.zip > b.txt', pattern: 'tezos-secret-key' }])
  } finally { nested.cleanup() }
})

test('the command never repeats what it reads from standard input', () => {
  const { run, root, cleanup } = runDirectory()
  const mnemonic = 'legal winner thank year wave sausage worth useful legal winner thank yellow'
  const create = (input: string, out: string) => spawnSync(process.execPath, ['scripts/evidence-bundle.ts', 'create', run, '--out', out], { input, encoding: 'utf8' })
  try {
    for (const input of [mnemonic, '["' + mnemonic, JSON.stringify({ mnemonic })]) {
      const refused = create(input, path.join(root, 'out'))
      assert.deepEqual([refused.status, refused.stdout, refused.stderr], [2, '', 'Error: Expected a JSON array of secret strings on standard input\n'])
    }
    const inside = create('', path.join(run, 'bundles'))
    assert.equal(inside.status, 2)
    assert.match(inside.stderr, /outside the run directory/)
    const created = create(JSON.stringify([mnemonic]), path.join(root, 'out'))
    assert.equal(created.status, 0, created.stderr)
    const verified = spawnSync(process.execPath, ['scripts/evidence-bundle.ts', 'verify', JSON.parse(created.stdout).bundle], { encoding: 'utf8' })
    assert.equal(verified.status, 0, verified.stderr)
    writeFileSync(path.join(run, 'run.log'), mnemonic)
    const leaked = create(JSON.stringify([mnemonic]), path.join(root, 'other'))
    assert.deepEqual([leaked.status, leaked.stderr.trim()], [1, 'Secret scan failed. supplied-secret in run.log'])
  } finally { cleanup() }
})

test('verify looks at the content and not only at what the manifest claims', () => {
  const { run, out, cleanup } = runDirectory()
  try {
    const original = readFileSync(createBundle(run, out).bundle)
    // Change bytes of equal length and every hash that covers them.
    const forge = (from: string, to: string, file: string) => {
      assert.equal(from.length, to.length)
      let bytes = Buffer.from(original)
      const content = spawnSync('tar', ['-xOf', '-', file], { input: original }).stdout
      const changed = Buffer.from(content.toString('latin1').replace(from, to), 'latin1')
      assert.notDeepEqual(changed, content)
      bytes = Buffer.from(bytes.toString('latin1').replace(content.toString('latin1'), changed.toString('latin1')).replace(sha256(content), sha256(changed)), 'latin1')
      const forged = path.join(out, sha256(bytes) + '.tar')
      writeFileSync(forged, bytes)
      return forged
    }
    assert.throws(() => verifyBundle(forge('"status":"workflow-passed-with-wallet-findings"', '"status":"workflow-passed-with-wallet-finding5"', 'result.json')), /names another run than result\.json/)
    writeFileSync(path.join(run, 'notes.txt'), 'x'.repeat(60))
    const second = readFileSync(createBundle(run, out).bundle)
    const secret = ('edsk' + '3'.repeat(50)).padEnd(60, ' ')
    const bytes = Buffer.from(second.toString('latin1').replace('x'.repeat(60), secret).replace(sha256(Buffer.from('x'.repeat(60))), sha256(Buffer.from(secret))), 'latin1')
    const forged = path.join(out, sha256(bytes) + '.tar')
    writeFileSync(forged, bytes)
    assert.throws(() => verifyBundle(forged), (error: unknown) => error instanceof SecretsFound && /tezos-secret-key in notes\.txt/.test(error.message))
    // A second manifest.json would replace the checked one when the archive is extracted.
    writeFileSync(path.join(run, 'manifesT.json'), '{}')
    const twice = Buffer.from(readFileSync(createBundle(run, out).bundle).toString('latin1').replaceAll('manifesT.json', 'manifest.json'), 'latin1')
    const header = twice.lastIndexOf('manifest.json')
    twice.write('        ', header + 148)
    twice.write(twice.subarray(header, header + 512).reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0') + '\0 ', header + 148)
    const doubled = path.join(out, sha256(twice) + '.tar')
    writeFileSync(doubled, twice)
    assert.throws(() => verifyBundle(doubled), /second manifest\.json/)
  } finally { cleanup() }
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
    assert.throws(() => zipEntries(Buffer.from('not a zip')), /Incomplete ZIP file/)
  } finally { cleanup() }
})
