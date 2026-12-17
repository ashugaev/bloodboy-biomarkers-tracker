import OpenAI, { APIError } from 'openai'
import { ChatCompletionMessageParam } from 'openai/resources'

import { AiRequestError } from './ai.errors'
import { AI_REASONING_EFFORT, ResolvedVisionJsonRequest } from './ai.types'
import { extractJsonText } from './ai.utils'

const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1'

interface RouterError {
    error?: { code?: number }
}

export const getApiKeyBlock = (error: unknown) => {
    if (!(error instanceof APIError)) return undefined
    if (error.status === 401) return 'invalid'
    if (error.status === 429 && (error.code === 'insufficient_quota' || error.type === 'insufficient_quota')) {
        return 'quota'
    }
    return undefined
}

export const validateApiKey = async (apiKey: string, model: string) => {
    const client = new OpenAI({
        apiKey,
        dangerouslyAllowBrowser: true,
        maxRetries: 0,
        timeout: 15000,
    })
    await client.chat.completions.create({
        model,
        messages: [{
            role: 'user',
            content: 'Reply with OK.',
        }],
        max_completion_tokens: 16,
    })
}

const buildMessages = (request: ResolvedVisionJsonRequest): ChatCompletionMessageParam[] => {
    const messages: ChatCompletionMessageParam[] = [
        {
            role: 'system',
            content: request.systemPrompt,
        },
        {
            role: 'user',
            content: [
                {
                    type: 'text',
                    text: request.userText,
                },
                {
                    type: 'image_url',
                    image_url: {
                        url: request.imageDataUrl,
                    },
                },
            ],
        },
    ]

    if (request.followUpText) {
        messages.push({
            role: 'user',
            content: [
                {
                    type: 'text',
                    text: request.followUpText,
                },
            ],
        })
    }

    return messages
}

export const createOpenAIJsonCompletion = async (apiKey: string, request: ResolvedVisionJsonRequest): Promise<string | null> => {
    const client = new OpenAI({
        apiKey,
        dangerouslyAllowBrowser: true,
        maxRetries: 0,
    })

    const completion = await client.chat.completions.create({
        model: request.model,
        messages: buildMessages(request),
        reasoning_effort: AI_REASONING_EFFORT,
        response_format: { type: 'json_object' },
        stream: false,
    })

    return completion.choices[0]?.message.content ?? null
}

// OpenRouter speaks the Chat Completions API but takes reasoning as a nested object
export const createOpenRouterJsonCompletion = async (apiKey: string, request: ResolvedVisionJsonRequest): Promise<string | null> => {
    const client = new OpenAI({
        apiKey,
        baseURL: OPENROUTER_BASE_URL,
        maxRetries: 0,
        timeout: 120000,
        dangerouslyAllowBrowser: true,
        defaultHeaders: {
            'HTTP-Referer': window.location.origin,
            'X-OpenRouter-Title': 'Bloodboy',
        },
    })

    const params: OpenAI.ChatCompletionCreateParamsNonStreaming & { reasoning: { effort: string, exclude: boolean } } = {
        model: request.model,
        messages: buildMessages(request),
        max_tokens: 8192,
        reasoning: {
            effort: AI_REASONING_EFFORT,
            exclude: true,
        },
        response_format: { type: 'json_object' },
        stream: false,
    }
    const completion = await client.chat.completions.create(params) as OpenAI.ChatCompletion & RouterError
    const choice = completion.choices?.[0] as (OpenAI.ChatCompletion.Choice & RouterError) | undefined
    const error = completion.error ?? choice?.error
    if (error) {
        const status = typeof error.code === 'number' ? error.code : undefined
        throw new AiRequestError(status === 429 ? 'rate_limit' : 'unavailable', status)
    }
    if (choice?.finish_reason === 'length') throw new AiRequestError('output_limit')

    const content = choice?.message?.content
    return content ? extractJsonText(content) : null
}
