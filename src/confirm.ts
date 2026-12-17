import { setTimeout as sleep } from 'node:timers/promises'
import { HorizonClient, HorizonError, type HorizonClientOptions } from '@nostro-labs/nostro'
import { authorizationsIn, transferIn } from './authorization.js'
import type { StellarNetwork } from './networks.js'

/** What a seller is owed for one request. */
export interface ExpectedPayment {
  /** `payer:nonce`. */
  readonly id: string
  readonly payer: string
  readonly payTo: string
  readonly asset: string
  readonly amount: bigint
}

/** A payment found on the ledger. */
export interface Confirmation {
  readonly txHash: string
  readonly ledger: number
}

/** Looks for payments on the ledger. Both methods throw when the ledger cannot be read. */
export interface Confirmer {
  /**
   * The successful transaction that made `payment`, or `null` if there is none yet.
   * `citedHash` is only a hint about where to look first.
   */
  find(payment: ExpectedPayment, citedHash: string | null): Promise<Confirmation | null>
  /** Resolves when the ledger can be read. */
  ping(): Promise<void>
}

interface TransactionRecord {
  readonly hash: string
  readonly ledger: number
  readonly successful: boolean
  readonly envelope_xdr: string
}

/** How many of the buyer's latest transactions to search when the facilitator's hash is no help. */
const RECENT = 50
/** How many copies of one request may be waiting at once. */
const COPIES = 3

export interface HorizonConfirmerOptions extends Partial<HorizonClientOptions> {
  /** When a request has not been answered for this long, send another beside it. Default 1.5 seconds. */
  readonly slowMs?: number
}

export class HorizonConfirmer implements Confirmer {
  private readonly client: HorizonClient
  private readonly slowMs: number

  constructor(
    private readonly network: StellarNetwork,
    { slowMs = 1_500, ...options }: HorizonConfirmerOptions = {},
  ) {
    this.slowMs = slowMs
    // A buyer is waiting, so give up early and leave asking again to the caller.
    this.client = new HorizonClient({ url: network.horizonUrl, timeoutMs: 4_000, retries: 0, ...options })
  }

  async find(payment: ExpectedPayment, citedHash: string | null): Promise<Confirmation | null> {
    const cited = citedHash === null ? null : await this.transaction(citedHash)
    if (cited !== null && this.pays(cited, payment)) return confirmationOf(cited)
    const made = (await this.recentTransactions(payment)).find((transaction) => this.pays(transaction, payment))
    return made === undefined ? null : confirmationOf(made)
  }

  async ping(): Promise<void> {
    await this.get('/')
  }

  /**
   * True when the transaction is exactly this payment. It must carry the buyer's
   * signature for this request and no other: with two, there is no telling from
   * the envelope which one the network used.
   */
  private pays(transaction: TransactionRecord, payment: ExpectedPayment): boolean {
    if (!transaction.successful) return false
    const transfer = transferIn(transaction.envelope_xdr, this.network)
    if (
      transfer === null ||
      transfer.asset !== payment.asset ||
      transfer.from !== payment.payer ||
      transfer.to !== payment.payTo ||
      transfer.amount !== payment.amount
    ) {
      return false
    }
    const [authorization, ...others] = authorizationsIn(transaction.envelope_xdr, this.network)
    return authorization?.id === payment.id && others.length === 0
  }

  private async transaction(hash: string): Promise<TransactionRecord | null> {
    if (!/^[0-9a-f]{64}$/i.test(hash)) return null
    return this.get<TransactionRecord>(`/transactions/${hash}`)
  }

  private async recentTransactions({ payer, payTo }: ExpectedPayment): Promise<readonly TransactionRecord[]> {
    // Horizon lists transactions for classic accounts only. The buyer's list is usually the quieter one.
    const account = [payer, payTo].find((address) => address.startsWith('G'))
    if (account === undefined) return []
    const page = await this.get<{ _embedded: { records: TransactionRecord[] } }>(`/accounts/${account}/transactions`, {
      order: 'desc',
      limit: RECENT,
    })
    return page?._embedded.records ?? []
  }

  /**
   * `null` when Horizon has no such thing. The first answer wins: a stalled
   * connection must not keep a buyer waiting while a new one would work.
   */
  private async get<T>(path: string, query?: Record<string, string | number>): Promise<T | null> {
    const request = () => this.client.get<T>(path, query).catch(nullIfMissing)
    const asked = [request()]
    while (asked.length < COPIES) {
      const answered = Promise.any(asked).then(() => true)
      if (await Promise.race([answered, sleep(this.slowMs, false, { ref: false })])) break
      asked.push(request())
    }
    return Promise.any(asked)
  }
}

function confirmationOf({ hash, ledger }: TransactionRecord): Confirmation {
  return { txHash: hash, ledger }
}

function nullIfMissing(error: unknown): null {
  if (error instanceof HorizonError && error.status === 404) return null
  throw error
}
