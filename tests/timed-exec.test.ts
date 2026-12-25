import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { ChildTimeLimit, execFileTimed } from '../scripts/timed-exec.ts'

test('a child stopped at its limit names the command, the limit, the elapsed time and the load', async () => {
  // The child would report a hash mismatch, but only after the limit.
  const slow = "setTimeout(() => { console.error('ValueError: archive SHA256 does not match the pin'); process.exit(1) }, 5000)"
  await assert.rejects(execFileTimed(process.execPath, ['-e', slow], { timeout: 300 }), (error: unknown) => {
    assert.ok(error instanceof ChildTimeLimit)
    assert.equal(error.name, 'ChildTimeLimit')
    assert.equal(error.limitMs, 300)
    assert.ok(error.elapsedMs >= 300 && error.elapsedMs < 4000, 'elapsed ' + error.elapsedMs)
    assert.ok(error.loadAverage >= 0 && error.cpus >= 1)
    assert.match(error.message, /^".*node -e setTimeout.*" was stopped after \d+\.\d s at its 0\.3 s time limit\. Host load average \d+(\.\d+)? on \d+ CPUs\. This is a time limit, not a verification result\.$/)
    assert.doesNotMatch(String(error), /Command failed/)
    return true
  })
})

test('a child stopped at its limit keeps the last line it had printed', async () => {
  const code = "console.error('first'); console.error('ValueError: archive SHA256 does not match the pin'); setTimeout(() => {}, 5000)"
  await assert.rejects(execFileTimed(process.execPath, ['-e', code], { timeout: 1500 }), (error: unknown) =>
    error instanceof ChildTimeLimit && error.message.endsWith('The command had printed: ValueError: archive SHA256 does not match the pin'))
})

test('a genuine hash mismatch from the real verifier is still reported as a mismatch', async () => {
  // The real Temple verifier, pointed at an archive whose bytes do not match the pinned digest.
  const root = mkdtempSync(path.join(tmpdir(), 'timed-exec-'))
  try {
    mkdirSync(path.join(root, 'scripts'))
    cpSync('scripts/temple_artifact.py', path.join(root, 'scripts/temple_artifact.py'))
    mkdirSync(path.join(root, '.artifacts/temple/2.0.34'), { recursive: true })
    writeFileSync(path.join(root, '.artifacts/temple/chrome.zip'), 'not the pinned archive')
    writeFileSync(path.join(root, 'baseline.json'), JSON.stringify({ wallet: { name: 'Temple', version: '2.0.34', url: 'https://example.invalid/chrome.zip',
      sha256: 'a'.repeat(64), archive: '.artifacts/temple/chrome.zip', directory: '.artifacts/temple/2.0.34' } }))
    await assert.rejects(execFileTimed('python3', [path.join(root, 'scripts/temple_artifact.py')], { timeout: 60_000 }), (error: unknown) => {
      assert.ok(error instanceof Error)
      assert.equal(error instanceof ChildTimeLimit, false)
      assert.match(error.message, /Command failed: python3 .*temple_artifact\.py/)
      assert.match(error.message, /ValueError: Temple archive SHA256 does not match the selected public release/)
      assert.doesNotMatch(error.message, /time limit/)
      return true
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a child that fails or succeeds within its limit is passed through unchanged', async () => {
  assert.deepEqual(await execFileTimed(process.execPath, ['-e', "console.log('ok')"], { timeout: 30_000 }), { stdout: 'ok\n', stderr: '' })
  await assert.rejects(execFileTimed(process.execPath, ['-e', 'process.exit(3)'], { timeout: 30_000 }), (error: unknown) =>
    error instanceof Error && !(error instanceof ChildTimeLimit) && (error as NodeJS.ErrnoException).code === (3 as unknown))
  // Too much output is not a time limit either.
  await assert.rejects(execFileTimed(process.execPath, ['-e', "process.stdout.write('x'.repeat(100000)); setTimeout(() => {}, 2000)"], { timeout: 30_000, maxBuffer: 1000 }),
    (error: unknown) => error instanceof Error && !(error instanceof ChildTimeLimit))
})
