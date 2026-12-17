/**
 * Sells five API calls for real testnet XLM through a facilitator that cheats
 * on some of them, in two shops: one where tally402 only watches, and one it
 * protects. Then it checks both against the ledger.
 *
 * Nothing to configure: it makes throwaway testnet accounts, funds them from
 * Friendbot, and forgets their keys when it exits.
 *
 * With `--usdc` it sells for Circle's testnet USDC instead. Only Circle hands
 * that out, so the first run waits for you to ask their faucet for some, and
 * keeps the buyer's testnet key in `demo/.usdc-buyer` for the next run.
 */
import { mkdtemp } from 'node:fs/promises'
import type { Server } from 'node:http'
import { setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { HorizonClient } from '@nostro-labs/nostro'
import { x402Client, x402HTTPClient } from '@x402/core/client'
import { HTTPFacilitatorClient } from '@x402/core/server'
import { paymentMiddleware, x402ResourceServer } from '@x402/express'
import { createEd25519Signer } from '@x402/stellar'
import { ExactStellarScheme as BuyerScheme } from '@x402/stellar/exact/client'
import { ExactStellarScheme as SellerScheme } from '@x402/stellar/exact/server'
import express from 'express'
import { check, FileLog, formatReport, HorizonLedger, protect, readLog, record, stellarNetwork } from '../dist/index.js'
import { Accounts } from './accounts.ts'
import { retry, startShadyFacilitator, type Behaviour } from './shady-facilitator.ts'

const NETWORK = 'stellar:testnet'
const IN_USDC = process.argv.includes('--usdc')
const XLM = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC'
const XLM_PRICE = { asset: XLM, amount: '100000' } // 0.01 XLM
const PRICE = IN_USDC ? '$0.01' : XLM_PRICE // x402 charges dollars in USDC.
const ENOUGH_USDC = 0.1
const REAL_FACILITATOR = process.env['FACILITATOR_URL'] ?? 'https://www.x402.org/facilitator'
const SALES: readonly (readonly [Behaviour, string])[] = [
  ['honest', 'facilitator settles it and says so'],
  ['invents', 'facilitator settles nothing, claims success, makes up a transaction'],
  ['recycles', 'facilitator settles nothing, claims success, names the first sale’s transaction'],
  ['loses', 'facilitator settles it, then reports a failure and no transaction'],
  ['declines', 'facilitator settles nothing and says so'],
]

// Node gives each address 250 ms to connect, which is less than a round trip from much of the world.
setDefaultAutoSelectFamilyAttemptTimeout(2_000)

const SHOPS = [
  {
    name: 'watched',
    title: 'Shop 1 trusts the facilitator. tally402 only watches: record(server, log)',
    attach: record,
    expected: 'settled served_unpaid served_unpaid paid_not_served not_charged',
  },
  {
    name: 'protected',
    title: 'Shop 2 asks the ledger first: protect(server, log)',
    attach: protect,
    expected: 'settled not_charged not_charged settled not_charged',
  },
] as const

const network = stellarNetwork(NETWORK)
const horizon = new HorizonClient({ url: network.horizonUrl, retries: 8 })
const accounts = new Accounts(network, horizon, IN_USDC ? network.usdc : 'native')

console.log('Creating testnet accounts…')
const buyer = IN_USDC ? await openUsdcBuyer() : await accounts.open()
const facilitator = await startShadyFacilitator(REAL_FACILITATOR)
const folder = await mkdtemp(join(tmpdir(), 'tally402-demo-'))

try {
  let lastExpiry = 0
  for (const shop of SHOPS) {
    const events = await sellThrough(shop)
    lastExpiry = Math.max(lastExpiry, ...events.map((event) => (event.type === 'attempt' ? event.expirationLedger : 0)))
  }

  console.log(`\nWaiting for the last signature to expire (ledger ${lastExpiry})…`)
  while ((await latestLedger()) < lastExpiry + 5) await sleep(5_000)

  for (const { name, expected } of SHOPS) {
    console.log(`\n$ tally402 check ${logPath(name)}\n`)
    const reports = await check(await readLog(logPath(name)), () => new HorizonLedger({ network, client: horizon }))
    console.log(reports.map(formatReport).join('\n\n'))
    const got = reports[0]?.findings.map((finding) => finding.verdict).join(' ')
    if (got !== expected) {
      console.error(`\nThe ${name} shop did not go as planned.\n  expected ${expected}\n  got      ${got}`)
      process.exitCode = 1
    }
  }
} finally {
  facilitator.close()
}

function logPath(name: string): string {
  return join(folder, `${name}.jsonl`)
}

async function sellThrough({ name, title, attach }: (typeof SHOPS)[number]) {
  const log = new FileLog(logPath(name))
  const shop = await openShop(log, attach)
  try {
    const buy = buyerFor(shop.url)
    console.log(`\n${title}`)
    for (const [behaviour, description] of SALES) {
      facilitator.behaviour = behaviour
      const status = await buy()
      console.log(`  ${status === 200 ? 'served ' : 'refused'}  ${description}`)
    }
  } finally {
    shop.close()
    await log.close()
  }
  return readLog(logPath(name))
}

/** An ordinary paid API. `attach` is the only line tally402 adds to it. */
async function openShop(log: FileLog, attach: typeof record) {
  const seller = (await accounts.open()).publicKey()
  const resourceServer = new x402ResourceServer(new HTTPFacilitatorClient({ url: facilitator.url }))
  resourceServer.register(NETWORK, new SellerScheme())
  attach(resourceServer, log)

  const app = express()
  const accepts = { scheme: 'exact', price: PRICE, network: NETWORK, payTo: seller, maxTimeoutSeconds: 30 } as const
  app.use(paymentMiddleware({ 'GET /forecast': { accepts } }, resourceServer))
  app.get('/forecast', (_req, res) => void res.json({ forecast: 'sunny' }))
  const server = await new Promise<Server>((resolve) => {
    const started = app.listen(0, '127.0.0.1', () => resolve(started))
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('the demo shop has no port')
  return { url: `http://127.0.0.1:${address.port}/forecast`, close: () => void server.close() }
}

function buyerFor(url: string): () => Promise<number> {
  const client = new x402Client().register(NETWORK, new BuyerScheme(createEd25519Signer(buyer.secret(), NETWORK)))
  // x402 buyers pay in USDC unless told otherwise.
  if (!IN_USDC) {
    client.setSpendControls({ allowedAssets: [{ network: NETWORK, asset: XLM, maxAmountPerPayment: XLM_PRICE.amount }] })
  }
  const http = new x402HTTPClient(client)
  return async () => {
    const offer = await fetch(url)
    const required = http.getPaymentRequiredResponse((name) => offer.headers.get(name), await offer.json())
    const payment = await retry(() => client.createPaymentPayload(required))
    return (await fetch(url, { headers: http.encodePaymentSignatureHeader(payment) })).status
  }
}

async function openUsdcBuyer() {
  const account = await accounts.openSaved(fileURLToPath(new URL('.usdc-buyer', import.meta.url)))
  const hasEnough = async () => ((await accounts.balance(account.publicKey())) ?? 0) >= ENOUGH_USDC
  if (await hasEnough()) return account

  console.log(`
The buyer needs some testnet USDC. It is free:
  1. Open https://faucet.circle.com
  2. Choose USDC and Stellar Testnet
  3. Send it to ${account.publicKey()}

Waiting for it to arrive…`)
  while (!(await hasEnough().catch(() => false))) await sleep(5_000)
  return account
}

async function latestLedger(): Promise<number> {
  return (await horizon.get<{ history_latest_ledger: number }>('/')).history_latest_ledger
}
