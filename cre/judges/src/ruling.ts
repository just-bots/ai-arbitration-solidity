import { z } from 'zod'
import { askForJson, type Message, parseAnswer } from './ai'
import type { Judge } from './config'
import type { Arbitration, Asked, Case, Terms } from './contract'
import { parseLibrary } from './legal'
import { investigate, type MagistrateReport, Toolbox } from './magistrate'
import type { Net } from './net'
import { caseFacts, evidenceTable, fence, FINAL_JUDGE } from './prompts'
import { transcript } from './record'

/** Characters of the contract given to the agent at the start. It can read the rest with a tool. */
const CONTRACT_PREVIEW = 20_000
const RULING_UNTIL = 265

const rulingSchema = z.object({
	decision: z.string().min(1),
	rationale: z.string().min(1),
	buyer_award: z.string().regex(/^\d{1,40}$/, 'must be a whole Wei amount in a string'),
	seller_award: z.string().regex(/^\d{1,40}$/, 'must be a whole Wei amount in a string'),
})

const rule = (net: Net, judge: Judge, report: MagistrateReport, balance: bigint) => {
	const messages: Message[] = [
		{ role: 'system', content: FINAL_JUDGE },
		{ role: 'user', content: `Escrow balance: ${balance} Wei\n\nMagistrate report:\n${JSON.stringify(report)}` },
	]
	const ruling = askForJson(net, judge, judge.finalJudge, messages, RULING_UNTIL, (content) => {
		const answer = parseAnswer(rulingSchema, content)
		const total = BigInt(answer.buyer_award) + BigInt(answer.seller_award)
		if (total !== balance) throw new Error(`the awards add up to ${total}, not to the balance of ${balance}`)
		return answer
	})
	return { ruling, messages }
}

/** One judge's full process: an agent investigates, then a text-only model rules on its report. */
export const makeRuling = (net: Net, arbitration: Arbitration, asked: Asked, judge: Judge, terms: Terms, c: Case) => {
	const contract = net.largeFile(terms.contractURI, terms.contractHash)
	if (!contract.ok) throw new Error(`The contract cannot be read: ${contract.reason}`)
	const rules = net.largeFile(terms.legalRulesURI, terms.legalRulesHash)
	if (!rules.ok) throw new Error(`The legal library cannot be read: ${rules.reason}`)

	const submissions = arbitration.submissions(asked.caseId)
	const toolbox = new Toolbox(net, { contract: contract.text, library: parseLibrary(rules.text), submissions })

	const preview = contract.text.slice(0, CONTRACT_PREVIEW)
	const more =
		contract.text.length > CONTRACT_PREVIEW
			? `\n\nThe contract continues. Read the rest with read_evidence_file, ID "contract", offset ${CONTRACT_PREVIEW}.`
			: ''
	const sections = [
		caseFacts(asked.caseId, terms, c),
		`## Evidence\n\n${evidenceTable(terms, submissions)}`,
		`## Contract\n\n${fence('', preview)}${more}`,
	]
	// A new ruling after a successful objection. The first award is left out, so that it cannot anchor this one.
	const objection = arbitration.objections(asked.caseId).at(-1)
	if (objection) {
		const file = net.smallFile(objection.uri, objection.fileHash)
		sections.push(
			'## Earlier ruling\n\nAn earlier ruling was cancelled because reviewers found a procedural or logical error. ' +
				'Decide the case afresh. The objection below is one party’s argument, not evidence.\n\n' +
				(file.ok ? fence('', file.text.slice(0, 8_000)) : '_The objection is no longer available._'),
		)
	}

	const magistrate = investigate(net, judge, sections.join('\n\n'), toolbox, c.balance)
	const final = rule(net, judge, magistrate.report, c.balance)

	return {
		answer: BigInt(final.ruling.seller_award),
		record: {
			provider: judge.name,
			models: { magistrate: judge.magistrate, finalJudge: judge.finalJudge },
			evidence: submissions.map((s, i) => {
				const file = toolbox.files[`E${i + 1}`]
				return { id: `E${i + 1}`, uri: s.uri, sha256: s.fileHash, status: file ? (file.ok ? 'read' : file.reason) : 'not opened' }
			}),
			report: magistrate.report,
			ruling: final.ruling,
			transcripts: { magistrate: transcript(magistrate.messages), finalJudge: transcript(final.messages) },
		},
	}
}
