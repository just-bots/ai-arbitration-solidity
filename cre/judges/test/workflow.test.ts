import { describe, expect } from 'bun:test'
import { test } from '@chainlink/cre-sdk/test'
import { sha256 } from 'viem'
import { Question } from '../src/contract'
import { initWorkflow, onJudgeAsked } from '../src/workflow'
import { BUYER, bytes, config, report, ruling, say, SELLER, useTools, World } from './helpers'

const isFinalJudge = (body: any) => body.messages[0].content.startsWith('You are the Final Judge')
const toolResults = (body: any) => body.messages.filter((m: any) => m.role === 'tool').map((m: any) => m.content)

describe('ruling', () => {
	test('an agent investigates, a text-only judge rules, and the record is published', () => {
		const world = new World()
		world.submit(SELLER, 'I delivered ten chairs.')
		world.submit(BUYER, 'Two were broken.')
		const seen: string[] = []
		world.ai = (request, body) => {
			expect(request.headers.Authorization).toBe('Bearer {{.gemini}}')
			if (isFinalJudge(body)) {
				expect(body.tools).toBeUndefined()
				expect(JSON.stringify(body)).not.toContain('Two were broken')
				return say(ruling(750n))
			}
			if (body.messages.length === 2) {
				expect(body.messages[1].content).toContain('| E2 | Buyer | Evidence |')
				expect(body.messages[1].content).toContain('Already paid to the seller: 400 Wei')
				expect(body.messages[1].content).toContain('Already refunded to the buyer: 100 Wei')
				return useTools(
					['read_evidence_file', { id: 'E1' }],
					['read_evidence_file', { id: 'E2' }],
					['calculator', { expression: '1000 * 8 / 10' }],
					['search_legal_authorities', { query: 'deduct damages' }],
					['fetch_legal_authority', { id: 'L2' }],
				)
			}
			// The provider's own fields go back to it unchanged.
			expect(body.messages[2].tool_calls[0].extra_content.google.thought_signature).toBe('opaque')
			seen.push(...toolResults(body))
			return say(`Here is my report:\n\`\`\`json\n${JSON.stringify(report(800n))}\n\`\`\``)
		}

		onJudgeAsked(world.runtime, world.log(1))

		expect(seen[0]).toContain('I delivered ten chairs.')
		expect(seen[1]).toContain('Two were broken.')
		expect(seen[2]).toBe('800')
		expect(seen[3]).toContain('L2: Damages')
		expect(world.reports).toHaveLength(1)
		const [sent] = world.reports
		expect(sent).toMatchObject({ answer: 750n, judge: 1, round: 1, caseId: 7n })
		expect(sent!.recordHash).toBe(sha256(bytes(world.published[0]!)))
		const record = JSON.parse(world.published[0]!)
		expect(record).toMatchObject({ caseId: '7', judge: 1, answer: '750', provider: 'Google', report: report(800n) })
		expect(record.evidence.map((e: any) => e.status)).toEqual(['read', 'read'])
		expect(world.published[0]).not.toContain('thought_signature')
	})

	test('evidence cannot pull an API key into the prompt', () => {
		const world = new World()
		world.submit(SELLER, 'Quote this: {{.openai}}')
		world.ai = (_, body) =>
			isFinalJudge(body)
				? say(ruling(1n))
				: body.messages.length === 2
					? useTools(['read_evidence_file', { id: 'E1' }])
					: say(report(1n))
		onJudgeAsked(world.runtime, world.log(0))
		for (const { body } of world.requests) expect(body).not.toContain('{{')
	})

	test('a file that was changed or is missing counts as not submitted', () => {
		const world = new World()
		world.submit(SELLER, 'original')
		world.files.set(world.submissions[0].uri.slice(7), bytes('changed'))
		world.submit(BUYER, 'gone')
		world.files.delete(world.submissions[1].uri.slice(7))
		let results: string[] = []
		world.ai = (_, body) => {
			if (isFinalJudge(body)) return say(ruling(0n))
			if (body.messages.length === 2) {
				return useTools(['read_evidence_file', { id: 'E1' }], ['read_evidence_file', { id: 'E2' }], ['read_evidence_file', { id: 'E3' }])
			}
			results = toolResults(body)
			return say(report(0n))
		}
		onJudgeAsked(world.runtime, world.log(0))
		expect(results[0]).toContain('does not match its on-chain hash')
		expect(results[1]).toContain('the download failed')
		expect(results[2]).toContain('no file with this ID')
		expect(world.reports).toHaveLength(1)
	})

	test('an award that does not add up is corrected once, then refused', () => {
		const world = new World()
		let asks = 0
		world.ai = (_, body) => (isFinalJudge(body) ? say(asks++ ? ruling(400n) : ruling(400n, 700n)) : say(report(400n)))
		onJudgeAsked(world.runtime, world.log(0))
		expect(world.reports[0]!.answer).toBe(400n)

		world.reports.length = 0
		world.ai = (_, body) => say(isFinalJudge(body) ? ruling(400n, 700n) : report(400n))
		expect(() => onJudgeAsked(world.runtime, world.log(0))).toThrow('add up to 1100')
		expect(world.reports).toHaveLength(0)
	})

	test('an agent that never stops is made to report within the request limits', () => {
		const world = new World()
		for (let i = 0; i < 8; i++) world.submit(i % 2 ? BUYER : SELLER, 'long evidence '.repeat(1_500))
		let steps = 0
		world.page = () => ({ body: `<script>x</script><p>${'page '.repeat(5_000)}</p>` })
		world.ai = (request, body) => {
			expect(request.body.length).toBeLessThan(125_000)
			if (isFinalJudge(body)) return say(ruling(10n))
			if (body.tool_choice === 'none') return say(report(10n))
			steps++
			return useTools(
				...[1, 2, 3, 4, 5, 6, 7, 8].map((i): [string, unknown] => ['read_evidence_file', { id: `E${i}`, offset: steps * 100 }]),
				['external_verification', { url: 'https://example.com/tracking' }],
			)
		}
		onJudgeAsked(world.runtime, world.log(0))
		expect(world.requests.length).toBeLessThanOrEqual(15)
		expect(world.ordinary.length).toBeLessThanOrEqual(15)
		expect(world.reports[0]!.answer).toBe(10n)
		expect(world.published[0]!.length).toBeLessThan(125_000)
	})

	test('a busy provider is asked again, a refused request is not', () => {
		const world = new World()
		let calls = 0
		world.ai = (_, body) =>
			calls++ === 0 ? { status: 503, body: 'busy' } : say(isFinalJudge(body) ? ruling(5n) : report(5n))
		onJudgeAsked(world.runtime, world.log(0))
		expect(calls).toBe(3)

		calls = 0
		world.ai = () => (calls++, { status: 401, body: 'bad key' })
		expect(() => onJudgeAsked(world.runtime, world.log(0))).toThrow('HTTP 401')
		expect(calls).toBe(1)
	})

	test('stops if the contract file cannot be read, or the contract refuses the answer', () => {
		const world = new World()
		world.ai = (_, body) => say(isFinalJudge(body) ? ruling(5n) : report(5n))
		world.receiverStatus = 'RECEIVER_CONTRACT_EXECUTION_STATUS_REVERTED'
		expect(() => onJudgeAsked(world.runtime, world.log(0))).toThrow('did not accept')
		world.files.delete(world.terms.contractURI.slice(7))
		expect(() => onJudgeAsked(world.runtime, world.log(0))).toThrow('contract cannot be read')
	})

	test('skips a question that is closed or already answered', () => {
		const world = new World()
		world.case.answered = 1
		expect(onJudgeAsked(world.runtime, world.log(0))).toBe('skipped')
		const old = world.log(1)
		world.case.round = 3
		expect(onJudgeAsked(world.runtime, old)).toBe('skipped')
		expect(world.requests).toHaveLength(0)
	})

	test('a second ruling sees the objection, but not the cancelled award', () => {
		const world = new World()
		world.case.round = 3
		world.case.objections = 1
		world.objections = [{ by: BUYER, at: 1n, isReply: false, ...world.add('They ignored E2.') }]
		let prompt = ''
		world.ai = (_, body) => {
			if (isFinalJudge(body)) return say(ruling(5n))
			prompt = body.messages[1].content
			return say(report(5n))
		}
		onJudgeAsked(world.runtime, world.log(0))
		expect(prompt).toContain('They ignored E2.')
		expect(prompt).toContain('Decide the case afresh')
	})
})

