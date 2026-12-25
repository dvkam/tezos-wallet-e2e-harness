// Seed for every generated input. The default is fixed so lanes see the same inputs.
// Set CHAIN_SEED to replay a failure or to try other inputs.
export const defaultChainSeed = 20261225

export function chainSeed() {
  const raw = process.env.CHAIN_SEED
  if (raw === undefined || raw === '') return defaultChainSeed
  const seed = Number(raw)
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) throw new Error('CHAIN_SEED must be an integer from 0 to 4294967295')
  return seed
}
