import { expect as baseExpect, test } from '@playwright/test'

const expect = baseExpect.configure({ timeout: 20_000 })

test.describe.configure({ timeout: 120_000 })

declare global {
    interface Window {
        __bloodboyE2E?: {
            seedGoogleDriveAutoSyncScenario(): Promise<void>
        }
    }
}

test('does not start Google OAuth from automatic sync', async ({ page }) => {
    await page.goto('/data')
    await page.waitForFunction(() => typeof window.__bloodboyE2E !== 'undefined')
    await page.evaluate(async () => {
        await window.__bloodboyE2E?.seedGoogleDriveAutoSyncScenario()
    })

    await page.goto('/data')
    await page.waitForTimeout(3500)

    await expect(page.locator('script[src="https://accounts.google.com/gsi/client"]')).toHaveCount(0)
})

test('shows reconnect action only inside the app', async ({ page }) => {
    await page.goto('/data')
    await page.waitForFunction(() => typeof window.__bloodboyE2E !== 'undefined')
    await page.evaluate(async () => {
        await window.__bloodboyE2E?.seedGoogleDriveAutoSyncScenario()
    })

    await page.goto('/')
    await page.waitForTimeout(3500)

    await expect(page.getByText('Google Drive sync needs reconnection')).toHaveCount(0)
    await expect(page.locator('script[src="https://accounts.google.com/gsi/client"]')).toHaveCount(0)

    await page.goto('/data')
    await page.getByRole('button', { name: 'Google Drive sync error' }).click()

    const dialog = page.getByRole('dialog', { name: 'Google Drive' })
    await expect(dialog.getByText('The last sync failed.', { exact: false })).toBeVisible()
    await expect(dialog.getByRole('button', { name: 'Reconnect Google Drive' })).toBeVisible()
})

test('shows the Google Drive API error in sync details', async ({ page }) => {
    await page.goto('/data')
    await page.waitForFunction(() => typeof window.__bloodboyE2E !== 'undefined')
    await page.evaluate(async () => {
        await window.__bloodboyE2E?.seedGoogleDriveAutoSyncScenario()
        localStorage.setItem('bloodboy.googleDrive.accessToken', JSON.stringify({
            accessToken: 'test-token',
            expiresAt: Date.now() + 3600_000,
        }))
    })
    await page.route('https://www.googleapis.com/drive/v3/files?*', async (route) => {
        await route.fulfill({
            status: 403,
            json: { error: { message: 'Google Drive API has not been enabled.' } },
        })
    })

    await page.reload()
    const syncError = page.getByRole('button', { name: 'Google Drive sync error' })
    await expect(syncError).toBeVisible()
    await syncError.click()
    const dialog = page.getByRole('dialog', { name: 'Google Drive' })
    await expect(dialog.getByText('Google Drive API returned HTTP 403 — Google Drive API has not been enabled.')).toBeVisible()
})
