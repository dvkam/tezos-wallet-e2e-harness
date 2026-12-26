import { execFile } from 'node:child_process'
import { createECDH, createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import blake from 'blakejs'
import bs58check from 'bs58check'
import nacl from 'tweetnacl'
import { sandboxChain } from '../../../src/sandbox-chain.ts'
import { contracts } from '../contracts.ts'
import { describeError, outcome } from '../errors.ts'
import type { CaseContext, ChainCase } from '../harness.ts'
import { base58Decode, base58Encode, deterministicSecretKey, seededRandom, type Base58Prefix, type SeededRandom } from '../keys.ts'
import { RawRpcError } from '../raw-rpc.ts'
import { chainSeed } from '../seed.ts'

// Pure functions checked against the node and octez-client. Nothing is injected. Inputs come from
// a seeded generator, so a failure names the seed and the index that reproduce it.

type Micheline = { prim: string; args?: Micheline[]; annots?: string[] } | { int: string } | { string: string } | { bytes: string } | Micheline[]
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex')
const digest = (parts: readonly string[]) => createHash('sha256').update(parts.join('\n')).digest('hex')
const uint32 = (value: number) => value.toString(16).padStart(8, '0')
const exact = { exactMessage: true }
// JSON with sorted keys, so two values that differ only in key order give the same text.
const canonical = (value: unknown) => JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.entries(item as object).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : item)

function ascii(random: SeededRandom, max: number) {
  const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 _-.,:;!?()[]{}<>@#$%^&*+=/|~'
  return Array.from({ length: random.int(max + 1) }, () => alphabet[random.int(alphabet.length)]).join('')
}
const signed = (random: SeededRandom, digits: number) => (random.int(3) === 0 ? '-' : '') + random.natural(digits)
const address = (random: SeededRandom, prefixes: readonly Base58Prefix[]) => base58Encode(random.pick(prefixes), random.bytes(20))

function untyped(random: SeededRandom, depth: number): Micheline {
  const choice = random.int(depth <= 0 ? 3 : 7)
  if (choice === 0) return { int: signed(random, 30).replace(/^-0$/, '0') }
  if (choice === 1) return { string: random.int(10) === 0 ? 'café ☃' : ascii(random, 20) }
  if (choice === 2) return { bytes: hex(random.bytes(random.int(16))) }
  if (choice === 3) return Array.from({ length: random.int(4) }, () => untyped(random, depth - 1))
  // Only Pair takes three or more arguments in Michelson data. offline.forge-edge covers other prims with that many.
  const prim = random.pick(['Pair', 'Left', 'Right', 'Some', 'None', 'Unit', 'True', 'False', 'Elt'])
  const args = Array.from({ length: random.int(prim === 'Pair' ? 5 : 3) }, () => untyped(random, depth - 1))
  const annots = random.int(4) === 0 ? [random.pick(['%a', ':t', '@v', '%field_1'])] : undefined
  return { prim, ...(args.length ? { args } : {}), ...(annots ? { annots } : {}) }
}

