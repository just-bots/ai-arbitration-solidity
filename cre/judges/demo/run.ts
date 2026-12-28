/**
 * Runs one made-up case on Sepolia, from contract to payout, with the AI judges in Chainlink's simulator.
 * See cre/README.md. Usage, from cre/judges: bun run demo wallets | case [--object]
 */
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import {
	type Abi,
	createPublicClient,
	createWalletClient,
	formatEther,
	type Hex,
	http,
	parseEther,
	parseEventLogs,
	sha256,
} from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { sepolia } from 'viem/chains'
import simulation from '../config.simulation.json'

const ROOT = `${import.meta.dir}/../..`
const ENV = `${ROOT}/.env`
const RPC = process.env.SEPOLIA_RPC_URL || 'https://ethereum-sepolia-rpc.publicnode.com'
/** Chainlink's forwarder for simulations on Sepolia. It does not identify the workflow. */
const SIMULATION_FORWARDER = '0x15fC6ae953E024d975e77382eEeC56A9101f9F88'
const ESCROW = parseEther('0.001')
const FEE = parseEther('0.0001')
/** Seconds. A real case would use days. */
const WINDOWS = { response: 900, evidence: 120, reply: 60, objection: 300, judging: 900, timeout: 1800 }

const chain = createPublicClient({ chain: sepolia, transport: http(RPC) })

/** The seller's wallet also deploys the contract and sends the judges' answers. */
const wallet = (name: string) => {
	const key = process.env[name]
	if (!key) throw new Error(`${name} is missing from cre/.env. Run: bun run demo wallets`)
	const account = privateKeyToAccount((key.startsWith('0x') ? key : `0x${key}`) as Hex)
	return createWalletClient({ account, chain: sepolia, transport: http(RPC) })
}

/** Creates test wallets that are not in .env yet. Shows addresses only. */
const wallets = async () => {
	for (const name of ['CRE_ETH_PRIVATE_KEY', 'DEMO_BUYER_PRIVATE_KEY']) {
		if (process.env[name]) continue
		const key = generatePrivateKey()
		process.env[name] = key
		const text = existsSync(ENV) ? readFileSync(ENV, 'utf8') : ''
		const line = `${name}=${key}`
		const empty = new RegExp(`^${name}=[ \\t]*$`, 'm')
		writeFileSync(ENV, empty.test(text) ? text.replace(empty, line) : `${text.replace(/\n?$/, '\n')}${line}\n`)
		chmodSync(ENV, 0o600)
	}
	for (const [role, name] of [['Seller', 'CRE_ETH_PRIVATE_KEY'], ['Buyer', 'DEMO_BUYER_PRIVATE_KEY']] as const) {
		const { address } = wallet(name).account
		console.log(`${role}: ${address}  ${formatEther(await chain.getBalance({ address }))} Sepolia ETH`)
	}
}

const upload = async (name: string) => {
	const bytes = readFileSync(`${import.meta.dir}/files/${name}`)
	const form = new FormData()
	form.set('network', 'public')
	form.set('file', new File([bytes], name, { type: 'text/markdown' }))
	const response = await fetch(simulation.publisher.url, {
		method: 'POST',
		headers: { Authorization: `Bearer ${process.env.PINATA_JWT_ALL}` },
		body: form,
	})
	if (!response.ok) throw new Error(`Uploading ${name} failed: HTTP ${response.status}`)
	const { data } = (await response.json()) as { data: { cid: string } }
	return { hash: sha256(bytes), uri: `ipfs://${data.cid}` }
}

