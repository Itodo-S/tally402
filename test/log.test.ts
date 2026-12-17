import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { FileLog, parseLog, readLog, type PaymentEvent } from '../src/log.ts'

const settled = (id: string): PaymentEvent => ({ type: 'settled', id, at: '2026-12-17T00:00:00.000Z', txHash: null })

let folder: string
beforeEach(async () => void (folder = await mkdtemp(join(tmpdir(), 'tally402-'))))
afterEach(() => rm(folder, { recursive: true }))

it('keeps every event, in order, across restarts', async () => {
  const path = join(folder, 'payments.jsonl')
  for (const run of [0, 1]) {
    const log = new FileLog(path)
    await Promise.all(Array.from({ length: 50 }, (_, index) => log.append(settled(`${run}:${index}`))))
    await log.close()
  }
  const ids = (await readLog(path)).map((event) => event.id)
  expect(ids).toEqual([0, 1].flatMap((run) => Array.from({ length: 50 }, (_, index) => `${run}:${index}`)))
  expect((await stat(path)).mode & 0o777).toBe(0o600)
  expect((await readFile(path, 'utf8')).endsWith('\n')).toBe(true)
})

it('reports a failed write, and recovers once the path is writable', async () => {
  const log = new FileLog(join(folder, 'missing', 'payments.jsonl'))
  await expect(log.append(settled('a'))).rejects.toThrow('ENOENT')
  await mkdir(join(folder, 'missing'))
  await log.append(settled('b'))
  await log.close()
  expect(await readLog(join(folder, 'missing', 'payments.jsonl'))).toEqual([settled('b')])
})

it('carries on cleanly after a crash cut the last line short', async () => {
  const path = join(folder, 'payments.jsonl')
  const line = JSON.stringify(settled('a'))
  for (const [tail, expected] of [
    [line.slice(0, 20), ['a', 'c']], // Half an event: dropped.
    [JSON.stringify(settled('b')), ['a', 'b', 'c']], // A whole event that only lost its newline: kept.
  ] as const) {
    await writeFile(path, `${line}\n${tail}`)
    const log = new FileLog(path)
    await log.append(settled('c'))
    await log.close()
    expect((await readLog(path)).map((event) => event.id)).toEqual(expected)
  }
})

it('drops a last line cut short by a crash, but refuses damage anywhere else', () => {
  const line = JSON.stringify(settled('a'))
  expect(parseLog(`${line}\n${line.slice(0, 20)}`)).toHaveLength(1)
  expect(() => parseLog(`${line.slice(0, 20)}\n${line}\n`)).toThrow('line 1')
  expect(() => parseLog('{"type":"attempt","id":"a","at":"now"}\n')).toThrow('no network')
  expect(() => parseLog('{"type":"other"}\n')).toThrow('not a payment event')
})
