import { config } from '@/config'
import { DEFAULT_PROFILE_ID, DEFAULT_PROFILE_NAME, GOOGLE_DRIVE_ACCESS_TOKEN_STORAGE_KEY, MAIN_SETTINGS_ID } from '@/constants'
import { AppSettings, GoogleDriveBackupSettings } from '@/db/models/appSettings'
// eslint-disable-next-line no-restricted-imports
import { db } from '@/db/services/db.service'
import { getLatestUserDataUpdatedAt, getUserDataFingerprint } from '@/db/utils/exportStatus.utils'
import {
    applyRemoteProfileSnapshot,
    getLoadedProfile,
    parseProfileSnapshot,
    setGoogleDriveSyncEnabled,
    toCanonicalProfileSnapshot,
} from '@/profiles/profiles.service'
import { createDatabaseBackupBlob } from '@/utils/exportData'
import { importDatabaseBackup } from '@/utils/importData'

import {
    BackupDatabaseToGoogleDriveOptions,
    GoogleDriveBackupManifest,
    GoogleDriveBackupResult,
    GoogleDriveBackupState,
    GoogleDriveBackupStructure,
    GoogleDriveBackupUploadStructure,
    GoogleDriveConflictChoice,
    GoogleDriveSyncResult,
} from './googleDriveBackup.types'
import { getGoogleDriveSyncPlan } from './googleDriveSync.utils'

const GOOGLE_IDENTITY_SCRIPT_ID = 'google-identity-services'
const GOOGLE_IDENTITY_SCRIPT_SRC = 'https://accounts.google.com/gsi/client'
const GOOGLE_DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file'
const DRIVE_API_BASE_URL = 'https://www.googleapis.com/drive/v3'
const DRIVE_UPLOAD_BASE_URL = 'https://www.googleapis.com/upload/drive/v3'
const MULTIPART_UPLOAD_LIMIT_BYTES = 5_000_000
const BACKUP_ROOT_FOLDER_NAME = 'Bloodboy Backups'
const LATEST_FOLDER_NAME = 'latest'
const HISTORY_FOLDER_NAME = 'history'
const PROFILES_FOLDER_NAME = 'profiles'
const MANIFEST_FILE_NAME = 'bloodboy_backup_manifest.json'
const LATEST_BACKUP_FILE_NAME = 'bloodboy_db_backup_latest.json'
const PROFILES_FILE_NAME = 'bloodboy_profiles.json'

interface GoogleTokenResponse {
    access_token?: string
    error?: string
    error_description?: string
    expires_in?: number
}

interface GooglePopupError {
    type: string
}

interface GoogleTokenClient {
    requestAccessToken: (overrideConfig?: { prompt?: string }) => void
}

interface GoogleDriveFile {
    id: string
    name: string
    webViewLink?: string
}

interface GoogleDriveFileList {
    files: GoogleDriveFile[]
}

interface GoogleDriveErrorPayload {
    error?: {
        message?: string
    }
}

declare global {
    interface Window {
        google?: {
            accounts: {
                oauth2: {
                    initTokenClient: (config: {
                        client_id: string
                        scope: string
                        callback: (response: GoogleTokenResponse) => void
                        // eslint-disable-next-line @typescript-eslint/naming-convention
                        error_callback: (error: GooglePopupError) => void
                    }) => GoogleTokenClient
                }
            }
        }
    }
}

let cachedAccessToken: string | null = null
let cachedAccessTokenExpiresAt = 0

interface PersistedAccessToken {
    accessToken: string
    expiresAt: number
}

const readPersistedAccessToken = (): PersistedAccessToken | null => {
    try {
        const raw = window.localStorage.getItem(GOOGLE_DRIVE_ACCESS_TOKEN_STORAGE_KEY)
        if (!raw) return null

        const parsed = JSON.parse(raw) as Partial<PersistedAccessToken>
        if (typeof parsed.accessToken !== 'string' || typeof parsed.expiresAt !== 'number') {
            return null
        }

        return {
            accessToken: parsed.accessToken,
            expiresAt: parsed.expiresAt,
        }
    } catch {
        return null
    }
}

const persistAccessToken = (accessToken: string, expiresAt: number) => {
    try {
        window.localStorage.setItem(
            GOOGLE_DRIVE_ACCESS_TOKEN_STORAGE_KEY,
            JSON.stringify({
                accessToken,
                expiresAt,
            } satisfies PersistedAccessToken),
        )
    } catch {
        // Ignore storage failures (e.g. private mode); the token stays in memory only.
    }
}

const clearPersistedAccessToken = () => {
    try {
        window.localStorage.removeItem(GOOGLE_DRIVE_ACCESS_TOKEN_STORAGE_KEY)
    } catch {
        // Ignore storage failures.
    }
}

