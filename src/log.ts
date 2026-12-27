import { open, readFile, type FileHandle } from 'node:fs/promises'

/**
 * What the seller's server saw, in the order it saw it.
 *
 * `attempt` is written before the facilitator is asked to settle, so a crash in
 * the middle leaves evidence that money may have moved. The other three say how
 * it ended. Nothing here is a verdict: those are worked out from the ledger
 * each time, never stored.
 */
export type PaymentEvent = AttemptEvent | SettledEvent | FailedEvent | UndeliveredEvent

interface EventBase {
  /** `payer:nonce`, see `Authorization`. */
  readonly id: string
  /** ISO 8601, by the server's clock. For people to read; no decision depends on it being exact. */
  readonly at: string
}

export interface AttemptEvent extends EventBase {
  readonly type: 'attempt'
  readonly network: string
  readonly payTo: string
  /** The token's contract address, as x402 gives it. */
  readonly asset: string
  /** The price, in the token's smallest unit. */
  readonly amount: string
  readonly resource: string | null
  readonly expirationLedger: number
}

/** The facilitator said the payment settled. */
export interface SettledEvent extends EventBase {
  readonly type: 'settled'
  readonly txHash: string | null
  /** The ledger the payment was found in, when `protect` looked it up. */
  readonly ledger?: number
}

/** The facilitator said it did not settle, or never answered. The buyer was refused. */
export interface FailedEvent extends EventBase {
  readonly type: 'failed'
  readonly txHash: string | null
  readonly reason: string
}

/** The payment was taken first, and then the request failed. */
export interface UndeliveredEvent extends EventBase {
  readonly type: 'undelivered'
  readonly reason: string
}

export interface PaymentLog {
  /** Resolves once the event is safely stored. */
  append(event: PaymentEvent): Promise<void>
  /** Everything stored so far. `protect` reads it once, to remember which payments were already used. */
  read?(): Promise<readonly PaymentEvent[]>
}

export class MemoryLog implements PaymentLog {
  readonly events: PaymentEvent[] = []

  async append(event: PaymentEvent): Promise<void> {
    this.events.push(event)
  }

  async read(): Promise<readonly PaymentEvent[]> {
    return [...this.events]
  }
}

/** One JSON object per line, flushed to disk before `append` resolves. */
export class FileLog implements PaymentLog {
  private file: Promise<FileHandle> | null = null
  private last: Promise<void> = Promise.resolve()

  constructor(private readonly path: string) {}

  append(event: PaymentEvent): Promise<void> {
    const write = this.last.then(async () => {
      this.file ??= openForAppend(this.path)
      const file = await this.file.catch((error: unknown) => {
        this.file = null // Let the next append try again.
        throw error
      })
      await file.appendFile(`${JSON.stringify(event)}\n`)
      await file.datasync()
    })
    this.last = write.catch(() => {}) // One failed write must not fail the next.
    return write
  }

  /** Everything written so far. A log that does not exist yet is empty. */
  async read(): Promise<readonly PaymentEvent[]> {
    await this.last
    return readLog(this.path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return []
      throw error
    })
  }

  async close(): Promise<void> {
    await this.last
    const file = this.file
    this.file = null
    if (file !== null) await (await file).close()
  }
}

/** Open the log, first clearing up a last line that a crash cut short, so new events start on their own line. */
async function openForAppend(path: string): Promise<FileHandle> {
  const file = await open(path, 'a+', 0o600)
  try {
    const bytes = await file.readFile()
    const end = bytes.lastIndexOf('\n') + 1
    if (end < bytes.length) {
      const whole = parseLog(bytes.subarray(end).toString('utf8')).length === 1
      if (whole) await file.appendFile('\n')
      else await file.truncate(end)
    }
    return file
  } catch (error) {
    await file.close()
    throw error
  }
}

export async function readLog(path: string): Promise<PaymentEvent[]> {
  return parseLog(await readFile(path, 'utf8'))
}

/**
 * Parse a log. A damaged last line is dropped, because that is what a crash
 * during a write leaves behind. Damage anywhere else is an error: skipping it
 * would hide a payment.
 */
export function parseLog(text: string): PaymentEvent[] {
  const lines = text.split('\n')
  const unfinished = lines.pop() // Empty when the file ends in a newline, as every whole write does.
  const events = lines.flatMap((line, index) => (line.trim() === '' ? [] : [parseEvent(line, index + 1)]))
  if (unfinished !== undefined && unfinished.trim() !== '') {
    try {
      events.push(parseEvent(unfinished, lines.length + 1))
    } catch {
      // A write that never finished.
    }
  }
  return events
}

const TEXT_FIELDS: Readonly<Record<PaymentEvent['type'], readonly string[]>> = {
  attempt: ['network', 'payTo', 'asset', 'amount'],
  settled: [],
  failed: ['reason'],
  undelivered: ['reason'],
}

function parseEvent(line: string, number: number): PaymentEvent {
  let value: unknown
  try {
    value = JSON.parse(line)
  } catch {
    throw new Error(`line ${number} of the payment log is not JSON`)
  }
  const event = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>
  const type = event['type']
  if (typeof type !== 'string' || !Object.hasOwn(TEXT_FIELDS, type)) {
    throw new Error(`line ${number} of the payment log is not a payment event`)
  }
  for (const field of ['id', 'at', ...TEXT_FIELDS[type as PaymentEvent['type']]]) {
    if (typeof event[field] !== 'string') throw new Error(`line ${number} of the payment log has no ${field}`)
  }
  if (type === 'attempt') {
    if (!/^\d+$/.test(event['amount'] as string)) throw new Error(`line ${number} of the payment log has a bad amount`)
    if (!Number.isSafeInteger(event['expirationLedger'])) {
      throw new Error(`line ${number} of the payment log has no expirationLedger`)
    }
  }
  return event as unknown as PaymentEvent
}