const leafTypes = ['int', 'nat', 'string', 'bytes', 'bool', 'unit', 'mutez', 'timestamp', 'address', 'key_hash', 'key', 'signature', 'chain_id'] as const
// Public keys for the seeded values, made without Taquito: Ed25519 with tweetnacl, the two ECDSA
// curves with Node's own crypto. BLS keys and tz4 addresses are not among the seeded values,
// because 25.1.1 cannot pack them and every lane must get the same inputs. offline.pack-edge
// packs a key of every curve and a tz4 address, and records what each lane does with them.
function publicKeyPool() {
  const secret = (label: string) => createHash('sha256').update('offline.pack-vs-node/' + label).digest()
  const keys: string[] = []
  for (let index = 0; index < 4; index++) {
    keys.push(base58Encode('edpk', nacl.sign.keyPair.fromSeed(secret('ed25519/' + index)).publicKey))
    for (const [curve, prefix] of [['secp256k1', 'sppk'], ['prime256v1', 'p2pk']] as const) {
      const pair = createECDH(curve)
      pair.setPrivateKey(secret(curve + '/' + index))
      keys.push(base58Encode(prefix, pair.getPublicKey(null, 'compressed')))
    }
  }
  return keys
}
function typed(random: SeededRandom, depth: number, keys: readonly string[]): [Micheline, Micheline] {
  const choice = random.int(depth <= 0 ? leafTypes.length : leafTypes.length + 6)
  if (choice >= leafTypes.length) {
    const [leftType, left] = typed(random, depth - 1, keys)
    const [rightType, right] = typed(random, depth - 1, keys)
    switch (choice - leafTypes.length) {
      case 0: return [{ prim: 'pair', args: [leftType, rightType] }, { prim: 'Pair', args: [left, right] }]
      case 1: return [{ prim: 'option', args: [leftType] }, random.int(2) ? { prim: 'Some', args: [left] } : { prim: 'None' }]
      case 2: return [{ prim: 'or', args: [leftType, rightType] }, random.int(2) ? { prim: 'Left', args: [left] } : { prim: 'Right', args: [right] }]
      case 3: return [{ prim: 'list', args: [{ prim: 'nat' }] }, Array.from({ length: random.int(5) }, () => ({ int: random.natural(12) }))]
      case 4: {
        const keys = [...new Set(Array.from({ length: random.int(5) }, () => random.int(100000)))].sort((a, b) => a - b)
        return [{ prim: 'set', args: [{ prim: 'nat' }] }, keys.map(key => ({ int: String(key) }))]
      }
      default: {
        const keys = [...new Set(Array.from({ length: random.int(4) }, () => random.int(100000)))].sort((a, b) => a - b)
        return [{ prim: 'map', args: [{ prim: 'nat' }, { prim: 'string' }] },
          keys.map(key => ({ prim: 'Elt', args: [{ int: String(key) }, { string: ascii(random, 8) }] }))]
      }
    }
  }
  const type = leafTypes[choice]!
  switch (type) {
    case 'int': return [{ prim: type }, { int: signed(random, 40).replace(/^-0$/, '0') }]
    case 'nat': return [{ prim: type }, { int: random.natural(40) }]
    case 'string': return [{ prim: type }, { string: ascii(random, 40) }]
    case 'bytes': return [{ prim: type }, { bytes: hex(random.bytes(random.int(40))) }]
    case 'bool': return [{ prim: type }, { prim: random.int(2) ? 'True' : 'False' }]
    case 'unit': return [{ prim: type }, { prim: 'Unit' }]
    case 'mutez': return [{ prim: type }, { int: random.natural(18) }]
    case 'timestamp': return [{ prim: type }, random.int(2)
      ? { int: String(random.int(2_000_000_000)) }
      : { string: new Date(random.int(2_000_000_000) * 1000).toISOString().replace('.000Z', 'Z') }]
    case 'address': {
      const value = address(random, ['tz1', 'tz2', 'tz3', 'KT1'])
      // One contract address in three names an entrypoint. The name never spells `default`, which the node drops.
      const entrypoint = value.startsWith('KT1') && random.int(3) === 0
        ? '%e' + Array.from({ length: random.int(9) }, () => 'abcdefghijklmnopqrstuvwxyz0123456789_'[random.int(37)]).join('') : ''
      return [{ prim: type }, { string: value + entrypoint }]
    }
    case 'key': return [{ prim: type }, { string: random.pick(keys) }]
    // The node reads any 64 bytes as a signature. Whether a key made them is not part of the type.
    case 'signature': return [{ prim: type }, { string: base58Encode(random.pick(['edsig', 'spsig', 'p2sig', 'sig']), random.bytes(64)) }]
    case 'chain_id': return [{ prim: type }, { string: base58Encode('Net', random.bytes(4)) }]
    default: return [{ prim: type }, { string: address(random, ['tz1', 'tz2', 'tz3']) }]
  }
}

async function nodeAnswer<T>(call: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; status: number }> {
  try { return { ok: true, value: await call() } }
  catch (error) { if (error instanceof RawRpcError) return { ok: false, status: error.status }; throw error }
}

async function publicKeys(context: CaseContext) {
  const keys: string[] = []
  for (const curve of ['ed25519', 'secp256k1', 'p256'] as const) {
    for (let index = 0; index < 3; index++) {
      keys.push(await new context.sdk.signer.InMemorySigner(deterministicSecretKey('offline/' + index, curve)).publicKey())
    }
  }
  return keys
}