// Restore a still-valid token across page reloads so an active connection
// survives a refresh without another round-trip to Google.
const persistedAccessToken = readPersistedAccessToken()
if (persistedAccessToken) {
    cachedAccessToken = persistedAccessToken.accessToken
    cachedAccessTokenExpiresAt = persistedAccessToken.expiresAt
}

export class GoogleDriveBackupError extends Error {
    status?: number

    constructor (message: string, status?: number) {
        super(message)
        this.name = 'GoogleDriveBackupError'
        this.status = status
    }
}

const isFreshAccessToken = () => {
    return cachedAccessToken && Date.now() < cachedAccessTokenExpiresAt - 60_000
}

let googleIdentityScriptLoad: Promise<void> | undefined

const loadGoogleIdentityScript = async () => {
    if (window.google?.accounts?.oauth2) return

    googleIdentityScriptLoad ??= new Promise<void>((resolve, reject) => {
        const script = document.createElement('script')
        script.id = GOOGLE_IDENTITY_SCRIPT_ID
        script.src = GOOGLE_IDENTITY_SCRIPT_SRC
        script.async = true
        script.defer = true
        script.onload = () => {
            googleIdentityScriptLoad = undefined
            resolve()
        }
        script.onerror = () => {
            googleIdentityScriptLoad = undefined
            script.remove()
            reject(new GoogleDriveBackupError('Could not load Google sign-in. Check your connection or content blocker and try again.'))
        }
        document.head.appendChild(script)
    })

    await googleIdentityScriptLoad
}

const requestGoogleDriveAccessToken = async (prompt = '', interactive = true): Promise<string> => {
    if (isFreshAccessToken() && cachedAccessToken) {
        return cachedAccessToken
    }

    if (!interactive) {
        throw new GoogleDriveBackupError('Google Drive access expired or is missing. Reconnect Google Drive.', 401)
    }

    if (!config.googleClientId) {
        throw new GoogleDriveBackupError('Google Drive client ID is not configured')
    }

    const googleClientId = config.googleClientId

    await loadGoogleIdentityScript()

    if (!window.google?.accounts?.oauth2) {
        throw new GoogleDriveBackupError('Google Identity Services is unavailable')
    }

    return await new Promise((resolve, reject) => {
        const tokenClient = window.google?.accounts.oauth2.initTokenClient({
            client_id: googleClientId,
            scope: GOOGLE_DRIVE_SCOPE,
            // eslint-disable-next-line @typescript-eslint/naming-convention
            error_callback: ({ type }) => {
                const popupMessage = type === 'popup_failed_to_open'
                    ? 'Google sign-in could not open. Allow pop-ups for this site and try again.'
                    : type === 'popup_closed'
                        ? 'Google sign-in was closed. Open it again to reconnect Google Drive.'
                        : 'Google sign-in failed. Try reconnecting Google Drive.'
                reject(new GoogleDriveBackupError(popupMessage))
            },
            callback: (response) => {
                if (response.error) {
                    reject(new GoogleDriveBackupError(response.error_description ?? response.error))
                    return
                }

                if (!response.access_token) {
                    reject(new GoogleDriveBackupError('Google did not return an access token'))
                    return
                }

                cachedAccessToken = response.access_token
                cachedAccessTokenExpiresAt = Date.now() + (response.expires_in ?? 3600) * 1000
                persistAccessToken(cachedAccessToken, cachedAccessTokenExpiresAt)
                resolve(response.access_token)
            },
        })

        tokenClient?.requestAccessToken({ prompt })
    })
}

export const clearGoogleDriveAccessToken = () => {
    cachedAccessToken = null
    cachedAccessTokenExpiresAt = 0
    clearPersistedAccessToken()
}

const getErrorMessage = async (response: Response): Promise<string> => {
    try {
        const payload = await response.json() as GoogleDriveErrorPayload
        return payload.error?.message ?? response.statusText
    } catch {
        return response.statusText
    }
}

const requestDrive = async (url: string, accessToken: string, init?: RequestInit): Promise<Response> => {
    let response: Response
    try {
        response = await fetch(url, {
            ...init,
            headers: {
                ...init?.headers,
                Authorization: `Bearer ${accessToken}`,
            },
        })
    } catch {
        throw new GoogleDriveBackupError('Could not reach Google Drive. Check your connection or content blocker and try again.')
    }

    if (response.ok) return response

    if (response.status === 401) {
        if (cachedAccessToken === accessToken) {
            clearGoogleDriveAccessToken()
        }
        throw new GoogleDriveBackupError('Google Drive rejected the access token (HTTP 401). Reconnect Google Drive.', 401)
    }

    const details = await getErrorMessage(response)
    throw new GoogleDriveBackupError(
        `Google Drive API returned HTTP ${response.status}${details ? ` — ${details}` : ''}`,
        response.status,
    )
}

