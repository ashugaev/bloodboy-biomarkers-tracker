import path from 'node:path'

import { expect as baseExpect, test } from '@playwright/test'

const expect = baseExpect.configure({ timeout: 20_000 })

test('blocks uploads after quota exhaustion until a replacement key passes validation', async ({ page }) => {
    test.setTimeout(120_000)

    const endpoint = 'https://api.openai.com/v1/chat/completions'
    const requests: string[] = []
    let releaseValidation = () => {}
    const validation = new Promise<void>(resolve => { releaseValidation = resolve })

    await page.route(endpoint, async route => {
        const auth = route.request().headers().authorization
        const payload = route.request().postDataJSON()
        expect(payload.model).toBe('gpt-6.2-sol')
        const upload = Array.isArray(payload.messages[1]?.content)
        requests.push(`${auth} ${upload ? 'upload' : 'validate'}`)

        if (auth === 'Bearer sk-invalid') {
            await route.fulfill({
                status: 401,
                json: { error: { code: 'invalid_api_key', message: 'Invalid API key' } },
            })
            return
        }

        if (auth === 'Bearer sk-exhausted' && upload) {
            await route.fulfill({
                status: 429,
                json: { error: { code: 'insufficient_quota', message: 'Quota exhausted' } },
            })
            return
        }

        if (auth === 'Bearer sk-fresh' && !upload) await validation

        await route.fulfill({
            json: {
                choices: [{
                    message: {
                        content: upload
                            ? JSON.stringify({
                                biomarkers: [{ name: 'Glucose', originalName: 'Glucose', value: 90, unit: null, order: 0 }],
                            })
                            : 'OK',
                    },
                }],
            },
        })
    })

    await page.goto('/data')
    const fileInput = page.locator('input[name="file"]')
    const upload = () => fileInput.setInputFiles(path.join(process.cwd(), 'e2e/fixtures/exact-duplicate.pdf'))
    const quotaAlert = page.getByText('OpenAI API credits exhausted')
    await page.getByLabel('OpenAI API key', { exact: true }).fill('sk-exhausted')
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await upload()

    await expect(quotaAlert).toBeVisible()
    await expect(fileInput).toHaveCount(0)
    expect(requests).toEqual(['Bearer sk-exhausted validate', 'Bearer sk-exhausted upload'])

    await page.reload()
    await expect(quotaAlert).toBeVisible()
    await expect(fileInput).toHaveCount(0)

    await page.getByRole('button', { name: 'Menu', exact: true }).click()
    await page.getByRole('menuitem', { name: 'Update OpenAI API Key' }).click()
    const dialog = page.getByRole('dialog', { name: 'Update OpenAI API Key' })
    const keyInput = dialog.getByLabel('OpenAI API key', { exact: true })
    const save = dialog.getByRole('button', { name: 'Save', exact: true })
    await keyInput.fill('sk-invalid')
    await save.click()
    await expect(dialog.getByText('Invalid OpenAI API key. Check the key and try again.')).toBeVisible()
    await expect(fileInput).toHaveCount(0)

    await keyInput.fill('sk-fresh')
    await keyInput.press('Enter')
    try {
        await expect.poll(() => requests).toContain('Bearer sk-fresh validate')
        await expect(dialog.getByText('Checking key…')).toBeVisible()
        await expect(quotaAlert).toBeVisible()
        await expect(fileInput).toHaveCount(0)
    } finally {
        releaseValidation()
    }

    await expect(dialog).toBeHidden()
    await expect(quotaAlert).toBeHidden()
    await upload()
    await expect.poll(() => requests).toContain('Bearer sk-fresh upload')
    await expect(page.getByText('Glucose', { exact: true }).first()).toBeVisible()
})
