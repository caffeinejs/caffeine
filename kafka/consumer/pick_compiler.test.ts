import { describe, expect, it } from 'vitest'

import type { KafkaMessage } from '../config.js'
import { ErrKafkaInvalidParameter } from '../errors.js'
import type { KafkaBatchContext } from './batch.js'
import type { KafkaContext } from './context.js'
import { compileArgs, compileBatchArgs } from './pick_compiler.js'
import { $k } from './pickers.js'

const ctx = { marker: 'ctx' } as unknown as KafkaContext
const batchCtx = { marker: 'batch' } as unknown as KafkaBatchContext

function message(): KafkaMessage {
  return {
    key: 'k1',
    value: { id: 7 },
    topic: 'orders',
    partition: 3,
    offset: 42n,
    timestamp: 99n,
    headers: new Map([['trace', Buffer.from('abc')]]),
    headerEntries: [['trace', Buffer.from('abc')]],
    leaderEpoch: 0,
    metadata: {},
    commit: () => {},
    toJSON: () => ({}) as never,
  }
}

function messageAt(offset: number, value: unknown): KafkaMessage {
  return { ...message(), offset: BigInt(offset), value, key: `k${offset}` }
}

// Runs an extraction that throws `boom` while `early` is pending, then rejects `early`: what Node reported unhandled.
async function unhandledAfter(
  extract: () => unknown,
  early: PromiseWithResolvers<unknown>,
  boom: Error,
): Promise<unknown[]> {
  const unhandled: unknown[] = []
  const record = (reason: unknown): void => void unhandled.push(reason)
  process.on('unhandledRejection', record)

  try {
    await expect((async () => extract())()).rejects.toBe(boom)
    early.reject(new Error('late'))
    // Node reports an unhandled rejection before the next turn of the event loop.
    await new Promise(resolve => setImmediate(resolve))
    return unhandled
  } finally {
    process.off('unhandledRejection', record)
  }
}

describe('compileArgs', () => {
  it('compiles the whole message by default (no params)', async () => {
    const msg = message()
    expect(await compileArgs(undefined)(msg, ctx)).toEqual([msg])
    expect(await compileArgs([])(msg, ctx)).toEqual([msg])
  })

  it('extracts the context via $k.context()', async () => {
    expect($k.context()).toEqual({ type: 'kafka:context' })
    const [got] = await compileArgs([$k.context()])(message(), ctx)
    expect(got).toBe(ctx)
  })

  it('extracts each declared part in order', async () => {
    const extract = compileArgs([
      $k.value(),
      $k.key(),
      $k.header('trace'),
      $k.topic(),
      $k.partition(),
      $k.offset(),
      $k.timestamp(),
      $k.headers(),
      $k.message(),
    ])
    const msg = message()
    const args = await extract(msg, ctx)

    expect(args[0]).toEqual({ id: 7 })
    expect(args[1]).toBe('k1')
    expect(args[2]).toBe('abc')
    expect(args[3]).toBe('orders')
    expect(args[4]).toBe(3)
    expect(args[5]).toBe(42n)
    expect(args[6]).toBe(99n)
    expect(args[7]).toBeInstanceOf(Map)
    expect(args[8]).toBe(msg)
  })

  it('decodes a header as UTF-8', async () => {
    const msg = message()
    msg.headers.set('name', Buffer.from('é'))

    expect(await compileArgs([$k.header('name')])(msg, ctx)).toEqual(['é'])
  })

  it("returns a header's bytes as sent", async () => {
    const msg = message()
    const bytes = Buffer.from([0xff, 0x00, 0x80])
    msg.headers.set('bin', bytes)
    msg.headerEntries.push(['bin', bytes])

    const [got] = await compileArgs([$k.headerBytes('bin')])(msg, ctx)

    expect(got).toBe(bytes)
  })

  it('returns undefined for an absent or null header', async () => {
    const msg = message()
    msg.headers.set('nul', undefined)
    msg.headerEntries.push(['nul', undefined])

    expect(
      await compileArgs([$k.header('absent'), $k.header('nul'), $k.headerBytes('absent'), $k.headerBytes('nul')])(
        msg,
        ctx,
      ),
    ).toEqual([undefined, undefined, undefined, undefined])
  })

  it('gives what a header mapper made of a header, text for one it left as bytes, and the bytes sent on demand', async () => {
    const tenant = { id: 't1' }
    const bytes = Buffer.from('{"id":"t1"}')
    const msg = {
      ...message(),
      headers: new Map<string, unknown>([
        ['tenant', tenant],
        ['text', Buffer.from('é')],
      ]),
      headerEntries: [
        ['tenant', bytes],
        ['text', Buffer.from('é')],
      ],
    } as unknown as KafkaMessage

    const got = await compileArgs([$k.header('tenant'), $k.header('text'), $k.headerBytes('tenant')])(msg, ctx)

    expect(got[0]).toBe(tenant)
    expect(got[1]).toBe('é')
    expect(got[2]).toBe(bytes)
  })

  it('returns the last bytes of a repeated header, also when they are null', async () => {
    const last = Buffer.from('last')
    const msg = message()
    msg.headerEntries.push(['twice', Buffer.from('first')], ['twice', last], ['gone', last], ['gone', undefined])

    const got = await compileArgs([$k.headerBytes('twice'), $k.headerBytes('gone')])(msg, ctx)

    expect(got[0]).toBe(last)
    expect(got[1]).toBe(undefined)
  })

  it('supports a custom pick function', async () => {
    const extract = compileArgs([$k.pick(m => `${m.topic}:${m.partition}`)])
    expect(await extract(message(), ctx)).toEqual(['orders:3'])
  })

  it('leaves no rejection unhandled when a pick throws while one is pending, and still runs the picks after it', async () => {
    const boom = new Error('thrown')
    const early = Promise.withResolvers<unknown>()
    let later = 0
    const extract = compileArgs([
      $k.pick(() => early.promise, { async: true }),
      $k.pick(() => {
        throw boom
      }),
      $k.pick(() => later++),
    ])

    expect(await unhandledAfter(() => extract(message(), ctx), early, boom)).toEqual([])
    expect(later).toBe(1)
  })

  // A parameter decorator of another integration, such as an HTTP body, has no meaning on a Kafka record.
  it("refuses a parameter type that is not Kafka's", () => {
    let thrown: unknown
    try {
      compileArgs([{ type: 'http:body' }])
    } catch (error) {
      thrown = error
    }

    expect(thrown).toBeInstanceOf(ErrKafkaInvalidParameter)
    expect(thrown).toMatchObject({ code: 'ERR_KAFKA_INVALID_PARAMETER' })
  })

  it('awaits async custom picks', async () => {
    const extract = compileArgs([$k.pick(m => Promise.resolve(m.value), { async: true })])
    expect(await extract(message(), ctx)).toEqual([{ id: 7 }])
  })

  it('runs a custom picker even when the descriptor also has the context type', async () => {
    const extract = compileArgs([{ type: 'kafka:context', picker: m => m.topic }])

    expect(await extract(message(), ctx)).toEqual(['orders'])
  })
})

