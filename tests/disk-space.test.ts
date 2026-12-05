import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { prepareWorkspace } from '../scripts/consumer-workspace.mjs'
import { ensureDiskSpace } from '../scripts/disk-space.mjs'

const blocksPerGiB = 1024 ** 3 / 4096

test('low workspace space aborts before creating a workspace', async t => {
  t.mock.method(os, 'release', () => 'linux')
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'low-disk-'))
  const original = process.env.TMPDIR
  process.env.TMPDIR = root
  try {
    const statfs = t.mock.method(fs, 'statfs', async () => ({ bavail: 3 * blocksPerGiB, bsize: 4096 }))
    await assert.rejects(prepareWorkspace({ sourceRoot: '', lane: 'stable', reportDirectory: root }),
      /Not enough free space .*3\.00 GiB available; at least 4 GiB required before installing/)
    assert.deepEqual(statfs.mock.calls.map(call => call.arguments[0]), [root])
    assert.deepEqual(await fs.readdir(root), [])
  } finally {
    if (original === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = original
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('WSL checks the mounted host drive even when the Linux filesystems meet the minimum', async t => {
  const drive = process.env.WALLET_WSL_HOST_DRIVE
  t.after(() => {
    if (drive === undefined) delete process.env.WALLET_WSL_HOST_DRIVE
    else process.env.WALLET_WSL_HOST_DRIVE = drive
  })
  process.env.WALLET_WSL_HOST_DRIVE = 'D'
  t.mock.method(os, 'release', () => '6.6.87.2-microsoft-standard-WSL2')
  const mount = '/windows/other drive'
  t.mock.method(fs, 'readFile', async () =>
    '42 23 0:17 / /windows/other\\040drive rw - 9p D:\\134 rw,aname=drvfs;path=D:\\134\n')
  const statfs = t.mock.method(fs, 'statfs', async (directory: string) =>
    ({ bavail: (directory === mount ? 1 : 4) * blocksPerGiB, bsize: 4096 }))
  await assert.rejects(ensureDiskSpace(['/tmp', '/reports']),
    /Windows host drive at \/windows\/other drive: 1\.00 GiB available; at least 4 GiB required/)
  assert.deepEqual(statfs.mock.calls.map(call => call.arguments[0]), ['/tmp', '/reports', mount])
})
