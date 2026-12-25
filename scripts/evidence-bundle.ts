import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { inflateRawSync } from 'node:zlib'

// A local, content-addressed archive of one run directory.
//   node scripts/evidence-bundle.ts create reports/<run> [--out <directory>]   secrets as a JSON array on standard input
//   node scripts/evidence-bundle.ts verify <directory>/<sha256>.tar
// The archive is named after the SHA-256 of its bytes and starts with a manifest of every file's
// hash. The same run directory always gives the same archive. Nothing is uploaded.

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

// Secret shapes that must never reach a bundle. Supplied secrets are matched as exact bytes.
const patterns: [name: string, pattern: RegExp][] = [
  ['tezos-secret-key', /\b(?:edsk|spsk|p2sk)[1-9A-HJ-NP-Za-km-z]{50,94}\b/],
  ['tezos-encrypted-secret-key', /\b(?:edesk|spesk|p2esk)[1-9A-HJ-NP-Za-km-z]{80,}\b/],
  ['private-key-block', /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----(?:\s|\\[rn])+(?:[A-Za-z0-9+/=]|\s|\\[rn]){64,}/],
  ['github-token', /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})\b/],
  ['npm-token', /\bnpm_[A-Za-z0-9]{36}\b/],
  ['aws-access-key', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['slack-token', /\bxox[abprs]-[A-Za-z0-9-]{20,}\b/],
  ['bearer-token', /\bAuthorization: Bearer [A-Za-z0-9._~+/-]{20,}/i]
]
export const secretPatternNames = patterns.map(([name]) => name)

// Entries of a ZIP file, such as a Playwright trace. Stored and deflated entries only.
export function zipEntries(bytes: Buffer): { name: string; data: Buffer }[] | undefined {
  const end = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  if (end < 0) return undefined
  const count = bytes.readUInt16LE(end + 10)
  let offset = bytes.readUInt32LE(end + 16)
  if (count === 0xffff || offset === 0xffffffff) throw new Error('ZIP64 archives are not supported')
  const entries = []
  for (let index = 0; index < count; index++) {
    if (bytes.readUInt32LE(offset) !== 0x02014b50) throw new Error('Damaged ZIP central directory')
    const method = bytes.readUInt16LE(offset + 10)
    const compressed = bytes.readUInt32LE(offset + 20)
    const nameLength = bytes.readUInt16LE(offset + 28)
    const local = bytes.readUInt32LE(offset + 42)
    const name = bytes.toString('utf8', offset + 46, offset + 46 + nameLength)
    offset += 46 + nameLength + bytes.readUInt16LE(offset + 30) + bytes.readUInt16LE(offset + 32)
    if (bytes.readUInt32LE(local) !== 0x04034b50) throw new Error('Damaged ZIP entry: ' + name)
    const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28)
    const raw = bytes.subarray(start, start + compressed)
    if (method !== 0 && method !== 8) throw new Error('Unsupported ZIP compression in ' + name)
    entries.push({ name, data: method === 0 ? raw : inflateRawSync(raw) })
  }
  return entries
}

function listFiles(root: string, prefix = ''): string[] {
  const files: string[] = []
  for (const entry of readdirSync(path.join(root, prefix), { withFileTypes: true })) {
    const relative = prefix ? prefix + '/' + entry.name : entry.name
    // Evidence is plain files. A link could point outside the run directory.
    if (entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile())) throw new Error('Evidence must be regular files: ' + relative)
    if (entry.isDirectory()) files.push(...listFiles(root, relative))
    else files.push(relative)
  }
  return files.sort((a, b) => a < b ? -1 : a > b ? 1 : 0)
}

export type SecretFinding = { file: string; entry?: string; pattern: string }

function scanBytes(bytes: Buffer, secrets: readonly Buffer[]): string[] {
  const found = secrets.some(secret => bytes.includes(secret)) ? ['supplied-secret'] : []
  const text = bytes.toString('latin1')
  for (const [name, pattern] of patterns) if (pattern.test(text)) found.push(name)
  return found
}

// Reports where a secret is, never the secret itself.
export function scanEvidence(root: string, suppliedSecrets: readonly string[] = []): SecretFinding[] {
  const secrets = suppliedSecrets.filter(Boolean).map(secret => Buffer.from(secret))
  const findings: SecretFinding[] = []
  for (const file of listFiles(root)) {
    const bytes = readFileSync(path.join(root, file))
    for (const pattern of scanBytes(bytes, secrets)) findings.push({ file, pattern })
    if (bytes.length < 4 || bytes.readUInt32LE(0) !== 0x04034b50) continue
    for (const entry of zipEntries(bytes) ?? []) {
      for (const pattern of scanBytes(entry.data, secrets)) findings.push({ file, entry: entry.name, pattern })
    }
  }
  return findings
}

