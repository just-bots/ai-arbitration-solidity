import { z } from 'zod'
import { chat, type Message, parseAnswer, type ToolCall } from './ai'
import { calculate } from './calculator'
import type { Judge } from './config'
import type { Submission } from './contract'
import { type Authority, searchLibrary } from './legal'
import { byteLength, type FileResult, type Net } from './net'
import { fence, MAGISTRATE } from './prompts'

const MAX_STEPS = 8
const MAX_PAGES = 3
/** Requests kept back for the final judge (2) and for publishing the record (1). */
const RESERVED_REQUESTS = 3
/** After this many seconds the agent must write its report. */
const INVESTIGATE_UNTIL = 120
const REPORT_UNTIL = 200
/** Characters of a file returned per call. */
const PART = 8_000
/** CRE's request limit is 125 KB, and the last steps need room too. */
const MAX_CONVERSATION = 85_000

const weiString = z.string().regex(/^\d{1,40}$/, 'must be a whole Wei amount in a string')

const reportSchema = z.object({
	summary: z.string(),
	facts: z.array(z.string()),
	contradictions: z.array(z.string()),
	unsubstantiated_claims: z.array(z.string()),
	applicable_legal_authorities: z.array(z.string()),
	reasoning: z.string(),
	recommended_buyer_payout: weiString,
	recommended_seller_payout: weiString,
})

export type MagistrateReport = z.infer<typeof reportSchema>

const tool = (name: string, description: string, properties: Record<string, unknown>, required: string[]) => ({
	type: 'function',
	function: { name, description, parameters: { type: 'object', properties, required } },
})
const text = (description: string) => ({ type: 'string', description })

export const TOOLS = [
	tool(
		'read_evidence_file',
		`Reads up to ${PART} characters of a submitted file. The ID "contract" reads the contract.`,
		{ id: text('File ID from the evidence table, such as E1, or "contract"'), offset: { type: 'integer', description: 'Where to start. Default 0.' } },
		['id'],
	),
	tool(
		'calculator',
		'Evaluates arithmetic exactly, such as "1000 * 15 / 100". Supports + - * / and brackets.',
		{ expression: text('The expression') },
		['expression'],
	),
	tool(
		'search_legal_authorities',
		'Keyword search of the legal library both parties agreed to.',
		{ query: text('Keywords, such as "buyer rejection non-conforming goods"') },
		['query'],
	),
	tool(
		'fetch_legal_authority',
		'Returns the full text of one legal authority.',
		{ id: text('Authority ID from a search result, such as L3') },
		['id'],
	),
	tool(
		'external_verification',
		`Opens a public web page and returns its text. Limited to ${MAX_PAGES} pages per case.`,
		{ url: text('A full https:// address') },
		['url'],
	),
]

/** Visible text of a web page. */
const pageText = (html: string) =>
	html
		.replace(/<(script|style|noscript)\b[\s\S]*?<\/\1\s*>/gi, ' ')
		.replace(/<[^>]*>/g, ' ')
		.replace(/\s+/g, ' ')
		.trim()

type Materials = { contract: string; library: Authority[]; submissions: readonly Submission[] }

/** Runs the tools the agent asks for. A failed tool returns a message, so that it cannot stop the case. */
export class Toolbox {
	readonly files: Record<string, FileResult> = {}
	private pages = 0

	constructor(
		private readonly net: Net,
		private readonly materials: Materials,
	) {}

	run(call: ToolCall): string {
		try {
			const input = JSON.parse(call.function.arguments || '{}')
			switch (call.function.name) {
				case 'read_evidence_file':
					return this.read(String(input.id), Number(input.offset ?? 0))
				case 'calculator':
					return calculate(String(input.expression))
				case 'search_legal_authorities':
					return this.search(String(input.query))
				case 'fetch_legal_authority':
					return this.authority(String(input.id))
				case 'external_verification':
					return this.page(String(input.url))
				default:
					return 'Error: there is no such tool.'
			}
		} catch (error) {
			return `Error: ${error instanceof Error ? error.message : 'the tool failed'}.`
		}
	}