const runCase = async (withObjection: boolean) => {
	const needed = ['PINATA_JWT_ALL', 'OPENAI_API_KEY_ALL', 'GEMINI_API_KEY_ALL', 'DEEPSEEK_API_KEY_ALL']
	if (withObjection) needed.push('ANTHROPIC_API_KEY_ALL', 'MISTRAL_API_KEY_ALL', 'XAI_API_KEY_ALL')
	const missing = needed.filter((name) => !process.env[name])
	if (missing.length) throw new Error(`Missing from cre/.env: ${missing.join(', ')}`)

	const artifact = `${ROOT}/../artifacts/contracts/Arbitration.sol/Arbitration.json`
	if (!existsSync(artifact)) throw new Error('Compile the contract first: npm ci && npm run build')
	const { abi, bytecode } = JSON.parse(readFileSync(artifact, 'utf8')) as { abi: Abi; bytecode: Hex }
	const seller = wallet('CRE_ETH_PRIVATE_KEY')
	const buyer = wallet('DEMO_BUYER_PRIVATE_KEY')
	type Wallet = typeof seller

	const confirm = async (hash: Hex) => {
		const receipt = await chain.waitForTransactionReceipt({ hash, timeout: 300_000 })
		if (receipt.status !== 'success') throw new Error(`Transaction ${hash} failed`)
		return receipt
	}

	console.log('Uploading the case files')
	const files: Record<string, { hash: Hex; uri: string }> = {}
	for (const name of ['contract', 'legal-rules', 'seller-evidence', 'buyer-evidence', 'seller-reply', 'objection']) {
		files[name] = await upload(`${name}.md`)
	}
	const file = (name: string) => {
		const { hash, uri } = files[name]!
		return [hash, uri] as const
	}

	const deployed = await confirm(
		await seller.deployContract({ abi, bytecode, args: [SIMULATION_FORWARDER, seller.account.address, FEE, false] }),
	)
	const address = deployed.contractAddress!
	console.log(`Contract: https://sepolia.etherscan.io/address/${address}`)
	// workflow.yaml points to this file.
	writeFileSync(`${ROOT}/judges/config.local.json`, JSON.stringify({ ...simulation, contractAddress: address }, null, 2))

	const read = <T>(functionName: string, args: unknown[]) =>
		chain.readContract({ address, abi, functionName, args }) as Promise<T>
	const send = async (from: Wallet, functionName: string, args: unknown[], value?: bigint) => {
		const { request } = await chain.simulateContract({ account: from.account, address, abi, functionName, args, value })
		const receipt = await confirm(await from.writeContract(request))
		console.log(`${functionName} by the ${from === seller ? 'seller' : 'buyer'}: ${receipt.transactionHash}`)
		return receipt
	}
	/** Waits until the chain's own clock has passed a deadline. */
	const after = async (deadline: bigint) => {
		while ((await chain.getBlock()).timestamp <= deadline) await Bun.sleep(5_000)
	}

	const [contractHash, contractURI] = file('contract')
	const [legalRulesHash, legalRulesURI] = file('legal-rules')
	await send(seller, 'createCase', [
		{
			seller: seller.account.address,
			buyer: buyer.account.address,
			escrow: ESCROW,
			contractHash,
			contractURI,
			legalRulesHash,
			legalRulesURI,
			workflowId: `0x${'0'.repeat(64)}`,
			fallbackSellerBps: 5000,
			maxObjections: 1,
			windows: WINDOWS,
		},
	])
	const id = 1n
	const termsHash = await read<Hex>('getTermsHash', [id])
	await send(seller, 'accept', [id, termsHash])
	await send(buyer, 'accept', [id, termsHash])
	await send(buyer, 'deposit', [id], ESCROW)
	await send(seller, 'request', [id, ESCROW])
	await send(buyer, 'dispute', [id], FEE)
	await send(seller, 'joinDispute', [id], FEE)
	await Promise.all([
		send(seller, 'submit', [id, ...file('seller-evidence')]),
		send(buyer, 'submit', [id, ...file('buyer-evidence')]),
	])
	type Case = { status: number; round: number; disputedAt: bigint; decidedAt: bigint; sellerAward: bigint; balance: bigint }
	const getCase = () => read<Case>('getCase', [id])

	const { disputedAt } = await getCase()
	const evidenceEnd = disputedAt + BigInt(WINDOWS.evidence)
	console.log('Waiting for the evidence window to close')
	await after(evidenceEnd)
	await send(seller, 'submit', [id, ...file('seller-reply')])
	console.log('Waiting for the reply window to close')
	await after(evidenceEnd + BigInt(WINDOWS.reply))

	/** Each JudgeAsked event starts one simulated oracle run, one after the other. */
	const ask = async (receipt: Awaited<ReturnType<typeof confirm>>) => {
		for (const event of parseEventLogs({ abi, logs: receipt.logs, eventName: 'JudgeAsked' })) {
			const index = receipt.logs.findIndex((log) => log.logIndex === event.logIndex)
			const { judge } = event.args as unknown as { judge: number }
			console.log(`\nAsking judge ${judge + 1} of 3`)
			const run = Bun.spawn(
				[
					'cre', 'workflow', 'simulate', './judges',
					'--target', 'simulation',
					'--non-interactive', '--trigger-index', '0',
					'--evm-tx-hash', receipt.transactionHash, '--evm-event-index', `${index}`,
					'--broadcast',
				],
				{ cwd: ROOT, stdout: 'inherit', stderr: 'inherit' },
			)
			if (await run.exited) console.log(`Judge ${judge + 1} did not answer`)
		}
	}
	/** With only two answers, the contract decides once the judging window has passed. */
	const settle = async (status: number) => {
		const c = await getCase()
		if (c.status !== status) return c
		console.log('Not every judge answered. Waiting for the judging window to close')
		const { lastAskedAt } = await read<{ lastAskedAt: bigint }>('getCase', [id])
		await after(lastAskedAt + BigInt(WINDOWS.judging))
		await send(seller, 'advance', [id])
		const next = await getCase()
		if (next.status === status) throw new Error('Fewer than two judges answered. See the errors above.')
		return next
	}
	const PROCESSING = 8
	const UNDER_REVIEW = 10
	const CLOSED = 11

	await ask(await send(seller, 'requestRuling', [id]))
	let c = await settle(PROCESSING)
	console.log(`\nRuling: seller ${formatEther(c.sellerAward)} ETH, buyer ${formatEther(c.balance - c.sellerAward)} ETH`)

	if (withObjection) {
		await ask(await send(buyer, 'object', [id, ...file('objection')]))
		c = await settle(UNDER_REVIEW)
		console.log(c.status === CLOSED ? '\nReview: the ruling was upheld' : '\nReview: the ruling was reversed')
		if (c.status !== CLOSED) {
			// The last reviewer's answer also emitted the new questions.
			const reversedIn = await chain.getLogs({ address, fromBlock: deployed.blockNumber })
			const last = parseEventLogs({ abi, logs: reversedIn, eventName: 'JudgeAsked' }).at(-1)!
			await ask(await chain.getTransactionReceipt({ hash: last.transactionHash }))
			c = await settle(PROCESSING)
			console.log(`\nNew ruling: seller ${formatEther(c.sellerAward)} ETH`)
		}
	}
	if (c.status !== CLOSED) {
		if (!withObjection) {
			console.log('Waiting for the objection window to close')
			await after(c.decidedAt + BigInt(WINDOWS.objection))
		}
		await send(seller, 'finalize', [id])
	}
	for (const party of [seller, buyer]) {
		if (await read<bigint>('credits', [party.account.address])) await send(party, 'withdraw', [party.account.address])
	}

	console.log('\nPublic records:')
	for (let round = 1; round <= c.round; round++) {
		const records = await read<{ uri: string }[]>('getRecords', [id, round])
		records.forEach(({ uri }, i) => {
			if (uri) console.log(`Round ${round}, judge ${i + 1}: ${uri.replace('ipfs://', `${simulation.ipfsGateways[0]}/ipfs/`)}`)
		})
	}
}

const [command, option] = process.argv.slice(2)
if (command === 'wallets') await wallets()
else if (command === 'case') await runCase(option === '--object')
else console.log('Usage: bun run demo wallets | case [--object]')
