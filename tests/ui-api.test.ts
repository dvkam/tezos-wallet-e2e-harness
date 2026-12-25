import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import type { NetworkType, PermissionScope, SignPayloadResponseOutput } from '@ecadlabs/beacon-types'
import { shadownet } from '../lib/shadownet.ts'
import { createMainnetApi } from '../src/mainnet-ui.ts'
import { createP2PPairing } from '../src/p2p-pairing.ts'
import { requestPayloads } from '../src/request-payloads.ts'
import { createRequestsApi } from '../src/requests-ui.ts'
import { sandboxChain } from '../src/sandbox-chain.ts'
import { createSandboxApi } from '../src/sandbox-ui.ts'
import { createShadownetApi } from '../src/shadownet-ui.ts'
import { createTemplePairing } from '../src/temple-pairing.ts'
import { stateUpdates, type UiApi } from '../src/ui-api.ts'
import { bindUi } from '../src/ui-binding.ts'

class Button extends EventTarget {
  readonly tagName = 'BUTTON'
  disabled = false
  hidden = false

  click() {
    if (!this.disabled && !this.hidden) this.dispatchEvent(new Event('click'))
  }
}

function bind<Action extends string, Result>(api: UiApi<Action, Result>) {
  const buttons = new Map<Action, Button>(api.actions.map(id => [id, new Button()]))
  const result = { textContent: '', dataset: { ready: '' } }
  const p2pDisplay = { textContent: '', dataset: {} as { ready?: string } }
  const document = {
    getElementById(id: Action | 'result' | 'pairing-p2p') {
      if (id === 'result') return result
      if (id === 'pairing-p2p') return p2pDisplay
      return buttons.get(id)
    }
  }
  bindUi(api, document as unknown as Document)
  assert.equal(result.dataset.ready, 'true')
  return {
    result,
    p2pDisplay,
    button(id: Action) {
      const button = buttons.get(id)
      assert.ok(button)
      return button
    }
  }
}

const account = { address: 'test address', publicKey: 'test key', network: 'mainnet' as NetworkType }
function mainnet(beforeBind?: (api: ReturnType<typeof createMainnetApi>) => void) {
  const paired: string[] = []
  const pairing = createTemplePairing(payload => { paired.push(payload) })
  let active: typeof account | null = null
  const calls: string[] = []
  const api = createMainnetApi({
    requestPermission: async () => {
      calls.push('permission')
      active = account
      pairing.prepare('mainnet peer')
      return account
    },
    signChallenge: async () => {
      calls.push('sign')
      throw { errorType: 'ABORTED_ERROR' }
    },
    disconnect: async () => { calls.push('disconnect'); active = null },
    activeAccount: async () => { calls.push('account'); return active }
  }, pairing)
  beforeBind?.(api)
  return { api, pairing, paired, calls, ...bind(api) }
}

test('mainnet buttons and direct invocation share calls, controls, and sequenced result history', async () => {
  const browser = mainnet()
  const machine = mainnet()
  const browserStates: ReturnType<typeof browser.api.getState>[] = []
  const machineStates: typeof browserStates = []
  const unsubscribe = browser.api.subscribe(state => browserStates.push(state))
  machine.api.subscribe(state => machineStates.push(state))
  assert.equal(browser.button('connect-temple').disabled, true)
  assert.equal(browser.result.textContent, '')
  await assert.rejects(machine.api.invoke('connect-temple'), /Action unavailable/)

  for (const action of ['permission', 'connect-temple', 'sign', 'account', 'disconnect', 'account'] as const) {
    assert.equal(browser.button(action).disabled, false)
    browser.button(action).click()
    await machine.api.invoke(action)
    await setImmediate()
    assert.deepEqual(browser.api.getState(), machine.api.getState())
    assert.equal(browser.result.textContent, machine.result.textContent)
  }
  assert.deepEqual(browserStates, machineStates)
  assert.deepEqual(browser.calls, machine.calls)
  assert.deepEqual(browser.paired, ['mainnet peer'])
  assert.deepEqual(browser.paired, machine.paired)
  assert.equal(browser.button('connect-temple').disabled, true)
  await assert.rejects(machine.api.invoke('connect-temple'), /Action unavailable/)
  assert.deepEqual(browserStates[0]?.result, { operation: 'permission', sequence: 1, status: 'pending', history: [] })
  const history = [
    { operation: 'permission', sequence: 1, status: 'passed', value: account },
    { operation: 'sign', sequence: 2, status: 'rejected',
      error: { name: 'BeaconProtocolError', message: 'ABORTED_ERROR', code: 'ABORTED_ERROR' } },
    { operation: 'account', sequence: 3, status: 'passed', value: account },
    { operation: 'disconnect', sequence: 4, status: 'passed', value: null },
    { operation: 'account', sequence: 5, status: 'passed', value: null }
  ]
  assert.deepEqual(JSON.parse(browser.result.textContent), { ...history[4], history })
  const updates = browserStates.length
  unsubscribe()
  await browser.api.invoke('account')
  assert.equal(browserStates.length, updates)
})

