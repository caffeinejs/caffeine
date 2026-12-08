import { createApplication } from '@caffeinejs/application'
import { Minute } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { deferred, FakeBroker, KafkaWithClients } from '../../broker.testkit.js'
import type { KafkaConsumerEventPayload } from '../../config.js'
import { KafkaHandler } from '../../decorators/kafka_handler.js'
import { KafkaListener } from '../../decorators/kafka_listener.js'
import { containerKey } from '../../symbols.js'
import { KafkaListenerContainer } from '../consumer.js'

let lcHandled = deferred<void>()

@KafkaHandler()
class LifecycleConsumer {
  @KafkaListener({ topic: 'lc-topic' })
  onEvent(): void {
    lcHandled.resolve()
  }
}

class ErrBoom extends Error {
  override name = 'ErrBoom'
}

// Runs every pending microtask chain; `setImmediate` is never faked in this file.
function flush(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve))
}

async function boot(broker: FakeBroker) {
  const app = createApplication({}).install(KafkaWithClients(broker.clients(), k => k.brokers('b').groupId('lc-group')))
  await app.run()
  const engine = app.container.get<KafkaListenerContainer>(containerKey('default'))
  return { app, engine }
}

// Collects the container's `error` events and resolves `next()` on each new one.
function errorsOf(engine: KafkaListenerContainer) {
  const errors: KafkaConsumerEventPayload[] = []
  let latch = deferred<void>()
  engine.on('error', payload => {
    errors.push(payload)
    latch.resolve()
    latch = deferred()
  })
  return {
    errors,
    next: () => latch.promise,
  }
}

const consumeCount = (broker: FakeBroker) => broker.consumes.filter(c => c.groupId === 'lc-group').length

