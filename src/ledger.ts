import {
  HorizonClient,
  HorizonEffectsSource,
  HorizonError,
  MemoryStore,
  sync,
  type Movement,
  type Store,
} from '@nostro-labs/nostro'
import { authorizationsIn } from './authorization.js'
import type { Credit, LedgerView, Payment } from './judge.js'
import { contractOf, type StellarNetwork } from './networks.js'

/** What became of a transaction the facilitator named. */
export type TransactionStatus = 'missing' | 'failed' | 'succeeded'

export interface LedgerReader {
  /** Everything credited to `account` that could answer for `payments`. */
  view(account: string, payments: readonly Payment[]): Promise<LedgerView>
  transactionStatus(hash: string): Promise<TransactionStatus>
}

export interface HorizonLedgerOptions {
  readonly network: StellarNetwork
  readonly client?: HorizonClient
  /** Where nostro keeps what it has read. In memory by default, so each run reads the account again. */
  readonly store?: Store
  /** Classic assets (`CODE:ISSUER`) to read besides XLM and USDC. */
  readonly assets?: readonly string[]
}

interface HorizonTransaction {
  readonly successful: boolean
  readonly envelope_xdr: string
}

const TENANT = 'tally402'
const PAGE = 500
const PARALLEL_LOOKUPS = 4
/** Server clocks drift; ledger times do not. Look this far before the first logged payment. */
const CLOCK_SLACK_MS = 10 * 60_000

/** Reads an account through nostro, and the signed nonces from each transaction's envelope. */
export class HorizonLedger implements LedgerReader {
  private readonly network: StellarNetwork
  private readonly client: HorizonClient
  private readonly store: Store
  private readonly assets: readonly string[]
  private readonly authorizations = new Map<string, Promise<readonly string[]>>()

  constructor({ network, client, store, assets = [] }: HorizonLedgerOptions) {
    this.network = network
    this.client = client ?? new HorizonClient({ url: network.horizonUrl })
    this.store = store ?? new MemoryStore()
    this.assets = ['native', network.usdc, ...assets]
  }

  async view(account: string, payments: readonly Payment[]): Promise<LedgerView> {
    // Read the latest ledger first: everything up to it is then included in the sync that follows.
    const root = await this.client.get<{ history_latest_ledger: number }>('/')
    await this.sync(account)

    const since = Math.min(...payments.map((payment) => Date.parse(payment.firstSeen))) - CLOCK_SLACK_MS
    const payers = new Set(payments.map((payment) => payment.payer))
    const arrivals = (await this.creditsTo(account)).filter((movement) => movement.occurredAt.getTime() >= since)
    const credits = await mapLimit(arrivals, PARALLEL_LOOKUPS, async (movement): Promise<Credit> => {
      // Only a known payer's money can answer for a payment, so only theirs needs another request.
      const couldMatch = movement.counterparty === null || payers.has(movement.counterparty)
      const txHash = movement.txHash ?? ''
      return {
        txHash,
        ledger: movement.ledger,
        occurredAt: movement.occurredAt,
        from: movement.counterparty,
        asset: contractOf(movement.amount.asset, this.network),
        amount: movement.amount.raw,
        authorizationIds: couldMatch && txHash !== '' ? await this.authorizationIds(txHash) : [],
      }
    })
    return {
      tip: root.history_latest_ledger,
      credits,
      readableAssets: new Set(this.assets.map((asset) => contractOf(asset, this.network))),
    }
  }

  async transactionStatus(hash: string): Promise<TransactionStatus> {
    if (!/^[0-9a-f]{64}$/i.test(hash)) return 'missing'
    try {
      return (await this.transaction(hash)).successful ? 'succeeded' : 'failed'
    } catch (error) {
      if (error instanceof HorizonError && error.status === 404) return 'missing'
      throw error
    }
  }

  private async sync(account: string): Promise<void> {
    const source = new HorizonEffectsSource({ client: this.client, network: this.network.label })
    for (;;) {
      const report = await sync({ store: this.store, source, tenantId: TENANT, accounts: [account] })
      const [result] = report.accounts
      if (result === undefined) throw new Error('nostro returned no report for the account')
      if (result.error !== null) throw result.error
      if (result.conflicts > 0) throw new Error('Horizon contradicted what it said earlier about this account')
      if (result.caughtUp) return
    }
  }

  private async creditsTo(account: string): Promise<Movement[]> {
    const found: Movement[] = []
    for (let afterSeq = 0; ; ) {
      const page = await this.store.listMovements({ tenantId: TENANT, account, afterSeq, limit: PAGE })
      found.push(...page.filter((movement) => movement.direction === 'credit' && movement.kind === 'transfer'))
      const last = page.at(-1)
      if (last === undefined || page.length < PAGE) return found
      afterSeq = last.seq
    }
  }

  private authorizationIds(hash: string): Promise<readonly string[]> {
    let ids = this.authorizations.get(hash)
    if (ids === undefined) {
      ids = this.transaction(hash).then(({ envelope_xdr }) =>
        authorizationsIn(envelope_xdr, this.network).map((authorization) => authorization.id),
      )
      this.authorizations.set(hash, ids)
    }
    return ids
  }

  private transaction(hash: string): Promise<HorizonTransaction> {
    return this.client.get<HorizonTransaction>(`/transactions/${hash}`)
  }
}

async function mapLimit<T, R>(items: readonly T[], limit: number, map: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const index = next++
      results[index] = await map(items[index] as T)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}
