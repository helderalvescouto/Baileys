import { readFileSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'

// Zero-dep .env loader (dev convenience)
try {
	const envContent = readFileSync(resolve(process.cwd(), '.env'), 'utf-8')
	for (const line of envContent.split('\n')) {
		const trimmed = line.trim()
		if (trimmed && !trimmed.startsWith('#')) {
			const eqIdx = trimmed.indexOf('=')
			if (eqIdx > 0) {
				const key = trimmed.slice(0, eqIdx)
				const val = trimmed.slice(eqIdx + 1)
				if (!process.env[key]) process.env[key] = val
			}
		}
	}
} catch {}

import makeWASocket, {
	DisconnectReason,
	downloadContentFromMessage,
	jidDecode,
	proto,
	useMultiFileAuthState,
	type AnyMessageContent,
	type MediaType,
	type WASocket
} from '../../lib/index.js'
import { DEF_MEDIA_HOST } from '../../lib/Utils/messages-media.js'
import express from 'express'
import type { Request, Response } from 'express'
import pino from 'pino'
import QRCode from 'qrcode'
import { Boom } from '@hapi/boom'
import { v4 as uuidv4 } from 'uuid'
import {
	allowedMediaUrl,
	MAX_MEDIA_BYTES,
	readLimitedBody,
	secureTokenEqual,
	sessionPath,
	validTenantId
} from './security.js'
import { buildOutboundContent, isOutboundMediaType, requiresBuffer, type OutboundMediaType } from './media_content.js'
import { forwardDirectMessageStatusUpdates, forwardGroupMessageStatusUpdates } from './message_status.js'
import { deliverWebhook } from './webhook_forwarder.js'

const logger = pino({
	level: process.env.LOG_LEVEL ?? 'info',
	formatters: { level: label => ({ level: label }) }
})

const PORT = parseInt(process.env.PORT ?? '8080', 10)
const OMNIFY_WEBHOOK_URL = process.env.OMNIFY_WEBHOOK_URL ?? 'http://localhost:4000/webhooks/baileys'
const OMNIFY_WEBHOOK_SECRET = process.env.OMNIFY_WEBHOOK_SECRET ?? ''
const BAILEYS_API_TOKEN = process.env.BAILEYS_API_TOKEN ?? ''
const SESSION_STORAGE_ROOT = process.env.SESSION_STORAGE_ROOT ?? 'storage/sessions'
const MEDIA_ALLOWED_HOSTS = new Set(
	(process.env.MEDIA_ALLOWED_HOSTS ?? '')
		.split(',')
		.map(host => host.trim().toLowerCase())
		.filter(Boolean)
)
const MEDIA_FETCH_TIMEOUT_MS = 15_000

if (!OMNIFY_WEBHOOK_SECRET || !BAILEYS_API_TOKEN) {
	throw new Error('OMNIFY_WEBHOOK_SECRET and BAILEYS_API_TOKEN are required')
}

const startTime = Date.now()

const BACKOFF_SEQUENCE_MS = [1_000, 5_000, 15_000, 30_000, 60_000, 300_000]
const MAX_RETRIES = 10

type SessionStatus = 'disconnected' | 'connecting' | 'qr_pending' | 'connected'

interface SessionState {
	socket: WASocket | null
	status: SessionStatus
	qr: string | null
	reconnectAttempts: number
	reconnectTimer: ReturnType<typeof setTimeout> | null
	qrSubscribers: Set<Response>
	startedAt: number
	messageCount: number
}

const sessions = new Map<string, SessionState>()

// ── Webhook forwarding ────────────────────────────────────────────────────────

async function forwardEvent(tenantId: string, eventType: string, payload: unknown): Promise<void> {
	const traceId = uuidv4()
	const bodyStr = JSON.stringify({ event: eventType, tenant_id: tenantId, trace_id: traceId, payload })

	const result = await deliverWebhook({
		url: OMNIFY_WEBHOOK_URL,
		request: {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'X-Omnify-Tenant-ID': tenantId,
				'X-Omnify-Provider': 'baileys',
				'X-Omnify-Event': eventType,
				'X-Omnify-Trace-ID': traceId,
				'X-Baileys-Secret': OMNIFY_WEBHOOK_SECRET
			},
			body: bodyStr
		}
	})

	if (!result.ok) {
		logger.error(
			{
				tenant_id: tenantId,
				event: eventType,
				trace_id: traceId,
				attempts: result.attempts,
				reason: result.reason,
				status: result.status
			},
			'Webhook delivery to Omnify exhausted or rejected'
		)
	}
}

