import assert from 'node:assert/strict'
import { test } from 'node:test'
import { validateGraph, validateBrowserVersion } from '../scripts/consumer-graph.ts'

const packages = {
  '': { name: 'test', version: '0.1.0', dependencies: { '@ecadlabs/beacon-dapp': '4.8.5-ecad' } },
  'node_modules/@ecadlabs/beacon-dapp': {
    version: '4.8.5-ecad',
    resolved: 'https://registry.npmjs.org/@ecadlabs/beacon-dapp/-/beacon-dapp-4.8.5-ecad.tgz',
    integrity: 'sha512-test'
  }
}
test('rejects an installed dependency that differs from the selected lock, including nested SDK copies', () => {
  const installed = [
    { path: 'node_modules/@ecadlabs/beacon-dapp', name: '@ecadlabs/beacon-dapp', version: '4.8.5-ecad' }
  ]
  assert.doesNotThrow(() => validateGraph({ packages }, installed))
  assert.throws(() => validateGraph({ packages }, [{ ...installed[0], name: '@other/sdk' }]), /name/)
  assert.throws(() => validateGraph({ packages }, [{ ...installed[0], version: '4.8.4-ecad' }]), /version/)
  assert.throws(() => validateGraph({ packages }, [...installed, {
    path: 'node_modules/other/node_modules/@ecadlabs/beacon-dapp', name: '@ecadlabs/beacon-dapp', version: '4.8.4-ecad'
  }]), /not in the lock/)
})

test('requires sha512 integrity and clean registry.npmjs.org .tgz URLs while accepting scoped packages', () => {
  const installed = [
    { path: 'node_modules/@ecadlabs/beacon-dapp', name: '@ecadlabs/beacon-dapp', version: '4.8.5-ecad' }
  ]
  const withEntry = (override: Record<string, unknown>) => ({
    packages: {
      '': packages[''],
      'node_modules/@ecadlabs/beacon-dapp': { ...packages['node_modules/@ecadlabs/beacon-dapp'], ...override }
    }
  })
  assert.doesNotThrow(() => validateGraph(withEntry({}), installed))
  for (const integrity of ['sha1-weak', 'md5-weak', 'plain']) {
    assert.throws(() => validateGraph(withEntry({ integrity }), installed), /integrity/)
  }
  for (const resolved of [
    'https://registry.npmjs.org/@ecadlabs/beacon-dapp/-/beacon-dapp-4.8.5-ecad.tgz?x=1',
    'https://registry.npmjs.org/@ecadlabs/beacon-dapp/-/beacon-dapp-4.8.5-ecad.tgz#frag',
    'https://registry.npmjs.org/@ecadlabs/beacon-dapp/-/beacon-dapp-4.8.5-ecad.zip',
    'https://user@registry.npmjs.org/@ecadlabs/beacon-dapp/-/beacon-dapp-4.8.5-ecad.tgz',
    'https://registry.npmjs.org:8443/@ecadlabs/beacon-dapp/-/beacon-dapp-4.8.5-ecad.tgz',
    'https://registry.npmjs.org.evil.test/@ecadlabs/beacon-dapp/-/beacon-dapp-4.8.5-ecad.tgz',
    'http://registry.npmjs.org/@ecadlabs/beacon-dapp/-/beacon-dapp-4.8.5-ecad.tgz'
  ]) {
    assert.throws(() => validateGraph(withEntry({ resolved }), installed), /provenance|tarball/)
  }
})

test('requires the actual Chromium version to match the pinned browser', () => {
  assert.doesNotThrow(() => validateBrowserVersion('148.0.0.1', 'Chromium 148.0.0.1'))
  assert.throws(() => validateBrowserVersion('148.0.0.1', 'Chromium 147.0.0.1'), /differs/)
  assert.throws(() => validateBrowserVersion(undefined, 'Chromium 148.0.0.1'), /differs/)
})
