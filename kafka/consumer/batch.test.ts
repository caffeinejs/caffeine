import { describe, expect, it } from 'vitest'

import type { KafkaMessage } from '../config.js'
import { ErrKafkaBatchRecord } from '../errors.js'
import type { RetryPolicy } from '../retry/error_handling.js'
import { type BatchDelivery, deliverBatch, splitBatch } from './batch.js'
import { extractDeserError, kDeserError } from './deser.js'

class ErrBoom extends Error {}

function record(offset: number, value: unknown = offset): KafkaMessage {
  return {
    key: '',
    value,
    topic: 't',
    partition: 0,
    offset: BigInt(offset),
    timestamp: 0n,
    headers: new Map(),
    headerEntries: [],
    leaderEpoch: 0,
    metadata: {},
    commit: () => {},
    toJSON: () => ({}) as never,
  }
}

const offsetsOf = (records: readonly KafkaMessage[]): number[] => records.map(message => Number(message.offset))

type Call =
  | ['invoke', number[], number]
  | ['classify', unknown, number]
  | ['misnamed', number, number[]]
  | ['retrying', number[], unknown, number]
  | ['recover', number[], unknown, number]
  | ['settle', number[], boolean]

interface Fake {
  readonly delivery: BatchDelivery
  readonly calls: Call[]
  readonly controller: AbortController
}

// A delivery that logs what the loop asks of it. `invoke` decides each call's outcome by its offsets and attempt.
function fake(
  count: number,
  options: {
    invoke?: (offsets: number[], attempt: number) => void
    classify?: (error: unknown, attempt: number) => boolean
    recover?: (offsets: number[]) => Promise<void>
    policy?: RetryPolicy
  } = {},
): Fake {
  const calls: Call[] = []
  const controller = new AbortController()
  const delivery: BatchDelivery = {
    records: Array.from({ length: count }, (_, offset) => record(offset)),
    policy: options.policy ?? { attempts: 2, backoff: { type: 'fixed', delay: 0 } },
    signal: controller.signal,
    async invoke(records, attempt) {
      calls.push(['invoke', offsetsOf(records), attempt])
      options.invoke?.(offsetsOf(records), attempt)
    },
    classify(error, attempt) {
      calls.push(['classify', error, attempt])
      return options.classify?.(error, attempt) ?? true
    },
    misnamed(index, records) {
      calls.push(['misnamed', index, offsetsOf(records)])
    },
    retrying(failed, error, attempt) {
      calls.push(['retrying', offsetsOf(failed), error, attempt])
    },
    async recover(failed, error, attempt) {
      calls.push(['recover', offsetsOf(failed), error, attempt])
      await options.recover?.(offsetsOf(failed))
    },
    settle(records, named) {
      calls.push(['settle', offsetsOf(records), named])
    },
  }
  return { delivery, calls, controller }
}

// The calls that settle, invoke, retry or recover, leaving the classification out.
const outcomes = (calls: Call[]): Call[] => calls.filter(call => call[0] !== 'classify')

// Checks the errors reported and recovered, in order, by identity: `toEqual` on the calls would accept a copy.
function expectErrors(calls: Call[], errors: readonly Error[]): void {
  const got = calls.flatMap(call => (call[0] === 'retrying' || call[0] === 'recover' ? [call[2]] : []))
  expect(got).toHaveLength(errors.length)
  for (const [index, error] of errors.entries()) {
    expect(got[index]).toBe(error)
  }
}