// ── Session management ────────────────────────────────────────────────────────

function backoffMs(attempt: number): number {
	return BACKOFF_SEQUENCE_MS[Math.min(attempt, BACKOFF_SEQUENCE_MS.length - 1)] ?? 300_000
}

function pushQrToSubscribers(session: SessionState, qr: string): void {
	const data = `data: ${JSON.stringify({ qr })}\n\n`
	for (const res of session.qrSubscribers) {
		res.write(data)
	}
}

function closeAllQrSubscribers(session: SessionState): void {
	for (const res of session.qrSubscribers) {
		res.end()
	}
	session.qrSubscribers.clear()
}

async function startSession(tenantId: string): Promise<void> {
	let session = sessions.get(tenantId)

	if (session && (session.status === 'connected' || session.status === 'connecting')) {
		logger.info({ tenant_id: tenantId, status: session.status }, 'Session already active')

		if (session.status === 'connected' && session.socket?.user) {
			const rawJid = session.socket.user.id ?? ''
			const phoneNumber = jidDecode(rawJid)?.user
			const pushName = session.socket.user.name ?? null
			await forwardEvent(tenantId, 'connection_connected', {
				phone_number: phoneNumber || null,
				push_name: pushName,
				connected_at: new Date().toISOString()
			})
		}
		return
	}

	if (!session) {
		session = {
			socket: null,
			status: 'connecting',
			qr: null,
			reconnectAttempts: 0,
			reconnectTimer: null,
			qrSubscribers: new Set(),
			startedAt: Date.now(),
			messageCount: 0
		}
		sessions.set(tenantId, session)
	} else {
		if (session.reconnectTimer) {
			clearTimeout(session.reconnectTimer)
			session.reconnectTimer = null
		}
		session.status = 'connecting'
		session.qr = null
	}

	logger.info({ tenant_id: tenantId }, 'Starting Baileys session')

	const { state, saveCreds } = await useMultiFileAuthState(sessionPath(SESSION_STORAGE_ROOT, tenantId))

	const sock = makeWASocket({
		auth: state,
		printQRInTerminal: false,
		syncFullHistory: true,
		shouldSyncHistoryMessage: () => true,
		logger: logger.child({ tenant_id: tenantId }) as Parameters<typeof makeWASocket>[0]['logger']
	})

	session.socket = sock

	sock.ev.on('connection.update', async update => {
		const { connection, lastDisconnect, qr } = update
		const s = sessions.get(tenantId)
		if (!s) return

		if (qr) {
			// Baileys emits the raw QR *content* string; the UI needs a scannable
			// image. Generate the PNG data URL here (blueprint 31 §5.6 Strategy A) so
			// the raw QR ref never travels to Phoenix and the LiveView renders it as-is.
			const qrDataUrl = await QRCode.toDataURL(qr, {
				errorCorrectionLevel: 'M',
				margin: 2,
				width: 320
			})
			s.status = 'qr_pending'
			s.qr = qrDataUrl
			logger.info({ tenant_id: tenantId }, 'QR code updated')
			pushQrToSubscribers(s, qrDataUrl)
			await forwardEvent(tenantId, 'qr_updated', { qr: qrDataUrl })
		}

		if (connection === 'open') {
			s.status = 'connected'
			s.qr = null
			s.reconnectAttempts = 0

			const rawJid = sock.user?.id ?? ''
			const phoneNumber = jidDecode(rawJid)?.user
			const pushName = sock.user?.name ?? null

			logger.info({ tenant_id: tenantId, phone: phoneNumber }, 'Session connected')
			await forwardEvent(tenantId, 'connection_connected', {
				phone_number: phoneNumber || null,
				push_name: pushName,
				connected_at: new Date().toISOString()
			})
		}

		if (connection === 'close') {
			const boom = lastDisconnect?.error as Boom | undefined
			const statusCode = boom?.output?.statusCode
			const loggedOut = statusCode === DisconnectReason.loggedOut
			const reason = loggedOut
				? 'logged_out'
				: (DisconnectReason[statusCode as unknown as keyof typeof DisconnectReason] ?? 'unknown')

			logger.warn({ tenant_id: tenantId, reason, status_code: statusCode }, 'Session disconnected')
			s.status = 'disconnected'
			s.socket = null
			await forwardEvent(tenantId, 'connection_disconnected', { reason, status_code: statusCode })

			if (loggedOut) {
				logger.warn({ tenant_id: tenantId }, 'Logged out — clearing stale auth and restarting for fresh QR')
				closeAllQrSubscribers(s)
				sessions.delete(tenantId)

				const authPath = sessionPath(SESSION_STORAGE_ROOT, tenantId)
				try {
					rmSync(authPath, { recursive: true, force: true })
					logger.info({ tenant_id: tenantId, path: authPath }, 'Stale auth folder removed')
				} catch (err) {
					logger.error({ tenant_id: tenantId, err }, 'Failed to remove auth folder')
				}

				// Restart session fresh — will generate new QR
				setTimeout(() => startSession(tenantId), 1_000)
				return
			}

			if (s.reconnectAttempts >= MAX_RETRIES) {
				logger.error({ tenant_id: tenantId, attempts: s.reconnectAttempts }, 'Max reconnect attempts reached')
				return
			}

			const delay = backoffMs(s.reconnectAttempts)
			s.reconnectAttempts += 1
			logger.info({ tenant_id: tenantId, attempt: s.reconnectAttempts, delay_ms: delay }, 'Scheduling reconnect')
			s.reconnectTimer = setTimeout(() => startSession(tenantId), delay)
		}
	})

	sock.ev.on('creds.update', saveCreds)

	sock.ev.on('messaging-history.set', async ({ messages: histMessages, chats, contacts, isLatest, syncType }) => {
		const selfNum = jidDecode(sock.user?.id)?.user

		const filteredMessages = histMessages.filter(msg => {
			const remote = msg.key.remoteJid ?? ''

			if (remote === 'status@broadcast' || remote.endsWith('@broadcast') || remote.endsWith('@newsletter')) {
				return false
			}

			const remoteNum = jidDecode(remote)?.user
			if (selfNum && remoteNum === selfNum) return false

			return true
		})

		logger.info(
			{
				tenant_id: tenantId,
				total_messages: histMessages.length,
				filtered_messages: filteredMessages.length,
				chats: chats.length,
				contacts: contacts.length,
				isLatest,
				syncType: syncType ?? null
			},
			'History sync chunk — forwarding batch to Omnify'
		)

		await forwardEvent(tenantId, 'history_sync', {
			messages: filteredMessages,
			contacts,
			chats,
			isLatest,
			syncType: syncType ?? null,
			messageCount: filteredMessages.length,
			contactCount: contacts.length,
			chatCount: chats.length
		})
	})

	sock.ev.on('messages.upsert', async ({ messages, type }) => {
		if (type !== 'notify') return

		// Own number (digits only) — used to drop self-chat / history-sync noise
		// that otherwise spawns a conversation with the paired account itself.
		const selfNum = jidDecode(sock.user?.id)?.user

		for (const msg of messages) {
			const remote = msg.key.remoteJid ?? ''

			// Skip non-conversational JIDs: WhatsApp Status, broadcast lists,
			// newsletters/channels, and the connected account's own chat.
			if (remote === 'status@broadcast' || remote.endsWith('@broadcast') || remote.endsWith('@newsletter')) {
				continue
			}

			const remoteNum = jidDecode(remote)?.user
			if (selfNum && remoteNum === selfNum) continue

			const eventType = msg.key.fromMe ? 'message_delivered' : 'message_received'
			await forwardEvent(tenantId, eventType, msg)
		}
	})

	sock.ev.on('messages.update', async updates => {
		await forwardDirectMessageStatusUpdates(updates, async (eventType, payload) => {
			logger.debug(
				{
					tenant_id: tenantId,
					event: eventType,
					source: 'messages.update',
					message_id: payload.key.id,
					status: payload.status
				},
				'Baileys message status event accepted for forwarding'
			)
			await forwardEvent(tenantId, eventType, payload)
		})
	})

	sock.ev.on('message-receipt.update', async receipts => {
		await forwardGroupMessageStatusUpdates(receipts, async (eventType, payload) => {
			logger.debug(
				{
					tenant_id: tenantId,
					event: eventType,
					source: 'message-receipt.update',
					message_id: payload.key.id,
					status: payload.status
				},
				'Baileys message status event accepted for forwarding'
			)
			await forwardEvent(tenantId, eventType, payload)
		})
	})

	sock.ev.on('presence.update', async ({ id, presences }) => {
		for (const [jid, presence] of Object.entries(presences)) {
			const isTyping = presence.lastKnownPresence === 'composing'
			await forwardEvent(tenantId, isTyping ? 'typing' : 'presence', {
				contact_jid: jid,
				chat_jid: id,
				...presence
			})
		}
	})
}

