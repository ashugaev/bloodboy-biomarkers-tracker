import { message } from 'antd'
import { Dexie } from 'dexie'
import { DexieExportJsonMeta, importInto } from 'dexie-export-import'
import { v4 as uuidv4 } from 'uuid'

import { config } from '@/config'
import { DB_NAME, MAIN_SETTINGS_ID } from '@/constants'
import { AI_API_KEY_FIELDS, AppSettings, GoogleDriveBackupSettings } from '@/db/models/appSettings'
// eslint-disable-next-line no-restricted-imports
import { BloodTestDatabase, db, getIsImporting, setIsImporting } from '@/db/services/db.service'

import { getAiKeysToPreserve } from './preservedAiKeys'

interface ImportDatabaseBackupOptions {
    reload?: boolean
    successMessage?: string | null
    googleDriveBackup?: GoogleDriveBackupSettings
    database?: BloodTestDatabase
    beforeImport?: () => Promise<void>
    afterImport?: () => Promise<void>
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
        data?.databaseName !== DB_NAME || !Number.isInteger(data.databaseVersion) ||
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

export const prepareDatabaseBackup = async (file: Blob) => {
    const backup = await readDatabaseBackup(file)
    const version = backup.data.databaseVersion
    const staging = new BloodTestDatabase(`bloodboy-restore-${uuidv4()}`)
    const emptyKeys = Object.fromEntries(Object.values(AI_API_KEY_FIELDS).map(field => [field, '']))

    try {
        await importInto(staging, file, {
            acceptNameDiff: true,
            acceptVersionDiff: true,
            acceptChangedPrimaryKey: version === 2,
            transform: (table, value: unknown) => {
                if (table === 'appSettings') {
                    return {
                        value: {
                            ...value as AppSettings,
                            ...emptyKeys,
                            openaiApiKeyBlock: undefined,
                        },
                    }
                }
                if (version === 2 && table === 'units') {
                    const unit = value as { ucumCode: string }
                    return {
                        value: {
                            ...unit,
                            id: unit.ucumCode,
                        },
                    }
                }

                return { value }
            },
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

    if (getIsImporting()) throw new Error('A database import is already in progress')
    setIsImporting(true)
    try {
        await database.transaction('rw', database.tables, async () => {
            await beforeImport?.()
            const currentSettings = await database.appSettings.limit(1).first()
            const preservedDrive = googleDriveBackup ?? currentSettings?.googleDriveBackup

            for (const table of database.tables) {
                const rows = await Dexie.waitFor(Dexie.ignoreTransaction(async () => await staging.table<unknown>(table.name).toArray()))
                await table.clear()
                await table.bulkAdd(rows)
            }

            const keysToPreserve = getAiKeysToPreserve(currentSettings)
            if (keysToPreserve != null || preservedDrive !== undefined) {
                const imported = await database.appSettings.limit(1).first()
                const now = new Date()
                const preserved = {
                    ...keysToPreserve,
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
