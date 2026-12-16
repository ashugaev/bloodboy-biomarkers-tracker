export interface GoogleDriveBackupSettings {
    enabled: boolean
    rootFolderId?: string
    latestFolderId?: string
    historyFolderId?: string
    manifestFileId?: string
    latestFileId?: string
    lastBackupAt?: Date
    lastBackupFileId?: string
    lastBackupFileName?: string
    lastBackupWebViewLink?: string
    lastSyncDirection?: 'uploaded' | 'downloaded' | 'none'
    syncedLocalFingerprint?: string
    syncedRemoteVersion?: string
    conflictBackupFingerprint?: string
    lastError?: string
    connectedAt?: Date
}

export interface AppSettings {
    id: string
    openaiApiKey: string
    openaiApiKeyBlock?: 'quota' | 'invalid'
    lastExportedAt?: Date
    googleDriveBackup?: GoogleDriveBackupSettings
    createdAt: Date
    updatedAt: Date
}
