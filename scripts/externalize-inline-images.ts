import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import type { Plugin } from 'vite'

const imageUri = /^data:image\/(png|jpe?g|webp|gif|svg\+xml);base64,([A-Za-z0-9+/]+={0,2})$/i
export const inlineImageName = /^inline-image-[a-f0-9]{64}\.(?:png|jpg|webp|gif|svg)$/

type Node = { type: string; start: number; end: number } & Record<string, unknown>

function visit(value: unknown, callback: (node: Node, parent?: Node) => void, parent?: Node) {
  if (Array.isArray(value)) {
    for (const item of value) visit(item, callback, parent)
    return
  }
  if (!value || typeof value !== 'object' || !('type' in value)) return
  const node = value as Node
  callback(node, parent)
  for (const child of Object.values(node)) visit(child, callback, node)
}

export function externalizeInlineImages(): Plugin {
  const references = new Map<string, string>()
  let assetsDir: string
  return {
    name: 'externalize-inline-images',
    apply: 'build',
    enforce: 'post',
    configResolved(config) { assetsDir = config.build.assetsDir },
    buildStart() { references.clear() },
    transform(code, id) {
      if (!code.includes('data:image/') || !/\.[cm]?[jt]sx?(?:\?.*)?$/.test(id)) return
      const replacements: { start: number; end: number; reference: string }[] = []
      visit(this.parse(code), (node, parent) => {
        if (node.type !== 'Literal' || typeof node.value !== 'string' || node.value.length < 1024) return
        if (parent?.key === node && !parent.computed) return
        const [, mediaType, encoded] = imageUri.exec(node.value) ?? []
        if (!mediaType || !encoded) return
        const image = Buffer.from(encoded, 'base64')
        if (image.length < 1024) return
        const mime = mediaType.toLowerCase()
        const extension = mime === 'svg+xml' ? 'svg' : mime === 'jpeg' ? 'jpg' : mime
        const hash = createHash('sha256').update(image).digest('hex')
        const fileName = posix.join(assetsDir, 'inline-image-' + hash + '.' + extension)
        let reference = references.get(fileName)
        if (!reference) {
          reference = this.emitFile({ type: 'asset', fileName, source: image })
          references.set(fileName, reference)
        }
        replacements.push({ start: node.start, end: node.end, reference })
      })
      if (!replacements.length) return
      replacements.sort((a, b) => b.start - a.start)
      for (const { start, end, reference } of replacements) {
        code = code.slice(0, start) + 'import.meta.ROLLDOWN_FILE_URL_' + reference + code.slice(end)
      }
      return { code, map: null }
    }
  }
}
