import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { crc32, inflateRawSync } from 'node:zlib'

// A local, content-addressed archive of one run directory.
//   node scripts/evidence-bundle.ts create reports/<run> [--out <directory>]   secrets as a JSON array on standard input
//   node scripts/evidence-bundle.ts verify <directory>/<sha256>.tar
// The archive is named after the SHA-256 of its bytes and starts with a manifest of every file's
// hash. The same run directory always gives the same archive. Nothing is uploaded.

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

// Secret shapes that must never reach a bundle. Supplied secrets are matched as exact bytes.
// A key can directly follow an escape, as in the JSON text "line\nedsk..." or the URL text "%22edsk...",
// where \b sees no word boundary. In the middle of a longer word, such as base64 data, it is not a key.
const start = String.raw`(?:(?<![A-Za-z0-9])|(?<=\\[bfnrt])|(?<=\\u[0-9A-Fa-f]{4})|(?<=%[0-9A-Fa-f]{2}))`
const token = (shape: string) => new RegExp(start + shape)
const patterns: [name: string, pattern: RegExp][] = [
  ['tezos-secret-key', token('(?:edsk|spsk|p2sk)[1-9A-HJ-NP-Za-km-z]{50}')],
  ['tezos-encrypted-secret-key', token('(?:edesk|spesk|p2esk)[1-9A-HJ-NP-Za-km-z]{80}')],
  // An armoured block can carry header lines, such as "Version: ...", before its body.
  ['private-key-block', /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY(?: BLOCK)?-----(?:\s|\\[rn])+(?:[A-Za-z-]+: [^\r\n\\]*(?:\s|\\[rn])+)*(?:[A-Za-z0-9+/=]|\s|\\[rn]){64}/],
  ['github-token', token('(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{60})')],
  ['npm-token', token('npm_[A-Za-z0-9]{36}')],
  ['aws-access-key', token('(?:AKIA|ASIA)[0-9A-Z]{16}')],
  ['slack-token', token('xox[abprs]-[A-Za-z0-9-]{20}')]
]
// The value alone: a trace stores a header as {"name":"authorization","value":"Bearer ..."}.
// A login response and an old-style URL carry the same token as access_token.
const bearer = new RegExp(start + String.raw`(?:Bearer(?:\s|%20|\+)+|access_token(?:\\*["']|\s|[:=]|%22|%3A|%3D)+)([A-Za-z0-9._~+/-]{20,})`, 'gi')
export const secretPatternNames = [...patterns.map(([name]) => name), 'bearer-token']

// The one bearer token a bundle may hold: the session of a Beacon peer at its Matrix relay. Every trace
// of a relayed run has it. Its user name is the hash of a key that Beacon creates in the fresh profile of
// the run, so it opens nothing else. The manifest counts them.
function isBeaconSession(value: string) {
  const user = /^syt_([A-Za-z0-9+/]{86})_[A-Za-z]{20}_[A-Za-z0-9]{6}$/.exec(value)?.[1]
  return user !== undefined && /^[0-9a-f]{64}$/.test(Buffer.from(user, 'base64').toString('latin1'))
}

const localHeader = Buffer.from([0x50, 0x4b, 0x03, 0x04])
const endRecord = Buffer.from([0x50, 0x4b, 0x05, 0x06])

// A file that is or may hold a ZIP archive, whatever its name and whatever precedes the archive.
const looksLikeZip = (name: string, bytes: Buffer) => /\.zip$/i.test(name) || bytes.indexOf(localHeader) === 0 ||
  bytes.indexOf(endRecord) === 0 || (bytes.includes(localHeader) && bytes.includes(endRecord))

