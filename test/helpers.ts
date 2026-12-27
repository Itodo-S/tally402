import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import { Account, Address, Keypair, nativeToScVal, Operation, TransactionBuilder, xdr } from '@stellar/stellar-sdk'
import { encodePaymentSignatureHeader } from '@x402/core/http'
import { HTTPFacilitatorClient } from '@x402/core/server'
import type { PaymentRequirements, SettleResponse } from '@x402/core/types'
import { paymentMiddleware, x402ResourceServer } from '@x402/express'
import { ExactStellarScheme } from '@x402/stellar/exact/server'
import express from 'express'
import type { Credit, LedgerView } from '../src/judge.ts'
import type { Confirmation, Confirmer, ExpectedPayment } from '../src/confirm.ts'
import type { LedgerReader, TransactionStatus } from '../src/ledger.ts'
import type { PaymentLog } from '../src/log.ts'
import { contractOf, stellarNetwork } from '../src/networks.ts'
import { record } from '../src/record.ts'

export const NETWORK = 'stellar:testnet'
export const testnet = stellarNetwork(NETWORK)
export const XLM = contractOf('native', testnet)
export const PRICE = 100_000n
export const EXPIRES = 1_000

/** What a buyer sends: a transfer they authorised with a nonce. The signature itself is never read here. */
export function signedTransfer(options: {
  payer: string
  payTo: string
  nonce: bigint
  credentials?: 'address' | 'addressV2'
}): string {
  const credentials = new xdr.SorobanAddressCredentials({
    address: new Address(options.payer).toScAddress(),
    nonce: options.nonce,
    signatureExpirationLedger: EXPIRES,
    signature: xdr.ScVal.scvVoid(),
  })
  const call = new xdr.InvokeContractArgs({
    contractAddress: new Address(XLM).toScAddress(),
    functionName: 'transfer',
    args: [
      new Address(options.payer).toScVal(),
      new Address(options.payTo).toScVal(),
      nativeToScVal(PRICE, { type: 'i128' }),
    ],
  })
  const entry = new xdr.SorobanAuthorizationEntry({
    credentials:
      options.credentials === 'address'
        ? xdr.SorobanCredentials.sorobanCredentialsAddress(credentials)
        : xdr.SorobanCredentials.sorobanCredentialsAddressV2(credentials),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(call),
      subInvocations: [],
    }),
  })
  return new TransactionBuilder(new Account(Keypair.random().publicKey(), '0'), {
    fee: '100',
    networkPassphrase: testnet.passphrase,
  })
    .addOperation(
      Operation.invokeHostFunction({ func: xdr.HostFunction.hostFunctionTypeInvokeContract(call), auth: [entry] }),
    )
    .setTimeout(60)
    .build()
    .toXdr()
}

export type SettleReply = Omit<SettleResponse, 'network'> | 'hang up'

export interface Answer {
  readonly status: number
  readonly body: string
  /** Why x402 says the payment failed, if it does. */
  readonly reason?: string
}

export interface Shop {
  readonly seller: string
  readonly payer: string
  /** How the facilitator answers the next settlement. */
  reply: SettleReply
  settlements: number
  /** Runs when the facilitator is asked to settle, before it answers. */
  onSettle: () => void
  /** How many times the API itself ran. */
  calls: number
  /** Make the API itself fail after the payment is verified. */
  broken: boolean
  buy(nonce: bigint): Promise<Answer>
  close(): void
}