test('Temple pairing is hidden in default mode and consumes one payload per readiness event', () => {
  const defaultPicker = createTemplePairing(undefined)
  defaultPicker.prepare('unused')
  assert.deepEqual(defaultPicker.getState(), { hidden: true, disabled: true })
  assert.throws(() => defaultPicker.connectTemple(), /Pairing is not ready/)

  const sent: string[] = []
  const pairing = createTemplePairing(payload => { sent.push(payload) })
  const states: boolean[] = []
  pairing.subscribe(state => states.push(state.disabled))
  assert.deepEqual(pairing.getState(), { hidden: false, disabled: true })
  assert.throws(() => pairing.connectTemple(), /Pairing is not ready/)
  pairing.prepare('first')
  pairing.connectTemple()
  assert.throws(() => pairing.connectTemple(), /Pairing is not ready/)
  pairing.prepare('second')
  pairing.connectTemple()
  assert.deepEqual(states, [false, true, false, true])
  assert.deepEqual(sent, ['first', 'second'])
})

test('a subscriber that immediately connects Temple leaves later subscribers and the button disabled', async () => {
  let connect: Promise<void> | undefined
  const browser = mainnet(api => {
    api.subscribe(state => {
      if (!state.controls['connect-temple'].disabled) connect = api.invoke('connect-temple')
    })
  })
  const later: boolean[] = []
  browser.api.subscribe(state => later.push(state.controls['connect-temple'].disabled))

  browser.pairing.prepare('ready peer')
  assert.ok(connect)
  await connect
  assert.deepEqual(browser.paired, ['ready peer'])
  assert.equal(browser.api.getState().controls['connect-temple'].disabled, true)
  assert.deepEqual(later, [false, true])
  assert.equal(browser.button('connect-temple').disabled, true)
})

test('state notifications coalesce nested publishes and skip listeners removed mid-cycle', () => {
  let current = 0
  const updates = stateUpdates(() => current)
  updates.subscribe(state => {
    if (state !== 0) return
    unsubscribe()
    current = 1
    updates.publish()
    current = 2
    updates.publish()
  })
  const unsubscribe = updates.subscribe(() => assert.fail('Unsubscribed listener was notified'))
  const later: number[] = []
  updates.subscribe(state => later.push(state))

  updates.publish()
  assert.deepEqual(later, [0, 2])
})

test('P2P permission resets and publishes the pairing descriptor through either interaction path', async () => {
  function p2p() {
    const pairing = createP2PPairing()
    const api = createMainnetApi({
      requestPermission: async () => account,
      signChallenge: async () => { throw new Error('Unexpected signing request') },
      disconnect: async () => {},
      activeAccount: async () => null
    }, createTemplePairing(undefined), pairing)
    return { api, pairing, ...bind(api) }
  }
  const browser = p2p()
  const machine = p2p()
  assert.deepEqual(browser.p2pDisplay, { textContent: '', dataset: {} })
  assert.equal(browser.button('connect-temple').hidden, true)
  await assert.rejects(machine.api.invoke('connect-temple'), /Action unavailable/)
  await Promise.all([browser, machine].map(({ pairing }) => pairing.prepare(Promise.resolve('previous peer'))))
  assert.deepEqual(browser.p2pDisplay, { textContent: 'previous peer', dataset: { ready: 'true' } })

  browser.button('permission').click()
  const permission = machine.api.invoke('permission')
  assert.deepEqual(browser.api.getState(), machine.api.getState())
  assert.deepEqual(machine.api.getState().p2pPairing, { descriptor: '', ready: false })
  assert.deepEqual(browser.p2pDisplay, { textContent: '', dataset: { ready: 'false' } })

  await Promise.all([
    permission,
    ...[browser, machine].map(({ pairing }) => pairing.prepare(Promise.resolve('current peer')))
  ])
  assert.deepEqual(browser.api.getState(), machine.api.getState())
  assert.deepEqual(machine.api.getState().p2pPairing, { descriptor: 'current peer', ready: true })
  assert.deepEqual(browser.p2pDisplay, { textContent: 'current peer', dataset: { ready: 'true' } })
  assert.deepEqual(browser.p2pDisplay, machine.p2pDisplay)
  assert.equal(browser.result.textContent, machine.result.textContent)
  assert.equal(Object.hasOwn(JSON.parse(browser.result.textContent), 'p2pPairing'), false)
})

