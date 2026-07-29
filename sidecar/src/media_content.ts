import type { AnyMessageContent } from '../../lib/index.js'

// All outbound media/message types the sidecar can build from an Omnify request.
// image/video/gif/ptv/audio/voice/document/sticker carry bytes (url|base64);
// location/contact carry structured fields from the request body (no bytes).
export type OutboundMediaType =
	| 'image'
	| 'video'
	| 'gif'
	| 'ptv'
	| 'audio'
	| 'voice'
	| 'document'
	| 'sticker'
	| 'location'
	| 'contact'

export const OUTBOUND_MEDIA_TYPES: ReadonlySet<OutboundMediaType> = new Set([
	'image',
	'video',
	'gif',
	'ptv',
	'audio',
	'voice',
	'document',
	'sticker',
	'location',
	'contact'
])

// Types whose payload is a byte buffer fetched from `url` or decoded from `base64`.
// location/contact are excluded — they are assembled from body fields only.
export const BUFFER_MEDIA_TYPES: ReadonlySet<OutboundMediaType> = new Set([
	'image',
	'video',
	'gif',
	'ptv',
	'audio',
	'voice',
	'document',
	'sticker'
])

export function isOutboundMediaType(value: unknown): value is OutboundMediaType {
	return typeof value === 'string' && OUTBOUND_MEDIA_TYPES.has(value as OutboundMediaType)
}

export function requiresBuffer(type: OutboundMediaType): boolean {
	return BUFFER_MEDIA_TYPES.has(type)
}

export interface OutboundMediaOptions {
	/** Decoded bytes for buffer-based media types. */
	buffer?: Buffer
	caption?: string
	mimetype?: string
	filename?: string
	// location
	latitude?: number
	longitude?: number
	name?: string
	address?: string
	// contact
	displayName?: string
	vcard?: string
}

function takeBuffer(type: OutboundMediaType, opts: OutboundMediaOptions): Buffer {
	if (!opts.buffer) {
		throw new Error(`media buffer is required for type: ${type}`)
	}
	return opts.buffer
}

function buildLocation(opts: OutboundMediaOptions): AnyMessageContent {
	const { latitude, longitude } = opts
	if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
		throw new Error('location requires numeric latitude and longitude')
	}
	return {
		location: {
			degreesLatitude: latitude,
			degreesLongitude: longitude,
			name: opts.name || undefined,
			address: opts.address || undefined
		}
	}
}

function buildContact(opts: OutboundMediaOptions): AnyMessageContent {
	const vcard = opts.vcard
	if (!vcard) {
		throw new Error('contact requires a vcard')
	}
	return {
		contacts: {
			displayName: opts.displayName || undefined,
			contacts: [{ vcard }]
		}
	}
}

/**
 * Pure builder for the Baileys `AnyMessageContent` shape per outbound type.
 * Never touches the network, never logs — safe to unit test in isolation.
 * Throws on unknown type or missing required fields; callers guard first for HTTP status.
 */
export function buildOutboundContent(type: OutboundMediaType, opts: OutboundMediaOptions): AnyMessageContent {
	switch (type) {
		case 'image':
			return { image: takeBuffer(type, opts), caption: opts.caption || undefined, mimetype: opts.mimetype || undefined }
		case 'video':
			return { video: takeBuffer(type, opts), caption: opts.caption || undefined, mimetype: opts.mimetype || undefined }
		case 'gif':
			return {
				video: takeBuffer(type, opts),
				gifPlayback: true,
				caption: opts.caption || undefined,
				mimetype: opts.mimetype || undefined
			}
		case 'ptv':
			return { video: takeBuffer(type, opts), ptv: true }
		case 'audio':
			return { audio: takeBuffer(type, opts), mimetype: opts.mimetype || 'audio/mp4', ptt: false }
		case 'voice':
			return { audio: takeBuffer(type, opts), mimetype: opts.mimetype || 'audio/ogg; codecs=opus', ptt: true }
		case 'document':
			return {
				document: takeBuffer(type, opts),
				mimetype: opts.mimetype || 'application/octet-stream',
				fileName: opts.filename || 'document',
				caption: opts.caption || undefined
			}
		case 'sticker':
			return { sticker: takeBuffer(type, opts) }
		case 'location':
			return buildLocation(opts)
		case 'contact':
			return buildContact(opts)
		default:
			throw new Error(`unsupported media type: ${type as string}`)
	}
}
