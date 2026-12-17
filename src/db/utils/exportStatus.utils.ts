import { sha256 } from '@noble/hashes/sha256'
import { bytesToHex } from '@noble/hashes/utils'

import { UNIT_CONFIGS } from '@/constants/units'
import { AppSettings } from '@/db/models/appSettings'
import { BiomarkerConfig } from '@/db/models/biomarkerConfig'
import { BlockedMerge, DEFAULT_BLOCKED_MERGES } from '@/db/models/blockedMerge'
import { Unit } from '@/db/models/unit'
// eslint-disable-next-line no-restricted-imports
import { db } from '@/db/services/db.service'

interface TrackedEntity {
    createdAt: Date
    updatedAt: Date
}

const DEFAULT_UNIT_CODES = new Set(UNIT_CONFIGS.map(config => config.ucum))
const DEFAULT_BLOCKED_MERGE_KEYS = new Set(
    DEFAULT_BLOCKED_MERGES.map(merge => {
        const sourceUnits = [...merge.sourceUnits].sort().join(',')
        const targetUnits = [...merge.targetUnits].sort().join(',')

        return `${merge.biomarkerName}|${sourceUnits}|${targetUnits}`
    }),
)

const isModified = (item: TrackedEntity): boolean => {
    return item.updatedAt.getTime() > item.createdAt.getTime()
}

const getBlockedMergeKey = (merge: BlockedMerge): string => {
    const sourceUnits = [...merge.sourceUnits].sort().join(',')
    const targetUnits = [...merge.targetUnits].sort().join(',')

    return `${merge.biomarkerName}|${sourceUnits}|${targetUnits}`
}

const isUserConfig = (config: BiomarkerConfig): boolean => !config.isDefault || isModified(config)

const isUserUnit = (unit: Unit): boolean => !DEFAULT_UNIT_CODES.has(unit.ucumCode) || isModified(unit)

const isUserBlockedMerge = (merge: BlockedMerge): boolean => {
    return !DEFAULT_BLOCKED_MERGE_KEYS.has(getBlockedMergeKey(merge)) || isModified(merge)
}

export const getLatestUpdatedAt = (items: Array<TrackedEntity | undefined>): Date | null => {
    const timestamps = items
        .map(item => item?.updatedAt?.getTime())
        .filter((value): value is number => value != null)

    if (timestamps.length === 0) {
        return null
    }

    return new Date(Math.max(...timestamps))
}

export const getLastExportedAt = (settings: AppSettings | undefined): Date | null => {
    return settings?.lastExportedAt ?? null
}

export const getLatestUserConfig = (configs: BiomarkerConfig[]): BiomarkerConfig | undefined => {
    return configs
        .filter(isUserConfig)
        .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())[0]
}

export const getLatestUserUnit = (units: Unit[]): Unit | undefined => {
    return units
        .filter(isUserUnit)
        .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())[0]
}

export const getLatestUserBlockedMerge = (blockedMerges: BlockedMerge[]): BlockedMerge | undefined => {
    return blockedMerges
        .filter(isUserBlockedMerge)
        .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())[0]
}

export const getLatestUserDataUpdatedAt = async (): Promise<Date | null> => {
    const [
        configs,
        latestRecord,
        latestDocument,
        units,
        latestFilter,
        latestConversion,
        blockedMerges,
        latestFormula,
    ] = await Promise.all([
        db.biomarkerConfigs.toArray(),
        db.biomarkerRecords.orderBy('updatedAt').last(),
        db.uploadedFiles.orderBy('updatedAt').last(),
        db.units.toArray(),
        db.savedFilters.orderBy('updatedAt').last(),
        db.verifiedConversions.orderBy('updatedAt').last(),
        db.blockedMerges.toArray(),
        db.formulas.orderBy('updatedAt').last(),
    ])

    return getLatestUpdatedAt([
        getLatestUserConfig(configs),
        latestRecord,
        latestDocument,
        getLatestUserUnit(units),
        latestFilter,
        latestConversion,
        getLatestUserBlockedMerge(blockedMerges),
        latestFormula,
    ])
}

export const getUserDataFingerprint = async (): Promise<string | null> => {
    return await db.transaction('r', db.tables, async () => {
        const collections = [
            (await db.biomarkerConfigs.toArray()).filter(isUserConfig),
            await db.biomarkerRecords.toArray(),
            await db.uploadedFiles.toArray(),
            (await db.units.toArray()).filter(isUserUnit),
            await db.savedFilters.toArray(),
            await db.verifiedConversions.toArray(),
            (await db.blockedMerges.toArray()).filter(isUserBlockedMerge),
            await db.formulas.toArray(),
        ]

        if (collections.every(rows => rows.length === 0)) {
            return null
        }

        const hash = sha256.create()
        for (const rows of collections) {
            hash.update(`[${rows.length}]`)
            for (const row of rows) {
                hash.update(JSON.stringify(row, (_key, value: unknown) => {
                    if (value instanceof ArrayBuffer) {
                        return bytesToHex(sha256(new Uint8Array(value)))
                    }
                    return value
                }))
            }
        }
        return `sha256:${bytesToHex(hash.digest())}`
    })
}
