import { createServer } from 'node:net'

// A Playwright run started without the runner serves the built app itself. It asks the system
// for a free port, so two direct runs, or a direct run beside a runner, never meet on one port.
// The main process picks the port. Workers load the config again and reuse it from the environment.
export async function directPreview() {
  if (process.env.TEMPLE_APP_ORIGIN && !process.env.TEMPLE_DIRECT_PREVIEW_PORT) return undefined
  const port = Number(process.env.TEMPLE_DIRECT_PREVIEW_PORT) || await new Promise<number>((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address()
      probe.close(() => typeof address === 'object' && address ? resolve(address.port) : reject(new Error('No free preview port')))
    })
  })
  const url = 'http://127.0.0.1:' + port
  process.env.TEMPLE_DIRECT_PREVIEW_PORT = String(port)
  process.env.TEMPLE_APP_ORIGIN = url
  return { command: 'npm run preview -- --port ' + port + ' --strictPort', url, reuseExistingServer: false }
}
