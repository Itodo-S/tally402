import { readFileSync } from 'node:fs'
import { HorizonClient } from '@nostro-labs/nostro'
import { expect, it } from 'vitest'
import { authorizationsIn, readPayment } from '../src/authorization.ts'
import { check } from '../src/check.ts'
import { formatReport } from '../src/format.ts'
import { HorizonLedger } from '../src/ledger.ts'
import type { PaymentEvent } from '../src/log.ts'
import { contractOf, stellarNetwork } from '../src/networks.ts'
import { NETWORK, signedTransfer, testnet, XLM } from './helpers.ts'

/**
 * Horizon's real answers about two x402 payments made on testnet on 2026-12-17
 * through the x402.org facilitator: same buyer, same price, seconds apart.
 */
const recorded = JSON.parse(readFileSync(new URL('./fixtures/horizon-testnet.json', import.meta.url), 'utf8')) as Record<
  string,
  { status: number; body: { envelope_xdr: string } }
>
const SELLER = 'GBLQL5MHIPGEXAJFFMRXJZZYQSLQOUXJBUUUO42RT7UXCJYUYYPOBYWH'
const PAYER = 'GC75JHZW7HSSTXXMXCIQ2EV54NWFMPTSUVVIXE7NGYDBZ3I5M7AZT7SE'
const FIRST = { nonce: '7280527962776550580', tx: '08a5e58696729c3a73e9ea9b820aecfcb9d1850db55a5ec5a37922a825677691' }
const SECOND = { nonce: '3788266891560726522', tx: 'd78a7caf27c92097794a60a49b7b501ae68b90696d60d40ed7fb0df51710db54' }

function replay(): HorizonLedger {
  const url = 'https://horizon.test'
  const client = new HorizonClient({
    url,
    retries: 0,
    fetch: async (input) => {
      const path = String(input).slice(url.length)
      const answer = recorded[path]
      if (answer === undefined) throw new Error(`not recorded: ${path}`)
      return Response.json(answer.body, { status: answer.status })
    },
  })
  return new HorizonLedger({ network: testnet, client })
}

function bought(nonce: string, outcome: 'settled' | 'failed', txHash: string | null): PaymentEvent[] {
  const id = `${PAYER}:${nonce}`
  const at = '2026-12-17T04:55:30.000Z'
  return [
    { type: 'attempt', id, at, network: NETWORK, payTo: SELLER, asset: XLM, amount: '100000', resource: '/data', expirationLedger: 6291993 },
    outcome === 'settled' ? { type: 'settled', id, at, txHash } : { type: 'failed', id, at, txHash, reason: 'timeout' },
  ]
}

it('matches real testnet payments by the nonce the buyer signed', async () => {
  const events = [...bought(FIRST.nonce, 'settled', FIRST.tx), ...bought(SECOND.nonce, 'settled', SECOND.tx)]
  const [report] = await check(events, replay)
  expect(report).toMatchObject({
    ok: true,
    unexplained: [],
    findings: [
      { verdict: 'settled', credit: { txHash: FIRST.tx } },
      { verdict: 'settled', credit: { txHash: SECOND.tx } },
    ],
  })
})

it('finds the right transaction when the facilitator names none, or the wrong one', async () => {
  const events = [...bought(FIRST.nonce, 'failed', null), ...bought(SECOND.nonce, 'settled', FIRST.tx)]
  const [report] = await check(events, replay)
  expect(report?.findings).toMatchObject([
    { verdict: 'paid_not_served', credit: { txHash: FIRST.tx } },
    { verdict: 'settled', credit: { txHash: SECOND.tx } },
  ])
})

it('looks up the transaction a facilitator made up', async () => {
  const invented = 'f'.repeat(64)
  const [report] = await check(bought('1', 'settled', invented), replay)
  expect(report?.findings).toMatchObject([{ verdict: 'served_unpaid', citedStatus: 'missing' }])
  expect(report?.unexplained.map((credit) => credit.txHash)).toEqual([FIRST.tx, SECOND.tx])
  const text = formatReport(report!)
  expect(text).toContain('SERVED, NEVER PAID')
  expect(text).toContain('0.01 XLM')
  expect(text).toContain(`${invented}, which is not on the ledger`)
})

it('does not call a payment unpaid in a token or an account it cannot read', async () => {
  const [attempt, settled] = bought('1', 'settled', null) as [PaymentEvent, PaymentEvent]
  const token = { ...attempt, asset: 'CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA' } as PaymentEvent
  const contract = { ...attempt, payTo: XLM } as PaymentEvent
  for (const event of [token, contract]) {
    const [report] = await check([event, settled], replay)
    expect(report).toMatchObject({ ok: false, findings: [{ verdict: 'unreadable' }] })
  }
})

it('reads the nonce and expiry from what the buyer sent and from the ledger', () => {
  const onLedger = recorded[`/transactions/${FIRST.tx}`]!.body.envelope_xdr
  expect(authorizationsIn(onLedger, testnet)).toEqual([
    { id: `${PAYER}:${FIRST.nonce}`, payer: PAYER, nonce: FIRST.nonce, expirationLedger: 6291993 },
  ])
  for (const credentials of ['address', 'addressV2'] as const) {
    const transaction = signedTransfer({ payer: PAYER, payTo: SELLER, nonce: -5n, credentials })
    expect(readPayment({ transaction }, testnet).id).toBe(`${PAYER}:-5`)
  }
  expect(() => readPayment({}, testnet)).toThrow('no transaction')
})

it('derives the USDC contracts x402 uses', async () => {
  const { USDC_PUBNET_ADDRESS, USDC_TESTNET_ADDRESS } = await import('@x402/stellar')
  expect(contractOf(testnet.usdc, testnet)).toBe(USDC_TESTNET_ADDRESS)
  const pubnet = stellarNetwork('stellar:pubnet')
  expect(contractOf(pubnet.usdc, pubnet)).toBe(USDC_PUBNET_ADDRESS)
})
