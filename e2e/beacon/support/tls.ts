// A throwaway certificate for the local relays. Beacon always connects with https:// and
// wss://, so the relays need TLS. Test processes trust it through NODE_EXTRA_CA_CERTS only.
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'

export async function createLocalCertificate(directory: string) {
  const keyPath = path.join(directory, 'local-relay.key')
  const certPath = path.join(directory, 'local-relay.crt')
  await promisify(execFile)('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2',
    '-subj', '/CN=Beacon test relay',
    '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1',
    '-addext', 'basicConstraints=critical,CA:TRUE',
    '-keyout', keyPath, '-out', certPath
  ], { timeout: 20_000 })
  return { key: await readFile(keyPath, 'utf8'), cert: await readFile(certPath, 'utf8'), certPath }
}
