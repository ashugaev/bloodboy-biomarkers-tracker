import { useEffect, useRef, useState } from 'react'

import { Alert, Button, Input } from 'antd'
import { usePostHog } from 'posthog-js/react'

import { MAIN_SETTINGS_ID, PRESERVED_OPENAI_TOKEN_BLOCK_KEY, PRESERVED_OPENAI_TOKEN_KEY } from '@/constants'
import { addAppSettings, updateAppSettings, useAppSettings } from '@/db/models/appSettings'
import { getApiKeyBlock, validateApiKey } from '@/openai/openai.client'
import { captureEvent } from '@/utils'

import { ApiKeyInputProps } from './ApiKeyInput.types'

export const ApiKeyInput = (props: ApiKeyInputProps) => {
    const { className, onSaved } = props
    const posthog = usePostHog()
    const [apiKeyInput, setApiKeyInput] = useState('')
    const [validating, setValidating] = useState(false)
    const [error, setError] = useState<string>()
    const saving = useRef(false)
    const { data: settings, loading } = useAppSettings()

    const currentSettings = settings[0]

    useEffect(() => {
        if (loading || onSaved) return

        const preservedToken = sessionStorage.getItem(PRESERVED_OPENAI_TOKEN_KEY)
        if (preservedToken && !currentSettings?.openaiApiKey) {
            const restoreSettings = async () => {
                const preservedBlock = sessionStorage.getItem(PRESERVED_OPENAI_TOKEN_BLOCK_KEY)
                const openaiApiKeyBlock = preservedBlock === 'quota' || preservedBlock === 'invalid'
                    ? preservedBlock
                    : undefined
                if (currentSettings) {
                    await updateAppSettings(currentSettings.id, {
                        openaiApiKey: preservedToken,
                        openaiApiKeyBlock,
                    })
                } else {
                    await addAppSettings({
                        id: MAIN_SETTINGS_ID,
                        openaiApiKey: preservedToken,
                        openaiApiKeyBlock,
                    })
                }
                sessionStorage.removeItem(PRESERVED_OPENAI_TOKEN_KEY)
                sessionStorage.removeItem(PRESERVED_OPENAI_TOKEN_BLOCK_KEY)
            }
            void restoreSettings()
        }
    }, [currentSettings, loading, onSaved])

    const handleSaveApiKey = async () => {
        const apiKey = apiKeyInput.trim()
        if (!apiKey || loading || saving.current) return

        saving.current = true
        setValidating(true)
        setError(undefined)
        try {
            await validateApiKey(apiKey)
            if (currentSettings) {
                await updateAppSettings(currentSettings.id, {
                    openaiApiKey: apiKey,
                    openaiApiKeyBlock: undefined,
                })
                captureEvent(posthog, 'api_key_updated')
            } else {
                await addAppSettings({
                    id: MAIN_SETTINGS_ID,
                    openaiApiKey: apiKey,
                })
                captureEvent(posthog, 'api_key_saved')
            }
            setApiKeyInput('')
            onSaved?.()
        } catch (error) {
            const block = getApiKeyBlock(error)
            setError(block === 'quota'
                ? 'This OpenAI API key has no available credits. Enter a key with available credits.'
                : block === 'invalid'
                    ? 'Invalid OpenAI API key. Check the key and try again.'
                    : 'Could not verify and save the key. Check model access or try again.')
        } finally {
            saving.current = false
            setValidating(false)
        }
    }

    return (
        <div className={`bg-white p-6 rounded border border-gray-100 ${className ?? ''}`}>
            {!onSaved && <h3 className='text-lg font-medium mb-2'>OpenAI API Key Required</h3>}
            <p className='text-sm text-gray-600 mb-2'>
                Stored locally in your browser
            </p>
            <p className='text-sm text-gray-600 mb-4'>
                Get your API key at{' '}
                <a
                    href='https://platform.openai.com/api-keys'
                    target='_blank'
                    rel='noopener noreferrer'
                    className='text-blue-600 hover:text-blue-800 underline'
                    onClick={() => {
                        captureEvent(posthog, 'openai_api_keys_link_clicked')
                    }}
                >
                    platform.openai.com/api-keys
                </a>
            </p>
            {error && <Alert type='error' showIcon message={error} className='mb-3'/>}
            <div className='flex gap-2'>
                <Input.Password
                    aria-label='OpenAI API key'
                    placeholder='sk-...'
                    autoComplete='off'
                    disabled={validating}
                    value={apiKeyInput}
                    onChange={(e) => { setApiKeyInput(e.target.value) }}
                    onPressEnter={() => { void handleSaveApiKey() }}
                />
                <Button
                    type='primary'
                    loading={validating}
                    disabled={loading || !apiKeyInput.trim()}
                    onClick={() => { void handleSaveApiKey() }}
                >
                    {validating ? 'Checking key…' : 'Save'}
                </Button>
            </div>
        </div>
    )
}