// A minimal ustar writer with fixed metadata, so equal content gives equal bytes.
function tarHeader(name: string, size: number) {
  let prefix = ''
  let base = name
  if (Buffer.byteLength(base) > 100) {
    // ustar splits a long path at a slash into a prefix of at most 155 and a name of at most 100 bytes.
    for (let slash = name.indexOf('/'); slash >= 0; slash = name.indexOf('/', slash + 1)) {
      if (Buffer.byteLength(name.slice(0, slash)) <= 155 && Buffer.byteLength(name.slice(slash + 1)) <= 100) {
        prefix = name.slice(0, slash)
        base = name.slice(slash + 1)
        break
      }
    }
    if (!prefix) throw new Error('Path too long for the archive: ' + name)
  }
  const header = Buffer.alloc(512)
  header.write(base, 0, 100)
  header.write('0000644\0', 100)
  header.write('0000000\0', 108)
  header.write('0000000\0', 116)
  header.write(size.toString(8).padStart(11, '0') + '\0', 124)
  header.write('00000000000\0', 136)
  header.write('        ', 148)
  header.write('0', 156)
  header.write('ustar\0' + '00', 257)
  header.write(prefix, 345, 155)
  let sum = 0
  for (const byte of header) sum += byte
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148)
  return header
}

function tar(files: readonly { name: string; data: Buffer }[]) {
  const parts: Buffer[] = []
  for (const { name, data } of files) {
    if (data.length >= 8 * 1024 ** 3) throw new Error('File too large for the archive: ' + name)
    parts.push(tarHeader(name, data.length), data, Buffer.alloc((512 - data.length % 512) % 512))
  }
  parts.push(Buffer.alloc(1024))
  return Buffer.concat(parts)
}

function untar(bytes: Buffer) {
  const files: { name: string; data: Buffer }[] = []
  let offset = 0
  while (offset + 512 <= bytes.length) {
    const header = bytes.subarray(offset, offset + 512)
    if (header.every(byte => byte === 0)) {
      if (!bytes.subarray(offset).every(byte => byte === 0) || bytes.length - offset !== 1024) throw new Error('Unexpected data after the archive end')
      return files
    }
    const field = (start: number, length: number) => header.toString('utf8', start, start + length).replace(/\0.*$/s, '')
    const expected = Number.parseInt(field(148, 8).trim(), 8)
    const blank = Buffer.from(header)
    blank.write('        ', 148)
    let sum = 0
    for (const byte of blank) sum += byte
    if (sum !== expected || field(257, 6) !== 'ustar' || field(156, 1) !== '0') throw new Error('Unexpected archive entry at byte ' + offset)
    if (field(100, 8) !== '0000644' || field(108, 8) !== '0000000' || field(116, 8) !== '0000000' || field(136, 12) !== '00000000000') {
      throw new Error('Archive entry metadata was changed at byte ' + offset)
    }
    const size = Number.parseInt(field(124, 12), 8)
    const prefix = field(345, 155)
    const name = (prefix ? prefix + '/' : '') + field(0, 100)
    const data = bytes.subarray(offset + 512, offset + 512 + size)
    if (data.length !== size) throw new Error('Truncated archive entry: ' + name)
    const padding = bytes.subarray(offset + 512 + size, offset + 512 + size + (512 - size % 512) % 512)
    if (!padding.every(byte => byte === 0)) throw new Error('Unexpected padding after ' + name)
    files.push({ name, data })
    offset += 512 + size + padding.length
  }
  throw new Error('The archive has no end marker')
}

type Manifest = {
  kind: 'evidence-bundle'
  schemaVersion: 1
  run: Record<string, unknown>
  secretScan: { status: 'passed'; patterns: string[]; suppliedSecrets: number; scope: string }
  files: { path: string; sha256: string; bytes: number }[]
}
const scanScope = 'file bytes and ZIP entries, no image text'

export class SecretsFound extends Error {
  findings: SecretFinding[]
  constructor(findings: SecretFinding[]) {
    super('Secret scan failed. No bundle was written. ' + findings.map(finding =>
      finding.pattern + ' in ' + finding.file + (finding.entry ? ' (' + finding.entry + ')' : '')).join('; '))
    this.name = 'SecretsFound'
    this.findings = findings
  }
}

