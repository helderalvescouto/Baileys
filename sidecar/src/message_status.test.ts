import assert from 'node:assert/strict'
import test from 'node:test'
import { proto, type WAMessageUpdate } from '../../lib/index.js'
import {
	directMessageStatusWebhook,
	forwardDirectMessageStatusUpdates,
	forwardGroupMessageStatusUpdates,
	groupMessageStatusWebhook,
	type MessageStatusEventType,
	type MessageStatusWebhook
} from './message_status.js'

function messageUpdate(status: proto.WebMessageInfo.Status, fromMe = true): WAMessageUpdate {
	return {
		key: {
			id: `message-${status}`,
			remoteJid: '5511999999999@s.whatsapp.net',
			fromMe
		},
		update: {
			status,
			messageTimestamp: 1_700_000_000
		}
	}
}

test('maps the official DELIVERY_ACK enum to message_delivered', () => {
	const update = messageUpdate(proto.WebMessageInfo.Status.DELIVERY_ACK)

	assert.deepEqual(directMessageStatusWebhook(update), {
		eventType: 'message_delivered',
		payload: {
			key: update.key,
			receipt: { receiptTimestamp: update.update.messageTimestamp },
			status: proto.WebMessageInfo.Status.DELIVERY_ACK
		}
	})
})

test('maps the official READ and PLAYED enums to message_read', () => {
	for (const status of [proto.WebMessageInfo.Status.READ, proto.WebMessageInfo.Status.PLAYED]) {
		const update = messageUpdate(status)

		assert.deepEqual(directMessageStatusWebhook(update), {
			eventType: 'message_read',
			payload: {
				key: update.key,
				receipt: { readTimestamp: update.update.messageTimestamp },
				status
			}
		})
	}
})

test('ignores pre-delivery statuses and updates for inbound messages', () => {
	for (const status of [
		proto.WebMessageInfo.Status.ERROR,
		proto.WebMessageInfo.Status.PENDING,
		proto.WebMessageInfo.Status.SERVER_ACK
	]) {
		assert.equal(directMessageStatusWebhook(messageUpdate(status)), undefined)
	}

	assert.equal(directMessageStatusWebhook(messageUpdate(proto.WebMessageInfo.Status.READ, false)), undefined)
})

test('forwards direct-chat delivery and read updates in order without network', async () => {
	const forwarded: Array<{
		eventType: MessageStatusEventType
		payload: MessageStatusWebhook['payload']
	}> = []

	await forwardDirectMessageStatusUpdates(
		[
			messageUpdate(proto.WebMessageInfo.Status.SERVER_ACK),
			messageUpdate(proto.WebMessageInfo.Status.DELIVERY_ACK),
			messageUpdate(proto.WebMessageInfo.Status.READ)
		],
		async (eventType, payload) => {
			forwarded.push({ eventType, payload })
		}
	)

	assert.deepEqual(
		forwarded.map(({ eventType, payload }) => [eventType, payload.key.id, payload.status]),
		[
			['message_delivered', 'message-3', proto.WebMessageInfo.Status.DELIVERY_ACK],
			['message_read', 'message-4', proto.WebMessageInfo.Status.READ]
		]
	)
})

test('ignores group receipts for inbound messages', async () => {
	const forwarded: Array<{ eventType: MessageStatusEventType; payload: MessageStatusWebhook['payload'] }> = []
	const inboundReceipt = {
		key: {
			id: 'group-inbound',
			remoteJid: '1234567890@g.us',
			fromMe: false
		},
		receipt: {
			userJid: '5511888888888@s.whatsapp.net',
			readTimestamp: 1_700_000_001
		}
	}

	assert.equal(groupMessageStatusWebhook(inboundReceipt), undefined)

	await forwardGroupMessageStatusUpdates([inboundReceipt], async (eventType, payload) => {
		forwarded.push({ eventType, payload })
	})

	assert.deepEqual(forwarded, [])
})

test('forwards an outbound group receipt without dropping participant data', () => {
	const outboundReceipt = {
		key: {
			id: 'group-outbound',
			remoteJid: '1234567890@g.us',
			fromMe: true
		},
		receipt: {
			userJid: '5511888888888@s.whatsapp.net',
			receiptTimestamp: 1_700_000_002
		}
	}

	assert.deepEqual(groupMessageStatusWebhook(outboundReceipt), {
		eventType: 'message_delivered',
		payload: {
			key: outboundReceipt.key,
			receipt: outboundReceipt.receipt,
			status: proto.WebMessageInfo.Status.DELIVERY_ACK
		}
	})
})

test('builds stable direct and group webhook payloads with the Baileys message id', () => {
	const direct = directMessageStatusWebhook(messageUpdate(proto.WebMessageInfo.Status.READ))
	const group = groupMessageStatusWebhook({
		key: {
			id: 'group-status-id',
			remoteJid: '1234567890@g.us',
			fromMe: true
		},
		receipt: {
			userJid: '5511888888888@s.whatsapp.net',
			readTimestamp: 1_700_000_003
		}
	})

	assert.deepEqual(direct, {
		eventType: 'message_read',
		payload: {
			key: {
				id: 'message-4',
				remoteJid: '5511999999999@s.whatsapp.net',
				fromMe: true
			},
			receipt: { readTimestamp: 1_700_000_000 },
			status: proto.WebMessageInfo.Status.READ
		}
	})

	assert.deepEqual(group, {
		eventType: 'message_read',
		payload: {
			key: {
				id: 'group-status-id',
				remoteJid: '1234567890@g.us',
				fromMe: true
			},
			receipt: {
				userJid: '5511888888888@s.whatsapp.net',
				readTimestamp: 1_700_000_003
			},
			status: proto.WebMessageInfo.Status.READ
		}
	})
})
