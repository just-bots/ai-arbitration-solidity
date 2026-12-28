import { Runner } from '@chainlink/cre-sdk'
import { type Config, configSchema } from './src/config'
import { initWorkflow } from './src/workflow'

export async function main() {
	const runner = await Runner.newRunner<Config>({ configSchema })
	await runner.run(initWorkflow)
}