describe('compileBatchArgs', () => {
  const records = [messageAt(0, 'a'), messageAt(1, 'b'), messageAt(2, 'c')]

  it('hands over a new array of the records without params, and with an empty list', async () => {
    for (const params of [undefined, []]) {
      const [got, ...rest] = await compileBatchArgs(params)(records, batchCtx)

      expect(rest).toEqual([])
      expect(got).toEqual(records)
      expect(got).not.toBe(records)
    }
  })

  it('gives parallel arrays of values, keys and offsets', async () => {
    const [values, keys, offsets] = await compileBatchArgs([$k.value(), $k.key(), $k.offset()])(records, batchCtx)

    expect(values).toEqual(['a', 'b', 'c'])
    expect(keys).toEqual(['k0', 'k1', 'k2'])
    expect(offsets).toEqual([0n, 1n, 2n])
  })

  it('gives a new array for each pick', async () => {
    const [first, second] = await compileBatchArgs([$k.message(), $k.message()])(records, batchCtx)

    expect(first).toEqual(records)
    expect(first).not.toBe(records)
    expect(first).not.toBe(second)
  })

  it('gives the batch context itself for $k.context()', async () => {
    const [got] = await compileBatchArgs([$k.context()])(records, batchCtx)

    expect(got).toBe(batchCtx)
  })

  it('runs a custom picker even when the descriptor also has the context type', async () => {
    const [got] = await compileBatchArgs([{ type: 'kafka:context', picker: m => m.topic }])(records, batchCtx)

    expect(got).toEqual(['orders', 'orders', 'orders'])
  })

  it('resolves an async pick for every record', async () => {
    const extract = compileBatchArgs([$k.pick(m => Promise.resolve(m.value), { async: true }), $k.key()])

    expect(await extract(records, batchCtx)).toEqual([
      ['a', 'b', 'c'],
      ['k0', 'k1', 'k2'],
    ])
  })

  it.each([
    [
      'for another record',
      (early: Promise<unknown>, boom: Error) => [
        $k.pick(
          m => {
            if (m.value === 'b') {
              throw boom
            }
            return early
          },
          { async: true },
        ),
      ],
    ],
    [
      'for another argument',
      (early: Promise<unknown>, boom: Error) => [
        $k.pick(() => early, { async: true }),
        $k.pick(() => {
          throw boom
        }),
      ],
    ],
  ])('leaves no rejection unhandled when a pick throws %s while one is pending', async (_name, params) => {
    const boom = new Error('thrown')
    const early = Promise.withResolvers<unknown>()
    const extract = compileBatchArgs(params(early.promise, boom))

    expect(await unhandledAfter(() => extract(records, batchCtx), early, boom)).toEqual([])
  })

  it('decodes a header of every record', async () => {
    const withHeader = records.map(record => ({
      ...record,
      headers: new Map([['trace', Buffer.from(String(record.value))]]),
    }))

    expect(await compileBatchArgs([$k.header('trace')])(withHeader, batchCtx)).toEqual([['a', 'b', 'c']])
  })

  it("refuses a parameter type that is not Kafka's", () => {
    let thrown: unknown
    try {
      compileBatchArgs([{ type: 'http:body' }])
    } catch (error) {
      thrown = error
    }

    expect(thrown).toBeInstanceOf(ErrKafkaInvalidParameter)
    expect(thrown).toMatchObject({ code: 'ERR_KAFKA_INVALID_PARAMETER' })
  })
})
