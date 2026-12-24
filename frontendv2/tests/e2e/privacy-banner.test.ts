import { test, expect } from './playwright.base'

const viewports = [
  { name: 'phone', width: 390, height: 844 },
  { name: 'short phone', width: 568, height: 320 },
  { name: 'tablet', width: 768, height: 1024 },
  { name: 'desktop', width: 1280, height: 800 },
]

test.describe('Privacy banner', () => {
  for (const { name, width, height } of viewports) {
    test(`controls are not covered by navigation on ${name}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height })
      await page.goto('/logbook')

      const banner = page.getByTestId('privacy-banner')
      await expect(banner).toBeVisible()
      // The sidebar or bottom tabs must be on screen for the check to mean anything
      await expect(
        page.locator('a[href="/logbook"]:visible').first()
      ).toBeVisible()

      const expectControlsUncovered = async () => {
        const controls = await banner.locator('button, a, input').all()
        expect(controls.length).toBeGreaterThan(0)

        for (const control of controls) {
          await control.scrollIntoViewIfNeeded()
          const uncovered = await control.evaluate(element => {
            const { left, top, width, height } = element.getBoundingClientRect()
            return [0.1, 0.5, 0.9].every(ratio =>
              element.contains(
                document.elementFromPoint(
                  left + width * ratio,
                  top + height * ratio
                )
              )
            )
          })
          expect(uncovered, await control.innerText()).toBe(true)
        }
      }

      await expectControlsUncovered()

      await banner.getByRole('button', { name: 'Cookie Preferences' }).click()
      await expectControlsUncovered()

      await banner.getByRole('button', { name: 'Save Preferences' }).click()
      await expect(banner).toBeHidden()
    })
  }
})
