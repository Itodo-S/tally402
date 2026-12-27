import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { check } from '../src/check.ts'
import { Guard } from '../src/guard.ts'
import { FileLog, MemoryLog, type PaymentEvent, type PaymentLog } from '../src/log.ts'
import { protect } from '../src/record.ts'
import { EXPIRES, FakeLedger, NETWORK, openShop, PRICE, XLM, type Shop } from './helpers.ts'

/** The same shop and the same cheating as gaps.test.ts, with `protect` in place of `record`. */
const FAST = { confirmMs: 150, recoverMs: 30, intervalMs: 10 }
const SERVED = { status: 200, body: 'paid content' }

let log: MemoryLog
let ledger: FakeLedger
let shop: Shop

const guarded = (flow?: 'upfront') =>
  openShop(log, {
    ...(flow === undefined ? {} : { flow }),
    attach: (server, to) => protect(server, to, { ...FAST, confirmerFor: () => ledger }),
  })
const pay = (nonce: number) => ledger.pay(`${shop.payer}:${nonce}`)

beforeEach(async () => {
  log = new MemoryLog()
  ledger = new FakeLedger()
  shop = await guarded()
})
afterEach(() => shop.close())

/** Whatever happened, tally402's own check must find nobody out of pocket. */
async function nobodyLost(expected: readonly string[]) {
  const [report] = await check(log.events, () => ledger)
  expect(report?.findings.map((finding) => finding.verdict)).toEqual(expected)
  expect(report?.ok).toBe(true)
}

describe('a facilitator that claims success', () => {
  it('is believed when the payment is on the ledger', async () => {
    shop.onSettle = () => pay(1)
    expect(await shop.buy(1n)).toEqual(SERVED)
    await nobodyLost(['settled'])
  })

  it('cannot get a response released without a payment', async () => {
    const answer = await shop.buy(1n)
    expect(answer).toMatchObject({ status: 402, reason: 'tally402_payment_not_found' })
    expect(answer.body).not.toContain('paid content')
    await nobodyLost(['not_charged'])
  })

  it('cannot pass off another sale as this one', async () => {
    shop.onSettle = () => ledger.credits.length === 0 && pay(1)
    expect(await shop.buy(1n)).toEqual(SERVED)
    expect((await shop.buy(2n)).status).toBe(402)
    await nobodyLost(['settled', 'not_charged'])
  })

  it('is given time for the ledger to catch up', async () => {
    shop.onSettle = () => void setTimeout(() => pay(1), 25)
    expect(await shop.buy(1n)).toEqual(SERVED)
  })
})

describe('a facilitator that claims failure', () => {
  it.each([
    ['says so', { success: false, transaction: '', errorReason: 'settlement_failed' }],
    ['never answers', 'hang up'],
  ] as const)('is overruled when it %s but the buyer paid', async (_, reply) => {
    shop.reply = reply
    shop.onSettle = () => pay(1)
    expect(await shop.buy(1n)).toEqual(SERVED)
    expect(log.events.at(-1)).toMatchObject({ type: 'settled', txHash: 'b'.repeat(64) })
    await nobodyLost(['settled'])
  })

  // Seen live: one stalled lookup outlasted the whole search, and a buyer who had paid was refused.
  it('is still overruled when the first lookups stall', async () => {
    shop.reply = { success: false, transaction: '', errorReason: 'settlement_failed' }
    shop.onSettle = () => {
      pay(1)
      ledger.stalls = 2 // Together these take longer than recoverMs.
    }
    expect(await shop.buy(1n)).toEqual(SERVED)
    await nobodyLost(['settled'])
  })

  it('leaves a note when the ledger could not be read either', async () => {
    shop.reply = { success: false, transaction: '', errorReason: 'settlement_failed' }
    shop.onSettle = () => void (ledger.down = true)
    expect((await shop.buy(1n)).status).toBe(402)
    expect(log.events.at(-1)).toMatchObject({ reason: 'settlement_failed, and the ledger could not be read' })
  })

  it('is believed when there is no payment', async () => {
    shop.reply = { success: false, transaction: '', errorReason: 'insufficient_balance' }
    expect(await shop.buy(1n)).toMatchObject({ status: 402, reason: 'insufficient_balance' })
    await nobodyLost(['not_charged'])
  })
})

describe('one payment buys one response', () => {
  beforeEach(() => void (shop.onSettle = () => ledger.credits.length === 0 && pay(1)))

  it('when it is sent again later', async () => {
    expect(await shop.buy(1n)).toEqual(SERVED)
    expect(await shop.buy(1n)).toMatchObject({ status: 402, reason: 'tally402_payment_already_used' })
    await nobodyLost(['settled'])
  })

  it('when it is sent many times at once', async () => {
    const answers = await Promise.all(Array.from({ length: 8 }, () => shop.buy(1n)))
    expect(answers.filter((answer) => answer.status === 200)).toHaveLength(1)
    await nobodyLost(['settled'])
  })
})