describe('consumer lifecycle events + status', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('re-emits normalized events and tracks status', async () => {
    const broker = new FakeBroker()
    const { app, engine } = await boot(broker)

    expect(engine.status()).toBe('running')

    const events: KafkaConsumerEventPayload[] = []
    engine.on('rebalance', payload => events.push(payload))

    broker.fireEvent('rebalance', 'lc-group')
    expect(engine.status()).toBe('rebalancing')
    expect(events).toEqual([{ groupId: 'lc-group' }])

    broker.fireEvent('join', 'lc-group')
    expect(engine.status()).toBe('running')

    await app.close()
    expect(engine.status()).toBe('stopped')
  })

  it('reports failed and emits error when a consume loop fails, then reopens after a backoff', async () => {
    lcHandled = deferred()
    const broker = new FakeBroker()
    const { app, engine } = await boot(broker)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const observed = errorsOf(engine)
    const boom = new ErrBoom('stream lost')

    const failed = observed.next()
    broker.failStream('lc-group', boom)
    await failed

    expect(observed.errors).toEqual([{ groupId: 'lc-group', error: boom }])
    expect(engine.status()).toBe('failed')
    await flush()
    expect(broker.closed).toEqual(['lc-group'])

    await vi.advanceTimersByTimeAsync(1000)
    await broker.consumesOf('lc-group', 2)
    await flush()

    broker.produce({ topic: 'lc-topic', value: 1 })
    await lcHandled.promise
    expect(engine.status()).toBe('running')

    vi.useRealTimers()
    await app.close()
  })

  it('treats a stream that ends while running as a failure', async () => {
    const broker = new FakeBroker()
    const { app, engine } = await boot(broker)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const observed = errorsOf(engine)

    const failed = observed.next()
    broker.endStream('lc-group')
    await failed

    expect(observed.errors).toHaveLength(1)
    expect(observed.errors[0].groupId).toBe('lc-group')
    expect((observed.errors[0].error as { code?: string }).code).toBe('ERR_KAFKA_STREAM_ENDED')
    expect(engine.status()).toBe('failed')

    vi.useRealTimers()
    await app.close()
  })

  it('backs off exponentially while the consumer fails to reopen', async () => {
    lcHandled = deferred()
    const boom = new ErrBoom('cannot reopen')
    const broker = new FakeBroker({ consumeError: (_g, n) => (n === 2 || n === 3 ? boom : undefined) })
    const { app, engine } = await boot(broker)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const observed = errorsOf(engine)

    const failed = observed.next()
    broker.failStream('lc-group', new ErrBoom('stream lost'))
    await failed

    await vi.advanceTimersByTimeAsync(1000)
    await flush()
    expect(consumeCount(broker)).toBe(2)

    await vi.advanceTimersByTimeAsync(1999)
    await flush()
    expect(consumeCount(broker)).toBe(2)
    await vi.advanceTimersByTimeAsync(1)
    await flush()
    expect(consumeCount(broker)).toBe(3)

    await vi.advanceTimersByTimeAsync(3999)
    await flush()
    expect(consumeCount(broker)).toBe(3)
    await vi.advanceTimersByTimeAsync(1)
    await broker.consumesOf('lc-group', 4)
    await flush()

    broker.produce({ topic: 'lc-topic', value: 1 })
    await lcHandled.promise
    expect(engine.status()).toBe('running')
    expect(observed.errors.map(e => e.error)).toEqual([expect.any(ErrBoom), boom, boom])

    vi.useRealTimers()
    await app.close()
  })

  it('stops restarting once the container stops', async () => {
    const broker = new FakeBroker()
    const { app, engine } = await boot(broker)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const observed = errorsOf(engine)

    const failed = observed.next()
    broker.failStream('lc-group', new ErrBoom('stream lost'))
    await failed

    await app.close()
    await vi.advanceTimersByTimeAsync(1 * Minute)
    await flush()

    expect(consumeCount(broker)).toBe(1)
    expect(engine.status()).toBe('stopped')
  })

  it('stays failed while a reopened stream fails again', async () => {
    const broker = new FakeBroker()
    const { app, engine } = await boot(broker)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const observed = errorsOf(engine)

    const first = observed.next()
    broker.failStream('lc-group', new ErrBoom('stream lost'))
    await first
    await vi.advanceTimersByTimeAsync(1000)
    await broker.consumesOf('lc-group', 2)
    await flush()

    const second = observed.next()
    broker.failStream('lc-group', new ErrBoom('lost again'))
    await second
    await vi.advanceTimersByTimeAsync(1999)
    await flush()

    expect(engine.status()).toBe('failed')
    expect(observed.errors).toHaveLength(2)

    vi.useRealTimers()
    await app.close()
  })
  it('keeps supervising when an async error observer rejects', async () => {
    const broker = new FakeBroker()
    const { app, engine } = await boot(broker)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    engine.on('error', () => Promise.reject(new ErrBoom('observer failed')))
    const observed = errorsOf(engine)

    const failed = observed.next()
    broker.failStream('lc-group', new ErrBoom('stream lost'))
    await failed
    await vi.advanceTimersByTimeAsync(1000)
    await broker.consumesOf('lc-group', 2)
    await flush()

    expect(engine.status()).toBe('running')

    vi.useRealTimers()
    await app.close()
  })

  it('reports a loop failure even when the container stops while the failed consumer closes', async () => {
    const gate = deferred<void>()
    const broker = new FakeBroker({ closeGate: gate.promise })
    const { app, engine } = await boot(broker)
    const observed = errorsOf(engine)
    const boom = new ErrBoom('stream lost')

    broker.failStream('lc-group', boom)
    await flush()
    const stopping = engine.stop()
    gate.resolve()
    await stopping

    expect(observed.errors).toEqual([{ groupId: 'lc-group', error: boom }])

    await app.close()
  })

  it('caps the reopen backoff at 30 seconds', async () => {
    const broker = new FakeBroker({ consumeError: (_g, n) => (n >= 2 ? new ErrBoom('cannot reopen') : undefined) })
    const { app } = await boot(broker)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    broker.failStream('lc-group', new ErrBoom('stream lost'))
    await flush()
    // Reopens after 1, 2, 4, 8 and 16 seconds: the sixth consume call comes 31 seconds in.
    for (const delay of [1000, 2000, 4000, 8000, 16_000]) {
      await vi.advanceTimersByTimeAsync(delay)
      await flush()
    }
    expect(consumeCount(broker)).toBe(6)

    // Then every 30 seconds, not 32 and 64.
    await vi.advanceTimersByTimeAsync(29_999)
    await flush()
    expect(consumeCount(broker)).toBe(6)
    await vi.advanceTimersByTimeAsync(1)
    await flush()
    expect(consumeCount(broker)).toBe(7)
    await vi.advanceTimersByTimeAsync(29_999)
    await flush()
    expect(consumeCount(broker)).toBe(7)
    await vi.advanceTimersByTimeAsync(1)
    await flush()
    expect(consumeCount(broker)).toBe(8)

    vi.useRealTimers()
    await app.close()
  })
})
