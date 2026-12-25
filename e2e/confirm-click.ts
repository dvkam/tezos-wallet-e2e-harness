import type { Page } from '@playwright/test'
import { randomBytes } from 'node:crypto'

// A wallet closes its confirmation window in answer to the click. The window can close before
// Playwright finishes the click call. The call then fails although the button received the click.
// That failure is accepted only with proof: the page reported a trusted click on this button
// before it closed, and the window did close. Nothing is clicked twice.
export async function clickUntilClosed(page: Page, testId: string) {
  let delivered = false
  const report = '__harnessClick' + randomBytes(8).toString('hex')
  await page.exposeBinding(report, () => { delivered = true })
  await page.evaluate(([name, id]) => {
    document.addEventListener('click', event => {
      const button = event.target instanceof Element ? event.target.closest('[data-testid="' + CSS.escape(id) + '"]') : null
      if (event.isTrusted && button) void (window as unknown as Record<string, () => Promise<void>>)[name]?.()
    }, { capture: true })
  }, [report, testId] as const)

  const closed = page.waitForEvent('close')
  closed.catch(() => {})
  let failure: unknown
  try {
    await page.getByTestId(testId).click()
  } catch (error) {
    failure = error
  }
  if (failure === undefined) return await closed
  // The close event can arrive after the failed click. Wait for it before reading the proof.
  await closed.catch(() => { throw failure })
  if (!delivered) throw failure
}