test('A desktop wallet page allows one in-flight action and publishes SDK acknowledgement and response IDs', async () => {
  let acknowledge: ((id: string) => void) | undefined
  let grant!: (value: typeof account & { responseId: string }) => void
  const api = createMainnetApi({
    requestPermission: () => new Promise(resolve => { grant = resolve }),
    signChallenge: async () => { throw { id: 'rejected-sign', errorType: 'ABORTED_ERROR' } },
    activeAccount: async () => null,
    disconnect: async () => {}
  }, createTemplePairing(undefined), createP2PPairing(), receive => { acknowledge = receive })
  const browser = bind(api)
  browser.button('permission').click()
  assert.equal(browser.button('sign').disabled, true)
  await assert.rejects(api.invoke('sign'), /Action unavailable/)
  acknowledge?.('permission-id')
  acknowledge?.('superseding-id')
  assert.deepEqual(api.getState().result?.beacon, { requestId: 'permission-id' })
  grant({ ...account, responseId: 'permission-id' })
  await setImmediate()
  assert.deepEqual(api.getState().result?.beacon, { requestId: 'permission-id', responseId: 'permission-id' })
  assert.equal(browser.button('sign').disabled, false)
  const sign = api.invoke('sign')
  acknowledge?.('permission-id')
  assert.deepEqual(api.getState().result?.beacon, {})
  acknowledge?.('rejected-sign')
  await sign
  assert.deepEqual(api.getState().result?.beacon, { requestId: 'rejected-sign', responseId: 'rejected-sign' })
})

const network = { type: 'custom' as NetworkType, name: sandboxChain.name, rpcUrl: 'http://127.0.0.1:1234/temple' }
const scopes = ['operation_request', 'sign'] as PermissionScope[]

function sandbox(transferMode: boolean, overrides: Partial<Parameters<typeof createSandboxApi>[0]> = {}) {
  const calls: string[] = []
  const pairing = createTemplePairing(payload => { calls.push(payload) })
  const api = createSandboxApi({
    getChainId: async () => sandboxChain.id,
    getGenesis: async () => sandboxChain.genesis,
    requestPermissions: async () => { calls.push('permission') },
    activeAccount: async () => ({ network, scopes }),
    getAddress: async () => account.address,
    getPublicKey: async () => account.publicKey,
    sendTransfer: async () => { calls.push('transfer'); return 'operation hash' },
    ...overrides
  }, pairing, network, transferMode)
  return { api, calls, pairing, ...bind(api) }
}

test('sandbox buttons and direct invocation share permission and transfer gating and results', async () => {
  const browser = sandbox(true)
  const machine = sandbox(true)
  assert.equal(browser.button('transfer').disabled, true)
  assert.equal(browser.button('permission').disabled, false)
  assert.equal(browser.button('connect-temple').disabled, true)
  await assert.rejects(machine.api.invoke('transfer'), /Action unavailable/)
  await assert.rejects(machine.api.invoke('connect-temple'), /Action unavailable/)

  browser.pairing.prepare('sandbox peer')
  machine.pairing.prepare('sandbox peer')
  for (const action of ['connect-temple', 'permission', 'transfer'] as const) {
    assert.equal(browser.button(action).disabled, false)
    browser.button(action).click()
    const pending = machine.api.invoke(action)
    assert.equal(browser.button(action).disabled, true)
    assert.equal(machine.api.getState().controls[action].disabled, true)
    const duplicate = assert.rejects(machine.api.invoke(action), /Action unavailable/)
    if (action === 'permission') {
      assert.equal(browser.button('transfer').disabled, true)
      await assert.rejects(machine.api.invoke('transfer'), /Action unavailable/)
    }
    await duplicate
    await pending
    await setImmediate()
    assert.deepEqual(browser.api.getState(), machine.api.getState())
    assert.equal(browser.result.textContent, machine.result.textContent)
    if (action === 'permission') {
      assert.deepEqual(JSON.parse(browser.result.textContent), {
        status: 'passed', address: account.address, publicKey: account.publicKey, network, scopes
      })
    }
  }
  assert.deepEqual(browser.calls, ['sandbox peer', 'permission', 'transfer'])
  assert.deepEqual(browser.calls, machine.calls)
  assert.deepEqual(JSON.parse(browser.result.textContent), {
    operation: 'transfer', status: 'passed', hash: 'operation hash'
  })
  await assert.rejects(machine.api.invoke('transfer'), /Action unavailable/)
})

