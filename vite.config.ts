import { defineConfig } from 'vite'
import { externalizeInlineImages } from './scripts/externalize-inline-images.ts'
import { lazyBeaconTransports, usesSourceBuiltSdk } from './scripts/lazy-beacon-transports.ts'
import { precompressedAssets } from './scripts/precompressed-assets.ts'

export default defineConfig({
  plugins: [...(usesSourceBuiltSdk() ? [] : [lazyBeaconTransports()]), externalizeInlineImages(), precompressedAssets()],
  build: {
    rolldownOptions: { input: ['index.html', 'sandbox.html', 'shadownet.html', 'requests.html', 'kukai-tezbox.html', 'umami-tezbox.html'] }
  }
})
