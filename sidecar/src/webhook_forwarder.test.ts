import assert from 'node:assert/strict'
import test from 'node:test'
import { deliverWebhook, type WebhookFetch } from './webhook_forwarder.js'

function response(status: number): Response {
	return new Response(null, { status })
}

function sequenceFetch(items: Array<Response | Error>): { fetchImpl: WebhookFetch; calls: () => number } {
	let callCount = 0

	return {
		fetchImpl: async () => {
			const item = items[callCount]
			callCount += 1

			if (item instanceof Error) {
				throw item
			}

			assert.ok(item)
			return item
		},
		calls: () => callCount
	}
}

const request: RequestInit = { method: 'POST', body: '{}' }

test('accepts a successful 2xx response without retry', async () => {
	const sequence = sequenceFetch([response(202)])

	const result = await deliverWebhook({
		url: 'https://omnify.invalid/webhook',
		request,
		fetchImpl: sequence.fetchImpl,
		sleep: async () => undefined
	})

	assert.deepEqual(result, { ok: true, attempts: 1, status: 202 })
	assert.equal(sequence.calls(), 1)
})

test('fails visibly on 401 and 403 without retry', async () => {
	for (const status of [401, 403]) {
		const sequence = sequenceFetch([response(status)])

		const result = await deliverWebhook({
			url: 'https://omnify.invalid/webhook',
			request,
			fetchImpl: sequence.fetchImpl,
			sleep: async () => undefined
		})

		assert.deepEqual(result, {
			ok: false,
			attempts: 1,
			reason: 'authorization_error',
			status
		})
		assert.equal(sequence.calls(), 1)
	}
})

test('does not retry ordinary 4xx responses but retries 408 and 429', async () => {
	const badRequest = sequenceFetch([response(400)])

	const badRequestResult = await deliverWebhook({
		url: 'https://omnify.invalid/webhook',
		request,
		fetchImpl: badRequest.fetchImpl,
		sleep: async () => undefined
	})

	assert.deepEqual(badRequestResult, {
		ok: false,
		attempts: 1,
		reason: 'http_error',
		status: 400
	})
	assert.equal(badRequest.calls(), 1)

	for (const status of [408, 429]) {
		const retryable = sequenceFetch([response(status), response(200)])

		const retryableResult = await deliverWebhook({
			url: 'https://omnify.invalid/webhook',
			request,
			fetchImpl: retryable.fetchImpl,
			sleep: async () => undefined,
			maxAttempts: 2
		})

		assert.deepEqual(retryableResult, { ok: true, attempts: 2, status: 200 })
		assert.equal(retryable.calls(), 2)
	}
})

test('retries 5xx with bounded backoff until delivery succeeds', async () => {
	const sequence = sequenceFetch([response(500), response(503), response(200)])
	const delays: number[] = []

	const result = await deliverWebhook({
		url: 'https://omnify.invalid/webhook',
		request,
		fetchImpl: sequence.fetchImpl,
		sleep: async delayMs => {
			delays.push(delayMs)
		},
		backoffMs: [10, 20],
		maxAttempts: 3
	})

	assert.deepEqual(result, { ok: true, attempts: 3, status: 200 })
	assert.deepEqual(delays, [10, 20])
})

test('retries a network error and then succeeds', async () => {
	const sequence = sequenceFetch([new Error('connection reset'), response(204)])

	const result = await deliverWebhook({
		url: 'https://omnify.invalid/webhook',
		request,
		fetchImpl: sequence.fetchImpl,
		sleep: async () => undefined,
		maxAttempts: 2
	})

	assert.deepEqual(result, { ok: true, attempts: 2, status: 204 })
	assert.equal(sequence.calls(), 2)
})

test('returns a bounded failure after retry exhaustion', async () => {
	const sequence = sequenceFetch([response(503), response(503), response(503)])

	const result = await deliverWebhook({
		url: 'https://omnify.invalid/webhook',
		request,
		fetchImpl: sequence.fetchImpl,
		sleep: async () => undefined,
		maxAttempts: 3
	})

	assert.deepEqual(result, {
		ok: false,
		attempts: 3,
		reason: 'http_error',
		status: 503
	})
	assert.equal(sequence.calls(), 3)
})

test('aborts a timed out request and reports exhaustion', async () => {
	const fetchImpl: WebhookFetch = async (_input, init) =>
		await new Promise((_resolve, reject) => {
			init?.signal?.addEventListener('abort', () => reject(new DOMException('request timed out', 'AbortError')), {
				once: true
			})
		})

	const result = await deliverWebhook({
		url: 'https://omnify.invalid/webhook',
		request,
		fetchImpl,
		sleep: async () => undefined,
		timeoutMs: 1,
		maxAttempts: 1
	})

	assert.deepEqual(result, {
		ok: false,
		attempts: 1,
		reason: 'timeout'
	})
})
