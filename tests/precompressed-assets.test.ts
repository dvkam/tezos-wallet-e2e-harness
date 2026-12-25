import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { get, type OutgoingHttpHeaders } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { brotliDecompressSync, gunzipSync, zstdDecompressSync } from 'node:zlib'
import { build, preview, type Plugin } from 'vite'
import { inlineImageName } from '../scripts/externalize-inline-images.ts'
import { usesSourceBuiltSdk } from '../scripts/lazy-beacon-transports.ts'
import { acceptedEncodings } from '../scripts/precompressed-assets.ts'
import viteConfig from '../vite.config.ts'

test('ranks supported encodings by quality and excludes q=0', () => {
  assert.deepEqual(acceptedEncodings(undefined), [])
  assert.deepEqual(acceptedEncodings(''), [])
  assert.deepEqual(acceptedEncodings('gzip, deflate, BR, zstd'), [
    { encoding: 'zstd', quality: 1 }, { encoding: 'br', quality: 1 }, { encoding: 'gzip', quality: 1 }
  ])
  assert.deepEqual(acceptedEncodings('zstd;q=0.2, br;q=0.9, gzip;q=0.5'), [
    { encoding: 'br', quality: 0.9 }, { encoding: 'gzip', quality: 0.5 }, { encoding: 'zstd', quality: 0.2 }
  ])
  assert.deepEqual(acceptedEncodings('gzip;q=0, br;q=0, zstd;q=0'), [])
  assert.deepEqual(acceptedEncodings('gzip, zstd;q=0, *;q=0.5'), [
    { encoding: 'gzip', quality: 1 }, { encoding: 'br', quality: 0.5 }
  ])
})

test('only lanes with a published SDK rewrite its modules', () => {
  const names = (viteConfig.plugins as Plugin[]).map(plugin => plugin.name)
  assert.deepEqual(names, [...(usesSourceBuiltSdk() ? [] : ['lazy-beacon-transports', 'externalize-inline-images']), 'precompressed-assets'])
})

async function request(origin: string, file: string, headers: OutgoingHttpHeaders) {
  const [response] = await once(get(origin + file, { headers }), 'response')
  const chunks: Buffer[] = []
  for await (const chunk of response) chunks.push(chunk)
  return { status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) }
}