async function stopSession(tenantId: string): Promise<void> {
	const session = sessions.get(tenantId)
	if (!session) return

	logger.info({ tenant_id: tenantId }, 'Stopping session')

	if (session.reconnectTimer) {
		clearTimeout(session.reconnectTimer)
		session.reconnectTimer = null
	}

	if (session.socket) {
		try {
			await session.socket.logout()
		} catch {
			session.socket.end(undefined)
		}
		session.socket = null
	}

	session.status = 'disconnected'
	closeAllQrSubscribers(session)
	sessions.delete(tenantId)

	// Clear auth files so next connect starts fresh
	const authPath = sessionPath(SESSION_STORAGE_ROOT, tenantId)
	try {
		rmSync(authPath, { recursive: true, force: true })
		logger.info({ tenant_id: tenantId, path: authPath }, 'Auth folder cleared on disconnect')
	} catch (err) {
		logger.error({ tenant_id: tenantId, err }, 'Failed to clear auth folder on disconnect')
	}
}

// ── Express app ───────────────────────────────────────────────────────────────

const app = express()
app.use(express.json({ limit: MAX_MEDIA_BYTES }))

app.use('/api', (req: Request, res: Response, next) => {
	const providedToken = req.header('X-Omnify-Internal-Token')
	if (!secureTokenEqual(providedToken, BAILEYS_API_TOKEN)) {
		res.status(401).json({ error: 'Unauthorized' })
		return
	}
	next()
})

