import { describe, expect, it } from 'vitest'

import type { KafkaMessage } from '../config.js'
import { ErrKafkaInvalidParameter } from '../errors.js'
import type { KafkaContext } from './context.js'
import { compileArgs } from './pick_compiler.js'
import { $k } from './pickers.js'

const ctx = { marker: 'ctx' } as unknown as KafkaContext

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

    const [got] = await compileArgs([$k.headerBytes('bin')])(msg, ctx)

    expect(got).toBe(bytes)
  })

  it('returns undefined for an absent or null header', async () => {
    const msg = message()
    msg.headers.set('nul', undefined)

    expect(
      await compileArgs([$k.header('absent'), $k.header('nul'), $k.headerBytes('absent'), $k.headerBytes('nul')])(
        msg,
        ctx,
      ),
    ).toEqual([undefined, undefined, undefined, undefined])
  })

  it('supports a custom pick function', async () => {
    const extract = compileArgs([$k.pick(m => `${m.topic}:${m.partition}`)])
    expect(await extract(message(), ctx)).toEqual(['orders:3'])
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
})
