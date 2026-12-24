import { expect, Page } from '@playwright/test'
import { test } from './playwright.base'

const recordRequests = (page: Page) => {
  const urls: string[] = []
  page.on('request', request => urls.push(request.url()))
  return urls
}

test.describe('First load', () => {
  test('leaves out the PDF viewer and unused languages', async ({ page }) => {
    const urls = recordRequests(page)

    await page.goto('/')
    await expect(page.locator('#root button').first()).toBeVisible()

    expect(urls.filter(url => /pdfjs|react-pdf/.test(url))).toEqual([])
    expect(
      urls.filter(url => /\/locales\/(es|fr|de|zh-TW|zh-CN)\//.test(url))
    ).toEqual([])
  })

  test('starts in the saved language without a flash of English', async ({
    page,
  }) => {
    await page.addInitScript(() => {
      localStorage.setItem('i18nextLng', 'fr')
      const texts: string[] = []
      Object.assign(window, { shownTexts: texts })
      new MutationObserver(() => {
        texts.push(document.getElementById('root')?.innerText ?? '')
      }).observe(document, { subtree: true, childList: true })
    })
    await page.route('**/locales/fr/**', async route => {
      await new Promise(resolve => setTimeout(resolve, 1000))
      await route.continue()
    })

    await page.goto('/')
    await expect(page.locator('#root')).toContainText('Ouvrir le journal')

    const shown = await page.evaluate(() =>
      (window as unknown as { shownTexts: string[] }).shownTexts.join('\n')
    )
    expect(shown).not.toContain('Open Logbook')
  })

  test('starts in English when the language file stalls', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('i18nextLng', 'fr'))
    let release = () => {}
    const stalled = new Promise<void>(resolve => (release = resolve))
    await page.route('**/locales/fr/**', async route => {
      await stalled
      await route.continue()
    })

    await page.goto('/')
    await expect(page.locator('#root')).toContainText('Open Logbook')

    release()
    await expect(page.locator('#root')).toContainText('Ouvrir le journal')
  })

  test('switches language, and says so when it cannot', async ({ page }) => {
    await page.goto('/')
    await page.getByRole('button', { name: 'Essential Only' }).click()
    const pickFrench = async () => {
      await page.getByRole('button', { name: /English/ }).click()
      await page.getByRole('button', { name: /Français/ }).click()
    }

    await page.route('**/locales/fr/**', route => route.abort())
    await pickFrench()
    await expect(page.getByText("Couldn't load that language")).toBeVisible()
    await expect(page.locator('#root')).toContainText('Open Logbook')

    await page.unroute('**/locales/fr/**')
    await pickFrench()
    await expect(page.locator('#root')).toContainText('Ouvrir le journal')
  })
})
