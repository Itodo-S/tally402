# tally402

![tally402 logo](https://raw.githubusercontent.com/Itodo-S/tally402/main/brand/banner.png)

[![test](https://github.com/Itodo-S/tally402/actions/workflows/test.yml/badge.svg)](https://github.com/Itodo-S/tally402/actions/workflows/test.yml)

**Don't trust your x402 facilitator. Check it.**

If you sell an API over [x402](https://developers.stellar.org/docs/build/agentic-payments/x402) on Stellar, a
facilitator takes the payment for you and tells your server whether it worked. Your server believes it. tally402 looks
at the Stellar ledger instead.

It closes two gaps in x402's standard middleware:

- **Serving something you were never paid for.** If the facilitator reports success, the middleware hands over the
  content. Nothing checks that the transaction exists.
- **Taking a payment and serving nothing.** If the facilitator reports a failure, or never answers, the buyer is
  refused. The payment may have gone through anyway.

You can use it to **prevent** both as they happen, or only to **check** afterwards.

It is for anyone charging for an API, an MCP tool or data with x402 on Stellar, and most of all for anyone using a
facilitator they do not run themselves.

## How to run

You need Node 22.12 or later and an internet connection. There are no keys or environment variables to set.

```sh
git clone https://github.com/Itodo-S/tally402
cd tally402
npm install
npm run demo
```

The demo takes about three minutes. It creates throwaway testnet accounts and sells the same five API calls in two
shops, for real testnet XLM, through a facilitator that cheats on three of them:

| The facilitator | Shop 1 only watches | Shop 2 is protected |
|---|---|---|
| settles it and says so | served | served |
| settles nothing, and makes up a transaction | **served, never paid** | refused |
| settles nothing, and names another sale's transaction | **served, never paid** | refused |
| settles it, then reports a failure | **paid, never served** | served |
| settles nothing and says so | refused | refused |

To sell for Circle's testnet USDC instead, run `npm run demo -- --usdc`. The first time, it gives you an address and
waits while you ask [Circle's faucet](https://faucet.circle.com) for some, which is free. It keeps that buyer's testnet
key in `demo/.usdc-buyer`, which git ignores, so later runs start straight away.

Honest payments go through the public `x402.org` facilitator; set `FACILITATOR_URL` to use another. `npm test` runs the
tests, which need no network.

## Use it in your API

```sh
npm install tally402
```

Then one line, next to your x402 server:

```ts
import { FileLog, protect } from 'tally402'

const server = new x402ResourceServer(facilitator).register('stellar:pubnet', new ExactStellarScheme())
protect(server, new FileLog('payments.jsonl'))
```

`protect` releases a response only once the payment is on the ledger, serves a buyer who did pay when the facilitator
says they did not, and lets each payment buy one response. In 15 test sales on testnet, settling
took three to seven seconds. `protect` added one to two more in 12 of them, and four to six in the other three, when the
connection to Horizon stalled.

To change nothing and only keep the log, use `record(server, log)` instead. Either way, you can check the log against
the ledger whenever you like, from cron for example:

```sh
npx tally402 check payments.jsonl
```

It exits with 0 when every payment is accounted for, 1 when one needs attention, and 2 when the check could not run.
Add `--json` for the full report.


### When the ledger cannot be read

`protect` confirms payments through Horizon. If Horizon stops answering, it refuses new payments *before* any money
moves, and starts again when Horizon is back. A buyer caught in the middle may have paid and been refused;
`tally402 check` lists them. `horizonUrl` lets you use your own Horizon server.

Node gives each address 250 ms to connect, which is too short if your server is far from Horizon. If you see connection
errors, call `setDefaultAutoSelectFamilyAttemptTimeout(2_000)` from `node:net` when your server starts.

## How it knows

**It matches on what the buyer signed, not on the transaction hash.** An x402 payment on Stellar is a token transfer the
buyer authorises with a one-time nonce. The network refuses to use a nonce twice, and the facilitator cannot change it
without breaking the signature. The same nonce is in the request your server received and in the transaction on the
ledger. So a hash that is missing, invented or borrowed from another sale makes no difference.

**One payment answers for one sale.** The network accepts a transaction carrying signatures it does not use, so a
facilitator could attach the buyer's signature for a second sale to a single payment.
[We tried it](https://stellar.expert/explorer/testnet/tx/26023f11b36e2dd1d1b148ff390157d4fdc1320f81a5729bdb8ced238f3a6cf1):
one payment, two signatures, accepted. `protect` refuses such a transaction, and `check` counts it once.

**"Never paid" is a fact, not a timeout.** Each signature names the last ledger it is valid in. Once the ledger has been
read past that point, the payment can no longer happen. Until then the answer is "too early to say".

**It writes before money moves.** Each payment is on disk before the facilitator is asked to settle, so a crash leaves
evidence. If the log cannot be written, the payment is refused and the buyer keeps their money.

## Seen on testnet

Payments to the protected shop, made by the demo on 2026-12-17:

| Paid in | What the facilitator said | What happened | Transaction |
|---|---|---|---|
| USDC | Success | Paid, served | [`e24b78dc…`](https://stellar.expert/explorer/testnet/tx/e24b78dcb96e30efc0ffd4ebcab45349014431d097db3d18e8a769d186bff076) |
| USDC | Failure, no transaction named | Paid, served anyway | [`4c4e4e2a…`](https://stellar.expert/explorer/testnet/tx/4c4e4e2ab95faceb136ac954947263f6675ed103241681a3ad1910cd0e732c43) |
| XLM | Success | Paid, served | [`b6bca2a5…`](https://stellar.expert/explorer/testnet/tx/b6bca2a5da02751732b5da074e14f97206d4f63fdd328beb3451fc24830d8cad) |
| XLM | Failure, no transaction named | Paid, served anyway | [`65ae04e8…`](https://stellar.expert/explorer/testnet/tx/65ae04e8e9fc70e3b45aab4b95f709b8b570101c296f139c1c004b044d8dcac4) |

The cheating is staged: [`demo/shady-facilitator.ts`](https://github.com/Itodo-S/tally402/blob/main/demo/shady-facilitator.ts) does it on purpose. We have not
measured how often real facilitators get this wrong.

## What it does not do yet

- **Only x402's `exact` scheme.** MPP charges and payment channels are not read.
- **Only classic assets paid to `G...` accounts.** XLM and USDC are read by default; add others with `--asset`. Payments
  in other contract tokens, or to contract accounts, are reported as "cannot be checked", never as unpaid.
- **Mainnet is supported in the code but has not been tried.**
- **Each `check` reads the account's whole history again.** That is fine for a new account and slow for a busy one.
- **Servers do not share what they know.** `protect` reads the payments already used back from its log when it starts,
  so a restart forgets nothing. But if several servers sell the same thing, each keeps its own log, and a dishonest
  facilitator could get one payment accepted by two of them. `check` finds it.
- **It sends no refunds.** It tells you who is owed one.

## Prior work

tally402 was started on 2026-12-17, during Stellar Hacks: Full Orbit. It reads Horizon through
[`@nostro-labs/nostro`](https://github.com/nostro-labs/nostro) 0.1.0, an open-source library by the same author that was
published before the hackathon and is used here as an ordinary dependency.

## License

Apache-2.0
