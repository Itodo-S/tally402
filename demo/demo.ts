/**
 * Sells five API calls for real testnet XLM through a facilitator that cheats
 * on some of them, then lets tally402 find out which.
 *
 * Nothing to configure: it makes throwaway testnet accounts, funds them from
 * Friendbot, and forgets their keys when it exits.
 */
import { mkdtemp } from 'node:fs/promises'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { HorizonClient } from '@nostro-labs/nostro'
import { Keypair } from '@stellar/stellar-sdk'
import { x402Client, x402HTTPClient } from '@x402/core/client'
import { HTTPFacilitatorClient } from '@x402/core/server'
import { paymentMiddleware, x402ResourceServer } from '@x402/express'
import { createEd25519Signer } from '@x402/stellar'
import { ExactStellarScheme as BuyerScheme } from '@x402/stellar/exact/client'
import { ExactStellarScheme as SellerScheme } from '@x402/stellar/exact/server'
import express from 'express'
import { check, FileLog, formatReport, HorizonLedger, readLog, record, stellarNetwork } from '../dist/index.js'
import { startShadyFacilitator, type Behaviour } from './shady-facilitator.ts'

const NETWORK = 'stellar:testnet'
const XLM = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC'
const PRICE = { asset: XLM, amount: '100000' } // 0.01 XLM
const REAL_FACILITATOR = process.env['FACILITATOR_URL'] ?? 'https://www.x402.org/facilitator'
const SALES: readonly (readonly [Behaviour, string])[] = [
  ['honest', 'facilitator settles it and says so'],
  ['invents', 'facilitator settles nothing, claims success, makes up a transaction'],
  ['recycles', 'facilitator settles nothing, claims success, names the first sale’s transaction'],
  ['loses', 'facilitator settles it, then reports a failure and no transaction'],
  ['declines', 'facilitator settles nothing and says so'],
]

const network = stellarNetwork(NETWORK)
const horizon = new HorizonClient({ url: network.horizonUrl, retries: 8 })

console.log('Creating throwaway testnet accounts…')
const seller = Keypair.random()
const buyer = Keypair.random()
for (const account of [seller, buyer]) await fund(account.publicKey())

const facilitator = await startShadyFacilitator(REAL_FACILITATOR)
const logPath = join(await mkdtemp(join(tmpdir(), 'tally402-demo-')), 'payments.jsonl')
const log = new FileLog(logPath)
const shop = await openShop()

try {
  const buy = buyerFor(shop.url)
  console.log('\nSelling five API calls at 0.01 XLM each:')
  for (const [behaviour, description] of SALES) {
    facilitator.behaviour = behaviour
    const status = await buy()
    console.log(`  ${status === 200 ? 'served ' : 'refused'}  ${description}`)
  }

  const events = await readLog(logPath)
  const lastExpiry = Math.max(...events.map((event) => (event.type === 'attempt' ? event.expirationLedger : 0)))
  console.log(`\nWaiting for the last signature to expire (ledger ${lastExpiry})…`)
  while ((await latestLedger()) < lastExpiry + 5) await sleep(5_000)

  console.log(`\n$ tally402 check ${logPath}\n`)
  const reports = await check(events, () => new HorizonLedger({ network, client: horizon }))
  console.log(reports.map(formatReport).join('\n\n'))

  const got = reports[0]?.findings.map((finding) => finding.verdict).join(' ')
  const expected = 'settled served_unpaid served_unpaid paid_not_served not_charged'
  if (got !== expected) {
    console.error(`\nThe demo did not go as planned.\n  expected ${expected}\n  got      ${got}`)
    process.exitCode = 1
  }
} finally {
  shop.close()
  facilitator.close()
  await log.close()
}

/** An ordinary paid API. `record` is the only line tally402 adds to it. */
async function openShop() {
  const resourceServer = new x402ResourceServer(new HTTPFacilitatorClient({ url: facilitator.url }))
  resourceServer.register(NETWORK, new SellerScheme())
  record(resourceServer, log)

  const app = express()
  const accepts = { scheme: 'exact', price: PRICE, network: NETWORK, payTo: seller.publicKey(), maxTimeoutSeconds: 30 } as const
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
  client.setSpendControls({ allowedAssets: [{ network: NETWORK, asset: XLM, maxAmountPerPayment: PRICE.amount }] })
  const http = new x402HTTPClient(client)
  return async () => {
    const offer = await fetch(url)
    const required = http.getPaymentRequiredResponse((name) => offer.headers.get(name), await offer.json())
    const payment = await client.createPaymentPayload(required)
    return (await fetch(url, { headers: http.encodePaymentSignatureHeader(payment) })).status
  }
}

async function fund(account: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    const response = await fetch(`https://friendbot.stellar.org?addr=${account}`).catch(() => null)
    if (response?.ok) return
    if (attempt === 5) throw new Error('Friendbot would not fund a testnet account; try again in a minute')
    await sleep(2_000 * attempt)
  }
}

async function latestLedger(): Promise<number> {
  return (await horizon.get<{ history_latest_ledger: number }>('/')).history_latest_ledger
}
