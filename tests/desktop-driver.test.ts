import assert from 'node:assert/strict'
import { test } from 'node:test'
import { desktopSignRequester } from '../e2e/adapters/desktop-adapter.ts'
import { devtoolsEndpoint } from '../e2e/desktop/driver.ts'

test('a Maroni signing dialog counts only when it names the test dApp', () => {
  const requester = desktopSignRequester('maroni')
  assert.match('Sign Payload Request Maroni lifecycle test asks you to sign this payload.', requester)
  for (const text of ['Sign Payload Request', 'Sign Payload Request Another dApp asks you to sign this payload.',
    'Sign Payload Request Umami lifecycle test asks you to sign this payload.', 'Maroni lifecycle test/dApp Pairing Request',
    'Sign Payload Request Maroni lifecycle testX asks you to sign this payload.']) {
    assert.doesNotMatch(text, requester)
  }
})

test('an Amami signing dialog counts only when it names the test dApp', () => {
  const requester = desktopSignRequester('amami')
  assert.match('Close Signature request Review what this app wants you to sign. Amami lifecycle test Payload to sign', requester)
  for (const text of ['Signature request Review what this app wants you to sign.', 'Signature request Another dApp Payload to sign',
    'Signature request Maroni lifecycle test Payload to sign']) {
    assert.doesNotMatch(text, requester)
  }
})

test('reads the CDP port Chromium chose only once its announcement is complete', () => {
  const noise = '[1234:ERROR:bus.cc] Failed to connect to the bus\n'
  assert.equal(devtoolsEndpoint(noise), undefined)
  assert.equal(devtoolsEndpoint(noise + 'DevTools listening on ws://127.0.0.1:45'), undefined)
  assert.equal(devtoolsEndpoint(noise + 'DevTools listening on ws://127.0.0.1:45678/devtools/browser/abc\n'), 'http://127.0.0.1:45678')
  assert.equal(devtoolsEndpoint('DevTools listening on ws://192.0.2.1:45678/devtools/browser/abc\n'), undefined)
})
