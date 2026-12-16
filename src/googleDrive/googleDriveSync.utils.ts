import { GoogleDriveSyncPlan, GoogleDriveSyncState } from './googleDriveBackup.types'

const isRemoteChanged = (state: GoogleDriveSyncState): boolean => {
    if (state.syncedRemoteVersion !== undefined) {
        return state.remoteVersion !== state.syncedRemoteVersion
    }

    return !state.lastBackupAt || state.remoteVersionAt?.getTime() !== state.lastBackupAt.getTime()
}

export const getGoogleDriveSyncPlan = (state: GoogleDriveSyncState): GoogleDriveSyncPlan => {
    if (!state.remoteVersion) {
        return state.localFingerprint ? 'upload' : 'none'
    }

    const remoteChanged = isRemoteChanged(state)

    if (!state.localFingerprint) {
        return remoteChanged ? 'download' : 'none'
    }

    if (state.remoteFingerprint === state.localFingerprint) {
        return 'in-sync'
    }

    // Legacy timestamps cannot establish which nonempty copy has unbacked changes.
    if (state.syncedLocalFingerprint === undefined || state.syncedRemoteVersion === undefined) {
        return 'conflict'
    }

    const localChanged = state.localFingerprint !== state.syncedLocalFingerprint

    if (localChanged && remoteChanged) {
        return 'conflict'
    }
    if (localChanged) {
        return 'upload'
    }
    if (remoteChanged) {
        return 'download'
    }

    return 'in-sync'
}
