import { cre, EVMClient, type EVMLog, logTriggerConfig, type Runtime } from '@chainlink/cre-sdk'
import { type Hex, toEventSelector } from 'viem'
import type { Config } from './config'
import { Arbitration, decodeAsked, network, Question, Status } from './contract'
import { Net } from './net'
import { buildRecord } from './record'
import { makeReview } from './review'
import { makeRuling } from './ruling'

/** The contract emits one JudgeAsked event per judge, so each judge gets its own run. */
export const onJudgeAsked = (runtime: Runtime<Config>, log: EVMLog) => {
	const asked = decodeAsked(log)
	const net = new Net(runtime)
	const arbitration = new Arbitration(runtime, log)
	const c = arbitration.case(asked.caseId)
	const reviewing = asked.question === Question.Review

	if (c.round !== asked.round || c.status !== (reviewing ? Status.UnderReview : Status.Processing)) {
		runtime.log('This question is no longer open')
		return 'skipped'
	}
	if ((c.answered >> asked.judge) & 1) {
		runtime.log('This question already has an answer')
		return 'skipped'
	}

	const terms = arbitration.terms(asked.caseId)
	const judge = runtime.config.judges[asked.judge]
	const reviewer = runtime.config.reviewers[asked.judge]
	if (!judge || !reviewer) throw new Error(`There is no judge ${asked.judge}`)
	runtime.log(
		`Case ${asked.caseId}, round ${asked.round}: ${reviewing ? `review by ${reviewer.name}` : `ruling by ${judge.name}`}`,
	)

	const { answer, record } = reviewing
		? makeReview(net, arbitration, asked, reviewer, terms, c)
		: makeRuling(net, arbitration, asked, judge, terms, c)

	const text = buildRecord({
		version: 1,
		chainId: `${arbitration.chainId}`,
		contract: runtime.config.contractAddress,
		caseId: `${asked.caseId}`,
		round: asked.round,
		judge: asked.judge,
		question: reviewing ? 'review' : 'ruling',
		answer: `${answer}`,
		...record,
	})
	const published = net.publish(`case-${asked.caseId}-round-${asked.round}-judge-${asked.judge}.json`, text)
	runtime.log(`Record: ${published.uri}`)

	const transaction = arbitration.deliver(asked, answer, published)
	runtime.log(`Answer ${answer} delivered in ${transaction}`)
	return transaction
}

const JUDGE_ASKED = toEventSelector('JudgeAsked(uint256,uint32,uint8,uint8)')

export const initWorkflow = (config: Config) => {
	const evm = new EVMClient(network(config).chainSelector.selector)
	const trigger = evm.logTrigger(
		logTriggerConfig({
			addresses: [config.contractAddress as Hex],
			topics: [[JUDGE_ASKED]],
			confidence: config.confidence,
		}),
	)
	return [cre.handler(trigger, onJudgeAsked)]
}
