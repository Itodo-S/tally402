import type { Finding, Report } from './check.js'
import type { Verdict } from './judge.js'
import { contractOf, stellarNetwork } from './networks.js'

const HEADINGS: Readonly<Record<Verdict, string>> = {
  served_unpaid: 'SERVED, NEVER PAID',
  served_again: 'PAID ONCE, SERVED MORE THAN ONCE',
  paid_not_served: 'PAID, NEVER SERVED',
  wrong_payment: 'PAID THE WRONG AMOUNT OR TOKEN',
  outcome_unknown: 'OUTCOME NOT RECORDED',
  unreadable: 'CANNOT BE CHECKED',
  pending: 'TOO EARLY TO SAY',
  not_charged: 'refused, not charged',
  settled: 'served and paid',
}
/** Verdicts worth a line each; the rest only need counting. */
const DETAILED: readonly Verdict[] = [
  'served_unpaid',
  'served_again',
  'paid_not_served',
  'wrong_payment',
  'outcome_unknown',
  'unreadable',
]

export function formatReport(report: Report): string {
  const of = (verdict: Verdict) => report.findings.filter((finding) => finding.verdict === verdict)
  const payments = report.findings.length === 1 ? '1 payment' : `${report.findings.length} payments`
  const read = report.tip === null ? 'not read' : `read to ledger ${report.tip}`
  const lines = [`${payments} to ${report.account}`, `${report.network}, ${read}`, '']
  for (const verdict of Object.keys(HEADINGS) as Verdict[]) {
    const count = of(verdict).length
    if (count > 0) lines.push(`${String(count).padStart(5)}  ${HEADINGS[verdict]}`)
  }
  for (const verdict of DETAILED) {
    const findings = of(verdict)
    if (findings.length > 0) lines.push('', HEADINGS[verdict], ...findings.flatMap(describe))
  }
  if (report.unexplained.length > 0) {
    lines.push('', 'ARRIVED WITH NO RECORDED REQUEST')
    for (const credit of report.unexplained) {
      lines.push(`  ${money(credit, report.network)} from ${credit.from ?? 'unknown'}`, `    ${credit.txHash}`)
    }
  }
  return lines.join('\n')
}

function describe(finding: Finding): string[] {
  const { payment } = finding
  const what = [payment.resource ?? 'unnamed resource', money(payment, payment.network), payment.firstSeen]
  return [`  ${what.join('  ')}`, `    from ${payment.payer}`, `    ${explain(finding)}`]
}

function explain({ verdict, payment, credit, citedStatus }: Finding): string {
  switch (verdict) {
    case 'served_unpaid':
      return `The facilitator reported success${cited(payment.citedHash, citedStatus)} The buyer's signature expired at ledger ${payment.expirationLedger}, so it can no longer be paid.`
    case 'served_again':
      return `Paid once, in ${credit?.txHash}, and served ${payment.timesServed} times.`
    case 'paid_not_served':
      return `The buyer was refused (${payment.failure ?? 'no reason given'}), but paid in ${credit?.txHash}. You owe them a refund or the response.`
    case 'wrong_payment':
      return `Received ${credit === null ? 'nothing' : money(credit, payment.network)} in ${credit?.txHash}.`
    case 'outcome_unknown':
      return credit === null
        ? 'The server stopped before recording the result. No payment arrived, and none can now.'
        : `The server stopped before recording the result, but the buyer paid in ${credit.txHash}.`
    case 'unreadable':
      return 'Only payments in classic assets to G... accounts can be read. Name other assets with --asset CODE:ISSUER.'
    default:
      return ''
  }
}

function cited(hash: string | null, status: Finding['citedStatus']): string {
  if (hash === null) return ' without naming a transaction.'
  switch (status) {
    case 'missing':
      return ` and named ${hash}, which is not on the ledger.`
    case 'failed':
      return ` and named ${hash}, which failed.`
    default:
      return ` and named ${hash}, which is a real transaction but not this payment.`
  }
}

/** Every asset read from Horizon has seven decimals. */
function money({ amount, asset }: { amount: bigint; asset: string }, network: string): string {
  const digits = amount.toString().padStart(8, '0')
  const fraction = digits.slice(-7).replace(/0+$/, '')
  const value = `${digits.slice(0, -7)}${fraction === '' ? '' : `.${fraction}`}`
  const known = stellarNetwork(network)
  if (asset === contractOf('native', known)) return `${value} XLM`
  if (asset === contractOf(known.usdc, known)) return `${value} USDC`
  return `${amount} units of ${asset}`
}
