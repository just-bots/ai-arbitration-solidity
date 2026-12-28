import {
	blockNumber,
	bytesToHex,
	encodeCallMsg,
	EVMClient,
	getNetwork,
	prepareReportRequest,
	protoBigIntToBigint,
	type EVMLog,
	type Runtime,
	TxStatus,
} from '@chainlink/cre-sdk'
import {
	type Address,
	decodeEventLog,
	decodeFunctionResult,
	encodeAbiParameters,
	encodeFunctionData,
	type Hex,
	parseAbi,
	zeroAddress,
} from 'viem'
import type { Config } from './config'

/** The parts of contracts/Arbitration.sol this workflow uses. A test compares them with the compiled contract. */
export const arbitrationAbi = parseAbi([
	'struct Windows { uint32 response; uint32 evidence; uint32 reply; uint32 objection; uint32 judging; uint32 timeout; }',
	'struct Terms { address seller; address buyer; uint256 escrow; bytes32 contractHash; string contractURI; bytes32 legalRulesHash; string legalRulesURI; bytes32 workflowId; uint16 fallbackSellerBps; uint8 maxObjections; Windows windows; }',
	'struct Case { uint8 status; bool sellerAccepted; bool buyerAccepted; bool feesHeld; uint8 objections; uint8 answered; uint8 retries; uint32 round; uint64 requestedAt; uint64 disputedAt; uint64 feeDueSince; uint64 askedAt; uint64 lastAskedAt; uint64 decidedAt; address requester; uint256 requestAmount; uint256 balance; uint256 paidToSeller; uint256 sellerAward; uint256[3] answers; }',
	'struct Submission { address by; uint64 at; bool isReply; bytes32 fileHash; string uri; }',
	'struct Record { bytes32 fileHash; string uri; }',
	'event JudgeAsked(uint256 indexed caseId, uint32 indexed round, uint8 indexed judge, uint8 question)',
	'function getTerms(uint256 caseId) view returns (Terms)',
	'function getCase(uint256 caseId) view returns (Case)',
	'function getSubmissions(uint256 caseId) view returns (Submission[])',
	'function getObjections(uint256 caseId) view returns (Submission[])',
	'function getRecords(uint256 caseId, uint32 round) view returns (Record[3])',
])

/** Matches the contract's Report struct. */
export const reportParameters = [
	{
		type: 'tuple',
		components: [
			{ name: 'chainId', type: 'uint256' },
			{ name: 'target', type: 'address' },
			{ name: 'caseId', type: 'uint256' },
			{ name: 'round', type: 'uint32' },
			{ name: 'judge', type: 'uint8' },
			{ name: 'answer', type: 'uint256' },
			{ name: 'recordHash', type: 'bytes32' },
			{ name: 'recordURI', type: 'string' },
		],
	},
] as const

export const Status = { Processing: 8, UnderReview: 10 } as const
export const Question = { Ruling: 0, Review: 1 } as const

export type Asked = { caseId: bigint; round: number; judge: number; question: number }
export type Terms = ReturnType<Arbitration['terms']>
export type Case = ReturnType<Arbitration['case']>
export type Submission = ReturnType<Arbitration['submissions']>[number]

export const network = (config: Config) => {
	const found = getNetwork({
		chainFamily: 'evm',
		chainSelectorName: config.chainSelectorName,
		isTestnet: config.isTestnet,
	})
	if (!found) throw new Error(`Unknown network ${config.chainSelectorName}`)
	return found
}

export const decodeAsked = (log: EVMLog): Asked => {
	const topics = log.topics.map((t) => bytesToHex(t)) as [Hex, ...Hex[]]
	return decodeEventLog({ abi: arbitrationAbi, eventName: 'JudgeAsked', data: bytesToHex(log.data), topics }).args
}

export class Arbitration {
	private readonly client: EVMClient
	private readonly address: Address
	private readonly block: ReturnType<typeof blockNumber>
	readonly chainId: bigint

	/** Reads the contract as it was in the block of the question, so every node sees the same case. */
	constructor(
		private readonly runtime: Runtime<Config>,
		log: EVMLog,
	) {
		const { chainSelector, chainId } = network(runtime.config)
		if (!log.blockNumber) throw new Error('The event has no block number')
		this.client = new EVMClient(chainSelector.selector)
		this.chainId = BigInt(chainId)
		this.address = runtime.config.contractAddress as Address
		this.block = blockNumber(protoBigIntToBigint(log.blockNumber))
	}

	terms(caseId: bigint) {
		const data = this.call(encodeFunctionData({ abi: arbitrationAbi, functionName: 'getTerms', args: [caseId] }))
		return decodeFunctionResult({ abi: arbitrationAbi, functionName: 'getTerms', data })
	}

	case(caseId: bigint) {
		const data = this.call(encodeFunctionData({ abi: arbitrationAbi, functionName: 'getCase', args: [caseId] }))
		return decodeFunctionResult({ abi: arbitrationAbi, functionName: 'getCase', data })
	}

	submissions(caseId: bigint) {
		const data = this.call(encodeFunctionData({ abi: arbitrationAbi, functionName: 'getSubmissions', args: [caseId] }))
		return decodeFunctionResult({ abi: arbitrationAbi, functionName: 'getSubmissions', data })
	}

	objections(caseId: bigint) {
		const data = this.call(encodeFunctionData({ abi: arbitrationAbi, functionName: 'getObjections', args: [caseId] }))
		return decodeFunctionResult({ abi: arbitrationAbi, functionName: 'getObjections', data })
	}

	records(caseId: bigint, round: number) {
		const data = this.call(
			encodeFunctionData({ abi: arbitrationAbi, functionName: 'getRecords', args: [caseId, round] }),
		)
		return decodeFunctionResult({ abi: arbitrationAbi, functionName: 'getRecords', data })
	}

	/** Signs the answer with the oracle network and sends it through Chainlink's forwarder. */
	deliver(asked: Asked, answer: bigint, record: { hash: Hex; uri: string }): Hex {
		const payload = encodeAbiParameters(reportParameters, [
			{
				chainId: this.chainId,
				target: this.address,
				caseId: asked.caseId,
				round: asked.round,
				judge: asked.judge,
				answer,
				recordHash: record.hash,
				recordURI: record.uri,
			},
		])
		const report = this.runtime.report(prepareReportRequest(payload)).result()
		const reply = this.client
			.writeReport(this.runtime, {
				receiver: this.address,
				report,
				gasConfig: { gasLimit: this.runtime.config.reportGasLimit },
			})
			.result()
		// The forwarder's transaction can succeed even when the contract refuses the report.
		if (reply.txStatus !== TxStatus.SUCCESS || reply.receiverContractExecutionStatus) {
			throw new Error(`The contract did not accept the answer: ${reply.errorMessage || 'refused'}`)
		}
		return bytesToHex(reply.txHash ?? new Uint8Array(32))
	}

	private call(data: Hex): Hex {
		const reply = this.client
			.callContract(this.runtime, {
				call: encodeCallMsg({ from: zeroAddress, to: this.address, data }),
				blockNumber: this.block,
			})
			.result()
		return bytesToHex(reply.data)
	}
}
