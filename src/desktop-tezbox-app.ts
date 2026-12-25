import { Buffer } from 'buffer'

globalThis.Buffer = Buffer
await import('./desktop-tezbox-connection')
