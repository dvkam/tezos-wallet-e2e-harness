import { spawn, execFile, type ChildProcess } from 'node:child_process'
import { promisify } from 'node:util'
import { z } from 'zod'
import { mkdtemp, mkdir, writeFile, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import { chromium, expect, type Browser } from '@playwright/test'
import { tezboxTlsHost } from '../../lib/desktop-tezbox.ts'
import { desktopWalletLabels, type DesktopWalletName } from '../../lib/desktop-wallets.ts'
import { desktopArtifactSchemas, desktopPins } from '../../scripts/desktop-verdict.ts'
import { ledgerSchema, processIdentity, stopOwnedWallet } from '../../scripts/desktop-cleanup.ts'
import { execFileTimed } from '../../scripts/timed-exec.ts'

// Chromium picks the port and announces it, so no other process can take a reserved one first.
export function devtoolsEndpoint(stderr: string) {
  const port = /^DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//m.exec(stderr)?.[1]
  return port ? 'http://127.0.0.1:' + port : undefined
}
export async function launchDesktopWallet(wallet: DesktopWalletName, outputDirectory: string, tls?: { ca: string; port: number; host: string }) {
  const label = desktopWalletLabels[wallet]
  const artifactRoot = path.resolve(process.env.WALLET_ARTIFACT_ROOT ?? '.artifacts')
  const { stdout } = await execFileTimed('python3', ['scripts/desktop_artifact.py', '--wallet', wallet], {
    timeout: 30_000, env: { ...process.env, WALLET_ARTIFACT_ROOT: artifactRoot }
  })
  const artifact = desktopArtifactSchemas[wallet].parse(JSON.parse(stdout))
  const profileRoot = process.env.WALLET_PROFILE_ROOT
  if (!profileRoot) throw new Error('Launch ' + label + ' through its owned runner')
  await mkdir(profileRoot, { recursive: true })
  await mkdir(outputDirectory, { recursive: true })
  const profile = await mkdtemp(path.join(profileRoot, wallet + '-'))
  const binary = path.join(artifactRoot, wallet, artifact.archiveSha256, 'unpacked', artifact.executable)
  const deepLink = desktopPins[wallet].deepLinkScheme + '://?type=tzip10&data='
  const environment = { ...process.env, XDG_CONFIG_HOME: path.join(profile, 'config'), XDG_DATA_HOME: path.join(profile, 'data'), XDG_CACHE_HOME: path.join(profile, 'cache') }
  const ledger: z.infer<typeof ledgerSchema> = { binary, profile, processes: [] }
  const secrets: string[] = []
  const redact = (value: string) => secrets.reduce((text, secret) => text.split(secret).join('[redacted]'), value)
  let logs = ''
  let browser: Browser | undefined
  let closing: Promise<void> | undefined
  const children: ChildProcess[] = []
  async function saveLedger() {
    const file = path.join(outputDirectory, 'process.json')
    await writeFile(file + '.tmp', JSON.stringify(ledger, null, 2) + '\n')
    await rename(file + '.tmp', file)
  }
  async function own(child: ChildProcess, allowExited = false) {
    children.push(child)
    if (!child.pid) throw new Error(label + ' did not start an owned process')
    const state = await processIdentity(child.pid)
    if (!state) { if (allowExited) return; throw new Error(label + ' process exited before ownership was recorded') }
    if (!state.startTicks) throw new Error(label + ' process start time is missing')
    ledger.processes.push({ pid: child.pid, startTicks: state.startTicks })
    await saveLedger()
  }
  const killOwned = () => {
    for (const child of children.filter(child => child.pid && child.exitCode === null && child.signalCode === null)) {
      if (!child.pid) continue
      try { process.kill(-child.pid, 'SIGKILL') }
      catch (error: unknown) {
        if (!(error instanceof Error) || !('code' in error) || error.code !== 'ESRCH') throw error
      }
    }
  }
  const terminate = () => { killOwned(); process.exit(143) }
  const interrupt = () => { killOwned(); process.exit(130) }
  process.once('exit', killOwned)
  process.once('SIGTERM', terminate)
  process.once('SIGINT', interrupt)
  const close = () => {
    if (!closing) closing = (async () => {
      const errors: unknown[] = []
      const attempt = async (action: () => Promise<unknown>) => { try { await action() } catch (error: unknown) { errors.push(error) } }
      await attempt(() => stopOwnedWallet(ledger))
      await attempt(async () => {
        if (browser?.isConnected()) {
          let timer: ReturnType<typeof setTimeout> | undefined
          try { await Promise.race([browser.close(), new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(label + ' CDP close timed out')), 5000) })]) }
          finally { clearTimeout(timer) }
        }
      })
      await attempt(() => writeFile(path.join(outputDirectory, 'wallet-process.log'), redact(logs)))
      await attempt(() => rm(profile, { recursive: true, force: true }))
      if (!errors.length) {
        process.removeListener('exit', killOwned)
        process.removeListener('SIGTERM', terminate)
        process.removeListener('SIGINT', interrupt)
      }
      // Name each failed step. The aggregate's own message is all that most callers print.
      if (errors.length) throw new AggregateError(errors, label + ' cleanup failed: ' + errors.map(error => redact(String(error))).join('; '))
    })()
    return closing
  }
  let spawnError: Error | undefined
  try {
    const tlsFlags: string[] = []
    if (tls) {
      if (tls.host !== tezboxTlsHost || !Number.isInteger(tls.port) || tls.port < 1024 || tls.port > 65535) {
        throw new Error('Expected the Tezbox HTTPS proxy on an unprivileged loopback port')
      }
      const home = path.join(profile, 'home')
      const nss = 'sql:' + path.join(home, '.pki/nssdb')
      const run = promisify(execFile)
      await mkdir(nss.slice(4), { recursive: true })
      await run('certutil', ['-N', '--empty-password', '-d', nss], { timeout: 5000 })
      await run('certutil', ['-A', '-d', nss, '-n', 'Tezbox run CA', '-t', 'C,,', '-i', tls.ca], { timeout: 5000 })
      Object.assign(environment, { HOME: home, NODE_EXTRA_CA_CERTS: tls.ca })
      // The replacement carries the proxy port. The URL the wallet uses keeps the default HTTPS port, and the
      // certificate is still checked against the host name.
      tlsFlags.push('--no-proxy-server', '--host-resolver-rules=MAP ' + tls.host + ' 127.0.0.1:' + tls.port)
    }
    const child = spawn(binary, ['--user-data-dir=' + path.join(profile, 'browser'), '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', ...tlsFlags], { env: environment, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    child.once('error', error => { spawnError = error })
    child.stdout?.on('data', data => { logs += redact(String(data)) })
    let startup = ''
    let endpoint: string | undefined
    child.stderr?.on('data', data => {
      logs += redact(String(data))
      if (!endpoint) { startup += String(data); endpoint = devtoolsEndpoint(startup) }
    })
    await own(child)
    await expect.poll(async () => {
      if (spawnError) throw spawnError
      if (child.exitCode !== null) throw new Error(label + ' exited before CDP startup: ' + child.exitCode)
      return endpoint !== undefined
    }, { timeout: 20_000, message: label + ' did not announce its CDP endpoint' }).toBe(true)
    if (!endpoint) throw new Error(label + ' did not announce its CDP endpoint')
    browser = await chromium.connectOverCDP(endpoint)
    await expect.poll(() => browser?.contexts()[0]?.pages().length ?? 0, { timeout: 20_000 }).toBeGreaterThan(0)
    const context = browser.contexts()[0]
    const page = context?.pages()[0]
    if (!context || !page) throw new Error(label + ' renderer is missing')
    page.setDefaultTimeout(20_000)
    const version = browser.version()
    return { page, context, artifact, version, profile, close, redact,
      protect(...values: string[]) { secrets.push(...values.filter(Boolean)) },
      async pair(serialized: string) {
        const pairing = spawn(binary, ['--user-data-dir=' + path.join(profile, 'browser'), deepLink + encodeURIComponent(serialized)], { env: environment, detached: true, stdio: ['ignore', 'ignore', 'pipe'] })
        pairing.stderr?.on('data', data => { logs += redact(String(data)) })
        const completed = new Promise<void>((resolve, reject) => {
          let timer: ReturnType<typeof setTimeout> | undefined
          const finish = (error?: Error) => { clearTimeout(timer); error ? reject(error) : resolve() }
          pairing.once('error', () => finish(new Error(label + ' deep-link process could not start')))
          pairing.once('close', code => finish(code === 0 ? undefined : new Error(label + ' deep-link process failed')))
          timer = setTimeout(() => { void stopOwnedWallet(ledger).then(() => finish(new Error(label + ' deep-link handoff timed out')), () => finish(new Error(label + ' deep-link cleanup failed'))) }, 10_000)
        })
        await Promise.all([own(pairing, true), completed])
      }
    }
  } catch (error: unknown) {
    await close()
    throw error
  }
}
