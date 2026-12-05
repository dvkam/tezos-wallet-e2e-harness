# Kukai artifact reproducibility

Kukai is pinned **by source only**. `npm run kukai:acquire` builds commit
`1b79adc438dd4b54f1526c489fcd154e1302f802` with Node 22.23.4.
`npm run kukai:verify` checks the built files against that machine's
preparation manifest; the manifest hash identifies that preparation, not a
canonical cross-machine build.

On December 5, 2026 (Ubuntu Linux x86-64), two clean acquisitions into separate
`KUKAI_ARTIFACT_ROOT` directories each produced 356 files. Comparing each path,
byte count, and SHA-256 in the two manifests found 354 identical files. The
remaining differences were:

| Output | Build A | Build B |
| --- | --- | --- |
| `dist/index.html` | References `runtime.93438d3b89363c0e.js` | References `runtime.4970a01eb788019a.js` |
| Webpack runtime | `dist/runtime.93438d3b89363c0e.js` | `dist/runtime.4970a01eb788019a.js` |

The runtime bytes differed as well as the filenames. Hashing only the ordered
`files` array as compact JSON, excluding the preparation timestamp and other
manifest metadata, produced
`56b4024078ea4aa791ee56f82fa4c8648974bcf9e1bf6c8925dd5de3e2e41bf9`
for A and
`657768c32d6d228e00d0a4f427775f6e72d7349b6287338ce927773f93d4f042`
for B. Neither hash is used as a canonical pin.