test('sandbox network-only and rejected permission cannot unlock transfer', async () => {
  const networkOnly = sandbox(false)
  await networkOnly.api.invoke('permission')
  assert.equal(networkOnly.button('transfer').disabled, true)
  await assert.rejects(networkOnly.api.invoke('transfer'), /Action unavailable/)

  const rejected = sandbox(true, { getChainId: async () => 'wrong chain' })
  await rejected.api.invoke('permission')
  assert.deepEqual(rejected.calls, [])
  assert.deepEqual(JSON.parse(rejected.result.textContent), {
    status: 'rejected', error: { name: 'Error', message: 'Unexpected dApp chain ID' }
  })
  await assert.rejects(rejected.api.invoke('permission'), /Action unavailable/)
  await assert.rejects(rejected.api.invoke('transfer'), /Action unavailable/)
})

test('sandbox rechecks account network and chain before calling the transfer adapter', async () => {
  let activeNetwork = network
  const wrongNetwork = sandbox(true, { activeAccount: async () => ({ network: activeNetwork, scopes }) })
  await wrongNetwork.api.invoke('permission')
  activeNetwork = { ...network, rpcUrl: 'wrong rpc' }
  await wrongNetwork.api.invoke('transfer')
  assert.deepEqual(JSON.parse(wrongNetwork.result.textContent), {
    operation: 'transfer', status: 'rejected',
    error: { name: 'Error', message: 'The active account is outside the sandbox network' }
  })
  assert.deepEqual(wrongNetwork.calls, ['permission'])

  const wrongGenesis = sandbox(true, { getGenesis: async () => 'wrong genesis' })
  await wrongGenesis.api.invoke('permission')
  await wrongGenesis.api.invoke('transfer')
  assert.deepEqual(JSON.parse(wrongGenesis.result.textContent), {
    operation: 'transfer', status: 'rejected',
    error: { name: 'Error', message: 'The sandbox chain changed before transfer' }
  })
  assert.deepEqual(wrongGenesis.calls, ['permission'])
  await assert.rejects(wrongGenesis.api.invoke('transfer'), /Action unavailable/)
})

const shadownetNetwork = { ...network, name: 'Shadownet read-only' }

function shadownetPreflight(
  overrides: Partial<Parameters<typeof createShadownetApi>[0]> = {}
) {
  const calls: string[] = []
  const pairing = createTemplePairing(peer => { calls.push(peer) })
  let approve: (() => void) | undefined
  const api = createShadownetApi({
    getChainId: async () => { calls.push('chain'); return shadownet.id },
    getGenesis: async () => { calls.push('genesis'); return shadownet.genesis },
    requestPermissions: () => {
      calls.push('permission')
      pairing.prepare('Shadownet peer')
      return new Promise<void>(resolve => { approve = resolve })
    },
    activeAccount: async () => ({ network: shadownetNetwork }),
    getAddress: async () => account.address,
    ...overrides
  }, pairing)
  return {
    api, calls, ...bind(api),
    approve() {
      assert.ok(approve)
      approve()
    }
  }
}

test('Shadownet read-only permission and pairing share one click and machine path with transfer disabled', async () => {
  const browser = shadownetPreflight()
  const machine = shadownetPreflight()
  assert.deepEqual(machine.api.actions, ['permission', 'connect-temple', 'transfer'])
  assert.equal(browser.button('transfer').hidden, true)
  await assert.rejects(machine.api.invoke('transfer'), /Action unavailable/)
  assert.equal(browser.button('connect-temple').disabled, true)
  await assert.rejects(machine.api.invoke('connect-temple'), /Action unavailable/)

  browser.button('permission').click()
  const permission = machine.api.invoke('permission')
  assert.equal(browser.button('permission').disabled, true)
  await assert.rejects(machine.api.invoke('permission'), /Action unavailable/)
  await setImmediate()
  assert.equal(browser.button('connect-temple').disabled, false)
  browser.button('connect-temple').click()
  await machine.api.invoke('connect-temple')
  assert.equal(browser.button('connect-temple').disabled, true)
  await assert.rejects(machine.api.invoke('connect-temple'), /Action unavailable/)
  browser.approve()
  machine.approve()
  await permission

  assert.deepEqual(browser.calls, ['chain', 'genesis', 'permission', 'Shadownet peer'])
  assert.deepEqual(browser.calls, machine.calls)
  assert.deepEqual(browser.api.getState(), machine.api.getState())
  assert.equal(browser.result.textContent, machine.result.textContent)
  assert.deepEqual(JSON.parse(browser.result.textContent), {
    status: 'passed', address: account.address, network: shadownetNetwork
  })
  await assert.rejects(machine.api.invoke('permission'), /Action unavailable/)
})