export function createBundle(directory: string, out: string, suppliedSecrets: readonly string[] = []) {
  const root = realpathSync(directory)
  if (!lstatSync(root).isDirectory()) throw new Error('Expected a run directory')
  // The scan comes first. A failed scan writes nothing.
  const findings = scanEvidence(root, suppliedSecrets)
  if (findings.length) throw new SecretsFound(findings)
  const files = listFiles(root).map(name => ({ name, data: readFileSync(path.join(root, name)) }))
  if (files.some(file => file.name === 'manifest.json')) throw new Error('A run directory must not contain its own manifest.json')
  const result = files.find(file => file.name === 'result.json')
  if (!result) throw new Error('The run directory has no result.json')
  const report = JSON.parse(result.data.toString('utf8'))
  const manifest: Manifest = {
    kind: 'evidence-bundle',
    schemaVersion: 1,
    run: Object.fromEntries(['runId', 'status', 'lane', 'scope', 'harnessCommit', 'sourceSha256', 'startedAt', 'endedAt']
      .filter(key => report[key] !== undefined).map(key => [key, report[key]])),
    secretScan: { status: 'passed', patterns: secretPatternNames, suppliedSecrets: suppliedSecrets.filter(Boolean).length, scope: scanScope },
    files: files.map(file => ({ path: file.name, sha256: sha256(file.data), bytes: file.data.length }))
  }
  const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + '\n')
  const archive = tar([{ name: 'manifest.json', data: manifestBytes }, ...files])
  const digest = sha256(archive)
  mkdirSync(out, { recursive: true })
  const destination = path.join(out, digest + '.tar')
  // Written under another name first: a half-written file never carries a digest name.
  const partial = destination + '.partial'
  writeFileSync(partial, archive, { mode: 0o600 })
  renameSync(partial, destination)
  return { bundle: destination, sha256: digest, manifestSha256: sha256(manifestBytes), files: files.length, bytes: archive.length, run: manifest.run }
}

export function verifyBundle(file: string) {
  const archive = readFileSync(file)
  const digest = sha256(archive)
  if (path.basename(file) !== digest + '.tar') throw new Error('The archive bytes do not match its name: SHA-256 is ' + digest)
  const [first, ...files] = untar(archive)
  if (first?.name !== 'manifest.json') throw new Error('The archive does not start with manifest.json')
  const manifest: Manifest = JSON.parse(first.data.toString('utf8'))
  if (manifest.kind !== 'evidence-bundle' || manifest.schemaVersion !== 1 || manifest.secretScan?.status !== 'passed' || !Array.isArray(manifest.files)) {
    throw new Error('Unexpected manifest')
  }
  if (files.length !== manifest.files.length) throw new Error('The archive holds ' + files.length + ' files, its manifest lists ' + manifest.files.length)
  for (const [index, listed] of manifest.files.entries()) {
    const actual = files[index]!
    if (actual.name !== listed.path) throw new Error('Unexpected file or order: ' + actual.name)
    if (index > 0 && !(manifest.files[index - 1]!.path < listed.path)) throw new Error('The manifest is not in path order')
    if (listed.path.split('/').some(part => part === '' || part === '.' || part === '..') || listed.path.startsWith('/')) throw new Error('Unsafe path: ' + listed.path)
    if (actual.data.length !== listed.bytes || sha256(actual.data) !== listed.sha256) throw new Error('File does not match its manifest hash: ' + listed.path)
  }
  // The archive is rebuilt from its parts: one content has exactly one encoding.
  if (!tar([first, ...files]).equals(archive)) throw new Error('The archive is not in its canonical form')
  return { bundle: file, sha256: digest, manifestSha256: sha256(first.data), files: files.length, bytes: archive.length, run: manifest.run, secretScan: manifest.secretScan }
}

function isMainModule() {
  try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]!) === realpathSync(fileURLToPath(import.meta.url)) }
  catch { return false }
}
if (isMainModule()) {
  const [command, target, flag, out, ...rest] = process.argv.slice(2)
  try {
    if (command === 'verify' && target && flag === undefined) {
      console.log(JSON.stringify(verifyBundle(target), null, 2))
    } else if (command === 'create' && target && (flag === undefined || (flag === '--out' && out)) && rest.length === 0) {
      // Secrets arrive on standard input so they never appear in a command line.
      const input = process.stdin.isTTY ? '' : readFileSync(0, 'utf8').trim()
      const secrets: unknown = input ? JSON.parse(input) : []
      if (!Array.isArray(secrets) || !secrets.every(value => typeof value === 'string')) throw new Error('Expected a JSON array of secret strings on standard input')
      const created = createBundle(target, out ?? path.join(path.dirname(path.resolve(target)), 'bundles'), secrets)
      // Prove the written file before reporting it.
      verifyBundle(created.bundle)
      console.log(JSON.stringify(created, null, 2))
    } else {
      throw new Error('Use: evidence-bundle.ts create <run directory> [--out <directory>] | verify <sha256>.tar')
    }
  } catch (error) {
    console.error(error instanceof SecretsFound ? error.message : String(error))
    process.exitCode = error instanceof SecretsFound ? 1 : 2
    if (command === 'verify') process.exitCode = 1
  }
}
