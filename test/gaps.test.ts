import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { check } from '../src/check.ts'
import { MemoryLog, type PaymentEvent, type PaymentLog } from '../src/log.ts'
import { EXPIRES, FakeLedger, openShop, PRICE, type Shop } from './helpers.ts'

/**
 * Each test buys from a paid API through x402's own middleware, then asks
 * tally402 what really happened. Only the facilitator and the ledger are fakes.
 */
let log: MemoryLog
let ledger: FakeLedger
let shop: Shop

beforeEach(async () => {
  log = new MemoryLog()
  ledger = new FakeLedger()
  shop = await openShop(log)
})
afterEach(() => shop.close())

async function verdicts() {
  const [report] = await check(log.events, () => ledger)
  return report?.findings.map((finding) => finding.verdict)
}

describe('gap 1: the facilitator reports success for a payment that never happened', () => {
  it('is served by x402, and caught here', async () => {
    shop.reply = { success: true, transaction: 'f'.repeat(64) }

    expect(await shop.buy(1n)).toEqual({ status: 200, body: 'paid content' })

    const [report] = await check(log.events, () => ledger)
    expect(report?.ok).toBe(false)
    expect(report?.findings).toMatchObject([{ verdict: 'served_unpaid', citedStatus: 'missing', credit: null }])
  })

  it('is caught when the hash belongs to a different, real payment', async () => {
    const hash = 'c'.repeat(64)
    ledger.statuses.set(hash, 'succeeded')
    shop.reply = { success: true, transaction: hash }
    await shop.buy(1n)
    await shop.buy(2n)
    ledger.pay(`${shop.payer}:1`, { txHash: hash }) // One payment; both requests were told this hash.

    const [report] = await check(log.events, () => ledger)
    expect(report?.findings).toMatchObject([
      { verdict: 'settled' },
      { verdict: 'served_unpaid', citedStatus: 'succeeded' },
    ])
  })

  it('is not called unpaid while the payment could still land', async () => {
    await shop.buy(1n)
    ledger.tip = EXPIRES + 4
    expect(await verdicts()).toEqual(['pending'])
    ledger.tip = EXPIRES + 5
    expect(await verdicts()).toEqual(['served_unpaid'])
  })
})

describe('gap 2: the facilitator reports failure for a payment that went through', () => {
  it('is refused by x402, and the buyer is found to have paid', async () => {
    const hash = 'd'.repeat(64)
    shop.reply = { success: false, transaction: hash, errorReason: 'settle_exact_stellar_transaction_failed' }

    expect((await shop.buy(1n)).status).toBe(402)

    const credit = ledger.pay(`${shop.payer}:1`, { txHash: hash })
    const [report] = await check(log.events, () => ledger)
    expect(report?.ok).toBe(false)
    expect(report?.findings).toMatchObject([{ verdict: 'paid_not_served', credit }])
  })

  it('is found when the facilitator never answered, so there is no hash to look up', async () => {
    shop.reply = 'hang up'

    expect((await shop.buy(1n)).status).not.toBe(200)

    expect(log.events.map((event) => event.type)).toEqual(['attempt', 'failed'])
    expect(log.events[1]).toMatchObject({ txHash: null })
    ledger.pay(`${shop.payer}:1`)
    expect(await verdicts()).toEqual(['paid_not_served'])
  })

  it('is not a problem when the payment really did fail', async () => {
    shop.reply = { success: false, transaction: '', errorReason: 'insufficient_balance' }
    await shop.buy(1n)

    const [report] = await check(log.events, () => ledger)
    expect(report).toMatchObject({ ok: true, findings: [{ verdict: 'not_charged' }] })
  })
})

describe('ordinary traffic', () => {
  it('tells apart two identical payments from one buyer', async () => {
    await shop.buy(1n)
    await shop.buy(2n)
    ledger.pay(`${shop.payer}:2`)
    expect(await verdicts()).toEqual(['served_unpaid', 'settled'])
  })

  it('notices a payment of the wrong amount, or in the wrong token', async () => {
    await shop.buy(1n)
    await shop.buy(2n)
    ledger.pay(`${shop.payer}:1`, { amount: PRICE - 1n })
    ledger.pay(`${shop.payer}:2`, { asset: 'a lookalike token' })
    expect(await verdicts()).toEqual(['wrong_payment', 'wrong_payment'])
  })

  it('counts a refused payment that the buyer sent again as one payment', async () => {
    const accepted = shop.reply
    shop.reply = { success: false, transaction: '', errorReason: 'try_again_later' }
    expect((await shop.buy(1n)).status).toBe(402)
    shop.reply = accepted
    expect((await shop.buy(1n)).status).toBe(200)
    ledger.pay(`${shop.payer}:1`)
    expect(await verdicts()).toEqual(['settled'])
  })

  it('notices one payment being accepted twice', async () => {
    expect((await shop.buy(1n)).status).toBe(200)
    expect((await shop.buy(1n)).status).toBe(200) // The facilitator should have refused the second.
    ledger.pay(`${shop.payer}:1`)
    const [report] = await check(log.events, () => ledger)
    expect(report).toMatchObject({ ok: false, findings: [{ verdict: 'served_again', payment: { timesServed: 2 } }] })
  })

  it('reports money that answers to no request', async () => {
    await shop.buy(1n)
    ledger.pay(`${shop.payer}:1`)
    const stray = ledger.pay(`${shop.payer}:99`)
    const [report] = await check(log.events, () => ledger)
    expect(report).toMatchObject({ ok: true, unexplained: [stray] })
  })

  it('records nothing when the API fails before any money moves', async () => {
    shop.broken = true
    expect((await shop.buy(1n)).status).toBe(500)
    expect(log.events).toEqual([])
    expect(shop.settlements).toBe(0)
  })
})

it('finds a buyer who paid up front for a request that then failed', async () => {
  const upfront = await openShop(log, { flow: 'upfront' })
  try {
    upfront.broken = true
    expect((await upfront.buy(1n)).status).toBe(500)
    expect(log.events.map((event) => event.type)).toEqual(['attempt', 'settled', 'undelivered'])
    ledger.pay(`${upfront.payer}:1`)
    expect(await verdicts()).toEqual(['paid_not_served'])
  } finally {
    upfront.close()
  }
})

it('refuses the payment, without settling it, when the log cannot be written', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const full: PaymentLog = { append: () => Promise.reject(new Error('disk full')) }
  const unlucky = await openShop(full)
  try {
    const { status, body } = await unlucky.buy(1n)
    expect(status).not.toBe(200)
    expect(body).not.toContain('paid content')
    expect(unlucky.settlements).toBe(0)
  } finally {
    unlucky.close()
    warn.mockRestore()
  }
})

it('reports a payment whose result was never recorded', async () => {
  await shop.buy(1n)
  const crashed = log.events.filter((event: PaymentEvent) => event.type === 'attempt')
  ledger.pay(`${shop.payer}:1`)
  const [report] = await check(crashed, () => ledger)
  expect(report).toMatchObject({ ok: false, findings: [{ verdict: 'outcome_unknown' }] })
})