const driveFetch = async <T>(accessToken: string, url: string, init?: RequestInit): Promise<T> => {
    const response = await requestDrive(`${DRIVE_API_BASE_URL}${url}`, accessToken, init)
    return await response.json() as T
}

const driveDownload = async (accessToken: string, fileId: string): Promise<Blob> => {
    const response = await requestDrive(`${DRIVE_API_BASE_URL}/files/${fileId}?alt=media`, accessToken)
    return await response.blob()
}

const driveDownloadJson = async <T>(accessToken: string, fileId: string): Promise<T> => {
    const blob = await driveDownload(accessToken, fileId)
    return JSON.parse(await blob.text()) as T
}

const escapeDriveQueryValue = (value: string): string => {
    return value.replace(/\\/g, '\\\\').replace(/'/g, '\\\'')
}

const findDriveFile = async (
    accessToken: string,
    name: string,
    parentId: string | null,
    mimeType?: string,
): Promise<GoogleDriveFile | null> => {
    const queryParts = [
        `name='${escapeDriveQueryValue(name)}'`,
        'trashed=false',
    ]

    if (parentId) {
        queryParts.push(`'${parentId}' in parents`)
    }

    if (mimeType) {
        queryParts.push(`mimeType='${mimeType}'`)
    }

    const searchParams = new URLSearchParams({
        q: queryParts.join(' and '),
        fields: 'files(id,name,webViewLink)',
        pageSize: '1',
        spaces: 'drive',
    })

    const result = await driveFetch<GoogleDriveFileList>(accessToken, `/files?${searchParams.toString()}`)
    return result.files[0] ?? null
}

const createDriveMetadataFile = async (
    accessToken: string,
    metadata: Record<string, unknown>,
): Promise<GoogleDriveFile> => {
    return await driveFetch<GoogleDriveFile>(accessToken, '/files?fields=id,name,webViewLink', {
        method: 'POST',
        body: JSON.stringify(metadata),
        headers: {
            'Content-Type': 'application/json',
        },
    })
}

const getOrCreateFolder = async (
    accessToken: string,
    name: string,
    parentId: string | null,
): Promise<GoogleDriveFile> => {
    const existingFolder = await findDriveFile(
        accessToken,
        name,
        parentId,
        'application/vnd.google-apps.folder',
    )

    if (existingFolder) {
        return existingFolder
    }

    return await createDriveMetadataFile(accessToken, {
        name,
        mimeType: 'application/vnd.google-apps.folder',
        ...(parentId ? { parents: [parentId] } : {}),
    })
}

const createMultipartBody = (
    metadata: Record<string, unknown>,
    blob: Blob,
): { body: Blob, contentType: string } => {
    const boundary = `bloodboy_backup_${crypto.randomUUID()}`
    const delimiter = `--${boundary}\r\n`
    const closeDelimiter = `\r\n--${boundary}--`
    const metadataPart = [
        delimiter,
        'Content-Type: application/json; charset=UTF-8\r\n\r\n',
        JSON.stringify(metadata),
        '\r\n',
        delimiter,
        'Content-Type: application/json\r\n\r\n',
    ].join('')

    return {
        body: new Blob([metadataPart, blob, closeDelimiter], {
            type: `multipart/related; boundary=${boundary}`,
        }),
        contentType: `multipart/related; boundary=${boundary}`,
    }
}

const uploadDriveFile = async (
    accessToken: string,
    method: 'POST' | 'PATCH',
    path: string,
    metadata: Record<string, unknown>,
    blob: Blob,
): Promise<GoogleDriveFile> => {
    const { body, contentType } = createMultipartBody(metadata, blob)
    const resumable = body.size > MULTIPART_UPLOAD_LIMIT_BYTES
    const searchParams = new URLSearchParams({
        uploadType: resumable ? 'resumable' : 'multipart',
        fields: 'id,name,webViewLink',
    })
    const url = `${DRIVE_UPLOAD_BASE_URL}${path}?${searchParams.toString()}`
    // Keep file updates on POST for browsers that cannot send upload PATCH requests.
    const updateHeaders = method === 'PATCH' ? { 'X-HTTP-Method-Override': 'PATCH' } : undefined

    if (resumable) {
        const session = await requestDrive(url, accessToken, {
            method: 'POST',
            headers: {
                ...updateHeaders,
                'Content-Type': 'application/json; charset=UTF-8',
                'X-Upload-Content-Type': 'application/json',
                'X-Upload-Content-Length': String(blob.size),
            },
            body: JSON.stringify(metadata),
        })
        const location = session.headers.get('Location')
        if (!location) {
            throw new GoogleDriveBackupError('Google Drive did not return a resumable upload URL.')
        }

        const uploadUrl = new URL(location, url)
        if (uploadUrl.origin !== new URL(DRIVE_UPLOAD_BASE_URL).origin) {
            throw new GoogleDriveBackupError('Google Drive returned an unexpected upload origin.')
        }
        const response = await requestDrive(uploadUrl.href, accessToken, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: blob,
        })
        return await response.json() as GoogleDriveFile
    }

    const response = await requestDrive(url, accessToken, {
        method: 'POST',
        headers: {
            ...updateHeaders,
            'Content-Type': contentType,
        },
        body,
    })

    return await response.json() as GoogleDriveFile
}

