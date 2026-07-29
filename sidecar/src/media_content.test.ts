import assert from 'node:assert/strict'
import test from 'node:test'
import {
	BUFFER_MEDIA_TYPES,
	OUTBOUND_MEDIA_TYPES,
	buildOutboundContent,
	isOutboundMediaType,
	requiresBuffer
} from './media_content.js'

const bytes = Buffer.from('fake-media-bytes')

test('image → { image, caption?, mimetype? }', () => {
	const content = buildOutboundContent('image', { buffer: bytes, caption: 'hi', mimetype: 'image/png' })
	assert.deepEqual(content, { image: bytes, caption: 'hi', mimetype: 'image/png' })
})

test('image drops empty caption/mimetype to undefined', () => {
	const content = buildOutboundContent('image', { buffer: bytes })
	assert.deepEqual(content, { image: bytes, caption: undefined, mimetype: undefined })
})

test('video → { video, caption?, mimetype? }', () => {
	const content = buildOutboundContent('video', { buffer: bytes, caption: 'clip', mimetype: 'video/mp4' })
	assert.deepEqual(content, { video: bytes, caption: 'clip', mimetype: 'video/mp4' })
})

test('gif → { video, gifPlayback:true, caption? }', () => {
	const content = buildOutboundContent('gif', { buffer: bytes, caption: 'loop' })
	assert.deepEqual(content, { video: bytes, gifPlayback: true, caption: 'loop', mimetype: undefined })
})

test('ptv → { video, ptv:true } video note, no caption', () => {
	const content = buildOutboundContent('ptv', { buffer: bytes, caption: 'ignored' })
	assert.deepEqual(content, { video: bytes, ptv: true })
})

test('audio → { audio, mimetype default audio/mp4, ptt:false }', () => {
	const content = buildOutboundContent('audio', { buffer: bytes })
	assert.deepEqual(content, { audio: bytes, mimetype: 'audio/mp4', ptt: false })
})

test('voice → { audio, ptt:true, ogg/opus default mimetype }', () => {
	const content = buildOutboundContent('voice', { buffer: bytes })
	assert.deepEqual(content, { audio: bytes, mimetype: 'audio/ogg; codecs=opus', ptt: true })
})

test('voice honours an explicit mimetype', () => {
	const content = buildOutboundContent('voice', { buffer: bytes, mimetype: 'audio/ogg' })
	assert.deepEqual(content, { audio: bytes, mimetype: 'audio/ogg', ptt: true })
})

test('document → { document, mimetype default, fileName default, caption? }', () => {
	const content = buildOutboundContent('document', { buffer: bytes })
	assert.deepEqual(content, {
		document: bytes,
		mimetype: 'application/octet-stream',
		fileName: 'document',
		caption: undefined
	})
})

test('document uses provided filename/mimetype/caption', () => {
	const content = buildOutboundContent('document', {
		buffer: bytes,
		filename: 'report.pdf',
		mimetype: 'application/pdf',
		caption: 'Q3'
	})
	assert.deepEqual(content, { document: bytes, mimetype: 'application/pdf', fileName: 'report.pdf', caption: 'Q3' })
})

test('sticker → { sticker }', () => {
	const content = buildOutboundContent('sticker', { buffer: bytes })
	assert.deepEqual(content, { sticker: bytes })
})

test('location → { location:{ degreesLatitude, degreesLongitude, name?, address? } }', () => {
	const content = buildOutboundContent('location', {
		latitude: -23.5505,
		longitude: -46.6333,
		name: 'HQ',
		address: 'Av. Paulista'
	})
	assert.deepEqual(content, {
		location: { degreesLatitude: -23.5505, degreesLongitude: -46.6333, name: 'HQ', address: 'Av. Paulista' }
	})
})

test('location accepts zero coordinates (falsy-but-valid)', () => {
	const content = buildOutboundContent('location', { latitude: 0, longitude: 0 })
	assert.deepEqual(content, {
		location: { degreesLatitude: 0, degreesLongitude: 0, name: undefined, address: undefined }
	})
})

test('location without coordinates throws', () => {
	assert.throws(() => buildOutboundContent('location', { name: 'nowhere' }), /latitude and longitude/)
})

test('contact → { contacts:{ displayName, contacts:[{ vcard }] } }', () => {
	const vcard = 'BEGIN:VCARD\nVERSION:3.0\nFN:Ana\nTEL:+5511999999999\nEND:VCARD'
	const content = buildOutboundContent('contact', { displayName: 'Ana', vcard })
	assert.deepEqual(content, { contacts: { displayName: 'Ana', contacts: [{ vcard }] } })
})

test('contact without vcard throws', () => {
	assert.throws(() => buildOutboundContent('contact', { displayName: 'Ana' }), /vcard/)
})

test('unsupported type throws', () => {
	// deliberately bypass the type guard to exercise the defensive default branch
	assert.throws(() => buildOutboundContent('bogus' as never, { buffer: bytes }), /unsupported media type/)
})

test('type guards classify buffer vs structured types', () => {
	assert.equal(isOutboundMediaType('image'), true)
	assert.equal(isOutboundMediaType('bogus'), false)
	assert.equal(isOutboundMediaType(42), false)
	for (const t of ['image', 'video', 'gif', 'ptv', 'audio', 'voice', 'document', 'sticker'] as const) {
		assert.equal(requiresBuffer(t), true, `${t} should require a buffer`)
	}
	assert.equal(requiresBuffer('location'), false)
	assert.equal(requiresBuffer('contact'), false)
	assert.equal(OUTBOUND_MEDIA_TYPES.size, 10)
	assert.equal(BUFFER_MEDIA_TYPES.size, 8)
})
