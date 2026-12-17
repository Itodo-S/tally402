#!/usr/bin/env node
import { setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net'
import { parseArgs } from 'node:util'
import { HorizonClient, HorizonError } from '@nostro-labs/nostro'
import { check } from './check.js'
import { formatReport } from './format.js'
import { HorizonLedger } from './ledger.js'
import { readLog } from './log.js'
import { stellarNetwork } from './networks.js'

const USAGE = `Usage: tally402 check <payment log> [options]

Compares every payment in the log with the Stellar ledger.

  --asset CODE:ISSUER   also read this asset (XLM and USDC are always read); repeatable
  --horizon URL         use this Horizon server
  --json                print the full report as JSON

Exit code: 0 all accounted for, 1 a payment needs attention, 2 the check could not run.`

async function main(argv: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      asset: { type: 'string', multiple: true, default: [] },
      horizon: { type: 'string' },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  })
  if (values.help) {
    console.log(USAGE)
    return 0
  }
  const [command, path, ...extra] = positionals
  if (command !== 'check' || path === undefined || extra.length > 0) {
    console.error(USAGE)
    return 2
  }

  const { horizon, asset: assets } = values
  const reports = await check(await readLog(path), (name) => {
    const network = stellarNetwork(name)
    return new HorizonLedger({
      network,
      assets,
      ...(horizon === undefined ? {} : { client: new HorizonClient({ url: horizon }) }),
    })
  })
  if (values.json) {
    console.log(JSON.stringify(reports, (_key, value) => (typeof value === 'bigint' ? value.toString() : value), 2))
  } else if (reports.length === 0) {
    console.log('The log has no payments in it.')
  } else {
    console.log(reports.map(formatReport).join('\n\n'))
  }
  return reports.every((report) => report.ok) ? 0 : 1
}

/** A Horizon URL can hold a provider's API key, and nostro's errors quote the URL. Never print it. */
function explainError(error: unknown): string {
  if (error instanceof HorizonError) {
    return error.status === 0 ? 'Horizon could not be reached' : `Horizon answered with status ${error.status}`
  }
  return error instanceof Error ? error.message : String(error)
}

// Node gives each address 250 ms to connect, which is less than a round trip from much of the world.
setDefaultAutoSelectFamilyAttemptTimeout(2_000)

try {
  process.exitCode = await main(process.argv.slice(2))
} catch (error) {
  console.error(`tally402: ${explainError(error)}`)
  process.exitCode = 2
}