const toBackupTimestamp = (date: Date): string => {
    return date.toISOString().replace(/[:.]/g, '-')
}

const getMonthFolderName = (date: Date): string => {
    return String(date.getUTCMonth() + 1).padStart(2, '0')
}

const getProfileBackupPath = (): string => {
    const profile = getLoadedProfile()

    return profile.id === DEFAULT_PROFILE_ID
        ? `/${BACKUP_ROOT_FOLDER_NAME}`
        : `/${BACKUP_ROOT_FOLDER_NAME}/${PROFILES_FOLDER_NAME}/${profile.id}`
}

const getProfileBackupFolder = async (accessToken: string): Promise<GoogleDriveFile> => {
    const rootFolder = await getOrCreateFolder(accessToken, BACKUP_ROOT_FOLDER_NAME, null)
    const profile = getLoadedProfile()

    if (profile.id === DEFAULT_PROFILE_ID) {
        return rootFolder
    }

    const profilesFolder = await getOrCreateFolder(accessToken, PROFILES_FOLDER_NAME, rootFolder.id)
    return await getOrCreateFolder(accessToken, profile.id, profilesFolder.id)
}

const syncProfilesWithGoogleDrive = async (accessToken: string) => {
    const rootFolder = await getOrCreateFolder(accessToken, BACKUP_ROOT_FOLDER_NAME, null)
    const remoteFile = await findDriveFile(accessToken, PROFILES_FILE_NAME, rootFolder.id, 'application/json')
    const remote = remoteFile
        ? parseProfileSnapshot(await driveDownloadJson<unknown>(accessToken, remoteFile.id))
        : null
    const merged = applyRemoteProfileSnapshot(remote)
    const isMainOnly = merged.profiles.length === 1 &&
        merged.profiles[0].name === DEFAULT_PROFILE_NAME &&
        merged.deletedProfiles.length === 0

    if (remote ? toCanonicalProfileSnapshot(remote) === toCanonicalProfileSnapshot(merged) : isMainOnly) {
        return
    }

    const profilesBlob = new Blob([toCanonicalProfileSnapshot(merged)], { type: 'application/json' })

    if (remoteFile) {
        await uploadDriveFile(accessToken, 'PATCH', `/files/${remoteFile.id}`, {
            name: PROFILES_FILE_NAME,
            mimeType: 'application/json',
        }, profilesBlob)
        return
    }

    await uploadDriveFile(accessToken, 'POST', '/files', {
        name: PROFILES_FILE_NAME,
        mimeType: 'application/json',
        parents: [rootFolder.id],
    }, profilesBlob)
}

const ensureBaseBackupStructure = async (
    accessToken: string,
): Promise<GoogleDriveBackupStructure> => {
    const rootFolder = await getProfileBackupFolder(accessToken)
    const latestFolder = await getOrCreateFolder(accessToken, LATEST_FOLDER_NAME, rootFolder.id)
    const historyFolder = await getOrCreateFolder(accessToken, HISTORY_FOLDER_NAME, rootFolder.id)
    const latestFile = await findDriveFile(accessToken, LATEST_BACKUP_FILE_NAME, latestFolder.id, 'application/json')
    const manifestFile = await findDriveFile(accessToken, MANIFEST_FILE_NAME, rootFolder.id, 'application/json')

    return {
        rootFolderId: rootFolder.id,
        latestFolderId: latestFolder.id,
        historyFolderId: historyFolder.id,
        latestFileId: latestFile?.id,
        manifestFileId: manifestFile?.id,
    }
}

