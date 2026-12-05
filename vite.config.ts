import { defineConfig } from 'vite'
import { externalizeInlineImages } from './scripts/externalize-inline-images.ts'
import { precompressedAssets } from './scripts/precompressed-assets.ts'

export default defineConfig({
  plugins: [externalizeInlineImages(), precompressedAssets()],
  build: {
    rolldownOptions: { input: ['index.html', 'sandbox.html', 'shadownet.html', 'requests.html'] }
  }
})
