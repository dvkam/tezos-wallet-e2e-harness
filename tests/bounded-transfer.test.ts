import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import ts from 'typescript'
import { localForger } from '@taquito/local-forging'
import blake from 'blakejs'
import bs58check from 'bs58check'
import nacl from 'tweetnacl'
import { requireLiveTransfer, verifyAppliedTransfer, verifyTransferLimits } from '../lib/bounded-transfer.ts'
import { deriveAddress } from '../lib/oracle.ts'
import { openTransferJournal } from '../e2e/shadownet-journal.ts'
import { createOneShotInjection } from '../e2e/shadownet-injection.ts'
import { findConfirmedTransfer } from '../e2e/shadownet-receipt.ts'
import { boundedTransferVerdict } from '../scripts/bounded-transfer-verdict.ts'

const { address: fixture, publicKey } = JSON.parse(await readFile('fixtures/account.json', 'utf8'))
const plan = {
  source: 'tz1VSUr8wwNhLAzempoch5d6hLRiTh8Cjcjb', recipient: 'tz1aSkwEot3L2kmUvcoxzjMomb9mvBNuzFK6',
  amountMutez: 1000, maxFeeMutez: 10000, maxBurnMutez: 100000
}
const transaction = {
  kind: 'transaction' as const, source: plan.source, destination: plan.recipient, amount: '1000',
  fee: '500', counter: '1', gas_limit: '2000', storage_limit: '257'
}
const branch = 'BL7aN4FRNydwCVRo4KB16FibBmu6LdzuTC4hxGqyziCVRhkdFBp'

test('live opt-in is mandatory and either use of the public fixture is refused', () => {
  assert.throws(() => requireLiveTransfer(plan, undefined, fixture), /requires SHADOWNET_LIVE_TRANSFER=YES/)
  assert.throws(() => requireLiveTransfer({ ...plan, source: fixture }, 'YES', fixture), /public fixture/)
  assert.throws(() => requireLiveTransfer({ ...plan, recipient: fixture }, 'YES', fixture), /public fixture/)
  assert.throws(() => requireLiveTransfer({ ...plan, amountMutez: 100001 }, 'YES', fixture))
  assert.deepEqual(requireLiveTransfer(plan, 'YES', fixture), plan)
})

test('shared oracle rejects a bad reveal, unrelated operation, and excessive fee or burn', () => {
  const metadata = { operation_result: { status: 'applied' } }
  const receipt = { hash: 'operation-hash', contents: [{ ...transaction, metadata }] }
  assert.ok(verifyAppliedTransfer(receipt, receipt.hash, plan, publicKey))
  assert.throws(() => verifyAppliedTransfer({
    ...receipt, contents: [{ ...receipt.contents[0], metadata: { operation_result: { status: 'failed' } } }]
  }, receipt.hash, plan, publicKey))
  assert.throws(() => verifyAppliedTransfer({
    ...receipt, contents: [{ kind: 'reveal', source: plan.source, public_key: 'wrong', metadata }, ...receipt.contents]
  }, receipt.hash, plan, publicKey), /reveal identity/)
  assert.throws(() => verifyTransferLimits([transaction, transaction], plan, publicKey, 250n), /Expected one transfer/)
  assert.throws(() => verifyTransferLimits([{ ...transaction, fee: '10001' }], plan, publicKey, 250n), /ceiling/)
  assert.throws(() => verifyTransferLimits([transaction], { ...plan, maxBurnMutez: 1000 }, publicKey, 250n), /ceiling/)
})

