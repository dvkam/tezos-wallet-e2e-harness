import { defineConfig } from 'vite'
import { precompressedAssets } from './scripts/precompressed-assets.ts'

export default defineConfig({
  plugins: [precompressedAssets()],
  build: {
    rolldownOptions: { input: ['index.html', 'sandbox.html', 'shadownet.html', 'requests.html'] }
  }
})