const ensureBackupStructure = async (
    accessToken: string,
    exportedAt: Date,
): Promise<GoogleDriveBackupUploadStructure> => {
    const baseStructure = await ensureBaseBackupStructure(accessToken)
    const yearFolder = await getOrCreateFolder(accessToken, String(exportedAt.getUTCFullYear()), baseStructure.historyFolderId)
    const monthFolder = await getOrCreateFolder(accessToken, getMonthFolderName(exportedAt), yearFolder.id)

    return {
        ...baseStructure,
        monthFolderId: monthFolder.id,
    }
}

const uploadBackupFiles = async (
    accessToken: string,
    backupBlob: Blob,
    exportedAt: Date,
    dataVersionAt: Date,
    dataFingerprint: string | null,
): Promise<GoogleDriveBackupResult> => {
    const structure = await ensureBackupStructure(accessToken, exportedAt)
    const historyFileName = `bloodboy_db_backup_${toBackupTimestamp(exportedAt)}.json`
    const historyFile = await uploadDriveFile(
        accessToken,
        'POST',
        '/files',
        {
            name: historyFileName,
            mimeType: 'application/json',
            parents: [structure.monthFolderId],
        },
        backupBlob,
    )

    const latestMetadata = {
        name: LATEST_BACKUP_FILE_NAME,
        mimeType: 'application/json',
        parents: [structure.latestFolderId],
    }
    let latestFile: GoogleDriveFile

    if (structure.latestFileId) {
        try {
            latestFile = await uploadDriveFile(
                accessToken,
                'PATCH',
                `/files/${structure.latestFileId}`,
                {
                    name: LATEST_BACKUP_FILE_NAME,
                    mimeType: 'application/json',
                },
                backupBlob,
            )
        } catch (error) {
            if (!(error instanceof GoogleDriveBackupError) || error.status !== 404) {
                throw error
            }
            latestFile = await uploadDriveFile(accessToken, 'POST', '/files', latestMetadata, backupBlob)
        }
    } else {
        latestFile = await uploadDriveFile(accessToken, 'POST', '/files', latestMetadata, backupBlob)
    }

    const profile = getLoadedProfile()
    const backupPath = getProfileBackupPath()
    const manifest = {
        app: 'Bloodboy',
        format: 'dexie-export-import',
        generatedAt: exportedAt.toISOString(),
        dataVersionAt: dataVersionAt.toISOString(),
        ...(dataFingerprint ? { dataFingerprint } : {}),
        profile: {
            id: profile.id,
            name: profile.name,
        },
        latest: {
            fileName: LATEST_BACKUP_FILE_NAME,
            fileId: latestFile.id,
        },
        archivedVersion: {
            fileName: historyFileName,
            fileId: historyFile.id,
        },
        structure: {
            latest: `${backupPath}/${LATEST_FOLDER_NAME}/${LATEST_BACKUP_FILE_NAME}`,
            history: `${backupPath}/${HISTORY_FOLDER_NAME}/${exportedAt.getUTCFullYear()}/${getMonthFolderName(exportedAt)}/${historyFileName}`,
        },
    }
    const manifestBlob = new Blob([JSON.stringify(manifest, null, 2)], { type: 'application/json' })
    const manifestMetadata = {
        name: MANIFEST_FILE_NAME,
        mimeType: 'application/json',
        parents: [structure.rootFolderId],
    }
    const manifestFile = structure.manifestFileId
        ? await uploadDriveFile(
            accessToken,
            'PATCH',
            `/files/${structure.manifestFileId}`,
            {
                name: MANIFEST_FILE_NAME,
                mimeType: 'application/json',
            },
            manifestBlob,
        )
        : await uploadDriveFile(accessToken, 'POST', '/files', manifestMetadata, manifestBlob)

    return {
        exportedAt,
        dataVersionAt,
        dataFingerprint,
        latestFileId: latestFile.id,
        latestFileName: LATEST_BACKUP_FILE_NAME,
        historyFileId: historyFile.id,
        historyFileName,
        manifestFileId: manifestFile.id,
        rootFolderId: structure.rootFolderId,
        latestFolderId: structure.latestFolderId,
        historyFolderId: structure.historyFolderId,
        webViewLink: latestFile.webViewLink ?? historyFile.webViewLink,
    }
}

const parseBackupDate = (value: string | undefined): Date | null => {
    if (!value) {
        return null
    }

    const timestamp = new Date(value)
    return Number.isNaN(timestamp.getTime()) ? null : timestamp
}

const getRemoteManifestVersionAt = (manifest: GoogleDriveBackupManifest): Date | null => {
    return parseBackupDate(manifest.dataVersionAt) ?? parseBackupDate(manifest.generatedAt)
}

