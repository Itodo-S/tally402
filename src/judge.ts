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
  /** How many responses were handed over for this one payment. */
  readonly timesServed: number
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
  | 'served_again' // Paid once, and served more than once.
  | 'paid_not_served' // The money arrived, and the buyer was refused.
  | 'wrong_payment' // The money arrived, but not the price or the token asked for.
  | 'outcome_unknown' // The server stopped before recording how it ended.
  | 'not_charged' // Refused, and not paid. Nobody lost anything.
  | 'pending' // Too early to say: the payment could still land.
  | 'unreadable' // In a token or an account this tool cannot read yet.

/** Verdicts where someone lost money, or may have without this tool being able to tell. */
export const PROBLEMS: ReadonlySet<Verdict> = new Set([
  'served_unpaid',
  'served_again',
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

interface Outcome {
  readonly timesServed: number
  readonly citedHash: string | null
  readonly failure: string | null
}

/** Fold the log into one record per payment, in the order they were first seen. */
export function paymentsIn(events: readonly PaymentEvent[]): Payment[] {
  const attempts = new Map<string, AttemptEvent>()
  const outcomes = new Map<string, Outcome>()
  for (const event of events) {
    if (event.type === 'attempt') {
      // A buyer may send a refused payment again. It is still one payment: its nonce works once.
      if (!attempts.has(event.id)) attempts.set(event.id, event)
      continue
    }
    const before = outcomes.get(event.id) ?? { timesServed: 0, citedHash: null, failure: null }
    switch (event.type) {
      case 'settled':
        outcomes.set(event.id, {
          timesServed: before.timesServed + 1,
          citedHash: event.txHash ?? before.citedHash,
          failure: null,
        })
        break
      case 'failed':
        // Once served, a later refusal of the same payment changes nothing.
        if (before.timesServed > 0) break
        outcomes.set(event.id, { ...before, citedHash: event.txHash ?? before.citedHash, failure: event.reason })
        break
      case 'undelivered':
        // Takes back the `settled` before it: that response never went out.
        outcomes.set(event.id, {
          ...before,
          timesServed: Math.max(0, before.timesServed - 1),
          failure: event.reason,
        })
        break
    }
  }
  return [...attempts.values()].map((attempt) => {
    const outcome = outcomes.get(attempt.id)
    return {
      id: attempt.id,
      payer: attempt.id.slice(0, attempt.id.indexOf(':')),
      network: attempt.network,
      payTo: attempt.payTo,
      asset: attempt.asset,
      amount: BigInt(attempt.amount),
      resource: attempt.resource,
      expirationLedger: attempt.expirationLedger,
      firstSeen: attempt.at,
      served: outcome === undefined ? null : outcome.timesServed > 0,
      timesServed: outcome?.timesServed ?? 0,
      citedHash: outcome?.citedHash ?? null,
      failure: outcome?.failure ?? null,
    }
  })
}

/**
 * Decide every payment.
 *
 * The facilitator's word is not used: not its success flag, and not its
 * transaction hash. A payment counts as made when a transaction carrying the
 * buyer's signed nonce credited the seller, and as never made once the ledger
 * has been read past the signature's last valid ledger.
 *
 * Each credit answers for one payment only. The network accepts a transaction
 * carrying signatures it does not use, so a facilitator can attach a second
 * buyer authorisation to a single payment and have both nonces on the ledger.
 */
export function judge(payments: readonly Payment[], view: LedgerView): Judgement[] {
  const carrying = Map.groupBy(
    view.credits.flatMap((credit) => credit.authorizationIds.map((id) => ({ id, credit }))),
    ({ id }) => id,
  )
  const used = new Set<Credit>()
  return payments.map((payment) => {
    const paidBy = (carrying.get(payment.id) ?? []).map(({ credit }) => credit).filter((credit) => !used.has(credit))
    const exact = paidBy.find((credit) => credit.asset === payment.asset && credit.amount === payment.amount)
    const credit = exact ?? paidBy[0] ?? null
    if (credit !== null) used.add(credit)
    return { payment, credit, verdict: verdictFor(payment, view, credit, exact !== undefined) }
  })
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
  if (!inFull) return 'wrong_payment'
  return payment.timesServed > 1 ? 'served_again' : 'settled'
}
