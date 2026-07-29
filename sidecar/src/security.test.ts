import assert from 'node:assert/strict'
import test from 'node:test'
import { allowedMediaUrl, secureTokenEqual, sessionPath, validTenantId } from './security.js'

const tenantId = '9a46f2f4-a95c-4f36-9880-b48115e0b98b'

test('accepts canonical tenant UUID and keeps its path below storage root', () => {
	assert.equal(validTenantId(tenantId), true)
	assert.equal(sessionPath('/app/storage/sessions', tenantId), `/app/storage/sessions/${tenantId}`)
})

test('rejects path traversal as tenant id', () => {
	assert.equal(validTenantId('../../app'), false)
	assert.throws(() => sessionPath('/app/storage/sessions', '../../app'))
})

test('compares API tokens without accepting empty or different values', () => {
	assert.equal(secureTokenEqual('expected-token', 'expected-token'), true)
	assert.equal(secureTokenEqual('different-token', 'expected-token'), false)
	assert.equal(secureTokenEqual(undefined, 'expected-token'), false)
})

test('allows only explicitly configured media hosts', () => {
	const hosts = new Set(['omnify-web.railway.internal'])
	assert.equal(
		allowedMediaUrl('http://omnify-web.railway.internal/uploads/file.png', hosts).hostname,
		'omnify-web.railway.internal'
	)
	assert.throws(() => allowedMediaUrl('http://127.0.0.1/admin', hosts))
	assert.throws(() => allowedMediaUrl('https://example.com/file.png', hosts))
})
