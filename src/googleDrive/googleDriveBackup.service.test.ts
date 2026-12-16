import {
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from 'vitest'

vi.mock('@/config', () => ({ config: { googleClientId: 'test-client' } }))

vi.mock('@/db/services/db.service', () => ({
    db: {
        appSettings: {
            limit: () => ({
                first: () => ({
                    id: 'settings',
                    openaiApiKey: '',
                    createdAt: new Date('2026-01-01T00:00:00Z'),
                    updatedAt: new Date('2026-01-01T00:00:00Z'),
                    googleDriveBackup: {
                        enabled: true,
                    },
                }),
            }),
            add: vi.fn(),
            update: vi.fn(),
        },
    },
}))

vi.mock('@/db/utils/exportStatus.utils', () => ({
    getLatestUserDataUpdatedAt: vi.fn(),
}))

vi.mock('@/utils/exportData', () => ({
    createDatabaseBackupBlob: vi.fn(),
}))

vi.mock('@/utils/importData', () => ({
    importDatabaseBackup: vi.fn(),
}))

type GoogleTokenClientConfig = Parameters<NonNullable<Window['google']>['accounts']['oauth2']['initTokenClient']>[0]

const createDocument = () => ({
    getElementById: vi.fn(),
    createElement: vi.fn(),
    head: {
        appendChild: vi.fn(),
    },
})

describe('google drive backup service', () => {
    beforeEach(() => {
        vi.resetModules()
        vi.unstubAllGlobals()
        vi.stubGlobal('window', {
            localStorage: {
                getItem: vi.fn(() => null),
                setItem: vi.fn(),
                removeItem: vi.fn(),
            },
        })
    })

    it('does not start Google OAuth during non-interactive sync', async () => {
        const document = createDocument()
        vi.stubGlobal('document', document)

        const { syncDatabaseWithGoogleDrive } = await import('./googleDriveBackup.service')

        await expect(syncDatabaseWithGoogleDrive({ interactive: false })).rejects.toThrow('Google Drive access expired or is missing')
        expect(document.createElement).not.toHaveBeenCalled()
        expect(document.head.appendChild).not.toHaveBeenCalled()
    })

    it('discards a rejected token and allows the next manual sync to authorize again', async () => {
        const localStorage = {
            getItem: vi.fn(() => JSON.stringify({
                accessToken: 'rejected-token',
                expiresAt: Date.now() + 3600_000,
            })),
            setItem: vi.fn(),
            removeItem: vi.fn(),
        }
        const initTokenClient = vi.fn(({ callback }: GoogleTokenClientConfig) => ({
            requestAccessToken: () => { callback({ access_token: 'new-token' }) },
        }))
        vi.stubGlobal('window', {
            localStorage,
            google: { accounts: { oauth2: { initTokenClient } } },
        })
        const fetch = vi.fn()
            .mockResolvedValueOnce(new Response(null, { status: 401 }))
            .mockResolvedValue(new Response(null, { status: 403 }))
        vi.stubGlobal('fetch', fetch)
        const { syncDatabaseWithGoogleDrive } = await import('./googleDriveBackup.service')

        await expect(syncDatabaseWithGoogleDrive({ interactive: false })).rejects.toThrow('HTTP 401')
        expect(localStorage.removeItem).toHaveBeenCalledWith('bloodboy.googleDrive.accessToken')

        await expect(syncDatabaseWithGoogleDrive()).rejects.toThrow('HTTP 403')
        expect(initTokenClient).toHaveBeenCalledOnce()
        expect(fetch).toHaveBeenLastCalledWith(expect.any(String), {
            headers: { Authorization: 'Bearer new-token' },
        })
    })

    it.each([
        ['popup_failed_to_open', 'Allow pop-ups'],
        ['popup_closed', 'Google sign-in was closed'],
    ])('reports the OAuth popup error %s', async (type, message) => {
        const initTokenClient = vi.fn(({ error_callback: onError }: GoogleTokenClientConfig) => ({
            requestAccessToken: () => { onError({ type }) },
        }))
        window.google = { accounts: { oauth2: { initTokenClient } } }
        const { syncDatabaseWithGoogleDrive } = await import('./googleDriveBackup.service')

        await expect(syncDatabaseWithGoogleDrive()).rejects.toThrow(message)
    })
})
