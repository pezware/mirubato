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

  test('switches language without showing raw translation keys', async ({
    page,
  }) => {
    await page.goto('/logbook')
    await expect(page.locator('#root button').first()).toBeVisible()

    await page.evaluate(() => localStorage.setItem('i18nextLng', 'fr'))
    const urls = recordRequests(page)
    await page.reload()

    await expect(page.locator('#root')).toContainText('Journal')
    expect(urls.some(url => url.includes('/locales/fr/'))).toBe(true)
    await expect(page.locator('#root')).not.toContainText(
      /\b(common|logbook|reports|ui):[a-z]/
    )
  })
})
