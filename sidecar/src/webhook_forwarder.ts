export type WebhookFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>
export type WebhookSleep = (delayMs: number) => Promise<void>

export type WebhookDeliveryResult =
	| { ok: true; attempts: number; status: number }
	| {
			ok: false
			attempts: number
			reason: 'authorization_error' | 'http_error' | 'network_error' | 'timeout'
			status?: number
	  }

export interface WebhookDeliveryOptions {
	url: string
	request: RequestInit
	fetchImpl?: WebhookFetch
	sleep?: WebhookSleep
	timeoutMs?: number
	maxAttempts?: number
	backoffMs?: readonly number[]
}

const DEFAULT_TIMEOUT_MS = 15_000
const DEFAULT_MAX_ATTEMPTS = 4
const DEFAULT_BACKOFF_MS = [1_000, 5_000, 15_000] as const

const defaultSleep: WebhookSleep = delayMs =>
	new Promise(resolve => {
		setTimeout(resolve, delayMs)
	})

function retryableStatus(status: number): boolean {
	return status === 408 || status === 429 || status >= 500
}

function failureReason(status: number): 'authorization_error' | 'http_error' {
	return status === 401 || status === 403 ? 'authorization_error' : 'http_error'
}

function retryDelay(backoffMs: readonly number[], attempt: number): number {
	return backoffMs[Math.min(attempt - 1, backoffMs.length - 1)] ?? 0
}

async function fetchWithTimeout(
	fetchImpl: WebhookFetch,
	url: string,
	request: RequestInit,
	timeoutMs: number
): Promise<Response> {
	const controller = new AbortController()
	const timer = setTimeout(() => controller.abort(), timeoutMs)

	try {
		return await fetchImpl(url, { ...request, signal: controller.signal })
	} finally {
		clearTimeout(timer)
	}
}

export async function deliverWebhook({
	url,
	request,
	fetchImpl = fetch,
	sleep = defaultSleep,
	timeoutMs = DEFAULT_TIMEOUT_MS,
	maxAttempts = DEFAULT_MAX_ATTEMPTS,
	backoffMs = DEFAULT_BACKOFF_MS
}: WebhookDeliveryOptions): Promise<WebhookDeliveryResult> {
	for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
		try {
			const response = await fetchWithTimeout(fetchImpl, url, request, timeoutMs)

			if (response.ok) {
				return { ok: true, attempts: attempt, status: response.status }
			}

			if (!retryableStatus(response.status) || attempt === maxAttempts) {
				return {
					ok: false,
					attempts: attempt,
					reason: failureReason(response.status),
					status: response.status
				}
			}
		} catch (error) {
			if (attempt === maxAttempts) {
				return {
					ok: false,
					attempts: attempt,
					reason: error instanceof DOMException && error.name === 'AbortError' ? 'timeout' : 'network_error'
				}
			}
		}

		await sleep(retryDelay(backoffMs, attempt))
	}

	return { ok: false, attempts: maxAttempts, reason: 'network_error' }
}
