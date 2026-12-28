import { ConfidentialHttpMock, EvmMock, HttpActionsMock, newTestRuntime } from '@chainlink/cre-sdk/test'
import type { EVMLog } from '@chainlink/cre-sdk'
import {
	type Address,
	decodeAbiParameters,
	decodeFunctionData,
	encodeAbiParameters,
	encodeEventTopics,
	encodeFunctionResult,
	type Hex,
	hexToBytes,
	sha256,
	toHex,
} from 'viem'
import simulation from '../config.simulation.json'
import { type Config, configSchema } from '../src/config'
import { arbitrationAbi, network, Question, reportParameters, Status } from '../src/contract'

export const config: Config = configSchema.parse({
	...simulation,
	contractAddress: '0x00000000000000000000000000000000000000A1',
})
export const SELLER: Address = '0x0000000000000000000000000000000000000001'
export const BUYER: Address = '0x0000000000000000000000000000000000000002'
const ZERO = '0x0000000000000000000000000000000000000000000000000000000000000000' as const
export const BALANCE = 1000n

export const bytes = (text: string) => new TextEncoder().encode(text)
const base64 = (data: Uint8Array) => Buffer.from(data).toString('base64')

export type Request = { url: string; body: string; headers: Record<string, string>; secrets: string[] }
type Reply = { status?: number; body: string }

/** A case, a small IPFS and scripted AI providers, all behind the SDK's own mocks. */
export class World {
	readonly files = new Map<string, Uint8Array>()
	readonly requests: Request[] = []
	readonly ordinary: string[] = []
	readonly reports: { answer: bigint; judge: number; round: number; recordHash: Hex; recordURI: string }[] = []
	readonly published: string[] = []
	ai: (request: Request, body: any) => Reply = () => ({ body: '{}' })
	page: (url: string) => Reply = () => ({ status: 404, body: '' })
	receiverStatus = 'RECEIVER_CONTRACT_EXECUTION_STATUS_SUCCESS' as const as string

	case: any
	terms: any
	submissions: any[] = []
	objections: any[] = []
	records: any[] = [0, 1, 2].map(() => ({ fileHash: ZERO, uri: '' }))

	readonly runtime = newTestRuntime<Config>(null, {}, config)

	constructor(question: number = Question.Ruling) {
		const contract = this.add('Seller delivers 10 chairs for 1000 Wei.')
		const rules = this.add('# Rules\n\n## Rejection\nThe buyer may reject goods.\n\n## Damages\nThe buyer may deduct damages.')
		this.terms = {
			seller: SELLER,
			buyer: BUYER,
			escrow: 1500n,
			contractHash: contract.fileHash,
			contractURI: contract.uri,
			legalRulesHash: rules.fileHash,
			legalRulesURI: rules.uri,
			workflowId: ZERO,
			fallbackSellerBps: 5000,
			maxObjections: 1,
			windows: { response: 1, evidence: 1, reply: 1, objection: 1, judging: 1, timeout: 2 },
		}
		const reviewing = question === Question.Review
		this.case = {
			status: reviewing ? Status.UnderReview : Status.Processing,
			sellerAccepted: true,
			buyerAccepted: true,
			feesHeld: true,
			objections: reviewing ? 1 : 0,
			answered: 0,
			retries: 0,
			round: reviewing ? 2 : 1,
			requestedAt: 1_800_000_000n,
			disputedAt: 1_800_000_000n,
			feeDueSince: 0n,
			askedAt: 1_800_000_000n,
			lastAskedAt: 1_800_000_000n,
			decidedAt: 0n,
			requester: SELLER,
			requestAmount: BALANCE,
			balance: BALANCE,
			paidToSeller: 400n,
			sellerAward: 0n,
			answers: [0n, 0n, 0n],
		}
		this.mockChain()
		this.mockWeb()
	}

	/** Puts a file on the fake IPFS and returns what the contract would store for it. */
	add(content: string | Uint8Array) {
		const data = typeof content === 'string' ? bytes(content) : content
		const cid = `b${sha256(data).slice(2, 60)}`
		this.files.set(cid, data)
		return { fileHash: sha256(data), uri: `ipfs://${cid}` }
	}

	submit(by: Address, content: string | Uint8Array, isReply = false) {
		this.submissions.push({ by, at: 1_800_000_000n, isReply, ...this.add(content) })
	}

