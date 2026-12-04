// Evidence must be scanned and written even when trace or browser cleanup throws.
export async function afterCleanup(cleanup: () => Promise<void>, publish: () => Promise<void>): Promise<void> {
  try { await cleanup() } finally { await publish() }
}