	private read(id: string, offset: number) {
		if (!Number.isInteger(offset) || offset < 0) return 'Error: offset must be a whole number.'
		const file = id.toLowerCase() === 'contract' ? { ok: true as const, text: this.materials.contract } : this.evidence(id)
		if (!file) return 'Error: there is no file with this ID.'
		if (!file.ok) return `File ${id} is unavailable: ${file.reason}. It counts as not submitted.`
		const end = Math.min(offset + PART, file.text.length)
		const rest = end < file.text.length ? ` More follows: call again with offset ${end}.` : ' This is the end of the file.'
		return `Characters ${offset} to ${end} of ${file.text.length}.${rest}\n${fence('', file.text.slice(offset, end))}`
	}

	private evidence(id: string): FileResult | undefined {
		const key = id.toUpperCase()
		const submission = /^E[1-9]\d*$/.test(key) ? this.materials.submissions[Number(key.slice(1)) - 1] : undefined
		if (!submission) return undefined
		this.files[key] ??= this.net.smallFile(submission.uri, submission.fileHash)
		return this.files[key]
	}

	private search(query: string) {
		const found = searchLibrary(this.materials.library, query, 5)
		if (!found.length) return 'No matching legal authorities.'
		return found.map(({ id, title, text }) => `### ${id}: ${title}\n${text.slice(0, 700)}`).join('\n\n')
	}

	private authority(id: string) {
		const found = this.materials.library.find((authority) => authority.id === id.toUpperCase())
		return found ? `### ${found.id}: ${found.title}\n${found.text.slice(0, PART)}` : 'Error: there is no authority with this ID.'
	}

	private page(url: string) {
		if (this.pages >= MAX_PAGES || this.net.confidentialLeft() <= RESERVED_REQUESTS + 1) {
			return 'Error: no more web pages can be opened in this case.'
		}
		this.pages++
		const page = this.net.page(url)
		return page.ok ? fence('', pageText(page.text).slice(0, 4_000)) : `Error: ${page.reason}.`
	}
}

/** An AI agent investigates the case step by step, then writes a report. */
export const investigate = (net: Net, judge: Judge, prompt: string, toolbox: Toolbox, balance: bigint) => {
	const messages: Message[] = [
		{ role: 'system', content: MAGISTRATE },
		{ role: 'user', content: prompt },
	]
	const size = () => byteLength(JSON.stringify(messages))

	for (let step = 1; step <= MAX_STEPS; step++) {
		const last =
			step === MAX_STEPS ||
			net.confidentialLeft() <= RESERVED_REQUESTS + 1 ||
			net.elapsed() > INVESTIGATE_UNTIL ||
			size() > MAX_CONVERSATION
		if (last) {
			messages.push({ role: 'user', content: 'No more tools can be used. Write the final JSON report now.' })
		}
		const answer = chat(net, judge, judge.magistrate, messages, {
			tools: { list: TOOLS, choice: last ? 'none' : 'auto' },
			deadline: REPORT_UNTIL,
		})
		messages.push(answer)

		if (answer.tool_calls?.length && !last) {
			for (const call of answer.tool_calls) {
				const content =
					size() > MAX_CONVERSATION ? 'Error: the reading limit for this case is reached.' : toolbox.run(call)
				messages.push({ role: 'tool', tool_call_id: call.id, content })
			}
			continue
		}
		try {
			const report = parseAnswer(reportSchema, answer.content)
			const total = BigInt(report.recommended_buyer_payout) + BigInt(report.recommended_seller_payout)
			if (total !== balance) throw new Error(`the payouts add up to ${total}, not to the balance of ${balance}`)
			return { report, messages }
		} catch (error) {
			if (last) throw error
			messages.push({ role: 'user', content: `Your report was not usable: ${(error as Error).message}. Correct it.` })
		}
	}
	throw new Error('The magistrate did not finish its report')
}