	log(judge = 0, question: number = Question.Ruling): EVMLog {
		const topics = encodeEventTopics({
			abi: arbitrationAbi,
			eventName: 'JudgeAsked',
			args: { caseId: 7n, round: this.case.round, judge },
		})
		return {
			topics: topics.map((topic) => hexToBytes(topic as Hex)),
			data: hexToBytes(encodeAbiParameters([{ type: 'uint8' }], [question])),
			blockNumber: { absVal: new Uint8Array([100]), sign: 1n },
		} as unknown as EVMLog
	}

	private mockChain() {
		const evm = EvmMock.testInstance(network(config).chainSelector.selector)
		evm.callContract = (input) => {
			const { functionName, args } = decodeFunctionData({ abi: arbitrationAbi, data: toHex(input.call!.data) })
			const results = {
				getTerms: this.terms,
				getCase: this.case,
				getSubmissions: this.submissions,
				getObjections: this.objections,
				getRecords: args[1] === this.case.round - 1 ? this.records : [],
			}
			const data = encodeFunctionResult({ abi: arbitrationAbi, functionName, result: results[functionName] } as never)
			return { data: base64(hexToBytes(data)) }
		}
		evm.writeReport = (input) => {
			// The signed report starts with CRE's metadata header.
			const [report] = decodeAbiParameters(reportParameters, toHex(input.report!.rawReport.slice(109)))
			this.reports.push(report)
			return {
				txStatus: 'TX_STATUS_SUCCESS',
				receiverContractExecutionStatus: this.receiverStatus as never,
				txHash: base64(new Uint8Array(32).fill(1)),
			}
		}
	}

	private mockWeb() {
		const file = (url: string) => this.files.get(url.split('/ipfs/')[1] ?? '')
		ConfidentialHttpMock.testInstance().sendRequest = (input) => {
			const http = input.request!
			const request: Request = {
				url: http.url,
				body: http.body.case === 'bodyString' ? http.body.value : '',
				headers: Object.fromEntries(Object.entries(http.multiHeaders).map(([k, v]) => [k, v.values.join()])),
				secrets: input.vaultDonSecrets.map((s) => s.key),
			}
			this.requests.push(request)
			const reply = (status: number, body: string | Uint8Array) => ({
				statusCode: status,
				body: base64(typeof body === 'string' ? bytes(body) : body),
			})
			if (http.url.includes('/ipfs/')) {
				const found = file(http.url)
				return found ? reply(200, found) : reply(404, '')
			}
			if (http.url === config.publisher.url) {
				const text = request.body.split('\r\n\r\n')[2]!.split('\r\n--')[0]!
				this.published.push(text)
				return reply(200, JSON.stringify({ data: { cid: this.add(text).uri.slice(7) } }))
			}
			if (request.secrets.length) {
				const { status = 200, body } = this.ai(request, JSON.parse(request.body))
				return reply(status, body)
			}
			const { status = 200, body } = this.page(http.url)
			return reply(status, body)
		}
		HttpActionsMock.testInstance().sendRequest = (input) => {
			this.ordinary.push(input.url)
			const found = file(input.url)
			return found ? { statusCode: 200, body: base64(found) } : { statusCode: 404, body: '' }
		}
	}
}

export const say = (content: unknown): Reply => ({
	body: JSON.stringify({
		choices: [{ message: { role: 'assistant', content: typeof content === 'string' ? content : JSON.stringify(content) } }],
	}),
})

export const useTools = (...calls: [name: string, input: unknown][]): Reply => ({
	body: JSON.stringify({
		choices: [
			{
				message: {
					role: 'assistant',
					content: null,
					tool_calls: calls.map(([name, input], i) => ({
						id: `call-${i}`,
						type: 'function',
						function: { name, arguments: JSON.stringify(input) },
						extra_content: { google: { thought_signature: 'opaque' } },
					})),
				},
			},
		],
	}),
})

export const report = (seller: bigint, buyer = BALANCE - seller) => ({
	summary: 's',
	facts: ['f (E1)'],
	contradictions: [],
	unsubstantiated_claims: [],
	applicable_legal_authorities: ['L1'],
	reasoning: 'r',
	recommended_buyer_payout: `${buyer}`,
	recommended_seller_payout: `${seller}`,
})

export const ruling = (seller: bigint, buyer = BALANCE - seller) => ({
	decision: 'd',
	rationale: 'r',
	buyer_award: `${buyer}`,
	seller_award: `${seller}`,
})
