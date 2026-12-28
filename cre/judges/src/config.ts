import { z } from 'zod'

const https = z.string().url().startsWith('https://')

/** One use of a model. `params` is merged into the request, because providers name options differently. */
const modelSchema = z.object({
	model: z.string().min(1),
	params: z.record(z.unknown()),
})

/** Any provider with an OpenAI-compatible chat completions endpoint. */
const providerSchema = z.object({
	name: z.string().min(1),
	url: https,
	/** Name of the API key in secrets.yaml. Never the key itself. */
	secret: z.string().regex(/^\w+$/),
})

const judgeSchema = providerSchema.extend({
	/** Agent that investigates with tools. */
	magistrate: modelSchema,
	/** Text-only model that rules on the magistrate's report. */
	finalJudge: modelSchema,
})

const reviewerSchema = providerSchema.extend({ reviewer: modelSchema })

export const configSchema = z.object({
	chainSelectorName: z.string().min(1),
	isTestnet: z.boolean(),
	contractAddress: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
	/** How long to wait before acting on a question. Use LATEST only in simulation. */
	confidence: z.enum(['LATEST', 'SAFE', 'FINALIZED']),
	/** Tried in order. Files are checked against their on-chain hash, so gateways need no trust. */
	ipfsGateways: z.array(https).min(1),
	/** Pinata-compatible upload endpoint for the judges' records. */
	publisher: z.object({ url: https, secret: z.string().regex(/^\w+$/) }),
	reportGasLimit: z.string().regex(/^\d+$/),
	/** Position in the list is the judge number in the contract. */
	judges: z.array(judgeSchema).length(3),
	reviewers: z.array(reviewerSchema).length(3),
})

export type Config = z.infer<typeof configSchema>
export type Provider = z.infer<typeof providerSchema>
export type Judge = z.infer<typeof judgeSchema>
export type Reviewer = z.infer<typeof reviewerSchema>
export type ModelUse = z.infer<typeof modelSchema>
