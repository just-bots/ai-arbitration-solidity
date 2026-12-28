# ai-arbitration-solidity

Decentralized AI Arbitration Platform with Solidity

> Draft for testnets only. It has not been audited. Do not use it with real money.

`contracts/Arbitration.sol` holds a buyer's escrow and enforces the whole case, from acceptance to payout.
It has no owner, no pause and no upgrades.

The AI judges are a Chainlink CRE workflow in [`cre/`](cre/README.md).

## How a case runs

1. Seller and buyer both accept the same case terms.
2. The buyer deposits the exact escrow amount.
3. The buyer can pay the seller, or the seller can refund the buyer, at any time before judging.
4. Either party can request money. If the other side does not answer in time, the request is paid.
5. To dispute a request, the other side deposits a fee, and the requester must match it. A requester who does not
   loses the requested amount.
6. Both sides submit evidence, then have a short window to reply.
7. Three AI judges answer separately through Chainlink CRE. The contract takes the middle award.
8. Either party can object. Three AI reviewers uphold or reverse the ruling.
9. The award is credited, and each party withdraws its own money.

The platform keeps one of the two fee deposits when a ruling decides the case. The other is refunded in proportion to
what each party won, so a party that loses everything pays the whole fee. If no ruling arrives, both are refunded.

Both parties can sign a settlement at any point after funding. If the judges never answer, the split agreed in the
case terms applies after two retries and a timeout.

## Not built yet

- The web app.
- Live deployment on Chainlink's network. Until then the AI judges run only in Chainlink's simulator.

## Development

Needs Node.js 22 or later.

```bash
npm ci
npm test
```

Hardhat downloads the Solidity compiler. To use one already on your machine, set `SOLC_PATH`.
