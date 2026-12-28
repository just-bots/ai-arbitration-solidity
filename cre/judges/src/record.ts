import type { Message } from './ai'
import { byteLength, safeJson } from './net'

/** CRE's limit for one request is 125 KB. The rest is room for the upload form. */
const MAX_RECORD = 120_000

/** Drops only fields that providers use internally, such as encrypted reasoning. */
export const transcript = (messages: Message[]) =>
	messages.map((message) =>
		message.role === 'assistant'
			? {
					role: message.role,
					content: message.content ?? '',
					tool_calls: message.tool_calls?.map(({ id, type, function: f }) => ({ id, type, function: f })),
				}
			: { ...message },
	)

/**
 * Turns the full account of a run into the exact text that is hashed and published. If it is too large for
 * one upload, the longest messages are shortened, and the record says so.
 */
export const buildRecord = <T extends { transcripts: Record<string, ReturnType<typeof transcript>> }>(record: T) => {
	let text = safeJson(record)
	const messages = Object.keys(record.transcripts)
		.sort()
		.flatMap((name) => record.transcripts[name] ?? [])
	for (let limit = 16_000; byteLength(text) > MAX_RECORD && limit >= 500; limit /= 2) {
		for (const message of messages) {
			if (message.content.length > limit) {
				message.content = `${message.content.slice(0, limit)}\n[Shortened to fit the public record]`
			}
		}
		text = safeJson(record)
	}
	if (byteLength(text) > MAX_RECORD) throw new Error('The record is too large to publish')
	return text
}