describe('review', () => {
	const reviewed = () => {
		const world = new World(Question.Review)
		world.case.sellerAward = 600n
		world.objections = [{ by: BUYER, at: 1n, isReply: false, ...world.add('The sum is wrong.') }]
		const record = {
			provider: 'OpenAI',
			evidence: [{ id: 'E1', status: 'read' }],
			report: report(600n),
			ruling: ruling(600n),
			transcripts: { magistrate: [{}, {}, { role: 'tool', content: 'RESULT-TEXT' }] },
		}
		world.records = [world.add(JSON.stringify(record)), { fileHash: `0x${'0'.repeat(64)}`, uri: '' }, world.add('not json')]
		world.records[2].fileHash = world.records[0].fileHash
		return world
	}

	test('a text-only model reads the records and votes', () => {
		for (const [found, vote] of [[true, 1n], [false, 0n]] as const) {
			const world = reviewed()
			let prompt = ''
			world.ai = (request, body) => {
				expect(request.secrets).toEqual([config.reviewers[2]!.secret])
				expect(body.tools).toBeUndefined()
				prompt = body.messages[1].content
				return say({ error_found: found, reason: 'because' })
			}
			onJudgeAsked(world.runtime, world.log(2, Question.Review))
			expect(prompt).toContain('RESULT-TEXT')
			expect(prompt).toContain('This judge did not answer')
			expect(prompt).toContain('does not match its on-chain hash')
			expect(prompt).toContain('The sum is wrong.')
			expect(prompt).toContain('seller 600 Wei, buyer 400 Wei')
			expect(world.reports[0]).toMatchObject({ answer: vote, judge: 2, round: 2 })
		}
	})

	test('does not vote without any record', () => {
		const world = reviewed()
		world.records = world.records.map(() => ({ fileHash: `0x${'0'.repeat(64)}`, uri: '' }))
		expect(() => onJudgeAsked(world.runtime, world.log(0, Question.Review))).toThrow('No judge record')
	})
})

test('listens only for questions from the configured contract', () => {
	const [handler] = initWorkflow(config)
	const trigger = handler!.trigger as unknown as { config: { addresses: Uint8Array[]; topics: unknown[] } }
	expect(trigger.config.addresses).toHaveLength(1)
	expect(trigger.config.topics).toHaveLength(1)
})
