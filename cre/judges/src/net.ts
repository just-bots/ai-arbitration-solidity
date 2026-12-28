import {
	ConfidentialHTTPClient,
	consensusIdenticalAggregation,
	HTTPClient,
	type HTTPSendRequester,
	type Runtime,
} from '@chainlink/cre-sdk'
import { type Hex, sha256 } from 'viem'
import type { Config, Provider } from './config'

/** CRE allows 15 confidential and 15 ordinary requests per run. */
const MAX_CONFIDENTIAL = 15
const MAX_ORDINARY = 15
/** CRE stops a run after 5 minutes. The rest is left for signing and sending the answer. */
const RUN_SECONDS = 280
const CALL_SECONDS = 90
/** All nodes must agree on an ordinary response, and CRE caps what they compare at 25 KB. */
export const MAX_SMALL_FILE = 24_000

const encoder = new TextEncoder()
export const byteLength = (text: string) => encoder.encode(text).length

/**
 * JSON for a request body. CRE fills in secrets wherever a body contains "{{.name}}", so a party could
 * write that in evidence to pull an API key into the AI's prompt. Escaping "{{" prevents it, and the
 * receiver still reads the same text.
 */
export const safeJson = (value: unknown) => JSON.stringify(value).replace(/\{(?=\{)/g, '\\u007b')

/** Accepts plain https links only: no braces, credentials, ports, IP addresses or internal names. */
export const isPublicUrl = (url: string) => {
	const host = /^https:\/\/([a-z0-9.-]+)(?:[/?#][\w\-./:%?=&~+,#@!$'()*;[\]]*)?$/i.exec(url)?.[1]?.toLowerCase()
	return (
		!!host &&
		/\.[a-z][a-z0-9-]*[a-z]$/.test(host) &&
		!host.includes('..') &&
		!/\.(local|internal|localhost|lan|home|corp|arpa)$/.test(host)
	)
}

export type FileResult = { ok: true; text: string } | { ok: false; reason: string }

/** Checks a file against its on-chain hash and reads it as plain text. */
export const openFile = (bytes: Uint8Array, hash: Hex): FileResult => {
	if (sha256(bytes) !== hash.toLowerCase()) return { ok: false, reason: 'the file does not match its on-chain hash' }
	const text = new TextDecoder().decode(bytes)
	// U+FFFD marks bytes that are not valid text, as in a PDF or an image.
	return /[\0\uFFFD]/.test(text) ? { ok: false, reason: 'the file is not plain text' } : { ok: true, text }
}

/** Runs on every node separately. Returns text so that the nodes can compare results. */
const fetchSmallFile = (sender: HTTPSendRequester, url: string, hash: Hex): string => {
	const response = sender.sendRequest({ url, method: 'GET', timeout: '9s' }).result()
	if (response.statusCode !== 200) return `-the download failed`
	if (response.body.length > MAX_SMALL_FILE) return `-the file is larger than ${MAX_SMALL_FILE} bytes`
	const file = openFile(response.body, hash)
	return file.ok ? `+${file.text}` : `-${file.reason}`
}

/** All web access of one run, within CRE's limits. */
export class Net {
	private confidential = 0
	private ordinary = 0
	private readonly startedAt: number
	private readonly client = new ConfidentialHTTPClient()

	constructor(private readonly runtime: Runtime<Config>) {
		this.startedAt = runtime.now().getTime()
	}

	elapsed() {
		return Math.floor((this.runtime.now().getTime() - this.startedAt) / 1000)
	}

	confidentialLeft() {
		return MAX_CONFIDENTIAL - this.confidential
	}

	/** Sends one JSON request with an API key that only the enclave can read. */
	postJson(provider: Provider, body: unknown, deadline = RUN_SECONDS) {
		const response = this.send(
			{
				url: provider.url,
				method: 'POST',
				bodyString: safeJson(body),
				multiHeaders: {
					'Content-Type': { values: ['application/json'] },
					Authorization: { values: [`Bearer {{.${provider.secret}}}`] },
				},
			},
			provider.secret,
			deadline,
		)
		const text = new TextDecoder().decode(response.body)
		return { status: response.statusCode, text }
	}

	/** Publishes a text file on IPFS. `text` must come from safeJson. */
	publish(name: string, text: string): { hash: Hex; uri: string } {
		if (text.includes('{{')) throw new Error('Refusing to publish text that CRE would treat as a template')
		const hash = sha256(encoder.encode(text))
		const boundary = `arbitration-${hash.slice(2)}`
		const part = (header: string, value: string) =>
			`--${boundary}\r\nContent-Disposition: form-data; ${header}\r\n\r\n${value}\r\n`
		const { url, secret } = this.runtime.config.publisher
		const response = this.send(
			{
				url,
				method: 'POST',
				bodyString:
					part('name="network"', 'public') +
					part(`name="file"; filename="${name}"\r\nContent-Type: application/json`, text) +
					`--${boundary}--\r\n`,
				multiHeaders: {
					'Content-Type': { values: [`multipart/form-data; boundary=${boundary}`] },
					Authorization: { values: [`Bearer {{.${secret}}}`] },
				},
			},
			secret,
			RUN_SECONDS,
		)
		if (response.statusCode !== 200) throw new Error(`Publishing the record failed: HTTP ${response.statusCode}`)
		const cid = JSON.parse(new TextDecoder().decode(response.body))?.data?.cid
		if (typeof cid !== 'string' || !/^[a-zA-Z0-9]{46,100}$/.test(cid)) throw new Error('Publishing returned no CID')
		return { hash, uri: `ipfs://${cid}` }
	}

	/** Reads a party's file. Costs one ordinary request, or more if a gateway fails. */
	smallFile(uri: string, hash: Hex): FileResult {
		let reason = 'the link is not a valid ipfs:// or https:// address'
		for (const url of this.locations(uri)) {
			if (this.ordinary >= MAX_ORDINARY) return { ok: false, reason: 'no web requests are left in this run' }
			this.ordinary++
			try {
				const result = new HTTPClient()
					.sendRequest(this.runtime, fetchSmallFile, consensusIdenticalAggregation<string>())(url, hash)
					.result()
				if (result.startsWith('+')) return { ok: true, text: result.slice(1) }
				reason = result.slice(1)
			} catch {
				reason = 'the download failed'
			}
		}
		return { ok: false, reason }
	}

	/** Reads a file of up to 500 KB, such as the contract. Costs one confidential request per attempt. */
	largeFile(uri: string, hash: Hex, attempts = 2): FileResult {
		let reason = 'the link is not a valid ipfs:// or https:// address'
		for (const url of this.locations(uri).slice(0, attempts)) {
			try {
				const response = this.send({ url, method: 'GET' }, undefined, RUN_SECONDS, 20)
				const file: FileResult =
					response.statusCode === 200 ? openFile(response.body, hash) : { ok: false, reason: 'the download failed' }
				if (file.ok) return file
				reason = file.reason
			} catch {
				reason = 'the download failed'
			}
		}
		return { ok: false, reason }
	}

	/** Reads a public web page once. */
	page(url: string): FileResult {
		if (!isPublicUrl(url)) return { ok: false, reason: 'only public https addresses can be opened' }
		try {
			const response = this.send({ url, method: 'GET' }, undefined, RUN_SECONDS, 15)
			if (response.statusCode !== 200) return { ok: false, reason: `HTTP ${response.statusCode}` }
			return { ok: true, text: new TextDecoder().decode(response.body) }
		} catch {
			return { ok: false, reason: 'the page could not be opened' }
		}
	}

	private locations(uri: string): string[] {
		const path = /^ipfs:\/\/([a-zA-Z0-9]{46,100}(?:\/[\w\-./]+)?)$/.exec(uri)?.[1]
		if (path) return this.runtime.config.ipfsGateways.map((gateway) => `${gateway.replace(/\/$/, '')}/ipfs/${path}`)
		return isPublicUrl(uri) ? [uri] : []
	}

	private send(
		request: { url: string; method: string; bodyString?: string; multiHeaders?: Record<string, { values: string[] }> },
		secret: string | undefined,
		deadline: number,
		limit = CALL_SECONDS,
	) {
		if (this.confidential >= MAX_CONFIDENTIAL) throw new Error('No confidential requests are left in this run')
		const seconds = Math.min(limit, deadline - this.elapsed())
		if (seconds < 5) throw new Error('No time is left in this run')
		this.confidential++
		return this.client
			.sendRequest(this.runtime, {
				vaultDonSecrets: secret ? [{ key: secret, namespace: 'main' }] : [],
				request: { ...request, timeout: `${seconds}s` },
			})
			.result()
	}
}
