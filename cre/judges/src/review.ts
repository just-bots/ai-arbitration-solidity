import { z } from 'zod'
import { askForJson, type Message, parseAnswer } from './ai'
import type { Reviewer } from './config'
import type { Arbitration, Asked, Case, Terms } from './contract'
import type { Net } from './net'
import { caseFacts, evidenceTable, fence, partyName, REVIEWER } from './prompts'
import { transcript } from './record'

const REVIEW_UNTIL = 260
/** Characters per judge, so that three records fit in one request. */
const MAX_PER_JUDGE = 22_000
const MAX_CONTRACT = 20_000

const reviewSchema = z.object({ error_found: z.boolean(), reason: z.string().min(1) })

/** Judges' records come from this same workflow, and their hashes are on-chain. */
const recordSchema = z.object({
	provider: z.string(),
	evidence: z.array(z.object({ id: z.string(), status: z.string() })),
	report: z.record(z.unknown()),
	ruling: z.record(z.unknown()),
	transcripts: z.object({ magistrate: z.array(z.record(z.unknown())) }),
})

/** What a judge did, short enough for a reviewer to read: findings and ruling first, then its tool calls. */
const summarize = (text: string) => {
	const record = recordSchema.parse(JSON.parse(text))
	const steps = record.transcripts.magistrate
		.slice(2)
		.map((message) =>
			message.role === 'tool'
				? `Result: ${String(message.content).slice(0, 1_500)}`
				: Array.isArray(message.tool_calls)
					? message.tool_calls.map((c) => `Call: ${c?.function?.name}(${c?.function?.arguments})`).join('\n')
					: '',
		)
		.filter(Boolean)
		.join('\n')
	return [
		`Evidence: ${record.evidence.map((e) => `${e.id} ${e.status}`).join(', ') || 'none'}`,
		`Magistrate report: ${JSON.stringify(record.report)}`,
		`Final ruling: ${JSON.stringify(record.ruling)}`,
		`Investigation:\n${steps}`,
	]
		.join('\n\n')
		.slice(0, MAX_PER_JUDGE)
}

/** One text-only reviewer decides whether the ruling contained a procedural or logical error. */
export const makeReview = (net: Net, arbitration: Arbitration, asked: Asked, reviewer: Reviewer, terms: Terms, c: Case) => {
	const objection = arbitration.objections(asked.caseId).at(-1)
	if (!objection) throw new Error('There is no objection to review')
	const contract = net.largeFile(terms.contractURI, terms.contractHash)
	if (!contract.ok) throw new Error(`The contract cannot be read: ${contract.reason}`)

	// The ruling was the round just before this review.
	const records = arbitration.records(asked.caseId, asked.round - 1).map((record, i) => {
		if (!record.uri) return { judge: i, status: 'did not answer', text: '_This judge did not answer._' }
		const file = net.largeFile(record.uri, record.fileHash)
		if (!file.ok) return { judge: i, status: file.reason, text: `_This record is unavailable: ${file.reason}._` }
		return { judge: i, status: 'read', text: fence('', summarize(file.text)) }
	})
	if (!records.some((record) => record.status === 'read')) throw new Error('No judge record can be read')

	const file = net.smallFile(objection.uri, objection.fileHash)
	const prompt = [
		caseFacts(asked.caseId, terms, c),
		`- Award under review: seller ${c.sellerAward} Wei, buyer ${c.balance - c.sellerAward} Wei`,
		`## Evidence submitted\n\n${evidenceTable(terms, arbitration.submissions(asked.caseId))}`,
		`## Contract\n\n${fence('', contract.text.slice(0, MAX_CONTRACT))}`,
		...records.map(({ judge, text }) => `## Judge ${judge + 1}\n\n${text}`),
		`## Objection by the ${partyName(terms, objection.by)}\n\n${
			file.ok ? fence('', file.text) : `_The objection is unavailable: ${file.reason}. Without it, answer false._`
		}`,
	].join('\n\n')

	const messages: Message[] = [
		{ role: 'system', content: REVIEWER },
		{ role: 'user', content: prompt },
	]
	const review = askForJson(net, reviewer, reviewer.reviewer, messages, REVIEW_UNTIL, (content) =>
		parseAnswer(reviewSchema, content),
	)
	return {
		answer: review.error_found ? 1n : 0n,
		record: {
			provider: reviewer.name,
			models: { reviewer: reviewer.reviewer },
			judgeRecords: records.map(({ judge, status }) => ({ judge, status })),
			review,
			transcripts: { reviewer: transcript(messages) },
		},
	}
}