test('Vite emits sidecars and both previews negotiate compressed assets and revalidate them', async t => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'temple-precompressed-test-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  const outDir = path.join(workspace, 'dist')
  const noiseAsset = 'assets/noise.txt'
  const noise = createHash('shake256', { outputLength: 1024 }).update(noiseAsset).digest()
  await build({
    build: { outDir, reportCompressedSize: false },
    logLevel: 'silent',
    plugins: [{
      name: 'incompressible-test-asset',
      generateBundle() { this.emitFile({ type: 'asset', fileName: noiseAsset, source: noise }) }
    }, {
      name: 'assert-walletconnect-code-split',
      generateBundle(_options, bundle) {
        const chunks = Object.values(bundle).filter(chunk => chunk.type === 'chunk')
        const signClientPath = '/node_modules/@walletconnect/sign-client/'
        const signClientChunks = chunks.filter(chunk => Object.keys(chunk.modules).some(id => id.includes(signClientPath)))
        assert(signClientChunks.length > 0, 'Expected SignClient chunk in bundle')
        // The remote lane bundles the SDK as built, so nothing is deferred there.
        if (usesSourceBuiltSdk()) return
        const dynamicChunks = new Set(chunks.filter(chunk => chunk.isDynamicEntry).map(chunk => chunk.fileName))
        for (const name of dynamicChunks) {
          const chunk = bundle[name]
          if (chunk?.type === 'chunk') for (const imported of chunk.imports) dynamicChunks.add(imported)
        }
        assert(signClientChunks.some(chunk => dynamicChunks.has(chunk.fileName)), 'The real SignClient must have an async entry')
        const coldChunks = new Set(chunks.filter(chunk => chunk.isEntry).map(chunk => chunk.fileName))
        for (const name of coldChunks) {
          const chunk = bundle[name]
          assert(chunk, 'Expected bundle chunk for ' + name)
          if (chunk.type === 'chunk') for (const imported of chunk.imports) coldChunks.add(imported)
        }
        for (const chunk of signClientChunks) assert(!coldChunks.has(chunk.fileName), 'No page should statically load SignClient')
      }
    }]
  })
  const assets = await readdir(path.join(outDir, 'assets'))
  const images = assets.filter(name => inlineImageName.test(name))
  const scripts = await Promise.all(assets.filter(name => name.endsWith('.js')).map(name => readFile(path.join(outDir, 'assets', name), 'utf8')))
  const inline = scripts.some(code => /data:image\/(?:png|jpe?g|webp|gif|svg\+xml);base64,[A-Za-z0-9+/]{1366,}/i.test(code))
  // Beacon UI ships its images inline. The remote lane must leave them there.
  assert.equal(inline, usesSourceBuiltSdk())
  assert.equal(images.length > 0, !usesSourceBuiltSdk())
  for (const code of scripts) assert.doesNotMatch(code, /ROLLDOWN_FILE_URL_/)
  const imageTypes: Record<string, string> = {
    '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.svg': 'image/svg+xml'
  }
  const imageFiles = new Map<string, { bytes: Buffer; type: string }>()
  for (const image of images) {
    const bytes = await readFile(path.join(outDir, 'assets', image))
    assert(image.includes(createHash('sha256').update(bytes).digest('hex')))
    const type = imageTypes[path.extname(image)]
    assert(type, 'Expected MIME type for ' + image)
    imageFiles.set(image, { bytes, type })
  }
  assert(assets.includes('noise.txt'))
  assert(!assets.includes('noise.txt.br'))
  assert(!assets.includes('noise.txt.zst'))
  await writeFile(path.join(outDir, noiseAsset + '.br'), noise)
  const file = assets.find(name => name.endsWith('.js.zst'))
  assert(file)
  const asset = 'assets/' + file.slice(0, -4)
  const url = '/' + asset
  const identity = await readFile(path.join(outDir, asset))
  const brotli = await readFile(path.join(outDir, asset + '.br'))
  const zstd = await readFile(path.join(outDir, asset + '.zst'))
  assert.deepEqual(brotliDecompressSync(brotli), identity)
  assert.deepEqual(zstdDecompressSync(zstd), identity)
  assert.notEqual(brotli.length, zstd.length)
  const [smaller, larger] = brotli.length < zstd.length ? ['br', 'zstd'] as const : ['zstd', 'br'] as const
  const sidecars = { br: brotli, zstd }

  async function verify(origin: string) {
    for (const [image, { bytes, type }] of imageFiles) {
      const response = await request(origin, '/assets/' + image, {})
      assert.equal(response.status, 200)
      assert.equal(response.headers['content-type'], type)
      assert.match(response.headers['cache-control'] ?? '', /immutable/)
      assert(response.headers.etag)
      assert.deepEqual(response.body, bytes)
    }

    const compressed = await request(origin, url, { 'Accept-Encoding': 'gzip, br, zstd' })
    assert.equal(compressed.status, 200)
    assert.equal(compressed.headers['content-encoding'], smaller)
    assert.match(compressed.headers.vary ?? '', /(?:^|,\s*)Accept-Encoding(?:,|$)/i)
    assert.equal(Number(compressed.headers['content-length']), sidecars[smaller].length)
    assert.deepEqual(compressed.body, sidecars[smaller])
    assert(compressed.headers.etag)

    const cached = await request(origin, url, { 'Accept-Encoding': smaller, 'If-None-Match': compressed.headers.etag })
    assert.equal(cached.status, 304)
    assert.equal(cached.headers.etag, compressed.headers.etag)
    assert.match(cached.headers.vary ?? '', /Accept-Encoding/i)
    assert.equal(cached.body.length, 0)

    for (const quality of [0, 0.5]) {
      const alternate = await request(origin, url, {
        'Accept-Encoding': smaller + ';q=' + quality + ', ' + larger + ', gzip',
        'If-None-Match': compressed.headers.etag
      })
      assert.equal(alternate.status, 200)
      assert.equal(alternate.headers['content-encoding'], larger)
      assert.match(alternate.headers.vary ?? '', /Accept-Encoding/i)
      assert.equal(Number(alternate.headers['content-length']), sidecars[larger].length)
      assert.deepEqual(alternate.body, sidecars[larger])
    }

    const gzip = await request(origin, url, { 'Accept-Encoding': 'zstd;q=0, br;q=0, gzip' })
    assert.equal(gzip.status, 200)
    assert.equal(gzip.headers['content-encoding'], 'gzip')
    assert.match(gzip.headers.vary ?? '', /Accept-Encoding/i)
    assert.deepEqual(gunzipSync(gzip.body), identity)

    for (const headers of [{}, { 'Accept-Encoding': 'gzip;q=0, br;q=0, zstd;q=0' }]) {
      const plain = await request(origin, url, headers)
      assert.equal(plain.status, 200)
      assert.equal(plain.headers['content-encoding'], undefined)
      assert.match(plain.headers.vary ?? '', /Accept-Encoding/i)
      assert.deepEqual(plain.body, identity)
    }

    const nonShrinking = await request(origin, '/' + noiseAsset, { 'Accept-Encoding': 'br' })
    assert.equal(nonShrinking.status, 200)
    assert.equal(nonShrinking.headers['content-encoding'], undefined)
    assert.deepEqual(nonShrinking.body, noise)
  }

  await t.test('Vite preview with repository config', async () => {
    const server = await preview({ build: { outDir }, preview: { host: '127.0.0.1', port: 0 } })
    try {
      const address = server.httpServer.address()
      assert(address && typeof address !== 'string')
      await verify('http://127.0.0.1:' + address.port)
    } finally {
      await server.close()
    }
  })

  await t.test('Temple runner preview with config disabled', async () => {
    const child = fork(fileURLToPath(new URL('../scripts/temple-preview.mjs', import.meta.url)), [], { cwd: workspace })
    const exited = once(child, 'exit')
    try {
      const [origin] = await Promise.race([
        once(child, 'message', { signal: AbortSignal.timeout(10_000) }),
        exited.then(() => { throw new Error('Temple preview exited before listening') })
      ])
      await verify(origin)
    } finally {
      child.kill()
      await exited
    }
  })
})
