import { useEffect, useMemo, useState } from 'react'

import { App } from 'antd'
import OpenAI, { APIError } from 'openai'
import posthog from 'posthog-js'

import { modifyAppSettings, useAppSettings } from '@/db/models/appSettings'

export const EXTRACTION_MODEL = 'gpt-6.2-sol'

export const getApiKeyBlock = (error: unknown) => {
    if (!(error instanceof APIError)) return undefined
    if (error.status === 401) return 'invalid'
    if (error.status === 429 && (error.code === 'insufficient_quota' || error.type === 'insufficient_quota')) {
        return 'quota'
    }
    return undefined
}

export const validateApiKey = async (apiKey: string) => {
    const client = new OpenAI({
        apiKey,
        dangerouslyAllowBrowser: true,
        maxRetries: 0,
        timeout: 15000,
    })
    await client.chat.completions.create({
        model: EXTRACTION_MODEL,
        messages: [{
            role: 'user',
            content: 'Reply with OK.',
        }],
        reasoning_effort: 'low',
        max_completion_tokens: 16,
    })
}

const createExtractionClient = (id: string, openaiApiKey: string, message: ReturnType<typeof App.useApp>['message']) => {
    const openaiClient = new OpenAI({
        apiKey: openaiApiKey,
        dangerouslyAllowBrowser: true,
        maxRetries: 0,
    })
    let blockingError: APIError | undefined

    return {
        chat: {
            completions: {
                create: async (...args: Parameters<typeof openaiClient.chat.completions.create>): Promise<Awaited<ReturnType<typeof openaiClient.chat.completions.create>>> => {
                    if (blockingError) throw blockingError

                    try {
                        return await openaiClient.chat.completions.create(...args)
                    } catch (error: unknown) {
                        const block = getApiKeyBlock(error)
                        if (block && error instanceof APIError && !blockingError) {
                            blockingError = error
                            await modifyAppSettings(id, current => {
                                if (current.openaiApiKey === openaiApiKey) {
                                    current.openaiApiKeyBlock = block
                                }
                            })
                        }
                        const status = error instanceof APIError && typeof error.status === 'number'
                            ? error.status
                            : undefined
                        try {
                            posthog.capture('openai_api_error', {
                                status,
                                errorType: block === 'invalid' ? 'invalid_api_key' : block ?? 'api_error',
                            })
                        } catch {
                            // PostHog not initialized yet
                        }
                        if (!block) {
                            void message.error(`OpenAI API error: ${error instanceof Error ? error.message : 'Unknown error'}`)
                        }
                        throw error
                    }
                },
            },
        },
    }
}

export const useOpenAI = () => {
    const { message } = App.useApp()
    const { data: settings, loading } = useAppSettings()
    const { id, openaiApiKey, openaiApiKeyBlock } = settings[0] ?? {}
    const [minLoadingTime, setMinLoadingTime] = useState(true)

    useEffect(() => {
        const timer = setTimeout(() => {
            setMinLoadingTime(false)
        }, 200)
        return () => { clearTimeout(timer) }
    }, [])

    const client = useMemo(() => {
        if (!id || !openaiApiKey || openaiApiKeyBlock) return null
        return createExtractionClient(id, openaiApiKey, message)
    }, [id, openaiApiKey, openaiApiKeyBlock, message])

    return {
        client,
        hasApiKey: !!openaiApiKey,
        apiKeyBlock: openaiApiKeyBlock,
        loading: loading || minLoadingTime,
    }
}