// Entries of a ZIP file, such as a Playwright trace. Every byte of the file must belong to a listed
// entry or to the directory. Anything else, such as a trace cut off before its directory was written
// or an entry the directory leaves out, could hide a secret from the scan and is an error.
export function zipEntries(bytes: Buffer): { name: string; data: Buffer }[] {
  const end = bytes.length - 22
  if (end < 0 || !bytes.subarray(end, end + 4).equals(endRecord) || bytes.readUInt16LE(end + 20) !== 0) throw new Error('Incomplete ZIP file, or data after its end')
  const count = bytes.readUInt16LE(end + 10)
  const directory = bytes.readUInt32LE(end + 16)
  if (count === 0xffff || directory === 0xffffffff) throw new Error('ZIP64 archives are not supported')
  if (bytes.readUInt32LE(end + 4) !== 0 || bytes.readUInt16LE(end + 8) !== count || directory + bytes.readUInt32LE(end + 12) !== end) throw new Error('Damaged ZIP end record')
  const listed = []
  let offset = directory
  for (let index = 0; index < count; index++) {
    if (offset + 46 > end || bytes.readUInt32LE(offset) !== 0x02014b50) throw new Error('Damaged ZIP central directory')
    const nameLength = bytes.readUInt16LE(offset + 28)
    listed.push({
      flags: bytes.readUInt16LE(offset + 8), method: bytes.readUInt16LE(offset + 10), crc: bytes.readUInt32LE(offset + 16),
      compressed: bytes.readUInt32LE(offset + 20), size: bytes.readUInt32LE(offset + 24), local: bytes.readUInt32LE(offset + 42),
      name: bytes.toString('utf8', offset + 46, offset + 46 + nameLength)
    })
    offset += 46 + nameLength + bytes.readUInt16LE(offset + 30) + bytes.readUInt16LE(offset + 32)
  }
  if (offset !== end) throw new Error('Damaged ZIP central directory')
  const entries = []
  let position = 0
  // Messages count the entries: a name can hold a secret too.
  for (const [index, entry] of listed.sort((a, b) => a.local - b.local).entries()) {
    const which = 'entry ' + (index + 1)
    if (entry.local !== position || position + 30 > directory || bytes.readUInt32LE(position) !== 0x04034b50) throw new Error('Unlisted data in the ZIP file before ' + which)
    if (entry.flags & 1) throw new Error('Encrypted ZIP ' + which)
    if (entry.method !== 0 && entry.method !== 8) throw new Error('Unsupported ZIP compression in ' + which)
    const nameLength = bytes.readUInt16LE(position + 26)
    if (bytes.toString('utf8', position + 30, position + 30 + nameLength) !== entry.name) throw new Error('Damaged ZIP ' + which)
    const from = position + 30 + nameLength + bytes.readUInt16LE(position + 28)
    position = from + entry.compressed
    if (position > directory) throw new Error('Damaged ZIP ' + which)
    const raw = bytes.subarray(from, position)
    let data: Buffer
    if (entry.method === 0) data = raw
    else {
      // The compressed stream must end where the entry ends.
      const { buffer, engine } = inflateRawSync(raw, { info: true }) as unknown as { buffer: Buffer; engine: { bytesWritten: number } }
      if (engine.bytesWritten !== raw.length) throw new Error('Damaged ZIP ' + which)
      data = buffer
    }
    if (data.length !== entry.size || crc32(data) !== entry.crc) throw new Error('Damaged ZIP ' + which)
    // A writer that streams puts the checksum and sizes after the data, with or without a signature.
    if (entry.flags & 8) position += bytes.readUInt32LE(position) === 0x08074b50 ? 16 : 12
    entries.push({ name: entry.name, data })
  }
  if (position !== directory) throw new Error('Unlisted data in the ZIP file before its directory')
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

type EvidenceFile = { name: string; data: Buffer }

// Every file is read once, so the scanned bytes are the bundled bytes.
const readEvidence = (root: string): EvidenceFile[] => listFiles(root).map(name => ({ name, data: readFileSync(path.join(root, name)) }))

// The value itself, and as JSON text and URLs write it.
const secretForms = (secret: string) => [...new Set([secret, JSON.stringify(secret).slice(1, -1), encodeURIComponent(secret),
  encodeURIComponent(secret).replaceAll('%20', '+')])].map(form => Buffer.from(form))

type Scan = { secrets: readonly Buffer[]; beaconSessions: Set<string> }

function scanBytes(bytes: Buffer, { secrets, beaconSessions }: Scan): string[] {
  const found = secrets.some(secret => bytes.includes(secret)) ? ['supplied-secret'] : []
  const text = bytes.toString('latin1')
  for (const [name, pattern] of patterns) if (pattern.test(text)) found.push(name)
  let refused = false
  for (const [, value] of text.matchAll(bearer)) {
    if (isBeaconSession(value!)) beaconSessions.add(value!)
    else refused = true
  }
  if (refused) found.push('bearer-token')
  return found
}

function scanData(name: string, data: Buffer, scan: Scan, depth = 0): { entry?: string; pattern: string }[] {
  const findings: { entry?: string; pattern: string }[] = scanBytes(data, scan).map(pattern => ({ pattern }))
  if (!looksLikeZip(name, data)) return findings
  if (depth === 4) throw new Error('ZIP files are nested too deep')
  for (const [index, entry] of zipEntries(data).entries()) {
    const label = scanBytes(Buffer.from(entry.name), scan).length ? 'entry ' + (index + 1) : entry.name
    for (const found of scanData(entry.name, entry.data, scan, depth + 1)) {
      findings.push({ entry: found.entry === undefined ? label : label + ' > ' + found.entry, pattern: found.pattern })
    }
  }
  return findings
}

function scanFiles(files: readonly EvidenceFile[], suppliedSecrets: readonly string[]): { findings: SecretFinding[]; beaconSessions: number } {
  const scan: Scan = { secrets: suppliedSecrets.filter(Boolean).flatMap(secretForms), beaconSessions: new Set() }
  const findings = files.flatMap<SecretFinding>(({ name, data }, index) => {
    // A finding in a path must not repeat the path.
    const inName = scanBytes(Buffer.from(name), scan).map(pattern => ({ file: 'the path of file ' + (index + 1), pattern }))
    if (inName.length) return inName
    try { return scanData(name, data, scan).map(found => ({ file: name, ...found })) }
    catch (error) { throw new Error('Cannot scan ' + name + ': ' + (error instanceof Error ? error.message : String(error))) }
  })
  return { findings, beaconSessions: scan.beaconSessions.size }
}

// Reports where a secret is, never the secret itself.
export const scanEvidence = (root: string, suppliedSecrets: readonly string[] = []) => scanFiles(readEvidence(root), suppliedSecrets).findings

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
  secretScan: { status: 'passed'; patterns: string[]; suppliedSecrets: number; beaconSessions: number; scope: string }
  files: { path: string; sha256: string; bytes: number }[]
}
const scanScope = 'file paths, file bytes and ZIP entries, no image text and no encoded copies such as base64'

