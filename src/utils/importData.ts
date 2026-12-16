import { message } from 'antd'
import { DexieExportJsonMeta, importInto } from 'dexie-export-import'

import { config } from '@/config'
import { MAIN_SETTINGS_ID } from '@/constants'
import { AI_API_KEY_FIELDS, AppSettings, GoogleDriveBackupSettings } from '@/db/models/appSettings'
// eslint-disable-next-line no-restricted-imports
import { db, getIsImporting, setIsImporting } from '@/db/services/db.service'

import { getAiKeysToPreserve } from './preservedAiKeys'

interface ImportDatabaseBackupOptions {
    reload?: boolean
    successMessage?: string
    googleDriveBackup?: GoogleDriveBackupSettings
}

interface DatabaseBackup extends DexieExportJsonMeta {
    data: DexieExportJsonMeta['data'] & {
        data: Array<{ tableName: string, inbound: boolean, rows: unknown[] }>
    }
}

const readDatabaseBackup = async (file: Blob) => {
    const backup = JSON.parse(await file.text()) as DatabaseBackup | null
    const data = backup?.data
    if (backup?.formatName !== 'dexie' || backup.formatVersion !== 1 ||
        data?.databaseName !== db.name || !Number.isInteger(data.databaseVersion) ||
        data.databaseVersion < 1 || data.databaseVersion > db.verno ||
        !Array.isArray(data.tables) || !Array.isArray(data.data)) {
        throw new Error('Invalid or unsupported Bloodboy backup')
    }

    const tables = new Map(data.data.map(table => [table.tableName, table]))
    if (tables.size !== data.data.length || tables.size !== data.tables.length ||
        new Set(data.tables.map(table => table.name)).size !== tables.size ||
        !['users', 'uploadedFiles', 'biomarkerRecords', 'biomarkerConfigs', 'appSettings'].every(name => tables.has(name)) ||
        (data.databaseVersion === db.verno && !db.tables.every(table => tables.has(table.name))) ||
        data.tables.some(({ name, rowCount }) => {
            const table = tables.get(name)
            return !table?.inbound || !Array.isArray(table.rows) || table.rows.length !== rowCount
        })) {
        throw new Error('Incomplete Bloodboy backup')
    }

    return backup
}

export const importDatabaseBackup = async (
    file: Blob,
    options: ImportDatabaseBackupOptions = {},
) => {
    const {
        reload = true,
        successMessage = 'Data imported successfully. Refreshing...',
        googleDriveBackup,
    } = options

    if (getIsImporting()) throw new Error('A database import is already in progress')
    setIsImporting(true)

    try {
        const backup = await readDatabaseBackup(file)

        await db.transaction('rw', db.tables, async () => {
            const currentSettings = await db.appSettings.limit(1).first()
            const keysToPreserve = getAiKeysToPreserve(currentSettings)
            const driveSettings = googleDriveBackup ?? currentSettings?.googleDriveBackup
            const emptyKeys = Object.fromEntries(Object.values(AI_API_KEY_FIELDS).map(field => [field, '']))

            // Use the validated JSON so the importer performs no file reads during the transaction.
            await importInto(db, {
                result: backup,
                done: () => true,
                eof: () => true,
                pullAsync: () => Promise.resolve(backup),
                pullSync: () => backup,
            }, {
                acceptVersionDiff: true,
                clearTablesBeforeImport: true,
                noTransaction: true,
                transform: (table: string, value: unknown) => {
                    if (table !== 'appSettings') return { value }
                    return {
                        value: {
                            ...value as AppSettings,
                            ...emptyKeys,
                            openaiApiKeyBlock: undefined,
                        },
                    }
                },
            })

            if (keysToPreserve != null || driveSettings != null) {
                const importedSettings = await db.appSettings.limit(1).first()
                const changes = {
                    ...keysToPreserve,
                    ...(driveSettings ? { googleDriveBackup: driveSettings } : {}),
                    updatedAt: new Date(),
                }
                if (importedSettings) {
                    await db.appSettings.update(importedSettings.id, changes)
                } else {
                    await db.appSettings.add({
                        id: MAIN_SETTINGS_ID,
                        openaiApiKey: '',
                        createdAt: new Date(),
                        ...changes,
                    })
                }
            }
        })
    } catch (error) {
        setIsImporting(false)
        throw error
    }

    void message.success(successMessage)

    if (reload) {
        setTimeout(() => {
            setIsImporting(false)
            const baseUrl = config.baseUrl || '/'
            const dataUrl = `${window.location.origin}${baseUrl}data`
            window.location.replace(dataUrl)
        }, 1000)
        return
    }

    setIsImporting(false)
}
