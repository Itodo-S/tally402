import type { x402ResourceServer } from '@x402/core/server'
import { readPayment } from './authorization.js'
import type { PaymentLog } from './log.js'
import { isKnownNetwork, stellarNetwork } from './networks.js'

type Hooks = Pick<
  x402ResourceServer,
  'onBeforeSettle' | 'onAfterSettle' | 'onSettleFailure' | 'onVerifiedPaymentCanceled'
>
type SettleContext = Parameters<Parameters<x402ResourceServer['onBeforeSettle']>[0]>[0]

/**
 * Write every Stellar payment this server handles to `log`.
 *
 * Only the `exact` scheme on Stellar is recorded; other schemes and chains pass
 * through untouched.
 *
 * If the log cannot be written before settling, the payment is refused: x402
 * treats a failed hook there as "do not settle", so the buyer keeps their money
 * rather than making a payment nobody recorded.
 */
export function record(server: Hooks, log: PaymentLog): void {
  const now = () => new Date().toISOString()

  server.onBeforeSettle(async (context) => {
    if (!isRecorded(context)) return
    const { requirements, paymentPayload } = context
    const { id, expirationLedger } = authorizationOf(context)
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
    await log.append({
      type: 'settled',
      id: authorizationOf(context).id,
      at: now(),
      txHash: context.result.transaction || null,
    })
  })

  server.onSettleFailure(async (context) => {
    if (!isRecorded(context)) return
    await log.append({
      type: 'failed',
      id: authorizationOf(context).id,
      at: now(),
      txHash: context.result?.transaction || null,
      reason: context.result?.errorReason ?? context.error.name,
    })
  })

  server.onVerifiedPaymentCanceled(async (context) => {
    // With nothing settled yet, a failed request costs the buyer nothing.
    if (!isRecorded(context) || context.settledPhases.length === 0) return
    await log.append({ type: 'undelivered', id: authorizationOf(context).id, at: now(), reason: context.reason })
  })
}

function isRecorded({ requirements }: SettleContext): boolean {
  return requirements.scheme === 'exact' && isKnownNetwork(requirements.network)
}

function authorizationOf({ paymentPayload, requirements }: SettleContext) {
  return readPayment(paymentPayload.payload, stellarNetwork(requirements.network))
}