function runIdentity(result: Buffer): Record<string, unknown> {
  const report = JSON.parse(result.toString('utf8'))
  return Object.fromEntries(['runId', 'status', 'lane', 'scope', 'harnessCommit', 'sourceSha256', 'startedAt', 'endedAt']
    .filter(key => report[key] !== undefined).map(key => [key, report[key]]))
}

export class SecretsFound extends Error {
  findings: SecretFinding[]
  constructor(findings: SecretFinding[]) {
    super('Secret scan failed. ' + findings.map(finding =>
      finding.pattern + ' in ' + finding.file + (finding.entry ? ' (' + finding.entry + ')' : '')).join('; '))
    this.name = 'SecretsFound'
    this.findings = findings
  }
}

export function createBundle(directory: string, out: string, suppliedSecrets: readonly string[] = []) {
  const root = realpathSync(directory)
  if (!lstatSync(root).isDirectory()) throw new Error('Expected a run directory')
  // A bundle inside the run would become part of the next bundle.
  const destinationInRun = path.relative(root, path.resolve(out))
  if (destinationInRun === '' || (!destinationInRun.startsWith('..') && !path.isAbsolute(destinationInRun))) throw new Error('Write the bundle outside the run directory')
  // The scan comes first. A failed scan writes nothing.
  const files = readEvidence(root)
  const { findings, beaconSessions } = scanFiles(files, suppliedSecrets)
  if (findings.length) throw new SecretsFound(findings)
  if (files.some(file => file.name === 'manifest.json')) throw new Error('A run directory must not contain its own manifest.json')
  const result = files.find(file => file.name === 'result.json')
  if (!result) throw new Error('The run directory has no result.json')
  const manifest: Manifest = {
    kind: 'evidence-bundle',
    schemaVersion: 1,
    run: runIdentity(result.data),
    secretScan: { status: 'passed', patterns: secretPatternNames, suppliedSecrets: suppliedSecrets.filter(Boolean).length, beaconSessions, scope: scanScope },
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
    // Extracting a second manifest would replace the one checked here.
    if (listed.path === 'manifest.json') throw new Error('The archive holds a second manifest.json')
    if (actual.data.length !== listed.bytes || sha256(actual.data) !== listed.sha256) throw new Error('File does not match its manifest hash: ' + listed.path)
  }
  const result = files.find(file => file.name === 'result.json')
  if (!result || JSON.stringify(runIdentity(result.data)) !== JSON.stringify(manifest.run)) throw new Error('The manifest names another run than result.json')
  // A manifest can claim any scan result, so the shapes are looked for again. Supplied secrets are not known here.
  const { findings, beaconSessions } = scanFiles(files, [])
  if (findings.length) throw new SecretsFound(findings)
  if (beaconSessions !== manifest.secretScan.beaconSessions) throw new Error('The archive holds ' + beaconSessions + ' Beacon relay sessions, its manifest counts ' + manifest.secretScan.beaconSessions)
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
      let secrets: unknown = []
      // A parse error quotes its input, which is a secret here.
      try { if (input) secrets = JSON.parse(input) } catch { secrets = undefined }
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
