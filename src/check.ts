import { judge, paymentsIn, PROBLEMS, type Credit, type Judgement, type Payment } from './judge.js'
import type { LedgerReader, TransactionStatus } from './ledger.js'
import type { PaymentEvent } from './log.js'

export interface Finding extends Judgement {
  /** What the ledger says about the transaction the facilitator named, for payments that never arrived. */
  readonly citedStatus: TransactionStatus | null
}

/** The result for one seller account on one network. */
export interface Report {
  readonly network: string
  readonly account: string
  /** The latest ledger read; `null` when the account could not be read at all. */
  readonly tip: number | null
  readonly findings: readonly Finding[]
  /** Money that arrived since the log began and answers to no recorded request. */
  readonly unexplained: readonly Credit[]
  readonly ok: boolean
}

/** Compare everything in the log with the ledger. `ledgerFor` supplies a reader for each network. */
export async function check(
  events: readonly PaymentEvent[],
  ledgerFor: (network: string) => LedgerReader,
): Promise<Report[]> {
  const groups = new Map<string, Payment[]>()
  for (const payment of paymentsIn(events)) {
    const key = `${payment.network} ${payment.payTo}`
    groups.set(key, [...(groups.get(key) ?? []), payment])
  }
  const reports: Report[] = []
  for (const payments of groups.values()) reports.push(await checkAccount(payments, ledgerFor))
  return reports
}

async function checkAccount(
  payments: readonly Payment[],
  ledgerFor: (network: string) => LedgerReader,
): Promise<Report> {
  const { network, payTo: account } = payments[0] as Payment
  if (!account.startsWith('G')) {
    // Horizon lists what arrives in classic accounts only, so silence about a contract proves nothing.
    const findings = payments.map((payment): Finding => {
      return { payment, verdict: 'unreadable', credit: null, citedStatus: null }
    })
    return { network, account, tip: null, findings, unexplained: [], ok: false }
  }

  const ledger = ledgerFor(network)
  const view = await ledger.view(account, payments)
  const findings: Finding[] = []
  for (const payment of payments) {
    const judgement = judge(payment, view)
    const cited = judgement.verdict === 'served_unpaid' ? payment.citedHash : null
    findings.push({ ...judgement, citedStatus: cited === null ? null : await ledger.transactionStatus(cited) })
  }

  const explained = new Set(findings.map((finding) => finding.credit))
  const began = Math.min(...payments.map((payment) => Date.parse(payment.firstSeen)))
  return {
    network,
    account,
    tip: view.tip,
    findings,
    unexplained: view.credits.filter((credit) => !explained.has(credit) && credit.occurredAt.getTime() >= began),
    ok: !findings.some((finding) => PROBLEMS.has(finding.verdict)),
  }
}