test('Shadownet checks chain ID and genesis before requesting wallet permission', async () => {
  for (const overrides of [
    { getChainId: async () => 'wrong chain' },
    { getGenesis: async () => 'wrong genesis' }
  ]) {
    const browser = shadownetPreflight(overrides)
    await browser.api.invoke('permission')
    assert.equal(browser.calls.includes('permission'), false)
    assert.deepEqual(JSON.parse(browser.result.textContent), {
      status: 'rejected', error: { name: 'Error', message: 'Unexpected dApp chain identity' }
    })
    await assert.rejects(browser.api.invoke('permission'), /Action unavailable/)
  }
})

function requests(
  custom = true,
  requestOperation: () => Promise<string> = async () => { throw { errorType: 'ABORTED_ERROR' } }
) {
  const calls: unknown[] = []
  const pairing = createTemplePairing(custom ? peer => { calls.push(peer) } : undefined)
  const api = createRequestsApi({
    requestPermissions: async () => { calls.push('permission'); pairing.prepare('requests peer') },
    activeAccount: async () => { calls.push('account'); return { address: account.address, network: account.network } },
    requestSignature: async (payload, kind) => {
      calls.push([kind, payload])
      return {
        type: 'sign_payload_response' as SignPayloadResponseOutput['type'],
        id: kind, version: '3', senderId: 'sender', signature: 'test signature',
        signingType: kind as SignPayloadResponseOutput['signingType']
      }
    },
    requestOperation: () => { calls.push('operation'); return requestOperation() }
  }, pairing)
  return { api, calls, ...bind(api) }
}

test('request types share the button and API paths without changing evidence, sequence or picker gating', async () => {
  const browser = requests()
  const machine = requests()
  const identity = { address: account.address, network: account.network }
  await assert.rejects(machine.api.invoke('connect-temple'), /Action unavailable/)

  const outcomes = []
  for (const action of ['permission', 'connect-temple', 'sign-raw', 'sign-operation', 'operation', 'account'] as const) {
    assert.equal(browser.button(action).disabled, false)
    browser.button(action).click()
    const pending = machine.api.invoke(action)
    assert.deepEqual(browser.api.getState(), machine.api.getState())
    if (action === 'permission') {
      assert.deepEqual(JSON.parse(browser.result.textContent), { operation: action, sequence: 1, status: 'pending' })
    }
    await pending
    await setImmediate()
    assert.deepEqual(browser.api.getState(), machine.api.getState())
    assert.equal(browser.result.textContent, machine.result.textContent)
    if (action !== 'connect-temple') outcomes.push(JSON.parse(browser.result.textContent))
  }

  assert.deepEqual(browser.calls, machine.calls)
  assert.deepEqual(browser.calls, ['permission', 'account', 'requests peer', ['raw', requestPayloads.raw],
    ['operation', requestPayloads.operation], 'operation', 'account'])
  assert.deepEqual(outcomes, [
    { operation: 'permission', sequence: 1, status: 'passed', value: identity },
    ...(['raw', 'operation'] as const).map((kind, index) => ({
      operation: 'sign-' + kind, sequence: index + 2, status: 'passed',
      value: { requestedPayload: requestPayloads[kind], response: {
        type: 'sign_payload_response', id: kind, version: '3', senderId: 'sender',
        signature: 'test signature', signingType: kind
      } }
    })),
    { operation: 'operation', sequence: 4, status: 'rejected',
      error: { name: 'BeaconProtocolError', message: 'ABORTED_ERROR', code: 'ABORTED_ERROR' },
      errorShape: { constructorName: 'Object', name: null, errorType: 'ABORTED_ERROR', code: null, isError: false } },
    { operation: 'account', sequence: 5, status: 'passed', value: identity }
  ])
  assert.equal(browser.button('connect-temple').disabled, true)
  await assert.rejects(machine.api.invoke('connect-temple'), /Action unavailable/)
})

test('request types hide Temple pairing outside custom mode and report a returned broadcast hash', async () => {
  const browser = requests(false, async () => 'operation hash')
  await browser.api.invoke('permission')
  assert.equal(browser.button('connect-temple').hidden, true)
  assert.equal(browser.button('connect-temple').disabled, true)
  await assert.rejects(browser.api.invoke('connect-temple'), /Action unavailable/)
  await browser.api.invoke('operation')
  assert.deepEqual(JSON.parse(browser.result.textContent), {
    operation: 'operation', sequence: 2, status: 'passed', value: { broadcastHash: 'operation hash' }
  })
})