const getRemoteBackupManifest = async (
    accessToken: string,
): Promise<{ manifest: GoogleDriveBackupManifest, structure: GoogleDriveBackupStructure } | null> => {
    const structure = await ensureBaseBackupStructure(accessToken)

    if (!structure.manifestFileId) {
        return null
    }

    try {
        const manifest = await driveDownloadJson<GoogleDriveBackupManifest>(accessToken, structure.manifestFileId)

        return {
            manifest,
            structure,
        }
    } catch (error) {
        if (error instanceof GoogleDriveBackupError && error.status === 404) {
            return null
        }

        throw error
    }
}

const downloadLatestBackup = async (
    accessToken: string,
    manifest: GoogleDriveBackupManifest,
    structure: GoogleDriveBackupStructure,
): Promise<Blob> => {
    // The history file is immutable. The Latest pointer can be updated before the manifest.
    try {
        return await driveDownload(accessToken, manifest.archivedVersion.fileId)
    } catch (error) {
        if (!(error instanceof GoogleDriveBackupError) || error.status !== 404) {
            throw error
        }
    }

    try {
        return await driveDownload(accessToken, manifest.latest.fileId)
    } catch (error) {
        if (!(error instanceof GoogleDriveBackupError) || error.status !== 404) {
            throw error
        }
    }

    const latestFile = structure.latestFileId
        ? { id: structure.latestFileId }
        : await findDriveFile(accessToken, LATEST_BACKUP_FILE_NAME, structure.latestFolderId, 'application/json')

    if (!latestFile) {
        throw new GoogleDriveBackupError('Google Drive latest backup file was not found')
    }

    return await driveDownload(accessToken, latestFile.id)
}

const ensureAppSettings = async (): Promise<AppSettings> => {
    const settings = await db.appSettings.limit(1).first()
    if (settings) {
        return settings
    }

    const now = new Date()
    const newSettings: AppSettings = {
        id: MAIN_SETTINGS_ID,
        openaiApiKey: '',
        createdAt: now,
        updatedAt: now,
    }

    await db.appSettings.add(newSettings)
    return newSettings
}

const mergeDriveSettings = (
    currentSettings: GoogleDriveBackupSettings | undefined,
    result: GoogleDriveBackupResult,
    forceEnable: boolean,
    lastSyncDirection: GoogleDriveBackupSettings['lastSyncDirection'] = 'uploaded',
): GoogleDriveBackupSettings => {
    return {
        ...currentSettings,
        enabled: forceEnable || currentSettings?.enabled !== false,
        rootFolderId: result.rootFolderId,
        latestFolderId: result.latestFolderId,
        historyFolderId: result.historyFolderId,
        manifestFileId: result.manifestFileId,
        latestFileId: result.latestFileId,
        lastBackupAt: result.dataVersionAt,
        lastBackupFileId: result.historyFileId,
        lastBackupFileName: result.historyFileName,
        lastBackupWebViewLink: result.webViewLink,
        lastSyncDirection,
        syncedLocalFingerprint: result.dataFingerprint ?? undefined,
        syncedRemoteVersion: result.exportedAt.toISOString(),
        conflictBackupFingerprint: undefined,
        lastError: undefined,
        connectedAt: currentSettings?.connectedAt ?? result.exportedAt,
    }
}

const mergeImportedDriveSettings = (
    currentSettings: GoogleDriveBackupSettings | undefined,
    manifest: GoogleDriveBackupManifest,
    structure: GoogleDriveBackupStructure,
    remoteVersionAt: Date,
    forceEnable = false,
): GoogleDriveBackupSettings => {
    return {
        ...currentSettings,
        enabled: forceEnable || (currentSettings?.enabled ?? true),
        rootFolderId: structure.rootFolderId,
        latestFolderId: structure.latestFolderId,
        historyFolderId: structure.historyFolderId,
        manifestFileId: structure.manifestFileId,
        latestFileId: manifest.latest.fileId,
        lastBackupAt: remoteVersionAt,
        lastBackupFileId: manifest.archivedVersion.fileId,
        lastBackupFileName: manifest.archivedVersion.fileName,
        lastSyncDirection: 'downloaded',
        syncedRemoteVersion: manifest.generatedAt,
        conflictBackupFingerprint: undefined,
        lastError: undefined,
        connectedAt: currentSettings?.connectedAt ?? new Date(),
    }
}

export const getGoogleDriveBackupState = async (): Promise<GoogleDriveBackupState> => {
    const settings = await ensureAppSettings()

    return {
        settingsId: settings.id,
        driveSettings: settings.googleDriveBackup,
    }
}

