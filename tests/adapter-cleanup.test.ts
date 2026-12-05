import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, mkdir, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { cleanupOwnedBrowsers } from '../scripts/adapter-cleanup.mjs'

test('reaps only the exact executable with this run-owned profile, leaving unrelated processes alive', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'adapter-cleanup-'))
  const profile = path.join(root, 'owned')
  await mkdir(profile)
  const code = `const {spawn}=require('node:child_process');const child=spawn(process.execPath,['-e', "process.on('SIGTERM',()=>{});console.log('ready');setInterval(()=>{},1000)"],{stdio:['ignore','pipe','inherit']});child.stdout.once('data',()=>console.log(child.pid));setInterval(()=>{},1000)`
  const start = (directory: string, withChild = false) => spawn(process.execPath,
    ['-e', withChild ? code : 'setInterval(()=>{},1000)', '--', '--user-data-dir=' + directory],
    { detached: true, stdio: ['ignore','pipe','ignore'] })
  const owned = start(profile, true)
  const descendant = await new Promise<number>(resolve => owned.stdout!.once('data', data => resolve(Number(String(data).trim()))))
  // The child reports readiness only after installing its TERM handler.
  const unrelated = start(tmpdir())
  try {
    assert.deepEqual(await cleanupOwnedBrowsers(root, process.execPath), [owned.pid])
    await assert.rejects(readFile('/proc/' + descendant + '/cmdline').then(bytes => { if (bytes.length === 0) throw Object.assign(new Error('zombie'), {code:'ENOENT'}); return bytes }), { code: 'ENOENT' })
    assert.doesNotThrow(() => process.kill(unrelated.pid!, 0))
  } finally {
    for (const child of [owned, unrelated]) {
      try { process.kill(-child.pid!, 'SIGKILL') } catch {}
    }
    await rm(root, { recursive: true, force: true })
  }
})

test('accepts ESRCH when an owned browser exits just before SIGTERM', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'adapter-cleanup-'))
  const profile = path.join(root, 'owned')
  await mkdir(profile)
  const browser = spawn(process.execPath,
    ['-e', "console.log('ready');setInterval(()=>{},1000)", '--', '--user-data-dir=' + profile],
    { detached: true, stdio: ['ignore', 'pipe', 'ignore'] })
  const exited = once(browser, 'exit')
  const kill = process.kill
  try {
    await once(browser.stdout!, 'data')
    const signal = t.mock.method(process, 'kill', (pid: number, name?: NodeJS.Signals | number) => {
      if (pid === -browser.pid! && name === 'SIGTERM') {
        kill(pid, 'SIGKILL')
        throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' })
      }
      return kill(pid, name)
    })
    assert.deepEqual(await cleanupOwnedBrowsers(root, process.execPath), [])
    assert.deepEqual(signal.mock.calls.map(call => call.arguments), [[-browser.pid!, 'SIGTERM']])
  } finally {
    if (browser.exitCode === null && browser.signalCode === null) {
      try { kill(-browser.pid!, 'SIGKILL') } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
    }
    await exited
    await rm(root, { recursive: true, force: true })
  }
})
