import assert from 'node:assert/strict'
import { test } from 'node:test'
import fs, { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import os, { tmpdir } from 'node:os'
import path from 'node:path'
import { prepareWorkspace, parseRunArgs, sha256 } from '../scripts/consumer-workspace.mjs'

test('prepares selected dependencies without modifying the checkout or copying wallet state', async t => {
  t.mock.method(os, 'release', () => 'linux')
  t.mock.method(fs, 'statfs', async () => ({ bavail: 1024 ** 2, bsize: 4096 }))
  const sourceRoot = process.cwd()
  const reportDirectory = await mkdtemp(path.join(tmpdir(), 'consumer-preparation-test-'))
  const original = await readFile('package-lock.json')
  let workspace: string | undefined
  try {
    const prepared = await prepareWorkspace({ sourceRoot, lane: 'stable', reportDirectory })
    workspace = prepared.workspace
    assert.notEqual(workspace, sourceRoot)
    assert.equal(path.dirname(prepared.temporaryDirectory), workspace)
    assert.deepEqual(await readdir(prepared.temporaryDirectory), [])
    assert.deepEqual(await readFile(path.join(workspace, 'package-lock.json')), await readFile('consumers/stable/package-lock.json'))
    assert.equal(sha256(await readFile('package-lock.json')), sha256(original))
    await assert.rejects(readFile(path.join(workspace, '.artifacts/temple/chrome.zip')), { code: 'ENOENT' })
    assert.equal(parseRunArgs(['transfer', '--lane', 'candidate']).lane, 'candidate')
    assert.throws(() => parseRunArgs(['transfer', '--lane', '../main']), /Unknown/)
  } finally {
    if (workspace) await rm(workspace, { recursive: true, force: true })
    await rm(reportDirectory, { recursive: true, force: true })
  }
})