app.use('/api/sessions/:tenantId', (req: Request, res: Response, next) => {
	const tenantId = req.params.tenantId as string
	if (!validTenantId(tenantId)) {
		res.status(400).json({ error: 'Invalid tenant_id' })
		return
	}
	next()
})

// POST /api/sessions/:tenantId/connect
app.post('/api/sessions/:tenantId/connect', async (req: Request, res: Response) => {
	const tenantId = req.params.tenantId as string
	try {
		await startSession(tenantId)
		const session = sessions.get(tenantId)
		res.status(202).json({ status: session?.status ?? 'connecting', tenant_id: tenantId })
	} catch (err) {
		logger.error({ err, tenant_id: tenantId }, 'Failed to start session')
		res.status(500).json({ error: 'Failed to start session' })
	}
})

// POST /api/sessions/:tenantId/disconnect
app.post('/api/sessions/:tenantId/disconnect', async (req: Request, res: Response) => {
	const tenantId = req.params.tenantId as string
	await stopSession(tenantId)
	res.status(200).json({ status: 'disconnected', tenant_id: tenantId })
})

// GET /api/sessions/:tenantId/status
app.get('/api/sessions/:tenantId/status', (req: Request, res: Response) => {
	const tenantId = req.params.tenantId as string
	const session = sessions.get(tenantId)
	if (!session) {
		res.status(404).json({ status: 'disconnected', tenant_id: tenantId })
		return
	}
	res.json({
		status: session.status,
		tenant_id: tenantId,
		qr_pending: session.qr !== null,
		// Raw QR ref string so Phoenix can pull + render it on page load without
		// waiting for the async `qr_updated` webhook push.
		qr: session.qr,
		reconnect_attempts: session.reconnectAttempts
	})
})

