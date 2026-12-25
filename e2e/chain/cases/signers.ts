import { setTimeout as sleep } from 'node:timers/promises'
import { describeError } from '../errors.ts'
import type { Account, CaseContext, ChainCase } from '../harness.ts'
import type { Curve } from '../keys.ts'
import { costs, sendApplied } from './shared.ts'

const payload = '05010000000b73646b2d636861696e2d31'

// octez-client derives the address and public key of a secret key on its own.
async function octezIdentity(context: CaseContext, alias: string, secretKey?: string) {
  if (secretKey) await context.octez('import', 'secret', 'key', alias, 'unencrypted:' + secretKey, '--force')
  const shown = await context.octez('show', 'address', alias, '-S')
  return {
    address: /^Hash: (\S+)$/m.exec(shown)?.[1] ?? '',
    publicKey: /^Public Key: (\S+)$/m.exec(shown)?.[1] ?? '',
    secretKey: /^Secret Key: unencrypted:(\S+)$/m.exec(shown)?.[1] ?? ''
  }
}

async function signAndCheck(context: CaseContext, alias: string, secretKey: string) {
  const signer = new context.sdk.signer.InMemorySigner(secretKey)
  const signed = await signer.sign(payload)
  let verdict: string
  try {
    verdict = (await context.octez('check', 'that', 'bytes', '0x' + payload, 'were', 'signed', 'by', alias, 'to', 'produce', signed.prefixSig)).trim()
  } catch (error) {
    verdict = 'octez-client rejected the signature: ' + String((error as { stderr?: string }).stderr ?? error).slice(-300)
  }
  context.check('octez-client verifies the signature Taquito produced', /Signature check successful/.test(verdict), verdict)
  return {
    prefix: /^(edsig|spsig|p2sig|BLsig|mdsig|sig)/.exec(signed.prefixSig)?.[1] ?? 'other',
    sigIsPrefixSig: signed.sig === signed.prefixSig,
    signedBytesAreBytesPlusSignature: signed.sbytes.startsWith(payload) && signed.sbytes.length > payload.length
  }
}

async function transferWith(context: CaseContext, owner: Account, recipient: Account) {
  const tezos = context.toolkit(owner)
  const { found } = await sendApplied(context, owner, 'transfer', ['transaction'],
    () => tezos.contract.transfer({ to: recipient.address, amount: 1 }))
  context.equal('the node has the public key octez-client derived', await context.raw.managerKey(owner.address), owner.publicKey)
  context.equal('the recipient holds 1 tez', await context.raw.balance(recipient.address), 1_000_000n)
  return found
}

function signerCase(prefix: string, curve: Curve): ChainCase {
  return {
    id: 'signer.' + prefix,
    title: 'Reveal and transfer signed with a ' + prefix + ' key (' + curve + ')',
    accounts: { owner: { curve, tez: 10 }, recipient: { tez: 0 } },
    async run(context) {
      const owner = context.accounts.owner!
      const alias = 'sdk-' + prefix
      const identity = await octezIdentity(context, alias, owner.secretKey)
      context.check('octez-client accepts the generated key', identity.address.startsWith(prefix), identity.address)
      if (owner.unavailable) {
        context.observation.supported = false
        context.observation.loadError = owner.unavailable
        return
      }
      context.equal('Taquito derives the address octez-client derives', owner.address, identity.address)
      context.equal('Taquito derives the public key octez-client derives', owner.publicKey, identity.publicKey)
      const found = await transferWith(context, owner, context.accounts.recipient!)
      context.observation.supported = true
      context.observation.costs = costs(found)
      context.observation.signature = await signAndCheck(context, alias, owner.secretKey)
    }
  }
}

export const signerCases: ChainCase[] = [
  signerCase('tz1', 'ed25519'),
  signerCase('tz2', 'secp256k1'),
  signerCase('tz3', 'p256'),
  signerCase('tz4', 'bls'),
  {
    id: 'signer.tz5',
    title: 'Reveal and transfer signed with a tz5 key (ML-DSA-44) that octez-client generated',
    accounts: { recipient: { tez: 0 } },
    async run(context) {
      const constants = await context.raw.get('/chains/main/blocks/head/context/constants') as { tz5_account_enable?: boolean }
      context.equal('the protocol accepts tz5 accounts', constants.tz5_account_enable, true)
      const alias = 'sdk-tz5'
      await context.octez('gen', 'keys', alias, '--sig', 'mldsa44', '--force')
      const identity = await octezIdentity(context, alias)
      context.check('octez-client generated a tz5 key', identity.address.startsWith('tz5') && identity.secretKey.startsWith('mdsk'), identity.address)
      let owner: Account
      try {
        const signer = new context.sdk.signer.InMemorySigner(identity.secretKey)
        owner = { name: alias, curve: 'ed25519', secretKey: identity.secretKey, tez: 10, address: await signer.publicKeyHash(), publicKey: await signer.publicKey() }
      } catch (error) {
        context.observation.supported = false
        context.observation.loadError = describeError(error).class
        return
      }
      context.equal('Taquito derives the address octez-client derives', owner.address, identity.address)
      context.equal('Taquito derives the public key octez-client derives', owner.publicKey, identity.publicKey)
      await context.octez('--wait', 'none', 'transfer', '10', 'from', 'alice', 'to', identity.address, '--burn-cap', '1')
      const deadline = Date.now() + 60_000
      while (await context.raw.balance(identity.address) === 0n) {
        if (Date.now() > deadline) throw new Error('octez-client did not fund the tz5 account')
        await sleep(500)
      }
      await transferWith(context, owner, context.accounts.recipient!)
      context.observation.supported = true
      context.observation.signature = await signAndCheck(context, alias, identity.secretKey)
    }
  }
]
