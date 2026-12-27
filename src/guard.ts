import { setTimeout as sleep } from 'node:timers/promises'
import type { Confirmation, Confirmer, ExpectedPayment } from './confirm.js'

export interface GuardOptions {
  /** How long to look for a payment the facilitator says was made. Default 15 seconds. */
  readonly confirmMs?: number
  /**
   * How long to look for a payment the facilitator says failed. Default 3 seconds.
   * Only reads that work count: while the ledger cannot be read, `confirmMs` applies.
   */
  readonly recoverMs?: number
  /** Pause between looks. Default 1 second. */
  readonly intervalMs?: number
}

/** Why a response was held back. These reach the buyer as x402's `errorReason`. */
export type Refusal =
  | 'tally402_payment_not_found' // The ledger was read, and the payment is not on it.
  | 'tally402_payment_already_used' // The payment is real, and has already bought a response.
  | 'tally402_ledger_unavailable' // The ledger could not be read.

export type Decision =
  | { readonly release: true; readonly payment: Confirmation }
  | { readonly release: false; readonly reason: Refusal }

/**
 * How many ledgers a payment is remembered for, about 15 minutes. An older
 * payment is refused as already used, which is what makes forgetting it safe.
 */
const MEMORY_LEDGERS = 180

/** Decides, from the ledger alone, whether a paid response may go out. */
export class Guard {
  private readonly confirmMs: number
  private readonly recoverMs: number
  private readonly intervalMs: number
  /** Payments that have bought a response, and the ledger each was made in, oldest first. */
  private readonly used = new Map<string, number>()
  private newest = 0
  private reachable = true

  constructor(
    private readonly confirmer: Confirmer,
    { confirmMs = 15_000, recoverMs = 3_000, intervalMs = 1_000 }: GuardOptions = {},
  ) {
    this.confirmMs = confirmMs
    this.recoverMs = recoverMs
    this.intervalMs = intervalMs
  }

  /**
   * False when the ledger was unreachable last time and still is. Ask before
   * settling: taking money for something that cannot be confirmed would leave
   * the buyer charged and refused.
   */
  async ready(): Promise<boolean> {
    if (!this.reachable) {
      this.reachable = await this.confirmer.ping().then(
        () => true,
        () => false,
      )
    }
    return this.reachable
  }

  /** The facilitator says this was paid. Is it true? */
  confirm(payment: ExpectedPayment, citedHash: string | null): Promise<Decision> {
    return this.decide(payment, citedHash, this.confirmMs)
  }

  /** The facilitator says this failed. Was it paid anyway? */
  recover(payment: ExpectedPayment, citedHash: string | null): Promise<Decision> {
    return this.decide(payment, citedHash, this.recoverMs)
  }

  private async decide(payment: ExpectedPayment, citedHash: string | null, patienceMs: number): Promise<Decision> {
    const started = performance.now()
    for (;;) {
      const found = await this.look(payment, citedHash)
      if (found !== 'unreadable' && found !== null) return this.use(payment.id, found)
      // "Could not look" is not "looked, and it is not there". Never let it cut a search short.
      const limit = found === 'unreadable' ? Math.max(patienceMs, this.confirmMs) : patienceMs
      if (performance.now() - started + this.intervalMs > limit) {
        return {
          release: false,
          reason: found === 'unreadable' ? 'tally402_ledger_unavailable' : 'tally402_payment_not_found',
        }
      }
      await sleep(this.intervalMs)
    }
  }

  private async look(payment: ExpectedPayment, citedHash: string | null): Promise<Confirmation | 'unreadable' | null> {
    try {
      const found = await this.confirmer.find(payment, citedHash)
      this.reachable = true
      return found
    } catch {
      this.reachable = false
      return 'unreadable'
    }
  }

  /** Mark a payment as used before this process started, from the log. */
  remember(id: string, ledger: number): void {
    this.used.set(id, ledger)
    this.newest = Math.max(this.newest, ledger)
    this.forgetOld()
  }

  /** Spend a payment. Nothing here waits, so two requests cannot both spend the same one. */
  private use(id: string, payment: Confirmation): Decision {
    if (this.used.has(id) || payment.ledger < this.newest - MEMORY_LEDGERS) {
      return { release: false, reason: 'tally402_payment_already_used' }
    }
    this.used.set(id, payment.ledger)
    this.newest = Math.max(this.newest, payment.ledger)
    this.forgetOld()
    return { release: true, payment }
  }

  /** Oldest first. A payment remembered out of order is only kept a little longer, never forgotten early. */
  private forgetOld(): void {
    for (const [old, ledger] of this.used) {
      if (ledger >= this.newest - MEMORY_LEDGERS) break
      this.used.delete(old)
    }
  }
}
