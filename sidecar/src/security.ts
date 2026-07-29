import { timingSafeEqual } from 'node:crypto'
import { isIP } from 'node:net'
import { resolve, sep } from 'node:path'

export const MAX_MEDIA_BYTES = 16 * 1024 * 1024
export const TENANT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export function validTenantId(tenantId: string): boolean {
	return TENANT_ID_PATTERN.test(tenantId)
}

export function sessionPath(storageRoot: string, tenantId: string): string {
	if (!validTenantId(tenantId)) {
		throw new Error('invalid tenant id')
	}

	const root = resolve(storageRoot)
	const candidate = resolve(root, tenantId)
	if (!candidate.startsWith(`${root}${sep}`)) {
		throw new Error('session path escaped storage root')
	}
	return candidate
}

export function secureTokenEqual(provided: string | undefined, expected: string): boolean {
	if (!provided || !expected) return false
	const providedBuffer = Buffer.from(provided)
	const expectedBuffer = Buffer.from(expected)
	return providedBuffer.length === expectedBuffer.length && timingSafeEqual(providedBuffer, expectedBuffer)
}

export function allowedMediaUrl(rawUrl: string, allowedHosts: ReadonlySet<string>): URL {
	const parsed = new URL(rawUrl)
	const hostname = parsed.hostname.toLowerCase()
	const localHostname = hostname === 'localhost' || hostname.endsWith('.localhost')
	if (!['http:', 'https:'].includes(parsed.protocol) || localHostname || isIP(hostname) !== 0) {
		throw new Error('media URL protocol or host is not allowed')
	}
	if (!allowedHosts.has(hostname)) {
		throw new Error('media URL host is not allowlisted')
	}
	return parsed
}

export async function readLimitedBody(response: globalThis.Response, maxBytes = MAX_MEDIA_BYTES): Promise<Buffer> {
	const declaredLength = Number(response.headers.get('content-length') ?? '0')
	if (declaredLength > maxBytes) throw new Error('media exceeds size limit')
	if (!response.body) throw new Error('media response has no body')

	const chunks: Uint8Array[] = []
	let received = 0
	for await (const chunk of response.body) {
		received += chunk.length
		if (received > maxBytes) throw new Error('media exceeds size limit')
		chunks.push(chunk)
	}
	return Buffer.concat(chunks, received)
}