// GET /api/sessions/:tenantId/qr (SSE)
app.get('/api/sessions/:tenantId/qr', (req: Request, res: Response) => {
	const tenantId = req.params.tenantId as string
	const session = sessions.get(tenantId)
	if (!session) {
		res.status(404).json({ error: 'Session not found' })
		return
	}

	res.setHeader('Content-Type', 'text/event-stream')
	res.setHeader('Cache-Control', 'no-cache')
	res.setHeader('Connection', 'keep-alive')
	res.flushHeaders()

	session.qrSubscribers.add(res)

	if (session.qr) {
		res.write(`data: ${JSON.stringify({ qr: session.qr })}\n\n`)
	}

	req.on('close', () => {
		session.qrSubscribers.delete(res)
	})
})

// POST /api/sessions/:tenantId/pair
app.post('/api/sessions/:tenantId/pair', async (req: Request, res: Response) => {
	const tenantId = req.params.tenantId as string
	const { phone_number } = req.body as { phone_number?: string }

	if (!phone_number) {
		res.status(400).json({ error: 'phone_number is required' })
		return
	}

	// Strip non-digits for Baileys (expects format like "5517996610996")
	const cleanNumber = phone_number.replace(/\D/g, '')

	try {
		// Ensure session is active — start if needed
		let session = sessions.get(tenantId)
		if (!session || session.status === 'disconnected') {
			await startSession(tenantId)
			// Wait briefly for socket to initialize
			await new Promise<void>(resolve => setTimeout(resolve, 2000))
			session = sessions.get(tenantId)
		}

		if (!session?.socket) {
			res.status(503).json({ error: 'Session socket not available', status: session?.status ?? 'disconnected' })
			return
		}

		const code = await session.socket.requestPairingCode(cleanNumber)
		logger.info({ tenant_id: tenantId }, 'Pairing code generated')

		// Forward pairing code event to Omnify
		await forwardEvent(tenantId, 'pairing.code', { code, expires_in: 60 })

		res.status(200).json({ status: 'pairing_code_sent', code, expires_in: 60 })
	} catch (err) {
		logger.error({ err, tenant_id: tenantId }, 'Failed to request pairing code')

		await forwardEvent(tenantId, 'pairing.failed', { reason: 'request_failed' })

		res.status(500).json({ error: 'Failed to request pairing code' })
	}
})

// POST /api/sessions/:tenantId/messages
app.post('/api/sessions/:tenantId/messages', async (req: Request, res: Response) => {
	const tenantId = req.params.tenantId as string
	const session = sessions.get(tenantId)

	if (!session?.socket || session.status !== 'connected') {
		res.status(503).json({ error: 'Session not connected', status: session?.status ?? 'disconnected' })
		return
	}

	const { jid, message } = req.body as { jid?: string; message?: AnyMessageContent }
	if (!jid || !message) {
		res.status(400).json({ error: 'jid and message are required' })
		return
	}

	try {
		const result = await session.socket.sendMessage(jid, message)
		session.messageCount = (session.messageCount || 0) + 1
		res.status(200).json({ status: 'sent', message_id: result?.key?.id })
	} catch (err) {
		logger.error({ err, tenant_id: tenantId, jid }, 'Failed to send message')
		res.status(500).json({ error: 'Failed to send message' })
	}
})

// POST /api/sessions/:tenantId/messages/media — send an OUTBOUND media message.
// Body: { jid, type, url|base64, mimetype, filename, caption,
//         latitude, longitude, name, address, displayName, vcard }.
// For byte-based types (image/video/gif/ptv/audio/voice/document/sticker) the
// bytes are fetched from `url` (an Omnify /uploads URL the sidecar can GET) or
// decoded from `base64`; location/contact are assembled from body fields only.
// The correct AnyMessageContent shape per type is built by buildOutboundContent.

