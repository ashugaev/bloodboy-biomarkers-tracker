import { readFile } from 'node:fs/promises'

import { expect, Page, test } from '@playwright/test'

const localSettings = {
    openaiApiKey: 'openai-backup-test',
    openaiApiKeyBlock: 'quota',
    anthropicApiKey: 'claude-backup-test',
    openrouterApiKey: 'router-backup-test',
    geminiApiKey: 'gemini-backup-test',
    aiProvider: 'anthropic',
    aiModels: { anthropic: 'claude-sonnet-5-5' },
}

const readDatabase = async (page: Page) => await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('bloodboy-db')
        request.onsuccess = () => { resolve(request.result) }
        request.onerror = () => { reject(request.error) }
    })
    try {
        const tx = db.transaction(['appSettings', 'uploadedFiles', 'biomarkerRecords'])
        const [settings, documents, records] = await Promise.all(
            ['appSettings', 'uploadedFiles', 'biomarkerRecords'].map(name =>
                new Promise<Record<string, unknown>[]>((resolve, reject) => {
                    const request = tx.objectStore(name).getAll()
                    request.onsuccess = () => { resolve(request.result as Record<string, unknown>[]) }
                    request.onerror = () => { reject(request.error) }
                }),
            ),
        )
        return {
            settings: settings[0],
            documents: documents.map(document => ({
                ...document,
                fileData: document.fileData ? [...new Uint8Array(document.fileData as ArrayBuffer)] : undefined,
            })),
            records,
        }
    } finally {
        db.close()
    }
})

const updateData = async (page: Page, seed: boolean) => {
    await page.evaluate(async ({ seed, localSettings }) => {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
            const request = indexedDB.open('bloodboy-db')
            request.onsuccess = () => { resolve(request.result) }
            request.onerror = () => { reject(request.error) }
        })
        try {
            await new Promise<void>((resolve, reject) => {
                const tx = db.transaction(['appSettings', 'uploadedFiles', 'biomarkerRecords', 'biomarkerConfigs'], 'readwrite')
                tx.oncomplete = () => { resolve() }
                tx.onabort = () => { reject(tx.error) }
                const settings = tx.objectStore('appSettings')
                const documents = tx.objectStore('uploadedFiles')
                const records = tx.objectStore('biomarkerRecords')
                if (!seed) {
                    documents.clear()
                    records.clear()
                    return
                }
                const settingsRequest = settings.get('main')
                settingsRequest.onsuccess = () => {
                    settings.put({ ...settingsRequest.result, ...localSettings })
                }
                const documentRequest = documents.getAll()
                documentRequest.onsuccess = () => {
                    const original = documentRequest.result[0]
                    documents.put({ ...original, fileData: Uint8Array.of(37, 80, 68, 70).buffer })
                    const configRequest = tx.objectStore('biomarkerConfigs').getAll()
                    configRequest.onsuccess = () => {
                        records.add({
                            id: 'backup-test-record',
                            userId: original.userId,
                            biomarkerId: configRequest.result[0].id,
                            documentId: original.id,
                            ucumCode: 'mg/dL',
                            value: 90,
                            originalName: 'Synthetic glucose',
                            approved: true,
                            latest: true,
                            createdAt: new Date(),
                            updatedAt: new Date(),
                        })
                    }
                }
            })
        } finally {
            db.close()
        }
    }, { seed, localSettings })
}

const openMenu = async (page: Page, item: string) => {
    await page.getByRole('button', { name: 'Menu', exact: true }).click()
    await page.getByRole('menuitem', { name: item }).click()
}

const downloadBackup = async (page: Page) => {
    const downloadPromise = page.waitForEvent('download', {
        predicate: download => download.suggestedFilename().endsWith('.json'),
    })
    await openMenu(page, 'Export DB')
    const download = await downloadPromise
    const filePath = await download.path()
    if (!filePath) throw new Error('Browser did not download a backup file')
    return await readFile(filePath, 'utf8')
}

const selectBackup = async (page: Page, json: string) => {
    await page.locator('input[accept=".json"]').setInputFiles({
        name: 'bloodboy-backup.json',
        mimeType: 'application/json',
        buffer: Buffer.from(json),
    })
    await page.getByRole('button', { name: 'Yes, Import' }).click()
}

test.beforeEach(async ({ page }) => {
    test.setTimeout(90000)
    await page.goto('/data')
    await page.waitForFunction(() => !!window.__bloodboyE2E)
    await page.evaluate(async () => {
        await window.__bloodboyE2E?.seedExactFileDuplicateScenario('synthetic-backup-document')
    })
    await updateData(page, true)
    await page.reload()
})

test('exports a PDF and record without any API keys, then restores them with local keys intact', async ({ page }) => {
    const original = await readDatabase(page)
    expect(original.documents).toHaveLength(1)
    expect(original.records).toHaveLength(1)
    const backup = await downloadBackup(page)
    for (const key of [localSettings.openaiApiKey, localSettings.anthropicApiKey, localSettings.openrouterApiKey, localSettings.geminiApiKey]) {
        expect(backup).not.toContain(key)
    }

    await updateData(page, false)
    expect((await readDatabase(page)).records).toHaveLength(0)
    const reload = page.waitForEvent('domcontentloaded')
    await selectBackup(page, backup)
    await reload

    const restored = await readDatabase(page)
    expect(restored.documents).toEqual(original.documents)
    expect(restored.records).toEqual(original.records)
    expect(restored.settings).toMatchObject(localSettings)
})

test('keeps PDF bytes, records and keys after truncated and invalid backups', async ({ page }) => {
    const backup = await downloadBackup(page)
    const original = await readDatabase(page)
    await selectBackup(page, backup.slice(0, -10))
    const importError = page.getByText('Failed to import data. Existing data was preserved.')
    await expect(importError).toBeVisible()
    expect(await readDatabase(page)).toEqual(original)
    await expect(importError).toBeHidden()

    const malformed = JSON.parse(backup) as {
        data: {
            data: { tableName: string, rows: unknown[] }[]
            tables: { name: string, rowCount: number }[]
        }
    }
    const table = malformed.data.data.find(table => table.tableName === 'biomarkerRecords')
    const tableMeta = malformed.data.tables.find(table => table.name === 'biomarkerRecords')
    if (!table || !tableMeta) throw new Error('Backup is missing its biomarker records table')
    table.rows.push(table.rows[0])
    tableMeta.rowCount++
    await selectBackup(page, JSON.stringify(malformed))
    await expect(importError).toBeVisible()
    expect(await readDatabase(page)).toEqual(original)
})

test('clears documents and records only after confirmation and retains every selected key', async ({ page }) => {
    await openMenu(page, 'Clear DB')
    const dialog = page.getByRole('dialog', { name: 'Clear profile "Main"' })
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    expect((await readDatabase(page)).records).toHaveLength(1)

    await openMenu(page, 'Clear DB')
    await expect(dialog.getByRole('checkbox', { name: 'Preserve AI API keys' })).toBeChecked()
    const reload = page.waitForEvent('domcontentloaded')
    await dialog.getByRole('button', { name: 'Yes, Delete Everything' }).click()
    await reload
    await page.getByRole('link', { name: 'Get Started', exact: true }).first().click()
    await expect(page.locator('input[name="file"]')).toBeAttached({ timeout: 15000 })
    const cleared = await readDatabase(page)
    expect(cleared.documents).toHaveLength(0)
    expect(cleared.records).toHaveLength(0)
    expect(cleared.settings).toMatchObject(localSettings)
})
