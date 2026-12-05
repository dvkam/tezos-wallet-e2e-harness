import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { inventory } from '../scripts/kukai-artifact.mjs'

test('Kukai inventory sorts names by code unit without using locale collation', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'kukai-inventory-'))
  try {
    const names = ['B.js', 'a.js', '_x', 'Z']
    await Promise.all(names.map(name => writeFile(path.join(root, name), name)))
    t.mock.method(String.prototype, 'localeCompare', () => { throw new Error('Unexpected locale collation') })
    assert.deepEqual((await inventory(root, root)).map(file => file.path), ['B.js', 'Z', '_x', 'a.js'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
