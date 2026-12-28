import type { z } from 'zod'
import type { ModelUse, Provider } from './config'
import type { Net } from './net'

export type ToolCall = { id: string; type: 'function'; function: { name: string; arguments: string } }

/** Assistant messages go back to the provider unchanged, because some attach fields they need to see again. */
export type Message =
	| { role: 'system' | 'user'; content: string }
	| { role: 'tool'; tool_call_id: string; content: string }
	| { role: 'assistant'; content?: string | null; tool_calls?: ToolCall[]; [extra: string]: unknown }

export type AssistantMessage = Extract<Message, { role: 'assistant' }>

/** Asks a model once, and once more if the provider is busy or unreachable. */
export const chat = (
	net: Net,
	provider: Provider,
	use: ModelUse,
	messages: Message[],
	options: { tools?: { list: unknown[]; choice: 'auto' | 'none' }; deadline: number },
): AssistantMessage => {
	const body = {
		...use.params,
		model: use.model,
		messages,
		...(options.tools ? { tools: options.tools.list, tool_choice: options.tools.choice } : {}),
	}
	let failure = ''
	for (let attempt = 0; attempt < 2; attempt++) {
		let response: { status: number; text: string }
		try {
			response = net.postJson(provider, body, options.deadline)
		} catch (error) {
			failure = error instanceof Error ? error.message : String(error)
			continue
		}
		if (response.status === 200) {
			const message = JSON.parse(response.text)?.choices?.[0]?.message
			if (message?.role === 'assistant') return message
			failure = 'no answer in the response'
		} else {
			failure = `HTTP ${response.status}: ${response.text.slice(0, 300)}`
			if (response.status !== 429 && response.status < 500) break
		}
	}
	throw new Error(`${provider.name} (${use.model}) failed: ${failure}`)
}

/** Reads the JSON object in a model's answer, with or without a code block around it. */
export const parseAnswer = <T extends z.ZodTypeAny>(schema: T, content: string | null | undefined): z.output<T> => {
	const text = content ?? ''
	const start = text.indexOf('{')
	const end = text.lastIndexOf('}')
	if (start < 0 || end < start) throw new Error('the answer has no JSON object')
	const result = schema.safeParse(JSON.parse(text.slice(start, end + 1)))
	if (result.success) return result.data
	throw new Error(result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '))
}

/** Asks a text-only model for JSON, and once more with the error if the answer is not usable. */
export const askForJson = <T>(
	net: Net,
	provider: Provider,
	use: ModelUse,
	messages: Message[],
	deadline: number,
	parse: (content: string | null | undefined) => T,
): T => {
	const answer = chat(net, provider, use, messages, { deadline })
	messages.push(answer)
	try {
		return parse(answer.content)
	} catch (error) {
		messages.push({ role: 'user', content: `Your answer was not usable: ${(error as Error).message}. Answer again.` })
		const second = chat(net, provider, use, messages, { deadline })
		messages.push(second)
		return parse(second.content)
	}
}