export const offlineCases: ChainCase[] = [
  {
    id: 'offline.forge-vs-node',
    title: 'Seeded random operations: local forge against the node forge RPC, then parse and forge again',
    async run(context) {
      const seed = chainSeed()
      const random = seededRandom(seed)
      const forger = context.sdk.localForging.localForger
      const branch = sandboxChain.genesis
      const keys = await publicKeys(context)
      const entrypoints = ['default', 'root', 'do', 'set_delegate', 'remove_delegate', 'deposit', 'stake', 'unstake',
        'finalize_unstake', 'set_delegate_parameters', 'mint', 'a', 'x'.repeat(31)]
      const common = () => ({
        source: address(random, ['tz1', 'tz2', 'tz3']), fee: random.natural(9), counter: random.natural(12),
        gas_limit: random.natural(7), storage_limit: random.natural(6)
      })
      const content = () => {
        switch (random.int(6)) {
          case 0: return { kind: 'reveal', ...common(), public_key: random.pick(keys) }
          case 1: return { kind: 'delegation', ...common(), ...(random.int(2) ? { delegate: address(random, ['tz1', 'tz2', 'tz3']) } : {}) }
          case 2: return {
            kind: 'origination', ...common(), balance: random.natural(12),
            ...(random.int(3) === 0 ? { delegate: address(random, ['tz1']) } : {}),
            script: { code: random.pick([contracts.ledger.code, contracts.tickets.code]), storage: untyped(random, 3) }
          }
          default: return {
            kind: 'transaction', ...common(), amount: random.natural(18), destination: address(random, ['tz1', 'tz2', 'tz3', 'KT1']),
            ...(random.int(3) ? { parameters: { entrypoint: random.pick(entrypoints), value: untyped(random, 4) } } : {})
          }
        }
      }
      const count = 300
      const forged: string[] = []
      const mismatches: string[] = []
      let parseEqualsInput = 0
      for (let index = 0; index < count; index++) {
        const contents = Array.from({ length: 1 + random.int(3) }, content)
        const local = await forger.forge({ branch, contents: contents as never })
        const node = await nodeAnswer(() => context.raw.forgeOperation(branch, contents))
        forged.push(local)
        if (!node.ok || node.value !== local) {
          // Name the first content that differs on its own, so the failure can be reduced.
          let culprit: unknown = contents
          for (const single of contents) {
            const alone = await nodeAnswer(() => context.raw.forgeOperation(branch, [single]))
            if (!alone.ok || alone.value !== await forger.forge({ branch, contents: [single] as never })) { culprit = single; break }
          }
          mismatches.push((node.ok ? 'forge differs' : 'the node rejects (' + node.status + ')') + ' at index ' + index + ': ' + JSON.stringify(culprit).slice(0, 700))
          continue
        }
        const parsed = await forger.parse(local)
        if (await forger.forge(parsed) !== local) mismatches.push('forge(parse(bytes)) differs at index ' + index)
        if (canonical(parsed.contents) === canonical(contents)) parseEqualsInput++
      }
      context.equal('local forge equals the node for all ' + count + ' operations of seed ' + seed, mismatches.slice(0, 5), [])
      context.observation.count = count
      context.observation.parseEqualsInput = parseEqualsInput
      context.observation.forgedDigest = digest(forged)
      context.evidence.seed = seed
    }
  },
  {
    id: 'offline.forge-edge',
    title: 'Odd integers, entrypoint names and kinds through the local forger, with the node as reference',
    async run(context) {
      const forger = context.sdk.localForging.localForger
      const branch = sandboxChain.genesis
      const source = base58Encode('tz1', new Uint8Array(20).fill(7))
      const destination = base58Encode('KT1', new Uint8Array(20).fill(9))
      const transaction = (overrides: object, parameters?: object) => [{
        kind: 'transaction', source, fee: '1000', counter: '10', gas_limit: '2000', storage_limit: '300', amount: '1',
        destination, ...(parameters ? { parameters } : {}), ...overrides
      }]
      const call = (entrypoint: string, value: unknown = { prim: 'Unit' }) => transaction({}, { entrypoint, value })
      const payloadHash = bs58check.encode(Buffer.concat([Buffer.from([1, 106, 242]), Buffer.alloc(32, 7)]))
      const attestation = (overrides: object) => [{ kind: 'attestation', slot: 5, level: 10, round: 0, block_payload_hash: payloadHash, ...overrides }]
      const inputs: Record<string, unknown[]> = {
        feeEmpty: transaction({ fee: '' }), feeNegative: transaction({ fee: '-1' }), feeFraction: transaction({ fee: '1.5' }),
        feeLeadingSpace: transaction({ fee: ' 1' }), feeNumber: transaction({ fee: 1000 }), feeLeadingZero: transaction({ fee: '01' }),
        counterTenToThe21: transaction({ counter: '1000000000000000000000' }), amountExponent: transaction({ amount: '1e3' }),
        entrypointToString: call('toString'), entrypointConstructor: call('constructor'), entrypointValueOf: call('valueOf'),
        entrypointHasOwnProperty: call('hasOwnProperty'), entrypoint31Ascii: call('x'.repeat(31)), entrypoint32Ascii: call('x'.repeat(32)),
        entrypoint15TwoByteChars: call('é'.repeat(15)), entrypoint16TwoByteChars: call('é'.repeat(16)), entrypointEmpty: call(''),
        intFraction: call('mint', { int: '1.5' }), intEmpty: call('mint', { int: '' }), intPlusSign: call('mint', { int: '+1' }),
        intNegativeZero: call('mint', { int: '-0' }), intExponent: call('mint', { int: '1e3' }), intLarge: call('mint', { int: '-' + '9'.repeat(60) }),
        leftWithThreeArguments: call('mint', { prim: 'Left', args: [{ int: '1' }, { string: 'a' }, { int: '1' }] }),
        pairWithFourArguments: call('mint', { prim: 'Pair', args: [{ int: '1' }, { string: 'a' }, { int: '1' }, { string: 'b' }] }),
        lambdaInstruction: call('mint', [{ prim: 'LAMBDA', args: [{ prim: 'unit' }, { prim: 'unit' }, [{ prim: 'DROP' }, { prim: 'UNIT' }]] }]),
        lambdaRecInstruction: call('mint', [{ prim: 'LAMBDA_REC', args: [{ prim: 'unit' }, { prim: 'unit' }, [{ prim: 'DIP', args: [[{ prim: 'DROP' }]] }]] }]),
        attestationValid: attestation({}), attestationSlot65535: attestation({ slot: 65535 }), attestationSlot65536: attestation({ slot: 65536 }),
        attestationSlotNegative: attestation({ slot: -1 }), attestationLevelNegative: attestation({ level: -1 }),
        attestationLevelTwoToThe31: attestation({ level: 2147483648 }), attestationRoundFraction: attestation({ round: 1.5 }),
        kindToString: [{ kind: 'toString', source, fee: '1', counter: '1', gas_limit: '1', storage_limit: '1' }],
        kindUnknown: [{ kind: 'no_such_kind' }]
      }
      const observed: Record<string, unknown> = {}
      const agreeing: string[] = []
      for (const [label, contents] of Object.entries(inputs)) {
        const local = await outcome(() => forger.forge({ branch, contents: contents as never }), exact)
        const node = await nodeAnswer(() => context.raw.forgeOperation(branch, contents))
        const localHex = !local.thrown && /^[0-9a-f]*$/.test(String(local.value)) ? String(local.value) : undefined
        if (node.ok && localHex === node.value) agreeing.push(label)
        observed[label] = {
          local: local.thrown ? { class: local.class, message: local.message } : localHex ? 'hex' : 'not hex',
          node: node.ok ? 'accepts' : 'rejects',
          sameBytes: node.ok ? localHex === node.value : null
        }
      }
      for (const label of ['entrypoint31Ascii', 'counterTenToThe21', 'intLarge', 'pairWithFourArguments', 'lambdaInstruction', 'lambdaRecInstruction',
        'attestationValid', 'attestationSlot65535']) {
        context.check(label + ': local forge equals the node', agreeing.includes(label), observed[label])
      }
      const big = await forger.parse(await forger.forge({ branch, contents: inputs.counterTenToThe21 as never }))
      context.observation.parsedCounterTenToThe21 = (big.contents[0] as { counter?: string }).counter
      context.observation.inputs = observed
    }
  },
  {
    id: 'offline.depth-limits',
    title: 'Micheline nested 10 to 100000 levels through unpack, pack and LocalForger.parse',
    timeoutMs: 600_000,
    async run(context) {
      const forger = context.sdk.localForging.localForger
      const branch = sandboxChain.genesis
      const base = await forger.forge({
        branch, contents: [{
          kind: 'transaction', source: base58Encode('tz1', new Uint8Array(20).fill(7)), fee: '1000', counter: '10', gas_limit: '2000',
          storage_limit: '300', amount: '0', destination: base58Encode('KT1', new Uint8Array(20).fill(9)),
          parameters: { entrypoint: 'run', value: [] }
        }] as never
      })
      const emptyValue = uint32(5) + '0200000000'
      context.check('the forged call ends with the empty sequence', base.endsWith(emptyValue), base.slice(-40))
      // Each probe runs in its own process and is stopped after 30 seconds, because some versions
      // need exponential time for deep input and would block this process for good.
      const probe = async (operation: string, sequences: number): Promise<unknown> => {
        try {
          const { stdout } = await promisify(execFile)(process.execPath,
            [fileURLToPath(new URL('../depth-probe.ts', import.meta.url)), operation, String(sequences), base.slice(0, -emptyValue.length)],
            { timeout: 30_000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 })
          return JSON.parse(stdout)
        } catch (error) {
          if ((error as { killed?: boolean }).killed) return 'no result within 30 seconds'
          throw error
        }
      }
      const observed: Record<string, unknown> = {}
      for (const sequences of [10, 40, 1000, 1001, 1002, 100_000]) {
        const [unpack, parse, pack] = await Promise.all([probe('unpack', sequences), probe('parse', sequences), probe('pack', sequences)])
        observed['sequences' + sequences] = { unpack, parse, pack }
      }
      context.equal('10 sequences pass on every path', observed.sequences10, { unpack: 'ok', parse: 'ok', pack: 'ok' })
      context.observation.depth = observed
    }
  },
  {
    id: 'offline.pack-vs-node',
    title: 'Seeded random typed values, with keys, signatures, chain ids and addresses of every kind: local pack against the node, then unpack and pack again',
    async run(context) {
      const seed = chainSeed()
      const random = seededRandom(seed ^ 0x5eed)
      const { packDataBytes, unpackDataBytes } = context.sdk.michelCodec
      const count = 300
      const packed: string[] = []
      const mismatches: string[] = []
      const keys = publicKeyPool()
      for (let index = 0; index < count; index++) {
        const [type, data] = typed(random, 3, keys)
        const node = await nodeAnswer(() => context.raw.packData(data, type))
        let local: string
        try {
          local = packDataBytes(data as never, type as never).bytes
        } catch (error) {
          // A value the node packs and Taquito refuses is a difference like any other, and the run goes on.
          packed.push('throws')
          mismatches.push('local pack throws ' + describeError(error).class + ' at index ' + index + ': ' + JSON.stringify(type) + ' ' + JSON.stringify(data).slice(0, 200))
          continue
        }
        packed.push(local)
        if (!node.ok || node.value !== local) { mismatches.push('pack differs at index ' + index + ': ' + JSON.stringify(type) + ' ' + JSON.stringify(data).slice(0, 200)); continue }
        const again = packDataBytes(unpackDataBytes({ bytes: local }, type as never) as never, type as never).bytes
        if (again !== local) mismatches.push('pack(unpack(bytes)) differs at index ' + index)
      }
      context.equal('local pack equals the node for all ' + count + ' values of seed ' + seed, mismatches.slice(0, 5), [])
      context.observation.count = count
      context.observation.packedDigest = digest(packed)
      context.evidence.seed = seed
    }
  },
  {
    id: 'offline.pack-edge',
    title: 'Constructors with the wrong number of arguments, lenient bytes literals, a large bytes value, and keys and tz4 addresses that not every release packs',
    async run(context) {
      const { packDataBytes, unpackDataBytes } = context.sdk.michelCodec
      const option = { prim: 'option', args: [{ prim: 'nat' }] }
      const union = { prim: 'or', args: [{ prim: 'nat' }, { prim: 'string' }] }
      const one = { int: '1' }
      const inputs: Record<string, [unknown, unknown]> = {
        someWithoutArgument: [{ prim: 'Some' }, option], someWithTwoArguments: [{ prim: 'Some', args: [one, one] }, option],
        noneWithArgument: [{ prim: 'None', args: [one] }, option], noneWithEmptyArguments: [{ prim: 'None', args: [] }, option],
        leftWithoutArgument: [{ prim: 'Left' }, union], rightWithTwoArguments: [{ prim: 'Right', args: [{ string: 'a' }, { string: 'b' }] }, union],
        validSome: [{ prim: 'Some', args: [one] }, option], validRight: [{ prim: 'Right', args: [{ string: 'a' }] }, union],
        bytesOddLength: [{ bytes: 'abc' }, { prim: 'bytes' }], bytesMinusSign: [{ bytes: '-f' }, { prim: 'bytes' }],
        bytesUppercase: [{ bytes: 'CAFE' }, { prim: 'bytes' }], natNegative: [{ int: '-1' }, { prim: 'nat' }]
      }
      const observed: Record<string, unknown> = {}
      for (const [label, [data, type]] of Object.entries(inputs)) {
        const local = await outcome(() => packDataBytes(data as never, type as never).bytes, exact)
        const node = await nodeAnswer(() => context.raw.packData(data, type))
        observed[label] = {
          local: local.thrown ? { class: local.class, message: local.message } : local.value,
          node: node.ok ? node.value : 'rejects'
        }
      }
      for (const label of ['validSome', 'validRight', 'bytesUppercase']) {
        const entry = observed[label] as { local: unknown; node: unknown }
        context.equal(label + ': local pack equals the node', entry.local, entry.node)
      }
      // Public keys of every curve. octez-client derives each from a fixed secret key, and the node packs it.
      const keys: Record<string, unknown> = {}
      for (const curve of ['ed25519', 'secp256k1', 'p256', 'bls'] as const) {
        const alias = 'sdk-pack-' + curve
        await context.octez('import', 'secret', 'key', alias, 'unencrypted:' + deterministicSecretKey('offline.pack-edge/key', curve), '--force')
        const publicKey = /^Public Key: (\S+)$/m.exec(await context.octez('show', 'address', alias))?.[1] ?? ''
        const local = await outcome(() => packDataBytes({ string: publicKey }, { prim: 'key' }).bytes, exact)
        const node = await nodeAnswer(() => context.raw.packData({ string: publicKey }, { prim: 'key' }))
        context.check('key ' + curve + ': the node packs the key octez-client derived', node.ok, { publicKey, node })
        // A lane that cannot pack a curve says so in the observation. Bytes it does produce must be the node's.
        if (!local.thrown) context.equal('key ' + curve + ': local pack equals the node', local.value, node.ok ? node.value : 'the node rejects it')
        keys[curve] = local.thrown ? { class: local.class, message: local.message } : 'packed'
        context.evidence['key ' + curve] = { publicKey, node: node.ok ? node.value : 'rejects' }
      }
      observed.keys = keys
      // The hash of a BLS key, as an address and as a key hash.
      const tz4 = base58Encode('tz4', new Uint8Array(20).fill(9))
      const tz4Values: Record<string, unknown> = {}
      for (const [label, type] of [['address', 'address'], ['keyHash', 'key_hash']] as const) {
        const local = await outcome(() => packDataBytes({ string: tz4 }, { prim: type }).bytes, exact)
        const node = await nodeAnswer(() => context.raw.packData({ string: tz4 }, { prim: type }))
        context.check('tz4 ' + type + ': the node packs it', node.ok, { tz4, node })
        if (!local.thrown) context.equal('tz4 ' + type + ': local pack equals the node', local.value, node.ok ? node.value : 'the node rejects it')
        tz4Values[label] = local.thrown ? { class: local.class, message: local.message } : 'packed'
        context.evidence['tz4 ' + type] = { tz4, node: node.ok ? node.value : 'rejects' }
      }
      observed.tz4 = tz4Values
      const large = 'ab'.repeat(150_000)
      const packedLarge = await outcome(() => packDataBytes({ bytes: large }, { prim: 'bytes' }).bytes, exact)
      observed.bytes150000 = packedLarge.thrown ? { class: packedLarge.class, message: packedLarge.message }
        : packedLarge.value === '050a' + uint32(150_000) + large ? 'packed' : 'wrong bytes'
      const unpackedLarge = await outcome(() => (unpackDataBytes({ bytes: '050a' + uint32(150_000) + large }, { prim: 'bytes' }) as { bytes: string }).bytes === large, exact)
      observed.unpackBytes150000 = unpackedLarge.thrown ? { class: unpackedLarge.class, message: unpackedLarge.message } : unpackedLarge.value
      context.observation.inputs = observed
    }
  },
  {
    id: 'offline.hex',
    title: 'hex2buf and buf2hex on valid and odd input',
    async run(context) {
      const { hex2buf, buf2hex } = context.sdk.utils
      const random = seededRandom(chainSeed() ^ 0x4e8)
      const failures: string[] = []
      for (let index = 0; index < 500; index++) {
        const bytes = random.bytes(random.int(64))
        const lower = hex(bytes)
        const mixed = [...lower].map(char => random.int(2) ? char.toUpperCase() : char).join('')
        if (buf2hex(bytes) !== lower) failures.push('buf2hex at index ' + index)
        if (hex(hex2buf(mixed)) !== lower || hex(hex2buf('0x' + lower)) !== lower) failures.push('hex2buf at index ' + index)
      }
      context.equal('500 random byte strings convert both ways', failures.slice(0, 5), [])
      const observed: Record<string, unknown> = {}
      for (const [label, input] of Object.entries({
        empty: '', prefixOnly: '0x', oddLength: 'abc', notHex: 'zz', minusSign: '-f', space: ' 1', fullWidth: '１２',
        upperPrefix: '0X12', doublePrefix: '0x0x12', newline: '12\n'
      })) {
        const result = await outcome(() => hex(hex2buf(input)), exact)
        observed[label] = result.thrown ? { class: result.class, message: result.message } : result.value
      }
      observed.buf2hexOutOfRange = await outcome(() => buf2hex([256, -1, 15] as never), exact).then(result => result.thrown ? result.class : result.value)
      context.observation.inputs = observed
    }
  },
  {
    id: 'offline.validation',
    title: 'Seeded random addresses, keys and signatures through the validators, against Base58Check done here',
    async run(context) {
      const utils = context.sdk.utils
      const seed = chainSeed()
      const random = seededRandom(seed ^ 0x7a11)
      const valid = utils.ValidationResult.VALID
      const validators: [string, (value: string) => number, readonly Base58Prefix[]][] = [
        ['validateAddress', utils.validateAddress, ['tz1', 'tz2', 'tz3', 'tz4', 'KT1']],
        ['validateKeyHash', utils.validateKeyHash, ['tz1', 'tz2', 'tz3', 'tz4']],
        ['validateContractAddress', utils.validateContractAddress, ['KT1']],
        ['validatePublicKey', utils.validatePublicKey, ['edpk', 'sppk', 'p2pk', 'BLpk']],
        ['validateSignature', utils.validateSignature, ['edsig', 'spsig', 'p2sig', 'sig']]
      ]
      const prefixes: Base58Prefix[] = ['tz1', 'tz2', 'tz3', 'tz4', 'KT1', 'edpk', 'sppk', 'p2pk', 'BLpk', 'edsig', 'spsig', 'p2sig', 'sig']
      const lengths: Record<string, number> = { tz1: 20, tz2: 20, tz3: 20, tz4: 20, KT1: 20, edpk: 32, sppk: 33, p2pk: 33, BLpk: 48, edsig: 64, spsig: 64, p2sig: 64, sig: 64 }
      const mismatches: string[] = []
      const verdicts: string[] = []
      for (let index = 0; index < 400; index++) {
        const prefix = random.pick(prefixes)
        let candidate = base58Encode(prefix, random.bytes(lengths[prefix]!))
        const mutation = random.int(4)
        if (mutation === 1) {
          const at = 5 + random.int(candidate.length - 5)
          candidate = candidate.slice(0, at) + (candidate[at] === 'a' ? 'b' : 'a') + candidate.slice(at + 1)
        } else if (mutation === 2) {
          candidate = base58Encode(prefix, random.bytes(lengths[prefix]! + (random.int(2) ? 1 : -1)))
        } else if (mutation === 3) {
          candidate = candidate.slice(0, 1 + random.int(candidate.length - 1))
        }
        for (const [name, validate, accepted] of validators) {
          const expected = accepted.some(option => base58Decode(option, candidate) !== undefined)
          const got = validate(candidate) === valid
          verdicts.push(got ? '1' : '0')
          if (got !== expected) mismatches.push(name + '(' + candidate + ') at index ' + index + ' is ' + got)
        }
      }
      context.equal('the validators agree with Base58Check for 400 strings of seed ' + seed, mismatches.slice(0, 5), [])
      context.observation.verdictDigest = digest(verdicts)
      const owner = base58Encode('KT1', new Uint8Array(20).fill(3))
      context.observation.samples = {
        empty: utils.validateAddress(''), entrypointSuffix: utils.validateAddress(owner + '%default'),
        contractWithSuffix: utils.validateContractAddress(owner + '%transfer'), wrongChecksum: utils.validateAddress(owner.slice(0, -1) + (owner.endsWith('a') ? 'b' : 'a')),
        noPrefix: utils.validateAddress('abc'), validValue: valid
      }
      context.evidence.seed = seed
    }
  },
  {
    id: 'offline.signer-keys',
    title: 'Key import: seeds, 64-byte keys, a mismatched public half and malformed keys',
    async run(context) {
      const { InMemorySigner } = context.sdk.signer
      const seedA = createHash('sha256').update('sdk-chain/offline/edsk-a').digest()
      const seedB = createHash('sha256').update('sdk-chain/offline/edsk-b').digest()
      const pairA = nacl.sign.keyPair.fromSeed(seedA)
      const pairB = nacl.sign.keyPair.fromSeed(seedB)
      const hashOf = (publicKey: Uint8Array) => base58Encode('tz1', blake.blake2b(publicKey, undefined, 20))
      const long = (seed: Uint8Array, publicKey: Uint8Array) =>
        bs58check.encode(Buffer.concat([Buffer.from([43, 246, 78, 7]), seed, publicKey]))
      const good = base58Encode('edsk', seedA)
      const message = '05' + hex(seedB)
      const describe = async (key: string) => {
        const result = await outcome(async () => {
          const signer = new InMemorySigner(key)
          const account = await signer.publicKeyHash()
          const signature = base58Decode('edsig', (await signer.sign(message)).prefixSig)
          const hash = blake.blake2b(Buffer.from(message, 'hex'), undefined, 32)
          const verifies = (publicKey: Uint8Array) => signature !== undefined && nacl.sign.detached.verify(hash, signature, publicKey)
          return {
            reportsAccountOf: account === hashOf(pairA.publicKey) ? 'seed' : account === hashOf(pairB.publicKey) ? 'second half' : 'other',
            signsAs: verifies(pairA.publicKey) ? 'seed' : verifies(pairB.publicKey) ? 'second half' : 'other'
          }
        }, exact)
        return result.thrown ? { class: result.class, name: result.name, message: result.message } : result.value
      }
      const observed = {
        seed: await describe(good),
        seedAndItsPublicKey: await describe(long(seedA, pairA.publicKey)),
        seedAndAnotherPublicKey: await describe(long(seedA, pairB.publicKey)),
        wrongChecksum: await describe(good.slice(0, -1) + (good.endsWith('a') ? 'b' : 'a')),
        truncated: await describe(good.slice(0, 30)),
        empty: await describe(''),
        publicKeyAsSecret: await describe(base58Encode('edpk', pairA.publicKey)),
        encryptedWithoutPassphrase: await describe('edesk1GXwWmGjXiLHBKxGBxwmNvG21vKBh6FBxc4CyJ8adQQE2avP5vBB57ZUZ93Anm7i4k8RmsHaPzVAvpnHkFF')
      }
      context.equal('a seed and a matching 64-byte key report and sign as the seed account',
        [observed.seed, observed.seedAndItsPublicKey], [{ reportsAccountOf: 'seed', signsAs: 'seed' }, { reportsAccountOf: 'seed', signsAs: 'seed' }])
      context.observation.keys = observed
    }
  },
  {
    id: 'offline.micheline-parser',
    title: 'Parse the test contracts from Michelson text and compare with the JSON octez-client produced',
    async run(context) {
      const { Parser, emitMicheline } = context.sdk.michelCodec
      const observed: Record<string, unknown> = {}
      for (const [name, contract] of Object.entries(contracts)) {
        const parsed = new Parser().parseScript(contract.michelson)
        const same = canonical(parsed) === canonical(contract.code)
        const emitted = emitMicheline(parsed as never)
        const again = canonical(new Parser().parseScript(emitted)) === canonical(parsed)
        context.check(name + ': emitting and parsing again gives the same JSON', again)
        observed[name] = { sameAsOctez: same, parsedDigest: digest([canonical(parsed)]) }
      }
      for (const name of ['sink', 'ledger', 'tickets', 'forwarder']) {
        context.equal(name + ': the parser output equals the JSON from octez-client', (observed[name] as { sameAsOctez: boolean }).sameAsOctez, true)
      }
      const data = new Parser().parseMichelineExpression('(Pair 1 (Some "a") { Elt 1 0xcafe ; Elt 2 0x })')
      context.equal('a data expression parses to the expected JSON', data, {
        prim: 'Pair', args: [{ int: '1' }, { prim: 'Some', args: [{ string: 'a' }] },
          [{ prim: 'Elt', args: [{ int: '1' }, { bytes: 'cafe' }] }, { prim: 'Elt', args: [{ int: '2' }, { bytes: '' }] }]]
      })
      context.observation.contracts = observed
    }
  },
  {
    id: 'offline.michelson-encoder',
    title: 'Schema.Encode output typechecks on the node, is the value a person would write, and decodes back',
    async run(context) {
      const { Schema, MichelsonMap } = context.sdk.michelsonEncoder
      const { Parser } = context.sdk.michelCodec
      const owner = base58Encode('tz1', new Uint8Array(20).fill(5))
      const contract = base58Encode('KT1', new Uint8Array(20).fill(6))
      // Each case: a type, the JavaScript value for the encoder, and the Michelson value a person would write for it.
      // octez-client turns the written value and the type into JSON, so neither comes from Taquito.
      const cases: [string, string, () => unknown, string][] = [
        ['nat', 'nat', () => 5, '5'],
        ['largeNat', 'nat', () => '123456789012345678901234567890', '123456789012345678901234567890'],
        ['negativeInt', 'int', () => -42, '-42'],
        ['annotatedPair', '(pair (nat %amount) (string %memo) (bytes %payload))', () => ({ amount: 5, memo: 'hello', payload: 'cafe' }), 'Pair 5 "hello" 0xcafe'],
        ['positionalPair', '(pair nat (pair string bool))', () => ({ 0: 1, 1: 'x', 2: true }), 'Pair 1 "x" True'],
        ['optionSome', '(option (pair (nat %a) (nat %b)))', () => ({ a: 1, b: 2 }), 'Some (Pair 1 2)'],
        ['optionNone', '(option nat)', () => null, 'None'],
        ['unionLeft', '(or (nat %count) (string %label))', () => ({ count: 7 }), 'Left 7'],
        ['unionRight', '(or (nat %count) (string %label))', () => ({ label: 'seven' }), 'Right "seven"'],
        ['listOfPairs', '(list (pair (address %to) (mutez %amount)))', () => [{ to: owner, amount: 1 }, { to: contract, amount: 2000000 }],
          '{ Pair "' + owner + '" 1 ; Pair "' + contract + '" 2000000 }'],
        ['setSorted', '(set nat)', () => [30, 1, 200, 4], '{ 1 ; 4 ; 30 ; 200 }'],
        ['mapSorted', '(map string nat)', () => MichelsonMap.fromLiteral({ zebra: 1, apple: 2, mango: 3 }), '{ Elt "apple" 2 ; Elt "mango" 3 ; Elt "zebra" 1 }'],
        ['mapOfAddresses', '(map address nat)', () => MichelsonMap.fromLiteral({ [contract]: 1, [owner]: 2 }),
          '{ Elt "' + owner + '" 2 ; Elt "' + contract + '" 1 }'],
        ['timestamp', 'timestamp', () => '2024-02-29T12:00:00Z', '"2024-02-29T12:00:00Z"'],
        ['keyHash', 'key_hash', () => owner, '"' + owner + '"'],
        ['bytes', 'bytes', () => 'cafe00', '0xcafe00'],
        ['unit', 'unit', () => [['unit']], 'Unit'],
        ['nested', '(pair (map %ledger address (pair (nat %balance) (set %operators address))) (option %admin address))',
          () => ({ ledger: MichelsonMap.fromLiteral({ [owner]: { balance: 9, operators: [contract, owner] } }), admin: owner }),
          'Pair { Elt "' + owner + '" (Pair 9 { "' + owner + '" ; "' + contract + '" }) } (Some "' + owner + '")']
      ]
      const withoutParentheses = (text: string) => text.startsWith('(') ? text.slice(1, -1) : text
      const converted = await context.octez('convert', 'data',
        '{ ' + cases.map(([, typeText, , written]) => '{ ' + written + ' ; ' + withoutParentheses(typeText) + ' }').join(' ; ') + ' }', 'from', 'michelson', 'to', 'json')
      const written = JSON.parse(converted.slice(converted.indexOf('['))) as [unknown, unknown][]
      context.equal('octez-client converted every written value and type', written.length, cases.length)
      // The node's readable form of a value. Two values that mean the same have the same form.
      const normalized = (data: unknown, type: unknown) => nodeAnswer(() =>
        context.raw.post('/chains/main/blocks/head/helpers/scripts/normalize_data', { data, type, unparsing_mode: 'Readable' }))
      const readable = (value: unknown): unknown => JSON.parse(JSON.stringify(value, (_key, item) => {
        if (typeof item === 'symbol') return item.toString()
        if (item && typeof item === 'object' && typeof (item as { toFixed?: unknown }).toFixed === 'function') return (item as { toFixed(): string }).toFixed()
        if (item && typeof item === 'object' && typeof (item as { entries?: unknown }).entries === 'function' && !Array.isArray(item)) {
          return { map: [...(item as { entries(): Iterable<[unknown, unknown]> }).entries()] }
        }
        return item
      }))
      const encoded: string[] = []
      const decoded: Record<string, unknown> = {}
      for (const [index, [label, typeText, value]] of cases.entries()) {
        const type = new Parser().parseMichelineExpression(typeText)
        const schema = new Schema(type as never)
        const data = schema.Encode(value())
        encoded.push(label + ' ' + canonical(data))
        const check = await nodeAnswer(() => context.raw.post('/chains/main/blocks/head/helpers/scripts/typecheck_data', { data, type, gas: '1000000' }))
        context.check(label + ': the node typechecks the encoded value', check.ok, data)
        // A value of the right type can still be the wrong value, such as a list in reverse order.
        const [writtenData, writtenType] = written[index] ?? []
        const wanted = await normalized(writtenData, writtenType)
        const got = await normalized(data, writtenType)
        context.check(label + ': the node reads the written value', wanted.ok, writtenData)
        context.equal(label + ': the node reads the encoded value as the written value',
          got.ok ? canonical(got.value) : 'the node rejects the encoded value', wanted.ok ? canonical(wanted.value) : 'the node rejects the written value')
        decoded[label] = readable(schema.Execute(data))
      }
      context.observation.encodedDigest = digest(encoded)
      context.observation.decoded = decoded
      context.evidence.encoded = encoded
    }
  }
]
