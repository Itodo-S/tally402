import { AfterSettleAbortError, type x402ResourceServer } from '@x402/core/server'
import { readPayment } from './authorization.js'
import { HorizonConfirmer, type Confirmer, type ExpectedPayment } from './confirm.js'
import { Guard, type GuardOptions } from './guard.js'
import type { AttemptEvent, PaymentEvent, PaymentLog } from './log.js'
import { isKnownNetwork, stellarNetwork } from './networks.js'

type Hooks = Pick<
  x402ResourceServer,
  'onBeforeSettle' | 'onAfterSettle' | 'onSettleFailure' | 'onVerifiedPaymentCanceled'
>
type SettleContext = Parameters<Parameters<x402ResourceServer['onBeforeSettle']>[0]>[0]

export interface ProtectOptions extends GuardOptions {
  /** The Horizon server to confirm payments with. Defaults to the public one for each network. */
  readonly horizonUrl?: string
  /** Confirm payments some other way. */
  readonly confirmerFor?: (network: string) => Confirmer
}

/**
 * Write every Stellar payment this server handles to `log`, and change nothing else.
 *
 * Only the `exact` scheme on Stellar is recorded; other schemes and chains pass
 * through untouched.
 *
 * If the log cannot be written before settling, the payment is refused: x402
 * treats a failed hook there as "do not settle", so the buyer keeps their money
 * rather than making a payment nobody recorded.
 */
export function record(server: Hooks, log: PaymentLog): void {
  attach(server, log, () => null)
}

/**
 * Do what `record` does, and let the ledger decide who gets served.
 *
 * - A response goes out only once the payment is on the ledger, whatever the
 *   facilitator says.
 * - A buyer the facilitator turns away is served after all if they did pay.
 * - One payment buys one response.
 *
 * Payments already used are read back from `log` on start, so a restart does
 * not forget them. Until that is done, no payment is settled; if the log cannot
 * be read, none is. Several processes selling the same thing do not see each
 * other's payments, but `tally402 check` finds one accepted by two of them.
 */
export function protect(server: Hooks, log: PaymentLog, options: ProtectOptions = {}): void {
  const { horizonUrl } = options
  const client = horizonUrl === undefined ? {} : { url: horizonUrl }
  const confirmerFor = options.confirmerFor ?? ((name) => new HorizonConfirmer(stellarNetwork(name), client))
  const guards = new Map<string, Guard>()
  const guardFor = (network: string) => {
    const guard = guards.get(network) ?? new Guard(confirmerFor(network), options)
    guards.set(network, guard)
    return guard
  }
  const remembered = rememberUsed(log, guardFor)
  remembered.catch(() =>
    console.error('tally402: the payment log could not be read, so no payment will be taken until it can be'),
  )
  attach(server, log, guardFor, remembered)
}

/** Tell each network's guard which payments the log says were used. */
async function rememberUsed(log: PaymentLog, guardFor: (network: string) => Guard): Promise<void> {
  const attempts = new Map<string, AttemptEvent>()
  for (const event of (await log.read?.()) ?? []) {
    if (event.type === 'attempt') attempts.set(event.id, event)
    const attempt = attempts.get(event.id)
    if (event.type !== 'settled' || attempt === undefined || !isKnownNetwork(attempt.network)) continue
    // Older logs do not say which ledger. The signature's last ledger comes after it, so it is a safe stand-in.
    guardFor(attempt.network).remember(event.id, event.ledger ?? attempt.expirationLedger)
  }
}

function attach(
  server: Hooks,
  log: PaymentLog,
  guardFor: (network: string) => Guard | null,
  ready: Promise<void> = Promise.resolve(),
): void {
  const now = () => new Date().toISOString()
  /** Record an outcome already decided. The buyer's answer must not change because a disk is full. */
  const note = (event: PaymentEvent) =>
    log.append(event).catch(() => console.warn(`tally402: could not record that payment ${event.id} ${event.type}`))

  server.onBeforeSettle(async (context) => {
    if (!isRecorded(context)) return
    const { requirements, paymentPayload } = context
    const { id, expirationLedger } = authorizationOf(context)
    await ready // Throwing here means "do not settle": the buyer keeps their money.
    const guard = guardFor(requirements.network)
    if (guard !== null && !(await guard.ready())) {
      return { abort: true, reason: 'tally402_ledger_unavailable' }
    }
    await log.append({
      type: 'attempt',
      id,
      at: now(),
      network: requirements.network,
      payTo: requirements.payTo,
      asset: requirements.asset,
      amount: requirements.amount,
      resource: paymentPayload.resource?.url ?? null,
      expirationLedger,
    })
  })

  server.onAfterSettle(async (context) => {
    if (!isRecorded(context)) return
    const { id } = authorizationOf(context)
    const txHash = context.result.transaction || null
    const decision = await guardFor(context.requirements.network)?.confirm(expectedPayment(context), txHash)
    if (decision?.release === false) {
      await note({ type: 'failed', id, at: now(), txHash, reason: decision.reason })
      throw new AfterSettleAbortError(decision.reason)
    }
    await note(
      decision === undefined
        ? { type: 'settled', id, at: now(), txHash }
        : { type: 'settled', id, at: now(), txHash: decision.payment.txHash, ledger: decision.payment.ledger },
    )
  })

  server.onSettleFailure(async (context) => {
    if (!isRecorded(context)) return
    const { id, payer } = authorizationOf(context)
    const { network } = context.requirements
    const txHash = context.result?.transaction || null
    const decision = await guardFor(network)?.recover(expectedPayment(context), txHash)
    if (decision?.release) {
      const { txHash: found, ledger } = decision.payment
      await note({ type: 'settled', id, at: now(), txHash: found, ledger })
      return { recovered: true, result: { success: true, transaction: found, network, payer } }
    }
    const reason = context.result?.errorReason ?? context.error.name
    const unread = decision?.reason === 'tally402_ledger_unavailable' ? ', and the ledger could not be read' : ''
    await note({ type: 'failed', id, at: now(), txHash, reason: `${reason}${unread}` })
    return
  })

  server.onVerifiedPaymentCanceled(async (context) => {
    // With nothing settled yet, a failed request costs the buyer nothing.
    if (!isRecorded(context) || context.settledPhases.length === 0) return
    await note({ type: 'undelivered', id: authorizationOf(context).id, at: now(), reason: context.reason })
  })
}

function isRecorded({ requirements }: SettleContext): boolean {
  return requirements.scheme === 'exact' && isKnownNetwork(requirements.network)
}

function authorizationOf({ paymentPayload, requirements }: SettleContext) {
  return readPayment(paymentPayload.payload, stellarNetwork(requirements.network))
}

function expectedPayment(context: SettleContext): ExpectedPayment {
  const { id, payer } = authorizationOf(context)
  const { payTo, asset, amount } = context.requirements
  return { id, payer, payTo, asset, amount: BigInt(amount) }
}
