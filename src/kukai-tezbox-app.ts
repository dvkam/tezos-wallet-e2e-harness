import { Buffer } from 'buffer'

globalThis.Buffer = Buffer
await import('./kukai-tezbox-connection')