export const backupDatabaseToGoogleDrive = async (
    options: BackupDatabaseToGoogleDriveOptions = {},
): Promise<GoogleDriveBackupResult> => {
    const exportedAt = new Date()
    const settings = await ensureAppSettings()
    const accessToken = await requestGoogleDriveAccessToken(options.prompt, options.interactive)
    const dataVersionAt = await getLatestUserDataUpdatedAt() ?? exportedAt
    const dataFingerprint = await getUserDataFingerprint()
    const backupBlob = await createDatabaseBackupBlob(exportedAt)
    const result = await uploadBackupFiles(accessToken, backupBlob, exportedAt, dataVersionAt, dataFingerprint)

    await db.appSettings.update(settings.id, {
        googleDriveBackup: mergeDriveSettings(settings.googleDriveBackup, result, options.forceEnable ?? false),
        lastExportedAt: exportedAt,
        updatedAt: exportedAt,
    })

    return result
}

const markGoogleDriveSyncNoop = async (
    settings: AppSettings,
    structure: GoogleDriveBackupStructure | null,
    remoteVersionAt: Date | null,
    forceEnable: boolean,
    syncMarkers: Pick<GoogleDriveBackupSettings, 'syncedLocalFingerprint' | 'syncedRemoteVersion'> = {},
) => {
    await db.appSettings.update(settings.id, {
        googleDriveBackup: {
            ...settings.googleDriveBackup,
            enabled: forceEnable || settings.googleDriveBackup?.enabled === true,
            ...(structure
                ? {
                    rootFolderId: structure.rootFolderId,
                    latestFolderId: structure.latestFolderId,
                    historyFolderId: structure.historyFolderId,
                    manifestFileId: structure.manifestFileId,
                    latestFileId: structure.latestFileId,
                }
                : {}),
            ...(remoteVersionAt ? { lastBackupAt: remoteVersionAt } : {}),
            ...syncMarkers,
            lastSyncDirection: 'none',
            lastError: undefined,
            connectedAt: settings.googleDriveBackup?.connectedAt ?? new Date(),
        },
        updatedAt: new Date(),
    })
}

type RemoteBackup = NonNullable<Awaited<ReturnType<typeof getRemoteBackupManifest>>>

const restoreRemoteBackup = async (
    accessToken: string,
    settings: AppSettings,
    remoteBackup: RemoteBackup,
    remoteVersionAt: Date,
    forceEnable: boolean,
    expectedLocalFingerprint: string | null,
) => {
    const backupBlob = await downloadLatestBackup(accessToken, remoteBackup.manifest, remoteBackup.structure)
    const googleDriveBackup = mergeImportedDriveSettings(
        settings.googleDriveBackup,
        remoteBackup.manifest,
        remoteBackup.structure,
        remoteVersionAt,
        forceEnable,
    )

    await importDatabaseBackup(backupBlob, {
        successMessage: 'Newer Google Drive backup restored. Refreshing...',
        googleDriveBackup,
        beforeImport: async () => {
            if (await getUserDataFingerprint() !== expectedLocalFingerprint) {
                throw new GoogleDriveBackupError('Local data changed during sync. Please try syncing again.')
            }
        },
        afterImport: async () => {
            const importedSettings = await db.appSettings.limit(1).first()
            if (importedSettings) {
                await db.appSettings.update(importedSettings.id, {
                    googleDriveBackup: {
                        ...googleDriveBackup,
                        syncedLocalFingerprint: await getUserDataFingerprint() ?? undefined,
                    },
                })
            }
        },
    })
}

const saveConflictSnapshot = async (
    accessToken: string,
    settings: AppSettings,
    localFingerprint: string,
): Promise<string | undefined> => {
    if (settings.googleDriveBackup?.conflictBackupFingerprint === localFingerprint) {
        return undefined
    }

    const exportedAt = new Date()
    const structure = await ensureBackupStructure(accessToken, exportedAt)
    const fileName = `bloodboy_db_backup_${toBackupTimestamp(exportedAt)}_conflict_this_device.json`

    await uploadDriveFile(accessToken, 'POST', '/files', {
        name: fileName,
        mimeType: 'application/json',
        parents: [structure.monthFolderId],
    }, await createDatabaseBackupBlob(exportedAt))

    await db.appSettings.update(settings.id, {
        googleDriveBackup: {
            ...settings.googleDriveBackup,
            enabled: settings.googleDriveBackup?.enabled ?? true,
            conflictBackupFingerprint: localFingerprint,
        },
    })

    return fileName
}

