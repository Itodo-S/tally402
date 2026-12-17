import type { AttemptEvent, PaymentEvent } from './log.js'

/** One payment, as the seller's server experienced it. */
export interface Payment {
  readonly id: string
  readonly payer: string
  readonly network: string
  readonly payTo: string
  readonly asset: string
  readonly amount: bigint
  readonly resource: string | null
  readonly expirationLedger: number
  readonly firstSeen: string
  /** Did the buyer get what they asked for? `null` when the log does not say. */
  readonly served: boolean | null
  /** The transaction the facilitator named, if it named one. */
  readonly citedHash: string | null
  readonly failure: string | null
}

/** Money that arrived in the seller's account. */
export interface Credit {
  readonly txHash: string
  readonly ledger: number
  readonly occurredAt: Date
  readonly from: string | null
  /** The token's contract address. */
  readonly asset: string
  readonly amount: bigint
  /** The signed authorisations in the transaction that paid it. */
  readonly authorizationIds: readonly string[]
}

/** What the ledger says about one account, read up to `tip`. */
export interface LedgerView {
  readonly tip: number
  readonly credits: readonly Credit[]
  /** Token contracts whose payments would show up in `credits`. */
  readonly readableAssets: ReadonlySet<string>
}

export type Verdict =
  | 'settled' // Served, and paid in full.
  | 'served_unpaid' // Served, and the payment can never arrive.
  | 'paid_not_served' // The money arrived, and the buyer was refused.
  | 'wrong_payment' // The money arrived, but not the price or the token asked for.
  | 'outcome_unknown' // The server stopped before recording how it ended.
  | 'not_charged' // Refused, and not paid. Nobody lost anything.
  | 'pending' // Too early to say: the payment could still land.
  | 'unreadable' // In a token or an account this tool cannot read yet.

/** Verdicts where someone lost money, or may have without this tool being able to tell. */
export const PROBLEMS: ReadonlySet<Verdict> = new Set([
  'served_unpaid',
  'paid_not_served',
  'wrong_payment',
  'outcome_unknown',
  'unreadable',
])

export interface Judgement {
  readonly payment: Payment
  readonly verdict: Verdict
  readonly credit: Credit | null
}

/**
 * How far past a signature's last ledger to read before calling it unpaid.
 * Public Horizon is several servers; this covers one being slightly behind the
 * one that told us the latest ledger.
 */
export const LAG_MARGIN = 5

/** Fold the log into one record per payment, in the order they were first seen. */
export function paymentsIn(events: readonly PaymentEvent[]): Payment[] {
  const attempts = new Map<string, AttemptEvent>()
  const outcomes = new Map<string, Pick<Payment, 'served' | 'citedHash' | 'failure'>>()
  for (const event of events) {
    const before = outcomes.get(event.id)
    switch (event.type) {
      case 'attempt':
        // A buyer may send a refused payment again. It is still one payment: its nonce works once.
        if (!attempts.has(event.id)) attempts.set(event.id, event)
        break
      case 'settled':
        outcomes.set(event.id, { served: true, citedHash: event.txHash ?? before?.citedHash ?? null, failure: null })
        break
      case 'failed':
        if (before?.served === true) break // Already served once; a later refusal does not undo that.
        outcomes.set(event.id, {
          served: false,
          citedHash: event.txHash ?? before?.citedHash ?? null,
          failure: event.reason,
        })
        break
      case 'undelivered':
        outcomes.set(event.id, { served: false, citedHash: before?.citedHash ?? null, failure: event.reason })
        break
    }
  }
  return [...attempts.values()].map((attempt) => ({
    id: attempt.id,
    payer: attempt.id.slice(0, attempt.id.indexOf(':')),
    network: attempt.network,
    payTo: attempt.payTo,
    asset: attempt.asset,
    amount: BigInt(attempt.amount),
    resource: attempt.resource,
    expirationLedger: attempt.expirationLedger,
    firstSeen: attempt.at,
    ...(outcomes.get(attempt.id) ?? { served: null, citedHash: null, failure: null }),
  }))
}

/**
 * Decide one payment.
 *
 * The facilitator's word is not used: not its success flag, and not its
 * transaction hash. A payment counts as made when a transaction carrying the
 * buyer's signed nonce credited the seller, and as never made once the ledger
 * has been read past the signature's last valid ledger.
 */
export function judge(payment: Payment, view: LedgerView): Judgement {
  const paidBy = view.credits.filter((credit) => credit.authorizationIds.includes(payment.id))
  const exact = paidBy.find((credit) => credit.asset === payment.asset && credit.amount === payment.amount)
  const credit = exact ?? paidBy[0] ?? null
  return { payment, credit, verdict: verdictFor(payment, view, credit, exact !== undefined) }
}

function verdictFor(payment: Payment, view: LedgerView, credit: Credit | null, inFull: boolean): Verdict {
  if (credit === null) {
    if (!view.readableAssets.has(payment.asset)) return 'unreadable'
    if (view.tip < payment.expirationLedger + LAG_MARGIN) return 'pending'
    if (payment.served === null) return 'outcome_unknown'
    return payment.served ? 'served_unpaid' : 'not_charged'
  }
  if (payment.served === null) return 'outcome_unknown'
  if (!payment.served) return 'paid_not_served'
  return inFull ? 'settled' : 'wrong_payment'
}
