import { message } from 'antd'
import { Dexie } from 'dexie'
import { importInto } from 'dexie-export-import'
import { v4 as uuidv4 } from 'uuid'

import { config } from '@/config'
import { MAIN_SETTINGS_ID } from '@/constants'
import { GoogleDriveBackupSettings } from '@/db/models/appSettings'
// eslint-disable-next-line no-restricted-imports
import { BloodTestDatabase, db, setIsImporting } from '@/db/services/db.service'

interface ImportDatabaseBackupOptions {
    reload?: boolean
    successMessage?: string | null
    googleDriveBackup?: GoogleDriveBackupSettings
    database?: BloodTestDatabase
    beforeImport?: () => Promise<void>
    afterImport?: () => Promise<void>
}

export const prepareDatabaseBackup = async (file: Blob) => {
    const backup = JSON.parse(await file.text())
    const { databaseVersion: version, tables, data } = backup?.data ?? {}
    const staging = new BloodTestDatabase(`bloodboy-restore-${uuidv4()}`)

    if (!Number.isInteger(version) || version < 1 || version > staging.verno) {
        throw new Error('Unsupported database backup version')
    }

    if (!Array.isArray(tables) || !Array.isArray(data)
        || tables.length === 0 || tables.length !== data.length
        || new Set(tables.map(table => table?.name)).size !== tables.length
        || tables.some(table => {
            const content = data.filter(item => item?.tableName === table?.name)
            return typeof table?.name !== 'string' || typeof table.schema !== 'string'
                || content.length !== 1 || !Array.isArray(content[0].rows) || content[0].rows.length !== table.rowCount
        })) {
        throw new Error('Incomplete database backup')
    }

    try {
        await importInto(staging, file, {
            acceptNameDiff: true,
            acceptVersionDiff: true,
            acceptChangedPrimaryKey: version === 2,
            transform: (table, value) => ({
                value: version === 2 && table === 'units' ? { ...value, id: value.ucumCode } : value,
            }),
        })
        return staging
    } catch (error) {
        await staging.delete()
        throw error
    }
}

export const restorePreparedBackup = async (
    staging: BloodTestDatabase,
    options: ImportDatabaseBackupOptions = {},
) => {
    const {
        successMessage = 'Data imported successfully. Refreshing...',
        googleDriveBackup,
        database = db,
        beforeImport,
        afterImport,
    } = options

    setIsImporting(true)
    try {
        await database.transaction('rw', database.tables, async () => {
            await beforeImport?.()
            const currentSettings = await database.appSettings.limit(1).first()
            const preservedDrive = googleDriveBackup ?? currentSettings?.googleDriveBackup

            for (const table of database.tables) {
                const rows = await Dexie.waitFor(Dexie.ignoreTransaction(async () => await staging.table(table.name).toArray()))
                await table.clear()
                await table.bulkAdd(rows)
            }

            if (currentSettings?.openaiApiKey || preservedDrive) {
                const imported = await database.appSettings.limit(1).first()
                const now = new Date()
                const preserved = {
                    ...(currentSettings?.openaiApiKey ? {
                        openaiApiKey: currentSettings.openaiApiKey,
                        openaiApiKeyBlock: currentSettings.openaiApiKeyBlock,
                    } : {}),
                    ...(preservedDrive ? { googleDriveBackup: preservedDrive } : {}),
                    updatedAt: now,
                }
                if (imported) {
                    await database.appSettings.update(imported.id, preserved)
                } else {
                    await database.appSettings.add({
                        id: MAIN_SETTINGS_ID,
                        openaiApiKey: '',
                        createdAt: now,
                        ...preserved,
                    })
                }
            }

            await afterImport?.()
        })
    } finally {
        setIsImporting(false)
    }

    if (successMessage) {
        void message.success(successMessage)
    }
}

export const importDatabaseBackup = async (file: Blob, options?: ImportDatabaseBackupOptions) => {
    const staging = await prepareDatabaseBackup(file)
    try {
        await restorePreparedBackup(staging, options)
    } finally {
        await staging.delete()
    }

    if (options?.reload !== false) {
        const baseUrl = config.baseUrl || '/'
        window.location.replace(`${window.location.origin}${baseUrl}data`)
    }
}
