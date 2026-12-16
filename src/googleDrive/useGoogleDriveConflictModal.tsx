import { useCallback } from 'react'

import { App as AntApp } from 'antd'
import { usePostHog } from 'posthog-js/react'

import { getLoadedProfile } from '@/profiles/profiles.service'
import { captureEvent } from '@/utils'

import { getGoogleDriveBackupErrorMessage, resolveGoogleDriveSyncConflict } from './googleDriveBackup.service'
import { GoogleDriveConflictChoice, GoogleDriveSyncResult } from './googleDriveBackup.types'

let isConflictModalOpen = false

const formatDate = (date: Date | null): string => date?.toLocaleString(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
}) ?? 'Time unavailable'

export const isGoogleDriveConflictPending = () => isConflictModalOpen

export const useGoogleDriveConflictModal = () => {
    const { message, modal } = AntApp.useApp()
    const posthog = usePostHog()

    return useCallback((result: GoogleDriveSyncResult) => {
        if (isConflictModalOpen) {
            return
        }

        isConflictModalOpen = true
        captureEvent(posthog, 'google_drive_conflict_shown')

        const resolve = async (choice: GoogleDriveConflictChoice) => {
            try {
                await resolveGoogleDriveSyncConflict(choice)
                captureEvent(posthog, 'google_drive_conflict_resolved', { choice })
                if (choice === 'local') {
                    void message.success('This device version saved to Google Drive')
                }
            } catch (error) {
                void message.error(getGoogleDriveBackupErrorMessage(error))
                captureEvent(posthog, 'google_drive_conflict_failed', { choice })
            } finally {
                isConflictModalOpen = false
            }
        }

        void modal.confirm({
            title: 'Choose a backup version',
            icon: null,
            width: 480,
            centered: true,
            content: (
                <div className='flex flex-col gap-3'>
                    <p className='break-words text-gray-600'>
                        This device and Google Drive have different data for <strong>{getLoadedProfile().name}</strong>.
                    </p>
                    <dl className='m-0 divide-y divide-gray-200 rounded-md border border-gray-200 bg-gray-50 px-3'>
                        <div className='flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 py-2'>
                            <dt className='font-medium'>This device</dt>
                            <dd className='m-0 text-gray-600'>{formatDate(result.localVersionAt)}</dd>
                        </div>
                        <div className='flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 py-2'>
                            <dt className='font-medium'>Google Drive</dt>
                            <dd className='m-0 text-gray-600'>{formatDate(result.remoteVersionAt)}</dd>
                        </div>
                    </dl>
                    <p className='text-xs text-gray-600'>A copy of this device’s data is saved in Drive history.</p>
                </div>
            ),
            okText: 'Use Google Drive',
            cancelText: 'Keep this device',
            okButtonProps: { type: 'default' },
            autoFocusButton: null,
            footer: (_, { OkBtn, CancelBtn }) => (
                <div className='grid grid-cols-1 gap-2 min-[420px]:grid-cols-2 [&>button]:!m-0'>
                    <CancelBtn/>
                    <OkBtn/>
                </div>
            ),
            closable: false,
            keyboard: false,
            maskClosable: false,
            onOk: async () => { await resolve('remote') },
            onCancel: async () => { await resolve('local') },
        })
    }, [message, modal, posthog])
}