test('a timed-out submission retains its precomputed hash and cannot be retried', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'transfer-journal-test-'))
  try {
    const keys = nacl.sign.keyPair.fromSeed(new Uint8Array(32))
    const signingKey = bs58check.encode(Uint8Array.from([13, 15, 37, 217, ...keys.publicKey]))
    const source = deriveAddress(signingKey)
    const planForSigner = { ...plan, source }
    const journal = await openTransferJournal(directory, source)
    const reservation = await journal.reserve(planForSigner, signingKey, 42)
    const gate = createOneShotInjection({ plan: planForSigner, publicKey: signingKey, costPerByte: 250n, recordHash: reservation.recordHash })
    const unsigned = await localForger.forge({
      branch, contents: [{ ...transaction, source } as Parameters<typeof localForger.forge>[0]['contents'][number]]
    })
    const digest = blake.blake2b(Buffer.from('03' + unsigned, 'hex'), undefined, 32)
    const signature = Buffer.from(nacl.sign.detached(digest, keys.secretKey)).toString('hex')
    const body = async () => JSON.stringify(unsigned + signature)
    let submissions = 0
    const submit = async () => { submissions++; throw new Error('simulated RPC timeout') }
    await assert.rejects(gate.forward(body, submit), /Injection is not armed/)
    gate.arm()
    await assert.rejects(gate.forward(async () => JSON.stringify(unsigned + '00'.repeat(64)), submit), /Invalid signed transfer/)
    assert.equal((await journal.read()).hash, undefined)
    const attempts = await Promise.allSettled([gate.forward(body, submit), gate.forward(body, submit)])
    assert.deepEqual(attempts.map(attempt => attempt.status === 'rejected' && attempt.reason.message).sort(), [
      'Injection is not armed or was already attempted', 'simulated RPC timeout'
    ])
    await assert.rejects(gate.forward(body, submit), /already attempted/)
    assert.equal(submissions, 1)
    const entry = await journal.read()
    assert.equal(entry.status, 'pending')
    assert.match(entry.hash ?? '', /^o[1-9A-HJ-NP-Za-km-z]{50}$/)
    await assert.rejects(journal.reserve(planForSigner, signingKey, 43), /already has a Shadownet transfer journal/)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('reconciliation finds a confirmed transfer in a replacement of the pre-approval tip', async () => {
  const hash = 'operation-hash'
  const blockHash = (char: string) => 'B' + char.repeat(50)
  const [predecessor, inclusion, successor, confirmation] = ['a', 'b', 'c', 'd'].map(blockHash)
  const contract = '/context/contracts/' + plan.recipient + '/balance'
  const receipt = { hash, contents: [{ ...transaction, metadata: {
    operation_result: { status: 'applied', balance_updates: [{ contract: plan.recipient, change: '1000' }] }
  } }] }
  const responses = new Map<string, unknown>([
    ['head/header', { level: 44 }], ['42/hash', inclusion], ['44/hash', confirmation],
    [inclusion + '/operations', [[receipt]]], [inclusion + '/header', { level: 42, predecessor }],
    [inclusion + '/context/constants', { cost_per_byte: '250' }], [inclusion + '/metadata', {}],
    [predecessor + contract, '0'], [inclusion + contract, '1000'],
    [confirmation + '/header', { level: 44, predecessor: successor }],
    [successor + '/header', { level: 43, predecessor: inclusion }]
  ])
  const rpc = async (path: string) => {
    const key = path.replace('/chains/main/blocks/', '')
    assert.ok(responses.has(key), path)
    return responses.get(key)
  }
  const result = await findConfirmedTransfer(rpc, rpc, hash, 43, plan, publicKey)
  assert.equal(result?.level, 42)
  assert.deepEqual(result?.receipt, receipt)
})

test('an applied transfer is not green with degraded wallet health', () => {
  const verdict = boundedTransferVerdict({
    mode: 'live', workflow: 'passed', rpc: 'verified', transfer: 'applied',
    confirmation: { hash: 'hash', block: 'block', predecessor: 'predecessor' },
    health: { dapp: { status: 'clean' }, wallet: { status: 'degraded' }, unattributed: [] }
  })
  assert.equal(verdict.transfer, 'applied')
  assert.equal(verdict.status, 'workflow-passed-with-wallet-findings')
})

test('bounded transfer automation cannot interact directly with dApp DOM', async () => {
  for (const filename of ['e2e/bounded-transfer-flow.ts', 'e2e/temple-bounded-transfer.spec.ts']) {
    const source = ts.createSourceFile(filename, await readFile(filename, 'utf8'), ts.ScriptTarget.Latest, true)
    function visit(node: ts.Node) {
      if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
        const name = ts.isPropertyAccessExpression(node) ? node.name.text :
          ts.isStringLiteralLike(node.argumentExpression) ? node.argumentExpression.text : ''
        if (node.expression.getText(source) === 'app') {
          assert.ok(['goto', 'evaluate', 'waitForFunction'].includes(name), filename + ': direct dApp page interaction')
        }
        if (filename.endsWith('bounded-transfer-flow.ts')) {
          assert.doesNotMatch(name, /^(?:locator|getBy\w+|click|fill|press|keyboard|mouse|tap|type|dispatchEvent|querySelector(?:All)?|getElementById)$/, filename)
          if (name === 'evaluate' || name === 'waitForFunction') {
            const call = node.parent
            assert.ok(ts.isCallExpression(call) && call.arguments[0]?.getText(source).includes('window.dappApi'), filename)
          }
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
})