app.post('/api/sessions/:tenantId/messages/media', async (req: Request, res: Response) => {
	const tenantId = req.params.tenantId as string
	const session = sessions.get(tenantId)

	if (!session?.socket || session.status !== 'connected') {
		res.status(503).json({ error: 'Session not connected', status: session?.status ?? 'disconnected' })
		return
	}

	const {
		jid,
		type,
		url,
		base64,
		mimetype,
		filename,
		caption,
		latitude,
		longitude,
		name,
		address,
		displayName,
		vcard
	} = req.body as {
		jid?: string
		type?: string
		url?: string
		base64?: string
		mimetype?: string
		filename?: string
		caption?: string
		latitude?: number
		longitude?: number
		name?: string
		address?: string
		displayName?: string
		vcard?: string
	}

	if (!jid || !type) {
		res.status(400).json({ error: 'jid and type are required' })
		return
	}

	if (!isOutboundMediaType(type)) {
		res.status(400).json({ error: `Unsupported media type: ${type}` })
		return
	}

	const mediaType: OutboundMediaType = type
	const needsBuffer = requiresBuffer(mediaType)

	if (needsBuffer && !url && !base64) {
		res.status(400).json({ error: 'url|base64 is required for this media type' })
		return
	}

	try {
		let buffer: Buffer | undefined
		if (needsBuffer && base64) {
			buffer = Buffer.from(base64, 'base64')
			if (buffer.length > MAX_MEDIA_BYTES) {
				res.status(413).json({ error: 'Media exceeds size limit' })
				return
			}
		} else if (needsBuffer) {
			const mediaUrl = allowedMediaUrl(url as string, MEDIA_ALLOWED_HOSTS)
			const fetchRes = await fetch(mediaUrl, {
				redirect: 'error',
				signal: AbortSignal.timeout(MEDIA_FETCH_TIMEOUT_MS)
			})
			if (!fetchRes.ok) {
				logger.error(
					{ tenant_id: tenantId, host: mediaUrl.hostname, status: fetchRes.status },
					'Failed to fetch media bytes'
				)
				res.status(502).json({ error: 'Failed to fetch media from url', status: fetchRes.status })
				return
			}
			buffer = await readLimitedBody(fetchRes)
		}

		const content: AnyMessageContent = buildOutboundContent(mediaType, {
			buffer,
			caption,
			mimetype,
			filename,
			latitude,
			longitude,
			name,
			address,
			displayName,
			vcard
		})
		const result = await session.socket.sendMessage(jid, content)
		session.messageCount = (session.messageCount || 0) + 1
		res.status(200).json({ status: 'sent', message_id: result?.key?.id })
	} catch (err) {
		logger.error({ err, tenant_id: tenantId, jid, type }, 'Failed to send media message')
		res.status(500).json({ error: 'Failed to send media message' })
	}
})

// POST /api/sessions/:tenantId/media — decrypt + return an inbound media blob.
// WhatsApp media is end-to-end encrypted (.enc + mediaKey); only the connected
// session can decrypt it. Body carries the media node fields captured from the
// inbound message (mediaKey, directPath/url, type).
app.post('/api/sessions/:tenantId/media', async (req: Request, res: Response) => {
	const tenantId = req.params.tenantId as string

	const { media_key, direct_path, url, type, mimetype } = req.body as {
		media_key?: string
		direct_path?: string
		url?: string
		type?: string
		mimetype?: string
	}

	if (!media_key || (!direct_path && !url) || !type) {
		res.status(400).json({ error: 'media_key, type and direct_path|url are required' })
		return
	}

	// Extract the original hostname so we skip it in fallback rotation.
	// When only directPath is provided (no url), Baileys defaults to
	// DEF_MEDIA_HOST — so we must filter it out to avoid an identical retry.
	let originalHost: string | undefined
	if (url) {
		try {
			originalHost = new URL(url).hostname
		} catch {
			/* malformed url */
		}
	}
	if (!originalHost && direct_path) {
		originalHost = DEF_MEDIA_HOST
	}

	const ALL_CDN_HOSTS = [DEF_MEDIA_HOST, 'mmg-fallback.whatsapp.net', 'mmg-fna.whatsapp.net']
	const FALLBACK_HOSTS = ALL_CDN_HOSTS.filter(h => h !== originalHost)
	const MAX_RETRIES = 1 + FALLBACK_HOSTS.length
	const BASE_DELAY_MS = 1000

	let lastErr: unknown
	for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
		// First attempt: no host override (Baileys extracts from url/directPath).
		// Subsequent attempts: cycle through deduplicated fallback CDN hosts.
		const hostOverride = attempt > 1 ? FALLBACK_HOSTS[attempt - 2] : undefined

		// Baileys only applies opts.host when directPath is set. When only url
		// is available, it uses the raw url as-is. Replace the hostname in the
		// url so the fallback host is used regardless of which path Baileys takes.
		let effectiveUrl = url
		if (hostOverride && effectiveUrl) {
			try {
				const parsed = new URL(effectiveUrl)
				parsed.hostname = hostOverride
				effectiveUrl = parsed.toString()
			} catch {
				// url is not a valid URL (e.g. a directPath) — keep as-is
			}
		}

		try {
			const stream = await downloadContentFromMessage(
				{
					mediaKey: Buffer.from(media_key, 'base64'),
					directPath: direct_path,
					url: effectiveUrl
				},
				type as MediaType,
				hostOverride ? { host: hostOverride } : {}
			)

			const chunks: Buffer[] = []
			for await (const chunk of stream) {
				chunks.push(chunk as Buffer)
			}
			const buffer = Buffer.concat(chunks)

			res.status(200)
			res.setHeader('Content-Type', mimetype || 'application/octet-stream')
			res.send(buffer)
			return
		} catch (err) {
			lastErr = err
			const msg = err instanceof Error ? err.message : String(err)
			const isDns =
				msg.includes('ENOTFOUND') ||
				msg.includes('ECONNRESET') ||
				msg.includes('ETIMEDOUT') ||
				msg.includes('ECONNREFUSED') ||
				msg.includes('fetch failed') ||
				msg.includes('socket hang up')

			if (isDns && attempt < MAX_RETRIES) {
				const nextHost = FALLBACK_HOSTS[attempt - 1]
				const delay = BASE_DELAY_MS * Math.pow(2, attempt - 1)
				logger.warn(
					{ tenant_id: tenantId, type, attempt, delay, nextHost, error: msg },
					'Media download DNS/network failure, retrying with fallback host'
				)
				await new Promise(r => setTimeout(r, delay))
				continue
			}
			break
		}
	}

	logger.error({ err: lastErr, tenant_id: tenantId, type }, 'Failed to decrypt media after retries')
	res.status(500).json({ error: 'Failed to decrypt media' })
})

