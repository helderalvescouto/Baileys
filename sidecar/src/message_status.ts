import { proto, type MessageUserReceiptUpdate, type WAMessageKey, type WAMessageUpdate } from '../../lib/index.js'

export type MessageStatusEventType = 'message_delivered' | 'message_read'

export interface MessageStatusWebhook {
	eventType: MessageStatusEventType
	payload: {
		key: WAMessageKey
		receipt: {
			userJid?: string | null
			receiptTimestamp?: WAMessageUpdate['update']['messageTimestamp']
			readTimestamp?: WAMessageUpdate['update']['messageTimestamp']
			playedTimestamp?: WAMessageUpdate['update']['messageTimestamp']
		}
		status: proto.WebMessageInfo.Status
	}
}

export type ForwardMessageStatus = (
	eventType: MessageStatusEventType,
	payload: MessageStatusWebhook['payload']
) => Promise<void>

export function directMessageStatusWebhook({ key, update }: WAMessageUpdate): MessageStatusWebhook | undefined {
	if (!key.fromMe || update.status == null) {
		return undefined
	}

	switch (update.status) {
		case proto.WebMessageInfo.Status.DELIVERY_ACK:
			return {
				eventType: 'message_delivered',
				payload: {
					key,
					receipt: { receiptTimestamp: update.messageTimestamp },
					status: update.status
				}
			}

		case proto.WebMessageInfo.Status.READ:
		case proto.WebMessageInfo.Status.PLAYED:
			return {
				eventType: 'message_read',
				payload: {
					key,
					receipt: { readTimestamp: update.messageTimestamp },
					status: update.status
				}
			}

		default:
			return undefined
	}
}

export async function forwardDirectMessageStatusUpdates(
	updates: WAMessageUpdate[],
	forward: ForwardMessageStatus
): Promise<void> {
	for (const update of updates) {
		const webhook = directMessageStatusWebhook(update)
		if (webhook) {
			await forward(webhook.eventType, webhook.payload)
		}
	}
}

export function groupMessageStatusWebhook({
	key,
	receipt
}: MessageUserReceiptUpdate): MessageStatusWebhook | undefined {
	if (key.fromMe !== true) {
		return undefined
	}

	if (receipt.readTimestamp != null) {
		return {
			eventType: 'message_read',
			payload: {
				key,
				receipt: { ...receipt },
				status: proto.WebMessageInfo.Status.READ
			}
		}
	}

	if (receipt.receiptTimestamp != null) {
		return {
			eventType: 'message_delivered',
			payload: {
				key,
				receipt: { ...receipt },
				status: proto.WebMessageInfo.Status.DELIVERY_ACK
			}
		}
	}

	return undefined
}

export async function forwardGroupMessageStatusUpdates(
	receipts: MessageUserReceiptUpdate[],
	forward: ForwardMessageStatus
): Promise<void> {
	for (const receipt of receipts) {
		const webhook = groupMessageStatusWebhook(receipt)
		if (webhook) {
			await forward(webhook.eventType, webhook.payload)
		}
	}
}