describe('deliverBatch', () => {
  it('settles every record once after a call that succeeds', async () => {
    const { delivery, calls } = fake(3)

    await deliverBatch(delivery)

    expect(calls).toEqual([
      ['invoke', [0, 1, 2], 1],
      ['settle', [0, 1, 2], false],
    ])
  })

  it('retries the whole batch after a plain throw, then recovers every record', async () => {
    const error = new ErrBoom('plain')
    const { delivery, calls } = fake(3, {
      invoke: () => {
        throw error
      },
    })

    await deliverBatch(delivery)

    expect(outcomes(calls)).toEqual([
      ['invoke', [0, 1, 2], 1],
      ['retrying', [0, 1, 2], error, 1],
      ['invoke', [0, 1, 2], 2],
      ['recover', [0, 1, 2], error, 2],
    ])
    expectErrors(calls, [error, error])
  })

  it('stops after a retry that succeeds, settling the whole call', async () => {
    const { delivery, calls } = fake(2, {
      invoke: (_offsets, attempt) => {
        if (attempt === 1) {
          throw new ErrBoom('once')
        }
      },
    })

    await deliverBatch(delivery)

    expect(outcomes(calls).map(call => call[0])).toEqual(['invoke', 'retrying', 'invoke', 'settle'])
    expect(calls.at(-1)).toEqual(['settle', [0, 1], false])
  })

  it('settles the records before a named one, retries from it, recovers it alone and goes on with the rest', async () => {
    const cause = new ErrBoom('record 2')
    const { delivery, calls } = fake(6, {
      invoke: offsets => {
        if (offsets.includes(2)) {
          throw new ErrKafkaBatchRecord(offsets.indexOf(2), cause)
        }
      },
    })

    await deliverBatch(delivery)

    expect(outcomes(calls)).toEqual([
      ['invoke', [0, 1, 2, 3, 4, 5], 1],
      ['settle', [0, 1], true],
      ['retrying', [2], cause, 1],
      ['invoke', [2, 3, 4, 5], 2],
      ['recover', [2], cause, 2],
      ['invoke', [3, 4, 5], 1],
      ['settle', [3, 4, 5], false],
    ])
    expectErrors(calls, [cause, cause])
  })

  it('gives a second, different failing record its own full attempts', async () => {
    const first = new ErrBoom('record 1')
    const second = new ErrBoom('record 3')
    const { delivery, calls } = fake(5, {
      policy: { attempts: 3, backoff: { type: 'fixed', delay: 0 } },
      invoke: offsets => {
        if (offsets.includes(1)) {
          throw new ErrKafkaBatchRecord(offsets.indexOf(1), first)
        }
        if (offsets.includes(3)) {
          throw new ErrKafkaBatchRecord(offsets.indexOf(3), second)
        }
      },
    })

    await deliverBatch(delivery)

    expect(outcomes(calls)).toEqual([
      ['invoke', [0, 1, 2, 3, 4], 1],
      ['settle', [0], true],
      ['retrying', [1], first, 1],
      ['invoke', [1, 2, 3, 4], 2],
      ['retrying', [1], first, 2],
      ['invoke', [1, 2, 3, 4], 3],
      ['recover', [1], first, 3],
      ['invoke', [2, 3, 4], 1],
      ['settle', [2], true],
      ['retrying', [3], second, 1],
      ['invoke', [3, 4], 2],
      ['retrying', [3], second, 2],
      ['invoke', [3, 4], 3],
      ['recover', [3], second, 3],
      ['invoke', [4], 1],
      ['settle', [4], false],
    ])
    expectErrors(calls, [first, first, first, second, second, second])
  })

  it('recovers a record named at index 0 without settling any record before it', async () => {
    const cause = new ErrBoom('head')
    const { delivery, calls } = fake(2, {
      invoke: offsets => {
        if (offsets.includes(0)) {
          throw new ErrKafkaBatchRecord(0, cause)
        }
      },
    })

    await deliverBatch(delivery)

    expect(outcomes(calls)).toEqual([
      ['invoke', [0, 1], 1],
      ['retrying', [0], cause, 1],
      ['invoke', [0, 1], 2],
      ['recover', [0], cause, 2],
      ['invoke', [1], 1],
      ['settle', [1], false],
    ])
    expectErrors(calls, [cause, cause])
  })

  it('classifies the cause of a named record, not the error that names it', async () => {
    const cause = new ErrBoom('cause')
    const { delivery, calls } = fake(2, {
      invoke: () => {
        throw new ErrKafkaBatchRecord(1, cause)
      },
    })

    await deliverBatch(delivery)

    const classified = calls.filter(call => call[0] === 'classify')
    expect(classified[0]?.[1]).toBe(cause)
  })

  it('recovers at once when the error is not retryable', async () => {
    const error = new ErrBoom('fatal')
    const { delivery, calls } = fake(2, {
      classify: () => false,
      invoke: () => {
        throw error
      },
    })

    await deliverBatch(delivery)

    expect(outcomes(calls)).toEqual([
      ['invoke', [0, 1], 1],
      ['recover', [0, 1], error, 1],
    ])
    expectErrors(calls, [error])
  })

  it.each([-1, 6, 1.5])('fails the whole batch when the listener names index %s', async index => {
    const cause = new ErrBoom('misnamed')
    const { delivery, calls } = fake(6, {
      invoke: () => {
        throw new ErrKafkaBatchRecord(index, cause)
      },
    })

    await deliverBatch(delivery)

    expect(outcomes(calls)).toEqual([
      ['invoke', [0, 1, 2, 3, 4, 5], 1],
      ['misnamed', index, [0, 1, 2, 3, 4, 5]],
      ['retrying', [0, 1, 2, 3, 4, 5], cause, 1],
      ['invoke', [0, 1, 2, 3, 4, 5], 2],
      ['misnamed', index, [0, 1, 2, 3, 4, 5]],
      ['recover', [0, 1, 2, 3, 4, 5], cause, 2],
    ])
    expectErrors(calls, [cause, cause])
  })

  it('rejects during the backoff once the signal aborted, and settles nothing more', async () => {
    const reason = new Error('stopping')
    const fakeDelivery = fake(3, {
      invoke: () => {
        fakeDelivery.controller.abort(reason)
        throw new ErrBoom('plain')
      },
    })

    await expect(deliverBatch(fakeDelivery.delivery)).rejects.toBe(reason)

    expect(outcomes(fakeDelivery.calls).map(call => call[0])).toEqual(['invoke', 'retrying'])
  })

  it('rejects when a recovery rejects, and leaves the later records unsettled', async () => {
    const failure = new Error('recoverer down')
    const cause = new ErrBoom('record 1')
    const { delivery, calls } = fake(4, {
      policy: { attempts: 1 },
      invoke: offsets => {
        throw new ErrKafkaBatchRecord(offsets.indexOf(1), cause)
      },
      recover: () => Promise.reject(failure),
    })

    await expect(deliverBatch(delivery)).rejects.toBe(failure)

    expect(outcomes(calls)).toEqual([
      ['invoke', [0, 1, 2, 3], 1],
      ['settle', [0], true],
      ['recover', [1], cause, 1],
    ])
    expectErrors(calls, [cause])
  })

  it('stops before the next record once the signal aborted during a recovery', async () => {
    const reason = new Error('revoked')
    const cause = new ErrBoom('record 0')
    const fakeDelivery = fake(3, {
      policy: { attempts: 1 },
      invoke: () => {
        throw new ErrKafkaBatchRecord(0, cause)
      },
      recover: async () => {
        fakeDelivery.controller.abort(reason)
      },
    })

    await expect(deliverBatch(fakeDelivery.delivery)).rejects.toBe(reason)

    expect(outcomes(fakeDelivery.calls).map(call => call[0])).toEqual(['invoke', 'recover'])
  })
})

