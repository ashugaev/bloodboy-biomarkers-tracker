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
    getLatestUserDataUpdatedAt: vi.fn(() => Promise.resolve(new Date('2026-02-01T00:00:00Z'))),
    getUserDataFingerprint: vi.fn(() => Promise.resolve('2026-02-01T00:00:00.000Z|0|1|0|0|0|0|0')),
}))

vi.mock('@/utils/exportData', () => ({
    createDatabaseBackupBlob: vi.fn(() => Promise.resolve(new Blob(['{}'], { type: 'application/json' }))),
}))

vi.mock('@/utils/importData', () => ({
    importDatabaseBackup: vi.fn(),
}))

interface DriveUpload {
    metadata: Record<string, unknown>
    content: string
}

const createStorage = (entries: Record<string, string>) => {
    const store = new Map(Object.entries(entries))

    return {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => { store.set(key, value) },
        removeItem: (key: string) => { store.delete(key) },
    }
}

const createFakeDrive = () => {
    const folders: Array<{ name: string, parent?: string }> = []
    const uploads: DriveUpload[] = []

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
        const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200 })

        if (url.includes('/upload/drive/v3/')) {
            const body = await (init?.body as Blob).text()
            const parts = body.split(/\r\n--bloodboy_backup_[^\r]+/)
            const metadataPart = parts[0].split('\r\n\r\n')[1]
            const contentPart = parts[1].split('\r\n\r\n')[1]
            const metadata = JSON.parse(metadataPart) as Record<string, unknown>
            uploads.push({
                metadata,
                content: contentPart,
            })
            return json({
                id: `file:${String(metadata.name)}`,
                name: metadata.name,
            })
        }

        if (init?.method === 'POST') {
            const metadata = JSON.parse(init.body as string) as { name: string, parents?: string[] }
            folders.push({
                name: metadata.name,
                parent: metadata.parents?.[0],
            })
            return json({
                id: `id:${metadata.name}`,
                name: metadata.name,
            })
        }

        return json({ files: [] })
    })

    return {
        fetchMock,
        folders,
        uploads,
    }
}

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

    it('keeps extra profile backups in their own folder and syncs the profile list', async () => {
        const registry = {
            activeProfileId: 'kid',
            profiles: [
                {
                    id: 'default',
                    name: 'Main',
                    createdAt: '1970-01-01T00:00:00.000Z',
                },
                {
                    id: 'kid',
                    name: 'Kid',
                    createdAt: '2026-01-01T00:00:00.000Z',
                },
            ],
            deletedProfiles: [],
        }
        vi.stubGlobal('window', {
            localStorage: createStorage({
                'bloodboy.profiles': JSON.stringify(registry),
                'bloodboy.googleDrive.accessToken': JSON.stringify({
                    accessToken: 'token',
                    expiresAt: Date.now() + 3_600_000,
                }),
            }),
        })
        const drive = createFakeDrive()
        vi.stubGlobal('fetch', drive.fetchMock)

        const { syncDatabaseWithGoogleDrive } = await import('./googleDriveBackup.service')
        const result = await syncDatabaseWithGoogleDrive({ interactive: false })

        expect(result.action).toBe('uploaded')
        expect(drive.folders).toContainEqual({
            name: 'profiles',
            parent: 'id:Bloodboy Backups',
        })
        expect(drive.folders).toContainEqual({
            name: 'kid',
            parent: 'id:profiles',
        })
        expect(drive.folders).toContainEqual({
            name: 'latest',
            parent: 'id:kid',
        })
        expect(drive.folders).toContainEqual({
            name: 'history',
            parent: 'id:kid',
        })

        const manifest = drive.uploads.find(upload => upload.metadata.name === 'bloodboy_backup_manifest.json')
        expect(manifest?.metadata.parents).toEqual(['id:kid'])
        expect(JSON.parse(manifest?.content ?? '{}')).toMatchObject({
            profile: {
                id: 'kid',
                name: 'Kid',
            },
            structure: { latest: '/Bloodboy Backups/profiles/kid/latest/bloodboy_db_backup_latest.json' },
        })

        const profilesFile = drive.uploads.find(upload => upload.metadata.name === 'bloodboy_profiles.json')
        expect(profilesFile?.metadata.parents).toEqual(['id:Bloodboy Backups'])
        expect((JSON.parse(profilesFile?.content ?? '{}') as { profiles: Array<{ id: string }> }).profiles.map(profile => profile.id))
            .toEqual(['default', 'kid'])
    })

    it('keeps the main profile backup layout and skips the profile list for main only', async () => {
        vi.stubGlobal('window', {
            localStorage: createStorage({
                'bloodboy.googleDrive.accessToken': JSON.stringify({
                    accessToken: 'token',
                    expiresAt: Date.now() + 3_600_000,
                }),
            }),
        })
        const drive = createFakeDrive()
        vi.stubGlobal('fetch', drive.fetchMock)

        const { syncDatabaseWithGoogleDrive } = await import('./googleDriveBackup.service')
        await syncDatabaseWithGoogleDrive({ interactive: false })

        expect(drive.folders).toContainEqual({
            name: 'latest',
            parent: 'id:Bloodboy Backups',
        })
        expect(drive.folders.map(folder => folder.name)).not.toContain('profiles')
        expect(drive.uploads.map(upload => upload.metadata.name)).not.toContain('bloodboy_profiles.json')
        const manifest = drive.uploads.find(upload => upload.metadata.name === 'bloodboy_backup_manifest.json')
        expect(manifest?.metadata.parents).toEqual(['id:Bloodboy Backups'])
    })
    it('syncs the profile list when the main profile was renamed', async () => {
        vi.stubGlobal('window', {
            localStorage: createStorage({
                'bloodboy.profiles': JSON.stringify({
                    activeProfileId: 'default',
                    profiles: [{
                        id: 'default',
                        name: 'Alek',
                        createdAt: '1970-01-01T00:00:00.000Z',
                        updatedAt: '2026-03-01T00:00:00.000Z',
                    }],
                    deletedProfiles: [],
                }),
                'bloodboy.googleDrive.accessToken': JSON.stringify({
                    accessToken: 'token',
                    expiresAt: Date.now() + 3_600_000,
                }),
            }),
        })
        const drive = createFakeDrive()
        vi.stubGlobal('fetch', drive.fetchMock)

        const { syncDatabaseWithGoogleDrive } = await import('./googleDriveBackup.service')
        await syncDatabaseWithGoogleDrive({ interactive: false })

        const profilesFile = drive.uploads.find(upload => upload.metadata.name === 'bloodboy_profiles.json')
        expect((JSON.parse(profilesFile?.content ?? '{}') as { profiles: Array<{ name: string }> }).profiles.map(profile => profile.name))
            .toEqual(['Alek'])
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

    it('uploads large history and latest backups through resumable sessions', async () => {
        const blob = new Blob([new Uint8Array(6_000_000)])
        const { createDatabaseBackupBlob } = await import('@/utils/exportData')
        vi.mocked(createDatabaseBackupBlob).mockResolvedValue(blob)
        vi.spyOn(window.localStorage, 'getItem').mockReturnValue(JSON.stringify({
            accessToken: 'test-token',
            expiresAt: Date.now() + 3600_000,
        }))
        const sessionMethods: string[] = []
        const sessionUrl = 'https://www.googleapis.com/upload/drive/v3/files?upload_id=test'
        const fetch = vi.fn((url: string, init?: RequestInit) => {
            const requestUrl = new URL(url)
            if (!init?.method) {
                return Promise.resolve(Response.json({
                    files: [{
                        id: 'existing',
                        name: 'existing',
                    }],
                }))
            }
            if (requestUrl.searchParams.get('uploadType') === 'resumable') {
                expect(init.method).toBe('POST')
                const headers = new Headers(init.headers)
                sessionMethods.push(headers.get('X-HTTP-Method-Override') ?? init.method)
                expect(init.headers).toMatchObject({ 'X-Upload-Content-Length': String(blob.size) })
                return Promise.resolve(new Response(null, { headers: { Location: sessionUrl } }))
            }
            if (url === sessionUrl) {
                expect(init.method).toBe('PUT')
                expect(init.body).toBe(blob)
            } else {
                expect(requestUrl.searchParams.get('uploadType')).toBe('multipart')
                expect(init.method).toBe('POST')
                expect(init.headers).toMatchObject({ 'X-HTTP-Method-Override': 'PATCH' })
            }
            return Promise.resolve(Response.json({
                id: 'existing',
                name: 'existing',
            }))
        })
        vi.stubGlobal('fetch', fetch)

        const { backupDatabaseToGoogleDrive } = await import('./googleDriveBackup.service')
        await expect(backupDatabaseToGoogleDrive({ interactive: false })).resolves.toMatchObject({
            latestFileId: 'existing',
        })
        expect(sessionMethods).toEqual(['POST', 'PATCH'])
        expect(fetch.mock.calls.filter(([url]) => url === sessionUrl)).toHaveLength(2)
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
