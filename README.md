# tally402

**Don't trust your x402 facilitator. Check it.**

If you sell an API over [x402](https://developers.stellar.org/docs/build/agentic-payments/x402) on Stellar, a
facilitator takes the payment for you and tells your server whether it worked. Your server believes it. tally402
records what your server was told, reads what really happened from the Stellar ledger, and shows you where the two
disagree.

It answers two questions x402's standard middleware does not:

- **Did I serve something I was never paid for?** If the facilitator reports success, the middleware hands over the
  content. Nothing checks that the transaction exists.
- **Did someone pay me and get nothing?** If the facilitator reports a failure, or never answers, the buyer is refused.
  The payment may have gone through anyway.

It is for anyone charging for an API, an MCP tool or data with x402 on Stellar, and most of all for anyone using a
facilitator they do not run themselves.

## How to run

You need Node 22.12 or later. There are no keys or environment variables to set.

```sh
npm install
npm run demo
```

The demo takes about two minutes. It creates throwaway testnet accounts and sells five API calls for real testnet XLM,
through a facilitator that cheats on three of them. Then it checks the ledger:

```
    2  SERVED, NEVER PAID
    1  PAID, NEVER SERVED
    1  refused, not charged
    1  served and paid
```

Honest payments go through the public `x402.org` facilitator; set `FACILITATOR_URL` to use another. `npm test` runs the
tests, which need no network.

## Use it in your API

One line records every payment:

```ts
import { FileLog, record } from 'tally402'

const server = new x402ResourceServer(facilitator).register('stellar:pubnet', new ExactStellarScheme())
record(server, new FileLog('payments.jsonl'))
```

Then check the log whenever you like, from cron for example:

```sh
npx tally402 check payments.jsonl
```

It exits with 0 when every payment is accounted for, 1 when one needs attention, and 2 when the check could not run.
Add `--json` for the full report.

tally402 is not on npm yet. For now, run `npm run build` here and use `node dist/cli.js check payments.jsonl`.

## How it knows

**It matches on what the buyer signed, not on the transaction hash.** An x402 payment on Stellar is a token transfer the
buyer authorises with a one-time nonce. The network refuses to use a nonce twice, and the facilitator cannot change it
without breaking the signature. The same nonce is in the request your server received and in the transaction on the
ledger. So a hash that is missing, invented or borrowed from another sale makes no difference.

**"Never paid" is a fact, not a timeout.** Each signature names the last ledger it is valid in. Once the ledger has been
read past that point, the payment can no longer happen. Until then the answer is "too early to say".

**It writes before money moves.** Each payment is on disk before the facilitator is asked to settle, so a crash leaves
evidence. If the log cannot be written, the payment is refused and the buyer keeps their money.

## Seen on testnet

Made by the demo on 2026-12-17:

| What the facilitator said | What happened | Transaction |
|---|---|---|
| Success | Paid | [`598510bf…`](https://stellar.expert/explorer/testnet/tx/598510bf2a6abbc48cf911cf284b05f26892693cd9f5b34d08da7677da008407) |
| Failure, no transaction named | Paid, buyer refused | [`2951ea37…`](https://stellar.expert/explorer/testnet/tx/2951ea376576cda94ecaf74331f726af14790236121504d71c36d04502a2ef15) |

The cheating is staged: [`demo/shady-facilitator.ts`](demo/shady-facilitator.ts) does it on purpose. We have not
measured how often real facilitators get this wrong.

## What it does not do yet

- **Only x402's `exact` scheme.** MPP charges and payment channels are not read.
- **Only classic assets paid to `G...` accounts.** XLM and USDC are read by default; add others with `--asset`. Payments
  in other contract tokens, or to contract accounts, are reported as "cannot be checked", never as unpaid.
- **USDC is not tested live.** The demo pays in XLM, which needs no faucet. The USDC contract addresses are checked
  against x402's own.
- **Mainnet is supported in the code but has not been tried.**
- **Each run reads the account's whole history again.** That is fine for a new account and slow for a busy one.
- **It reports; it does not act.** It sends no refunds, and it does not hold back a response until the payment is
  confirmed.

## Prior work

tally402 was started on 2026-12-17, during Stellar Hacks: Full Orbit. It reads Horizon through
[`@nostro-labs/nostro`](https://github.com/nostro-labs/nostro) 0.1.0, an open-source library by the same author that was
published before the hackathon and is used here as an ordinary dependency.

## License

Apache-2.0