/** A paid API behind x402's own middleware, with a facilitator that says whatever the test tells it to. */
export async function openShop(
  log: PaymentLog,
  {
    flow,
    attach = record,
    seller = Keypair.random().publicKey(),
    payer = Keypair.random().publicKey(),
  }: { flow?: 'upfront'; attach?: typeof record; seller?: string; payer?: string } = {},
): Promise<Shop> {

  const facilitator = express()
  facilitator.get('/supported', (_req, res) => {
    const kind = { x402Version: 2, scheme: 'exact', network: NETWORK, extra: { areFeesSponsored: true } }
    res.json({ kinds: [kind], extensions: [], signers: {} })
  })
  facilitator.post('/verify', (_req, res) => void res.json({ isValid: true, payer }))
  facilitator.post('/settle', (_req, res) => {
    shop.settlements++
    shop.onSettle()
    if (shop.reply === 'hang up') res.destroy()
    else res.json({ ...shop.reply, network: NETWORK })
  })
  const facilitatorServer = await listen(facilitator)

  const resourceServer = new x402ResourceServer(new HTTPFacilitatorClient({ url: urlOf(facilitatorServer) }))
  resourceServer.register(NETWORK, new ExactStellarScheme())
  attach(resourceServer, log)

  const api = express()
  const price = { asset: XLM, amount: PRICE.toString() }
  const extra = flow === undefined ? {} : { paymentFlow: flow }
  const accepts = { scheme: 'exact', price, network: NETWORK, payTo: seller, extra } as const
  api.use(paymentMiddleware({ 'GET /data': { accepts } }, resourceServer))
  api.get('/data', (_req, res) => {
    shop.calls++
    if (shop.broken) res.status(500).send('broken')
    else res.send('paid content')
  })
  const apiServer = await listen(api)

  const shop: Shop = {
    seller,
    payer,
    reply: { success: true, transaction: 'a'.repeat(64), payer },
    settlements: 0,
    onSettle: () => {},
    calls: 0,
    broken: false,
    async buy(nonce) {
      const url = `${urlOf(apiServer)}/data`
      const offer = await fetch(url)
      const required = JSON.parse(Buffer.from(offer.headers.get('PAYMENT-REQUIRED') ?? '', 'base64').toString())
      const transaction = signedTransfer({ payer, payTo: seller, nonce })
      const header = encodePaymentSignatureHeader({
        x402Version: 2,
        resource: required.resource,
        accepted: required.accepts[0] as PaymentRequirements,
        payload: { transaction },
      })
      const response = await fetch(url, { headers: { 'PAYMENT-SIGNATURE': header } })
      const result = response.headers.get('PAYMENT-RESPONSE')
      const { errorReason } = result === null ? {} : JSON.parse(Buffer.from(result, 'base64').toString())
      const answer = { status: response.status, body: await response.text() }
      return errorReason === undefined ? answer : { ...answer, reason: errorReason }
    },
    close() {
      apiServer.close()
      facilitatorServer.close()
    },
  }
  return shop
}

/** A ledger holding exactly what a test puts on it. */
export class FakeLedger implements LedgerReader, Confirmer {
  /** Make every read fail, as when Horizon is down. */
  down = false
  /** Make this many lookups stall and then fail, as on a bad connection. */
  stalls = 0
  credits: Credit[] = []
  statuses = new Map<string, TransactionStatus>()
  tip = EXPIRES + 100

  pay(id: string, options: Partial<Credit> = {}): Credit {
    const credit: Credit = {
      txHash: 'b'.repeat(64),
      ledger: EXPIRES - 10,
      occurredAt: new Date(),
      from: id.split(':')[0] ?? null,
      asset: XLM,
      amount: PRICE,
      authorizationIds: [id],
      ...options,
    }
    this.credits.push(credit)
    return credit
  }

  async view(): Promise<LedgerView> {
    return { tip: this.tip, credits: this.credits, readableAssets: new Set([XLM]) }
  }

  async find({ id }: ExpectedPayment): Promise<Confirmation | null> {
    await this.ping()
    if (this.stalls > 0) {
      this.stalls--
      await new Promise((resolve) => setTimeout(resolve, 40))
      throw new Error('the lookup timed out')
    }
    return this.credits.find((credit) => credit.authorizationIds.includes(id)) ?? null
  }

  async ping(): Promise<void> {
    if (this.down) throw new Error('the ledger cannot be read')
  }

  async transactionStatus(hash: string): Promise<TransactionStatus> {
    return this.statuses.get(hash) ?? 'missing'
  }
}

function listen(app: express.Express): Promise<Server> {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server))
  })
}

function urlOf(server: Server): string {
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}