export const syncDatabaseWithGoogleDrive = async (
    options: BackupDatabaseToGoogleDriveOptions = {},
): Promise<GoogleDriveSyncResult> => {
    const settings = await ensureAppSettings()
    const accessToken = await requestGoogleDriveAccessToken(options.prompt, options.interactive)
    const forceEnable = options.forceEnable ?? false
    if (forceEnable) {
        setGoogleDriveSyncEnabled(true)
    }
    await syncProfilesWithGoogleDrive(accessToken)
    const localVersionAt = await getLatestUserDataUpdatedAt()
    const localFingerprint = await getUserDataFingerprint()
    const remoteBackup = await getRemoteBackupManifest(accessToken)
    const remoteVersionAt = remoteBackup ? getRemoteManifestVersionAt(remoteBackup.manifest) : null
    const remoteVersion = remoteBackup && remoteVersionAt ? remoteBackup.manifest.generatedAt : null
    const driveSettings = settings.googleDriveBackup
    const plan = getGoogleDriveSyncPlan({
        localFingerprint,
        localVersionAt,
        remoteVersion,
        remoteVersionAt,
        remoteFingerprint: remoteBackup?.manifest.dataFingerprint,
        syncedLocalFingerprint: driveSettings?.syncedLocalFingerprint,
        syncedRemoteVersion: driveSettings?.syncedRemoteVersion,
        lastBackupAt: driveSettings?.lastBackupAt,
    })

    if (plan === 'download' && remoteBackup && remoteVersionAt) {
        await restoreRemoteBackup(accessToken, settings, remoteBackup, remoteVersionAt, forceEnable, localFingerprint)

        return {
            action: 'downloaded',
            localVersionAt,
            remoteVersionAt,
        }
    }

    if (plan === 'upload') {
        const backup = await backupDatabaseToGoogleDrive(options)

        return {
            action: 'uploaded',
            localVersionAt,
            remoteVersionAt,
            backup,
        }
    }

    if (plan === 'conflict' && localFingerprint) {
        const conflictBackupFileName = await saveConflictSnapshot(accessToken, settings, localFingerprint)

        return {
            action: 'conflict',
            localVersionAt,
            remoteVersionAt,
            conflictBackupFileName,
        }
    }

    await markGoogleDriveSyncNoop(
        await ensureAppSettings(),
        remoteBackup?.structure ?? null,
        remoteVersionAt,
        forceEnable,
        plan === 'in-sync' && localFingerprint && remoteVersion
            ? {
                syncedLocalFingerprint: localFingerprint,
                syncedRemoteVersion: remoteVersion,
            }
            : {},
    )

    return {
        action: 'none',
        localVersionAt,
        remoteVersionAt,
    }
}

export const resolveGoogleDriveSyncConflict = async (
    choice: GoogleDriveConflictChoice,
): Promise<GoogleDriveSyncResult> => {
    if (choice === 'local') {
        const backup = await backupDatabaseToGoogleDrive({ prompt: '' })

        return {
            action: 'uploaded',
            localVersionAt: backup.dataVersionAt,
            remoteVersionAt: backup.dataVersionAt,
            backup,
        }
    }

    const settings = await ensureAppSettings()
    const accessToken = await requestGoogleDriveAccessToken('')
    const remoteBackup = await getRemoteBackupManifest(accessToken)
    const remoteVersionAt = remoteBackup ? getRemoteManifestVersionAt(remoteBackup.manifest) : null

    if (!remoteBackup || !remoteVersionAt) {
        throw new GoogleDriveBackupError('Google Drive backup was not found')
    }

    const localFingerprint = await getUserDataFingerprint()
    if (localFingerprint) {
        await saveConflictSnapshot(accessToken, settings, localFingerprint)
    }
    await restoreRemoteBackup(accessToken, settings, remoteBackup, remoteVersionAt, false, localFingerprint)

    return {
        action: 'downloaded',
        localVersionAt: await getLatestUserDataUpdatedAt(),
        remoteVersionAt,
    }
}

export const disconnectGoogleDriveBackup = async () => {
    const settings = await ensureAppSettings()
    clearGoogleDriveAccessToken()
    setGoogleDriveSyncEnabled(false)

    await db.appSettings.update(settings.id, {
        googleDriveBackup: {
            ...settings.googleDriveBackup,
            enabled: false,
            lastError: undefined,
        },
        updatedAt: new Date(),
    })
}

export const markGoogleDriveBackupError = async (error: unknown) => {
    const settings = await ensureAppSettings()
    const message = error instanceof Error ? error.message : 'Google Drive backup failed'

    await db.appSettings.update(settings.id, {
        googleDriveBackup: {
            ...settings.googleDriveBackup,
            enabled: settings.googleDriveBackup?.enabled ?? false,
            lastError: message,
        },
        updatedAt: new Date(),
    })
}

export const getGoogleDriveBackupErrorMessage = (error: unknown): string => {
    if (error instanceof GoogleDriveBackupError) {
        return error.message
    }

    if (error instanceof Error) {
        return error.message
    }

    return 'Google Drive backup failed'
}