it('stops taking payments while the ledger cannot be read, and starts again after', async () => {
  shop.onSettle = () => {
    pay(shop.settlements)
    if (shop.settlements === 1) ledger.down = true
  }
  // The first sale is already under way when the ledger goes down.
  expect(await shop.buy(1n)).toMatchObject({ status: 402, reason: 'tally402_ledger_unavailable' })
  // The next buyer is refused before any money moves.
  expect((await shop.buy(2n)).status).toBe(402)
  expect(shop.settlements).toBe(1)

  ledger.down = false
  expect(await shop.buy(2n)).toEqual(SERVED)

  // The one caught in the middle did pay, and the check says so.
  const [report] = await check(log.events, () => ledger)
  expect(report?.findings.map((finding) => finding.verdict)).toEqual(['paid_not_served', 'settled'])
})

it.each([
  ['confirmed', { success: true, transaction: 'b'.repeat(64) }, true, 200],
  ['recovered', { success: false, transaction: '', errorReason: 'settlement_failed' }, true, 200],
  ['refused', { success: true, transaction: 'f'.repeat(64) }, false, 402],
] as const)('gives a %s buyer the same answer when the result cannot be recorded', async (_, reply, paid, status) => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const append = log.append.bind(log)
  log.append = (event) => (event.type === 'attempt' ? append(event) : Promise.reject(new Error('disk full')))
  shop.reply = reply
  shop.onSettle = () => paid && pay(1)
  expect((await shop.buy(1n)).status).toBe(status)
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not record'))
  warn.mockRestore()
})

it('does not run the API for an up-front payment that never arrived', async () => {
  const upfront = await guarded('upfront')
  try {
    expect((await upfront.buy(1n)).status).toBe(402)
    expect(upfront.calls).toBe(0)
  } finally {
    upfront.close()
  }
})

it('refuses a payment too old to remember, rather than risk selling it twice', async () => {
  const guard = new Guard(ledger, FAST)
  const payment = (nonce: number) => ({ id: `${shop.payer}:${nonce}`, payer: shop.payer, payTo: shop.seller, asset: XLM, amount: PRICE })
  const paidIn = (nonce: number, at: number) => ledger.pay(payment(nonce).id, { ledger: at })
  paidIn(1, 1_000)
  paidIn(2, 1_181)
  paidIn(3, 1_001)
  expect(await guard.confirm(payment(1), null)).toMatchObject({ release: true })
  expect(await guard.confirm(payment(2), null)).toMatchObject({ release: true }) // Payment 1 is forgotten here.
  expect(await guard.confirm(payment(1), null)).toMatchObject({ release: false, reason: 'tally402_payment_already_used' })
  expect(await guard.confirm(payment(3), null)).toMatchObject({ release: true })
})

describe('after a restart', () => {
  /** The same shop, opened again on `to` as if its server had restarted. */
  const reopen = (to: PaymentLog) =>
    openShop(to, {
      seller: shop.seller,
      payer: shop.payer,
      attach: (server, log) => protect(server, log, { ...FAST, confirmerFor: () => ledger }),
    })

  it('still refuses a payment that was already used', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'tally402-'))
    const path = join(folder, 'payments.jsonl')
    try {
      const before = new FileLog(path)
      shop.close()
      shop = await reopen(before)
      shop.onSettle = () => ledger.credits.length === 0 && pay(1)
      expect(await shop.buy(1n)).toEqual(SERVED)
      await before.close()
      shop.close()

      const after = new FileLog(path)
      shop = await reopen(after)
      expect(await shop.buy(1n)).toMatchObject({ status: 402, reason: 'tally402_payment_already_used' })
      shop.onSettle = () => pay(2)
      expect(await shop.buy(2n)).toEqual(SERVED) // New payments are taken as before.
      await after.close()
      expect((await after.read()).filter((event) => event.type === 'settled')).toEqual([
        expect.objectContaining({ ledger: EXPIRES - 10 }),
        expect.objectContaining({ ledger: EXPIRES - 10 }),
      ])
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
  })

  it('reads logs written before ledgers were recorded', async () => {
    const id = `${shop.payer}:1`
    const at = new Date().toISOString()
    const old = new MemoryLog()
    old.events.push(
      { type: 'attempt', id, at, network: NETWORK, payTo: shop.seller, asset: XLM, amount: PRICE.toString(), resource: null, expirationLedger: EXPIRES },
      { type: 'settled', id, at, txHash: 'b'.repeat(64) },
    )
    shop.close()
    shop = await reopen(old)
    pay(1)
    expect(await shop.buy(1n)).toMatchObject({ status: 402, reason: 'tally402_payment_already_used' })
  })

  it('takes no payment while it cannot tell which were used', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const unreadable: PaymentLog = {
      append: async () => {},
      read: async (): Promise<PaymentEvent[]> => Promise.reject(new Error('line 7 of the payment log is not JSON')),
    }
    shop.close()
    shop = await reopen(unreadable)
    shop.onSettle = () => pay(1)
    expect((await shop.buy(1n)).status).toBe(402)
    expect(shop.settlements).toBe(0)
    expect(error).toHaveBeenCalledWith(expect.stringContaining('could not be read'))
    error.mockRestore()
  })
})
