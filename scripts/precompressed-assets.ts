import { createReadStream, statSync, type Stats } from 'node:fs'
import { basename, extname, relative, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream'
import { brotliCompressSync, constants, zstdCompressSync } from 'node:zlib'
import type { Plugin } from 'vite'
import { inlineImageName } from './externalize-inline-images.ts'

const encodings = ['zstd', 'br', 'gzip'] as const
const suffixes = { zstd: '.zst', br: '.br' }
const mimeTypes: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.xml': 'application/xml',
  '.txt': 'text/plain'
}
const threshold = 1024

export function acceptedEncodings(header: string | undefined) {
  const qualities = new Map<string, number>()
  for (const entry of header?.split(',') ?? []) {
    const [coding = '', ...params] = entry.trim().toLowerCase().split(';')
    const quality = params.map(value => value.trim()).find(value => /^q\s*=/.test(value))
    const match = quality?.match(/^q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/)
    qualities.set(coding.trim(), quality === undefined ? 1 : match ? Number(match[1]) : 0)
  }
  return encodings.map(encoding => ({ encoding, quality: qualities.get(encoding) ?? qualities.get('*') ?? 0 }))
    .filter(({ quality }) => quality > 0)
    .sort((a, b) => b.quality - a.quality)
}

function chooseEncoding(file: string, header: string | undefined) {
  let assetSize: number | undefined
  let best: { encoding: keyof typeof suffixes; quality: number; compressed: string; stats: Stats } | undefined
  for (const { encoding, quality } of acceptedEncodings(header)) {
    if (best && quality < best.quality) break
    if (encoding === 'gzip') return best ?? encoding
    const compressed = file + suffixes[encoding]
    const stats = statSync(compressed, { throwIfNoEntry: false })
    if (!stats?.isFile()) continue
    if (assetSize === undefined) {
      const asset = statSync(file, { throwIfNoEntry: false })
      assetSize = asset?.isFile() ? asset.size : 0
    }
    if (stats.size < assetSize && (!best || stats.size < best.stats.size)) {
      best = { encoding, quality, compressed, stats }
    }
  }
  return best
}

export function precompressedAssets(): Plugin {
  return {
    name: 'precompressed-assets',
    enforce: 'post',
    generateBundle: {
      order: 'post',
      handler(_options, bundle) {
        for (const asset of Object.values(bundle)) {
          if (!mimeTypes[extname(asset.fileName)]) continue
          const source = asset.type === 'chunk' ? asset.code : asset.source
          const size = Buffer.byteLength(source)
          if (size < threshold) continue
          const sidecars = {
            br: brotliCompressSync(source),
            zstd: zstdCompressSync(source, { params: { [constants.ZSTD_c_compressionLevel]: 19 } })
          }
          for (const encoding of ['br', 'zstd'] as const) {
            if (sidecars[encoding].length < size) {
              this.emitFile({
                type: 'asset', fileName: asset.fileName + suffixes[encoding], source: sidecars[encoding]
              })
            }
          }
        }
      }
    },
    configurePreviewServer(server) {
      const root = resolve(server.config.root, server.config.build.outDir)
      const base = server.config.base
      server.middlewares.use((req, res, next) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') return next()
        let pathname: string
        try { pathname = decodeURIComponent(req.url?.split('?')[0] ?? '') }
        catch { return next() }
        if (!pathname.startsWith(base)) return next()
        const file = resolve(root, pathname.slice(base.length) || 'index.html')
        if (relative(root, file).split(sep).some(part => part.startsWith('.'))) return next()
        const immutable = inlineImageName.test(basename(file))
        if (immutable) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable')
        const type = mimeTypes[extname(file)]
        if (!type) return next()

        res.appendHeader('Vary', 'Accept-Encoding')
        const choice = !req.headers.range && chooseEncoding(file, req.headers['accept-encoding'])
        if (choice === 'gzip') {
          req.headers['accept-encoding'] = 'gzip'
          return next()
        }
        if (choice) {
          const { compressed, encoding, stats } = choice
          const etag = 'W/"' + stats.size.toString(16) + '-' + stats.mtimeMs.toString(16) + '-' + encoding + '"'
          if (!immutable) res.setHeader('Cache-Control', 'no-cache')
          res.setHeader('ETag', etag)
          res.setHeader('Last-Modified', stats.mtime.toUTCString())
          const validators = req.headers['if-none-match']?.split(',').map(value => value.trim().replace(/^W\//, ''))
          if (validators?.some(value => value === '*' || value === etag.slice(2))) {
            res.writeHead(304).end()
            return
          }
          res.setHeader('Content-Type', type)
          res.setHeader('Content-Encoding', encoding)
          res.setHeader('Content-Length', stats.size)
          if (req.method === 'HEAD') res.end()
          else pipeline(createReadStream(compressed), res, () => {})
          return
        }
        delete req.headers['accept-encoding']
        next()
      })
    }
  }
}
