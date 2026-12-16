import { isInvalidApiKeyError } from './ai.utils'

const messages = {
    invalid_api_key: 'The API key is invalid. Check the key or enter a different one.',
    quota: 'Available credits are exhausted. Check billing or switch providers.',
    rate_limit: 'The API limit was reached. Wait before retrying or switch providers.',
    access: 'Access was denied. Check the key permissions and project billing.',
    model: 'The model is unavailable. Check its ID and select a supported vision model.',
    invalid_request: 'The request was rejected. Check that the model supports images and JSON output.',
    unavailable: 'The provider is temporarily unavailable. Try again later.',
    network: 'The request failed to reach the provider. Check your connection and try again.',
    output_limit: 'The model reached its output limit. Try another vision model.',
    empty_response: 'The model returned no usable extraction. Try another vision model.',
    api_error: 'The provider could not finish the request. Try again or switch providers.',
} as const

export class AiRequestError extends Error {
    constructor (
        public readonly type: keyof typeof messages,
        public readonly status?: number,
    ) {
        super(messages[type])
        this.name = 'AiRequestError'
    }
}

export const classifyAiError = (error: unknown, quotaExhausted = false): AiRequestError => {
    if (error instanceof AiRequestError) return error
    const err = error && typeof error === 'object' ? error as { status?: unknown, message?: unknown } : {}
    const status = typeof err.status === 'number' && Number.isInteger(err.status) ? err.status : undefined
    const message = typeof err.message === 'string' ? err.message : undefined
    const invalidKey = isInvalidApiKeyError({
        status,
        message,
    })
    if (invalidKey) return new AiRequestError('invalid_api_key', status)
    if (status === 402 || quotaExhausted) return new AiRequestError('quota', status)
    if (status === 429) return new AiRequestError('rate_limit', status)
    if (status === 403) return new AiRequestError('access', status)
    if (status === 404) return new AiRequestError('model', status)
    if (status === 400 || status === 422) return new AiRequestError('invalid_request', status)
    if (status && status >= 500) return new AiRequestError('unavailable', status)
    if (status === undefined && (error instanceof TypeError || (error instanceof Error && error.name.startsWith('APIConnection')))) {
        return new AiRequestError('network')
    }
    return new AiRequestError('api_error', status)
}

export const isAiRequestBlocked = (error: unknown) => (
    error instanceof AiRequestError &&
    ['invalid_api_key', 'quota', 'rate_limit', 'access', 'model', 'invalid_request'].includes(error.type)
)
