import { expect, type Page } from '@playwright/test'

export async function onboard(page:Page,password:string, walletOrigin:string, identity:{mnemonic:string;address:string}){
  await page.goto(walletOrigin+'/import')
  const accept=page.getByRole('button',{name:'Accept',exact:true})
  await expect(accept).toBeVisible()
  if(new URL(page.url()).origin!==walletOrigin)throw new Error('Unexpected Kukai wallet origin')
  await accept.click()
  await page.getByText('Seed Words',{exact:true}).click()
  await page.getByPlaceholder('Seed Words (required)').fill(identity.mnemonic)
  await page.locator('app-ui-toggle-advanced .slider').click()
  await page.getByPlaceholder('tz1... (optional)').fill(identity.address)
  await page.getByRole('button',{name:'Import',exact:true}).click()
  await expect(page.getByRole('heading',{name:'Set a password',exact:true})).toBeVisible({timeout:25_000})
  await page.getByPlaceholder('Password',{exact:true}).fill(password)
  await page.getByPlaceholder('Confirm Password',{exact:true}).fill(password)
  await page.getByRole('button',{name:'Next',exact:true}).click()
  await expect(page.getByRole('heading',{name:'Wallet created!',exact:true})).toBeVisible()
  await expect(page.locator('.pkh')).toContainText(identity.address)
  const download=page.waitForEvent('download')
  await page.getByRole('button',{name:'Download',exact:true}).click()
  const keystore=await download
  await keystore.delete()
  await page.getByRole('button',{name:'Open Wallet',exact:true}).click()
  await expect(page.locator('app-mnemonic-import-wallet')).toBeHidden()
}
