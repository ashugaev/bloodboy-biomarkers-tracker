import { useCallback, useEffect, useState } from 'react'

import {
    DownloadOutlined,
    DownOutlined,
    PlusOutlined,
    SettingOutlined,
} from '@ant-design/icons'
import { Button, Checkbox, Dropdown, Input, MenuProps, Modal, Tag, message } from 'antd'
import { usePostHog } from 'posthog-js/react'

import { COLORS, DEFAULT_PROFILE_ID, PROFILES_CHANGED_EVENT } from '@/constants'
import {
    createProfile,
    deleteProfile,
    downloadProfileBackup,
    getLoadedProfile,
    readProfileRegistry,
    recoverOrphanProfiles,
    renameProfile,
    switchProfile,
    validateProfileName,
} from '@/profiles'
import { captureEvent, captureException } from '@/utils'

import { ProfileSwitcherProps } from './ProfileSwitcher.types'

const toError = (error: unknown): Error => (error instanceof Error ? error : new Error(String(error)))

export const ProfileSwitcher = (props: ProfileSwitcherProps) => {
    const { className } = props
    const posthog = usePostHog()
    const [registry, setRegistry] = useState(readProfileRegistry)
    const [loadedProfile, setLoadedProfile] = useState(getLoadedProfile)
    const [isModalVisible, setIsModalVisible] = useState(false)
    const [showCreate, setShowCreate] = useState(false)
    const [newProfileName, setNewProfileName] = useState('')
    const [copySettings, setCopySettings] = useState(true)
    const [editingProfileId, setEditingProfileId] = useState<string | null>(null)
    const [editingName, setEditingName] = useState('')
    const [deletingProfileId, setDeletingProfileId] = useState<string | null>(null)
    const [isBackupDownloaded, setIsBackupDownloaded] = useState(false)
    const [busyProfileId, setBusyProfileId] = useState<string | null>(null)

    const actionsDisabled = !!busyProfileId || !!editingProfileId || !!deletingProfileId
    const newProfileNameError = newProfileName ? validateProfileName(newProfileName) : null
    const editingNameError = editingProfileId ? validateProfileName(editingName, editingProfileId) : null

    const refresh = useCallback(() => {
        setRegistry(readProfileRegistry())
        setLoadedProfile(getLoadedProfile())
    }, [])

    useEffect(() => {
        recoverOrphanProfiles()
            .then((recovered) => {
                if (recovered) refresh()
            })
            .catch((error) => {
                console.error('Failed to recover profiles:', error)
            })

        window.addEventListener('storage', refresh)
        window.addEventListener(PROFILES_CHANGED_EVENT, refresh)
        return () => {
            window.removeEventListener('storage', refresh)
            window.removeEventListener(PROFILES_CHANGED_EVENT, refresh)
        }
    }, [refresh])

    const handleSwitch = (profileId: string) => {
        try {
            switchProfile(profileId)
            captureEvent(posthog, 'profile_switched', {
                isMainProfile: profileId === DEFAULT_PROFILE_ID,
                profilesCount: registry.profiles.length,
            })
        } catch (error) {
            void message.error('This profile no longer exists')
            captureException(posthog, toError(error), { action: 'profile_switch' })
            refresh()
        }
    }

    const handleCreate = async () => {
        if (!newProfileName.trim() || newProfileNameError) return

        try {
            const profile = await createProfile(newProfileName, copySettings)
            captureEvent(posthog, 'profile_created', {
                copySettings,
                profilesCount: registry.profiles.length + 1,
            })
            switchProfile(profile.id)
        } catch (error) {
            void message.error(toError(error).message)
            captureException(posthog, toError(error), { action: 'profile_create' })
        }
    }

    const handleRenameStart = (profileId: string, name: string) => {
        setEditingProfileId(profileId)
        setEditingName(name)
        captureEvent(posthog, 'profile_rename_started')
    }

    const handleRenameCancel = () => {
        setEditingProfileId(null)
        captureEvent(posthog, 'profile_rename_cancelled')
    }

    const handleRename = (profileId: string) => {
        if (editingNameError) return

        try {
            renameProfile(profileId, editingName)
            captureEvent(posthog, 'profile_renamed')
            setEditingProfileId(null)
            refresh()
        } catch (error) {
            void message.error(toError(error).message)
            captureException(posthog, toError(error), { action: 'profile_rename' })
        }
    }

    const handleDeleteStart = (profileId: string) => {
        setDeletingProfileId(profileId)
        setIsBackupDownloaded(false)
        captureEvent(posthog, 'profile_delete_started')
    }

    const handleDeleteCancel = () => {
        setDeletingProfileId(null)
        captureEvent(posthog, 'profile_delete_cancelled')
    }

    const handleBackupDownload = async (profileId: string) => {
        setBusyProfileId(profileId)
        try {
            await downloadProfileBackup(profileId)
            setIsBackupDownloaded(true)
            captureEvent(posthog, 'profile_backup_downloaded')
        } catch (error) {
            void message.error('Failed to download profile backup')
            captureException(posthog, toError(error), { action: 'profile_backup_download' })
        } finally {
            setBusyProfileId(null)
        }
    }

    const handleDelete = async (profileId: string) => {
        setBusyProfileId(profileId)
        try {
            await deleteProfile(profileId)
            captureEvent(posthog, 'profile_deleted', {
                profilesCount: registry.profiles.length - 1,
            })
            void message.success('Profile deleted')
            setDeletingProfileId(null)
            refresh()
        } catch (error) {
            void message.error(toError(error).message)
            captureException(posthog, toError(error), { action: 'profile_delete' })
        } finally {
            setBusyProfileId(null)
        }
    }

    const resetCreate = () => {
        setShowCreate(false)
        setNewProfileName('')
        setCopySettings(true)
    }

    const handleModalClose = () => {
        if (busyProfileId) return
        resetCreate()
        setIsModalVisible(false)
        setDeletingProfileId(null)
        setEditingProfileId(null)
        captureEvent(posthog, 'profiles_modal_closed')
    }

    const items: MenuProps['items'] = [
        ...registry.profiles.map(profile => ({
            key: profile.id,
            label: <span className='block max-w-[200px] truncate' title={profile.name}>{profile.name}</span>,
            onClick: () => {
                if (profile.id !== loadedProfile.id) handleSwitch(profile.id)
            },
        })),
        {
            type: 'divider',
        },
        {
            key: 'manage',
            label: 'Manage profiles',
            icon: <SettingOutlined/>,
            onClick: () => {
                captureEvent(posthog, 'profiles_modal_opened')
                refresh()
                setIsModalVisible(true)
            },
        },
    ]

    return (
        <>
            <Dropdown
                menu={{
                    items,
                    selectable: true,
                    selectedKeys: [loadedProfile.id],
                    className: 'min-w-[144px]',
                }}
                placement='bottomRight'
                trigger={['click']}
            >
                <Button
                    size='small'
                    className={className}
                    aria-label='Profile'
                >
                    <span className='max-w-[140px] truncate'>{loadedProfile.name}</span>
                    <DownOutlined aria-hidden className='text-[10px] text-gray-500'/>
                </Button>
            </Dropdown>
            <Modal
                title={showCreate ? 'Add profile' : 'Manage profiles'}
                width={440}
                open={isModalVisible}
                onCancel={handleModalClose}
                footer={null}
            >
                {showCreate ? (
                    <div className='flex flex-col gap-2'>
                        <Input
                            autoFocus
                            aria-label='New profile name'
                            placeholder='New profile name'
                            value={newProfileName}
                            maxLength={60}
                            status={newProfileNameError ? 'error' : undefined}
                            onChange={(event) => { setNewProfileName(event.target.value) }}
                            onPressEnter={() => { void handleCreate() }}
                        />
                        {newProfileNameError && (
                            <span className='text-xs' style={{ color: COLORS.ERROR }}>{newProfileNameError}</span>
                        )}
                        <Checkbox
                            checked={copySettings}
                            onChange={(event) => { setCopySettings(event.target.checked) }}
                        >
                            Copy the OpenAI API key from {loadedProfile.name}
                        </Checkbox>
                        <Button
                            type='primary'
                            disabled={!newProfileName.trim() || !!newProfileNameError}
                            onClick={() => { void handleCreate() }}
                        >
                            Create and switch
                        </Button>
                        <Button onClick={resetCreate}>Cancel</Button>
                    </div>
                ) : (
                    <>
                        <p className='mb-3 text-sm text-gray-500'>
                            Connect Google Drive once for all profiles. Each profile has its own data and backup history.
                        </p>
                        <div className='flex flex-col divide-y divide-gray-100'>
                            {registry.profiles.map(profile => {
                                const isLoaded = profile.id === loadedProfile.id
                                const isEditing = editingProfileId === profile.id
                                const isDeleting = deletingProfileId === profile.id
                                const isBusy = busyProfileId === profile.id

                                return (
                                    <div key={profile.id} className='flex flex-col gap-1 py-2'>
                                        <div className='flex flex-wrap items-center justify-between gap-2'>
                                            {isEditing ? (
                                                <Input
                                                    size='small'
                                                    className='min-w-0 flex-1'
                                                    value={editingName}
                                                    autoFocus
                                                    maxLength={60}
                                                    status={editingNameError ? 'error' : undefined}
                                                    onChange={(event) => { setEditingName(event.target.value) }}
                                                    onPressEnter={() => { handleRename(profile.id) }}
                                                />
                                            ) : (
                                                <span className='min-w-0 break-all font-medium'>
                                                    {profile.name}
                                                    {isLoaded && <Tag className='ml-2'>Current</Tag>}
                                                </span>
                                            )}
                                            <div className='ml-auto flex shrink-0 gap-1'>
                                                {isEditing ? (
                                                    <>
                                                        <Button
                                                            size='small'
                                                            type='primary'
                                                            disabled={!!editingNameError}
                                                            onClick={() => { handleRename(profile.id) }}
                                                        >
                                                            Save
                                                        </Button>
                                                        <Button size='small' onClick={handleRenameCancel}>
                                                            Cancel
                                                        </Button>
                                                    </>
                                                ) : (
                                                    <>
                                                        {!isLoaded && (
                                                            <Button size='small' type='link' disabled={actionsDisabled} onClick={() => { handleSwitch(profile.id) }}>
                                                                Switch
                                                            </Button>
                                                        )}
                                                        <Button
                                                            size='small'
                                                            type='text'
                                                            disabled={actionsDisabled}
                                                            aria-label={`Rename ${profile.name}`}
                                                            onClick={() => { handleRenameStart(profile.id, profile.name) }}
                                                        >
                                                            Rename
                                                        </Button>
                                                        {!isLoaded && profile.id !== DEFAULT_PROFILE_ID && (
                                                            <Button
                                                                size='small'
                                                                danger
                                                                type='text'
                                                                disabled={actionsDisabled}
                                                                aria-label={`Delete ${profile.name}`}
                                                                onClick={() => { handleDeleteStart(profile.id) }}
                                                            >
                                                                Delete
                                                            </Button>
                                                        )}
                                                    </>
                                                )}
                                            </div>
                                        </div>
                                        {isEditing && editingNameError && (
                                            <span className='text-xs' style={{ color: COLORS.ERROR }}>{editingNameError}</span>
                                        )}
                                        {isDeleting && (
                                            <div className='flex flex-wrap items-center gap-2 rounded border p-2' style={{ borderColor: COLORS.ERROR }}>
                                                <span className='text-sm'>
                                                    {isBackupDownloaded
                                                        ? 'Make sure the backup file is saved, then delete.'
                                                        : 'Download a backup of this profile first.'}
                                                </span>
                                                <Button
                                                    size='small'
                                                    icon={<DownloadOutlined/>}
                                                    disabled={isBusy}
                                                    loading={isBusy && !isBackupDownloaded}
                                                    onClick={() => { void handleBackupDownload(profile.id) }}
                                                >
                                                    {isBackupDownloaded ? 'Download again' : 'Download backup'}
                                                </Button>
                                                <Button
                                                    size='small'
                                                    danger
                                                    type='primary'
                                                    disabled={!isBackupDownloaded || isBusy}
                                                    loading={isBusy && isBackupDownloaded}
                                                    onClick={() => { void handleDelete(profile.id) }}
                                                >
                                                    Backup saved, delete
                                                </Button>
                                                <Button size='small' disabled={isBusy} onClick={handleDeleteCancel}>
                                                    Cancel
                                                </Button>
                                            </div>
                                        )}
                                    </div>
                                )
                            })}
                        </div>
                        <Button
                            block
                            className='mt-4'
                            icon={<PlusOutlined/>}
                            disabled={actionsDisabled}
                            onClick={() => { setShowCreate(true) }}
                        >
                            Add profile
                        </Button>
                    </>
                )}
            </Modal>
        </>
    )
}