// GET /health/live
app.get('/health/live', (_req: Request, res: Response) => {
	res.status(200).json({ status: 'ok' })
})

// GET /health/ready
app.get('/health/ready', (_req: Request, res: Response) => {
	res.status(200).json({ status: 'ok', sessions: sessions.size })
})

// GET /internal/health — detailed health for OTP HealthMonitor
app.get('/internal/health', (_req: Request, res: Response) => {
	const sessionDetails = [...sessions.values()].map(session => ({
		status: session.status,
		uptime_ms: Date.now() - (session.startedAt || Date.now()),
		message_count: session.messageCount || 0
	}))

	res.json({
		status: 'ok',
		uptime_ms: Date.now() - startTime,
		memory: process.memoryUsage(),
		sessions: {
			count: sessions.size,
			details: sessionDetails
		},
		node_version: process.version,
		pid: process.pid
	})
})

// GET /internal/alive — minimal liveness probe
app.get('/internal/alive', (_req: Request, res: Response) => {
	res.status(200).json({ alive: true, pid: process.pid })
})

// ── Graceful shutdown ─────────────────────────────────────────────────────────

async function gracefulShutdown(signal: string): Promise<void> {
	logger.info({ signal }, 'Graceful shutdown initiated')

	for (const [tenantId, session] of sessions.entries()) {
		try {
			if (session.socket) {
				session.socket.end(undefined)
			}
			logger.info({ tenant_id: tenantId }, 'Session closed')
		} catch (err) {
			logger.error({ tenant_id: tenantId, err }, 'Error closing session')
		}
	}

	// Allow pending webhooks to flush
	await new Promise<void>(resolve => setTimeout(resolve, 2000))

	logger.info('Shutdown complete')
	process.exit(0)
}

process.on('SIGTERM', () => {
	void gracefulShutdown('SIGTERM')
})
process.on('SIGINT', () => {
	void gracefulShutdown('SIGINT')
})

// ── Start ─────────────────────────────────────────────────────────────────────

app.listen(PORT, () => {
	logger.info(
		{
			port: PORT,
			webhook_url: OMNIFY_WEBHOOK_URL,
			webhook_secret_configured: OMNIFY_WEBHOOK_SECRET.length > 0
		},
		'Baileys sidecar listening'
	)
})
