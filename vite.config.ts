import { defineConfig } from 'vite'
import { externalizeInlineImages } from './scripts/externalize-inline-images.ts'
import { lazyBeaconTransports, usesSourceBuiltSdk } from './scripts/lazy-beacon-transports.ts'
import { precompressedAssets } from './scripts/precompressed-assets.ts'

// Both rewrite SDK modules so the pages load faster. The remote lane must test the SDK as built.
const sdkRewrites = usesSourceBuiltSdk() ? [] : [lazyBeaconTransports(), externalizeInlineImages()]

export default defineConfig({
  plugins: [...sdkRewrites, precompressedAssets()],
  build: {
    rolldownOptions: { input: ['index.html', 'sandbox.html', 'shadownet.html', 'requests.html', 'kukai-tezbox.html', 'desktop-tezbox.html'] }
  }
})
