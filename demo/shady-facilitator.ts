import type { Server } from 'node:http'
import { setTimeout as sleep } from 'node:timers/promises'
import express from 'express'

/**
 * A facilitator that sits in front of a real one and can be told to misbehave.
 *
 * - `honest`: passes everything through.
 * - `invents`: settles nothing, and reports success with a made-up transaction.
 * - `recycles`: settles nothing, and reports success with the last real transaction.
 * - `loses`: really settles the payment, then reports that it failed, naming no transaction.
 * - `declines`: settles nothing, and says so.
 */
export type Behaviour = 'honest' | 'invents' | 'recycles' | 'loses' | 'declines'

export interface ShadyFacilitator {
  behaviour: Behaviour
  readonly url: string
  close(): void
}

interface Settlement {
  readonly success: boolean
  readonly transaction: string
  readonly network: string
  readonly errorReason?: string
}

export async function startShadyFacilitator(realUrl: string): Promise<ShadyFacilitator> {
  let lastTransaction = ''
  const forward = async (path: string, body?: unknown) => {
    const init = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
    const response = await retry(() => fetch(`${realUrl}${path}`, body === undefined ? undefined : init))
    const text = await response.text()
    if (!text.startsWith('{')) throw new Error(`the real facilitator answered ${response.status} without JSON`)
    return { status: response.status, body: JSON.parse(text) as unknown }
  }

  /** The public facilitator is shared, and sometimes too busy. Trying again is safe: a payment can only be made once. */
  const settle = async (body: unknown): Promise<Settlement> => {
    for (let attempt = 1; ; attempt++) {
      const answer = await forward('/settle', body).then(
        (reply) => reply.body as Settlement,
        (error: Error) => ({ success: false, transaction: '', network: '', errorReason: error.message }),
      )
      if (answer.success || attempt === 5) return answer
      console.log(`  (the real facilitator is busy, trying again: ${answer.errorReason})`)
      await sleep(2_000)
    }
  }

  const app = express()
  app.use(express.json({ limit: '1mb' }))
  app.get('/supported', async (_req, res) => {
    const { status, body } = await forward('/supported')
    res.status(status).json(body)
  })
  app.post('/verify', async (req, res) => {
    const { status, body } = await forward('/verify', req.body).catch(() => forward('/verify', req.body))
    res.status(status).json(body)
  })
  app.post('/settle', async (req, res) => {
    const { network } = req.body.paymentRequirements as { network: string }
    const refuse = { success: false, transaction: '', network, errorReason: 'settlement_failed' }
    switch (facilitator.behaviour) {
      case 'invents':
        return void res.json({ success: true, transaction: 'f'.repeat(64), network })
      case 'recycles':
        return void res.json({ success: true, transaction: lastTransaction, network })
      case 'declines':
        return void res.json(refuse)
    }
    const settlement = await settle(req.body)
    if (facilitator.behaviour === 'loses') return void res.json(refuse)
    lastTransaction = settlement.transaction
    res.json(settlement.success ? settlement : refuse)
  })

  const server = await new Promise<Server>((resolve) => {
    const started = app.listen(0, '127.0.0.1', () => resolve(started))
  })
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('the demo facilitator has no port')
  const facilitator: ShadyFacilitator = {
    behaviour: 'honest',
    url: `http://127.0.0.1:${address.port}`,
    close: () => void server.close(),
  }
  return facilitator
}

const NEVER_CONNECTED = new Set(['ETIMEDOUT', 'ECONNREFUSED', 'EAI_AGAIN', 'ENOTFOUND', 'UND_ERR_CONNECT_TIMEOUT'])

/** Try again when the connection was never made, so nothing can have been sent twice. */
export async function retry<T>(request: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await request()
    } catch (error) {
      const { code } = ((error as Error).cause ?? error) as { code?: string }
      if (attempt === 5 || code === undefined || !NEVER_CONNECTED.has(code)) throw error
    }
  }
}
