# AI judges

A [Chainlink CRE](https://docs.chain.link/cre) workflow that answers the contract's questions. The contract emits one
`JudgeAsked` event per judge, and each event starts a separate run.

**Ruling.** A magistrate agent reads the contract, opens evidence, searches the agreed legal library, checks web pages
and calculates, for at most 8 steps. It writes a report. A text-only final judge then rules on that report alone.

**Review of an objection.** A text-only model from another provider reads the three published records and votes on one
question: did the ruling contain a procedural or logical error?

Every run publishes its prompts, tool calls, report and answer on IPFS, and stores the record's SHA-256 in the contract.

## Safeguards

- Files count only if they match their on-chain hash. Evidence that is missing, changed or not plain text counts as not
  submitted, so a party cannot block a ruling with a dead link.
- Text written by the parties is marked as untrusted, and the final judge never sees it directly.
- CRE replaces `{{.name}}` in a request with a secret. Request bodies escape `{{`, so evidence cannot pull an API key
  into a prompt.
- An award must add up to the escrow balance, or the run fails and the judge can be asked again.

## Limits

- Plain-text files only. Evidence, replies and objections can be up to 24,000 bytes each.
- An agent reads at most about 85 KB in one case.
- Records are public. Use made-up cases only.

## Run a demo case

This deploys a contract on Sepolia, runs one made-up case with windows of a few minutes, and calls the real AI providers.
It costs a small amount of AI credit and Sepolia test ETH. The rulings come from one computer, so this shows the process
but is not decentralized.

You need Node.js 22, [Bun](https://bun.sh) 1.2.21, the
[CRE CLI](https://docs.chain.link/cre/getting-started/cli-installation) and a Chainlink account.

```bash
npm ci && npm run build        # in the repository's main folder
cd cre && cp .env.example .env # then fill in the keys
cre login
cd judges && bun install
bun run demo wallets           # creates two test wallets and shows their addresses
bun run demo case              # needs about 0.03 Sepolia ETH in the seller wallet and 0.005 in the buyer wallet
bun run demo case --object     # also files an objection; needs the three reviewer keys
```

`judges/config.simulation.json` sets the models, the gateways and the network.

## Development

```bash
bun run typecheck
bun test          # compile the contract first, so that its ABI is compared too
bun run compile   # builds the same WASM that CRE runs
```