describe('splitBatch', () => {
  const bad = (offset: number): KafkaMessage =>
    record(offset, { [kDeserError]: { error: new Error('bad'), payloadType: 'value' } })

  it('keeps a batch without a bad record whole', () => {
    const records = [record(0), record(1), record(2)]

    expect(splitBatch(records, record => extractDeserError(record) !== undefined).map(offsetsOf)).toEqual([[0, 1, 2]])
  })

  it('returns no part for no records', () => {
    expect(splitBatch([], record => extractDeserError(record) !== undefined)).toEqual([])
  })

  it('cuts a bad record at either end of the batch', () => {
    expect(
      splitBatch([bad(0), record(1), record(2)], record => extractDeserError(record) !== undefined).map(offsetsOf),
    ).toEqual([[0], [1, 2]])
    expect(
      splitBatch([record(0), record(1), bad(2)], record => extractDeserError(record) !== undefined).map(offsetsOf),
    ).toEqual([[0, 1], [2]])
  })

  it('puts each of two bad records in a row alone in its part', () => {
    expect(
      splitBatch([record(0), bad(1), bad(2), record(3)], record => extractDeserError(record) !== undefined).map(
        offsetsOf,
      ),
    ).toEqual([[0], [1], [2], [3]])
  })

  it('treats a record whose key failed as bad too', () => {
    const keyed = {
      ...record(1),
      key: { [kDeserError]: { error: new Error('bad key'), payloadType: 'key' } },
    } as unknown as KafkaMessage

    expect(
      splitBatch([record(0), keyed, record(2)], record => extractDeserError(record) !== undefined).map(offsetsOf),
    ).toEqual([[0], [1], [2]])
  })

  it('cuts around every record the predicate names', () => {
    const records = [record(0), record(1), record(2), record(3)]

    expect(splitBatch(records, record => record.offset === 1n || record.offset === 2n).map(offsetsOf)).toEqual([
      [0],
      [1],
      [2],
      [3],
    ])
  })
})
