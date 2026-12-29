import { createApplication } from '@caffeinejs/application'
import { Profile } from '@caffeinejs/di'
import { Minute, Second } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { deferred, FakeBroker, KafkaWithClients } from '../../broker.testkit.js'
import type { ConsumerClient, KafkaClients, KafkaConsumerEventPayload } from '../../config.js'
import { KafkaHandler } from '../../decorators/kafka_handler.js'
import { KafkaListener } from '../../decorators/kafka_listener.js'
import type { KafkaBuilder } from '../../kafka_builder.js'
import { RecordingLogger } from '../../log.testkit.js'
import { IKafkaListenerContainer } from '../../symbols.js'
import { KafkaListenerContainer } from '../consumer.js'

let lcHandled = deferred<void>()
let lcHeld: Promise<void> = Promise.resolve()

@KafkaHandler()
class LifecycleConsumer {
  @KafkaListener({ topics: 'lc-topic' })
  async onEvent(): Promise<void> {
    lcHandled.resolve()
    await lcHeld
  }
}

// A second group, for the tests that need two consumers.
@KafkaHandler()
@Profile('lc-two')
class SecondConsumer {
  @KafkaListener({ topics: 'lc-two-topic', groupID: 'lc-two' })
  onEvent(): void {}
}

class ErrBoom extends Error {
  override name = 'ErrBoom'
}

// Runs every pending microtask chain; `setImmediate` is never faked in this file.
function flush(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve))
}

interface BootOptions {
  profiles?: string[]
  configure?: (k: KafkaBuilder) => KafkaBuilder
  clients?: KafkaClients
  log?: RecordingLogger
}

async function boot(broker: FakeBroker, options: BootOptions = {}) {
  const configure = options.configure ?? (k => k)
  const app = createApplication({ profiles: options.profiles ?? [], logger: options.log }).install(
    KafkaWithClients(options.clients ?? broker.clients(), k => configure(k.brokers('b').groupID('lc-group'))),
  )
  await app.run()
  const engine = app.container.get<KafkaListenerContainer>(IKafkaListenerContainer('default'))
  return { app, engine }
}

// The instance's own records at `level`, without the application's.
const kafkaAt = (log: RecordingLogger, level: 'info' | 'warn' | 'error') =>
  log.at(level).filter(record => record.bindings.name === 'kafka')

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

const consumeCount = (broker: FakeBroker) => broker.consumes.filter(c => c.groupID === 'lc-group').length

describe('consumer lifecycle events + status', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it("re-emits the library's events under their names and tracks status", async () => {
    const broker = new FakeBroker()
    const { app, engine } = await boot(broker)

    expect(engine.status()).toBe('running')

    const events: KafkaConsumerEventPayload[] = []
    engine.on('consumer:group:rebalance', payload => events.push(payload))

    broker.fireEvent('consumer:group:rebalance', 'lc-group')
    expect(engine.status()).toBe('rebalancing')
    expect(events).toStrictEqual([{ groupID: 'lc-group', detail: undefined }])

    broker.fireEvent('consumer:group:join', 'lc-group')
    expect(engine.status()).toBe('running')

    await app.close()
    expect(engine.status()).toBe('stopped')
  })

  it('ends a rebalance of the consumer protocol at the new assignment, which no join follows', async () => {
    const broker = new FakeBroker()
    const { app, engine } = await boot(broker, { configure: k => k.consumer({ groupProtocol: 'consumer' }) })

    broker.fireEvent('consumer:group:rebalance', 'lc-group')
    expect(engine.status()).toBe('rebalancing')

    broker.fireEvent('assignments', 'lc-group', {
      generationId: 1,
      assignments: [{ topic: 'lc-topic', partitions: [0] }],
    })

    expect(engine.status()).toBe('running')
    await app.close()
  })

  it('ends a rebalance of the consumer protocol that leaves it no partition, which no join follows either', async () => {
    const broker = new FakeBroker()
    const { app, engine } = await boot(broker, { configure: k => k.consumer({ groupProtocol: 'consumer' }) })

    broker.fireEvent('consumer:group:rebalance', 'lc-group')
    broker.fireEvent('assignments', 'lc-group', { generationId: 1, assignments: [] })

    expect(engine.status()).toBe('running')
    await app.close()
  })

  it('keeps reporting a classic rebalance until the join, whatever was assigned meanwhile', async () => {
    const broker = new FakeBroker()
    const { app, engine } = await boot(broker)

    broker.fireEvent('consumer:group:rebalance', 'lc-group')
    broker.fireEvent('assignments', 'lc-group', {
      generationId: 1,
      assignments: [{ topic: 'lc-topic', partitions: [0] }],
    })

    expect(engine.status()).toBe('rebalancing')

    broker.fireEvent('consumer:group:join', 'lc-group')

    expect(engine.status()).toBe('running')
    await app.close()
  })

  it.each([
    'consumer:heartbeat:stalled',
    'consumer:rejoin',
    'consumer:group:commit:skipped',
    'consumer:group:autocommit:error',
    'consumer:lag',
    'consumer:lag:error',
    'offsetRecovered',
    'partitionError',
    'fetchError',
    'topicDeleted',
  ] as const)('forwards %s with its payload and keeps the status', async name => {
    const broker = new FakeBroker()
    const { app, engine } = await boot(broker)
    const events: KafkaConsumerEventPayload[] = []
    engine.on(name, payload => events.push(payload))
    const detail = { name }

    broker.fireEvent(name, 'lc-group', detail)

    expect(events).toHaveLength(1)
    expect(events[0]!.groupID).toBe('lc-group')
    expect(events[0]!.detail).toBe(detail)
    expect(engine.status()).toBe('running')
    await app.close()
  })

  it('forwards a stream event, which reaches only a listener the container subscribed before consume()', async () => {
    const broker = new FakeBroker()
    const fake = broker.clients()
    // As the seam says: a stream event reaches only a listener subscribed before `consume()`.
    const onStream: Array<(payload: KafkaConsumerEventPayload) => void> = []
    const clients: KafkaClients = {
      ...fake,
      createConsumer: (config, groupID, instance): ConsumerClient => {
        const inner = fake.createConsumer(config, groupID, instance)
        let opened = false
        return {
          ...inner,
          consume: options => {
            opened = true
            return inner.consume(options)
          },
          on: (event, listener) => {
            if (event === 'fetchError') {
              if (!opened) {
                onStream.push(listener)
              }
              return
            }
            inner.on?.(event, listener)
          },
        }
      },
    }
    const { app, engine } = await boot(broker, { clients })
    const events: KafkaConsumerEventPayload[] = []
    engine.on('fetchError', payload => events.push(payload))
    const detail = new Error('fetch failed')

    for (const forward of onStream) {
      forward({ groupID: 'lc-group', detail })
    }

    expect(events).toHaveLength(1)
    expect(events[0]!.groupID).toBe('lc-group')
    expect(events[0]!.detail).toBe(detail)
    await app.close()
  })

  it('calls a listener no more once off() removed it, and keeps calling the others', async () => {
    const broker = new FakeBroker()
    const { app, engine } = await boot(broker)
    const removed = vi.fn()
    const kept = vi.fn()
    engine.on('consumer:group:rebalance', removed).on('consumer:group:rebalance', kept)

    broker.fireEvent('consumer:group:rebalance', 'lc-group')
    expect([removed.mock.calls.length, kept.mock.calls.length]).toEqual([1, 1])

    engine.off('consumer:group:rebalance', removed)
    broker.fireEvent('consumer:group:rebalance', 'lc-group')
    expect([removed.mock.calls.length, kept.mock.calls.length]).toEqual([1, 2])
    await app.close()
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

    expect(observed.errors).toEqual([{ groupID: 'lc-group', error: boom }])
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
    expect(observed.errors[0].groupID).toBe('lc-group')
    expect((observed.errors[0].error as { code?: string }).code).toBe('ERR_KAFKA_STREAM_ENDED')
    expect(engine.status()).toBe('failed')

    vi.useRealTimers()
    await app.close()
  })

  it('reports failed and reopens a consumer that lost its group membership', async () => {
    lcHandled = deferred()
    const broker = new FakeBroker()
    const { app, engine } = await boot(broker)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const observed = errorsOf(engine)
    const lost = new ErrBoom('group lost')

    broker.loseGroup('lc-group', lost)

    expect(observed.errors).toHaveLength(1)
    expect(observed.errors[0].groupID).toBe('lc-group')
    expect(observed.errors[0].error).toBe(lost)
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

  it('reopens a consumer the broker removed, though groupLostRejoinDelay is set', async () => {
    lcHandled = deferred()
    const broker = new FakeBroker()
    const { app, engine } = await boot(broker, {
      configure: k => k.consumer({ groupProtocol: 'consumer', groupLostRejoinDelay: 5 * Second }),
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const observed = errorsOf(engine)
    const lost = new ErrBoom('group lost')

    broker.loseGroup('lc-group', lost)

    expect(observed.errors).toHaveLength(1)
    expect(observed.errors[0].error).toBe(lost)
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

  it('reports a lost membership once when it is reported twice', async () => {
    const broker = new FakeBroker()
    const { app, engine } = await boot(broker)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const observed = errorsOf(engine)
    const lost = new ErrBoom('group lost')

    broker.loseGroup('lc-group', lost)
    broker.loseGroup('lc-group', lost)

    expect(observed.errors).toHaveLength(1)
    expect(observed.errors[0].error).toBe(lost)

    vi.useRealTimers()
    await app.close()
  })

  it('reports no removal by the broker while the container stops', async () => {
    const closing = deferred<void>()
    const broker = new FakeBroker({ closeGate: closing.promise })
    const { app, engine } = await boot(broker, { configure: k => k.consumer({ groupProtocol: 'consumer' }) })
    const observed = errorsOf(engine)

    const stopping = engine.stop()
    broker.loseGroup('lc-group', new ErrBoom('removed'))

    expect(observed.errors).toEqual([])
    expect(engine.status()).toBe('stopped')

    closing.resolve()
    await stopping
    await app.close()
  })

  it('stays failed when a consumer the broker removed is assigned partitions before it is reopened', async () => {
    const broker = new FakeBroker()
    const { app, engine } = await boot(broker, { configure: k => k.consumer({ groupProtocol: 'consumer' }) })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    broker.loseGroup('lc-group', new ErrBoom('removed'))
    broker.fireEvent('consumer:group:join', 'lc-group')
    broker.fireEvent('assignments', 'lc-group', {
      generationId: 9,
      assignments: [{ topic: 'lc-topic', partitions: [0] }],
    })

    expect(engine.status()).toBe('failed')

    vi.useRealTimers()
    await app.close()
  })

  it('leaves a lost membership to the library with groupLostRejoinDelay, and reports failed until it joined', async () => {
    lcHandled = deferred()
    const broker = new FakeBroker()
    const { app, engine } = await boot(broker, {
      configure: k => k.consumer({ groupLostRejoinDelay: 5 * Second }),
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const observed = errorsOf(engine)
    const lost = new ErrBoom('group lost')

    // The library reports one loss twice when a heartbeat started the join that failed.
    broker.loseGroup('lc-group', lost)
    broker.loseGroup('lc-group', lost)

    expect(observed.errors).toHaveLength(1)
    expect(observed.errors[0].groupID).toBe('lc-group')
    expect(observed.errors[0].error).toBe(lost)
    expect(engine.status()).toBe('failed')
    await vi.advanceTimersByTimeAsync(1 * Minute)
    expect(broker.closed).toEqual([])
    expect(consumeCount(broker)).toBe(1)
    expect(engine.status()).toBe('failed')

    broker.rejoin('lc-group', { generationId: 2, assignments: [{ topic: 'lc-topic', partitions: [0] }] })

    expect(engine.status()).toBe('running')
    broker.produce({ topic: 'lc-topic', value: 1 })
    await lcHandled.promise

    // A later loss is a new one.
    broker.loseGroup('lc-group', lost)
    expect(observed.errors).toHaveLength(2)

    vi.useRealTimers()
    await app.close()
  })

  it('reopens a consumer whose stream fails while the library joins its group again', async () => {
    const broker = new FakeBroker()
    const { app, engine } = await boot(broker, {
      configure: k => k.consumer({ groupLostRejoinDelay: 5 * Second }),
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const observed = errorsOf(engine)
    const lost = new ErrBoom('group lost')
    const broke = new ErrBoom('the stream broke')

    broker.loseGroup('lc-group', lost)
    const failed = observed.next()
    broker.failStream('lc-group', broke)
    await failed
    await flush()
    expect(observed.errors).toHaveLength(2)
    expect(observed.errors[0].error).toBe(lost)
    expect(observed.errors[1].error).toBe(broke)
    expect(broker.closed).toEqual(['lc-group'])

    await vi.advanceTimersByTimeAsync(1 * Second)
    await broker.consumesOf('lc-group', 2)
    await flush()
    expect(engine.status()).toBe('running')

    vi.useRealTimers()
    await app.close()
  })

  it('stays failed when a consumer whose stream failed joins its group before it is reopened', async () => {
    const broker = new FakeBroker()
    const { app, engine } = await boot(broker, {
      configure: k => k.consumer({ groupLostRejoinDelay: 5 * Second }),
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const observed = errorsOf(engine)

    broker.loseGroup('lc-group', new ErrBoom('group lost'))
    const failed = observed.next()
    broker.failStream('lc-group', new ErrBoom('the stream broke'))
    await failed
    broker.rejoin('lc-group', { generationId: 2, assignments: [{ topic: 'lc-topic', partitions: [0] }] })

    expect(engine.status()).toBe('failed')

    vi.useRealTimers()
    await app.close()
  })

  it('stays failed until each consumer that lost its group joined it again', async () => {
    const broker = new FakeBroker()
    const { app, engine } = await boot(broker, {
      profiles: ['lc-two'],
      configure: k => k.consumer({ groupLostRejoinDelay: 5 * Second }),
    })
    const observed = errorsOf(engine)

    broker.loseGroup('lc-group', new ErrBoom('group lost'))
    broker.loseGroup('lc-two', new ErrBoom('group lost'))
    expect(observed.errors.map(payload => payload.groupID)).toEqual(['lc-group', 'lc-two'])

    broker.rejoin('lc-group', { generationId: 2, assignments: [{ topic: 'lc-topic', partitions: [0] }] })
    expect(engine.status()).toBe('failed')

    broker.rejoin('lc-two', { generationId: 2, assignments: [{ topic: 'lc-two-topic', partitions: [0] }] })
    expect(engine.status()).toBe('running')

    await app.close()
  })

  it('reports no membership lost while the container stops, with groupLostRejoinDelay', async () => {
    const closing = deferred<void>()
    const broker = new FakeBroker({ closeGate: closing.promise })
    const { app, engine } = await boot(broker, {
      configure: k => k.consumer({ groupLostRejoinDelay: 5 * Second }),
    })
    const observed = errorsOf(engine)

    const stopping = engine.stop()
    broker.loseGroup('lc-group', new ErrBoom('group lost'))

    expect(observed.errors).toEqual([])
    expect(engine.status()).toBe('stopped')

    closing.resolve()
    await stopping
    await app.close()
  })

  it('reopens a consumer that lost its group membership when groupLostRejoinDelay is 0', async () => {
    const broker = new FakeBroker()
    const { app, engine } = await boot(broker, { configure: k => k.consumer({ groupLostRejoinDelay: 0 }) })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    broker.loseGroup('lc-group', new ErrBoom('group lost'))
    await flush()
    expect(broker.closed).toEqual(['lc-group'])

    await vi.advanceTimersByTimeAsync(1 * Second)
    await broker.consumesOf('lc-group', 2)
    await flush()
    expect(engine.status()).toBe('running')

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

  it('closes the stream of a consumer that finishes reopening after the container stopped', async () => {
    const gate = deferred<void>()
    const broker = new FakeBroker({ consumeGate: (_groupID, attempt) => (attempt === 2 ? gate.promise : undefined) })
    const { app, engine } = await boot(broker)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    broker.failStream('lc-group', new ErrBoom('stream lost'))
    await flush()
    await vi.advanceTimersByTimeAsync(1000)
    await broker.consumesOf('lc-group', 2)

    const stopping = engine.stop()
    // The stop closes what is open now; the stream the gate holds back opens only after that.
    await flush()
    gate.resolve()
    await stopping

    expect(broker.streams.map(stream => stream.isClosed)).toEqual([true, true])
    expect(engine.status()).toBe('stopped')

    await app.close()
  })

  it('stops even when the stream that finishes reopening after it cannot be closed', async () => {
    const gate = deferred<void>()
    const broker = new FakeBroker({ consumeGate: (_groupID, attempt) => (attempt === 2 ? gate.promise : undefined) })
    const clients = broker.clients()
    let closes = 0
    const { app, engine } = await boot(broker, {
      clients: {
        ...clients,
        createConsumer: (config, groupID, instance) => {
          const consumer = clients.createConsumer(config, groupID, instance)
          return {
            ...consumer,
            consume: async options => {
              const stream = await consumer.consume(options)
              if (consumeCount(broker) === 2) {
                stream.close = () => {
                  closes++
                  return Promise.reject(new ErrBoom('cannot close the late stream'))
                }
              }
              return stream
            },
          }
        },
      },
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const observed = errorsOf(engine)
    const lost = new ErrBoom('stream lost')
    broker.failStream('lc-group', lost)
    await flush()
    await vi.advanceTimersByTimeAsync(1000)
    await broker.consumesOf('lc-group', 2)

    const stopping = engine.stop()
    await flush()
    gate.resolve()

    await expect(stopping).resolves.toBe(undefined)
    expect(closes).toBe(1)
    expect(engine.status()).toBe('stopped')
    expect(observed.errors.map(payload => payload.error)).toEqual([lost])

    await app.close()
  })

  it('closes a consumer that reopens in the very turn the container stops, and never reports it reopened', async () => {
    const broker = new FakeBroker()
    const clients = broker.clients()
    const log = new RecordingLogger()
    let stopping: Promise<void> | undefined
    const { app, engine } = await boot(broker, {
      log,
      configure: k => k.lagInterval(1 * Minute),
      clients: {
        ...clients,
        // The last call of an opening: the container stops while the reopen is about to finish.
        createConsumer: (config, groupID, instance) => {
          const consumer = clients.createConsumer(config, groupID, instance)
          return {
            ...consumer,
            startLagMonitoring: () => {
              if (consumeCount(broker) === 2) {
                stopping = engine.stop()
              }
            },
            // The one that reopened closes with an error, which must not fail the stop.
            close: async force => {
              await consumer.close(force)
              if (stopping !== undefined) {
                throw new ErrBoom('cannot close')
              }
            },
          }
        },
      },
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    broker.failStream('lc-group', new ErrBoom('stream lost'))
    await flush()
    const before = kafkaAt(log, 'info').length
    await vi.advanceTimersByTimeAsync(1000)
    await broker.consumesOf('lc-group', 2)
    await flush()

    await expect(stopping).resolves.toBe(undefined)
    expect(broker.streams.map(stream => stream.isClosed)).toEqual([true, true])
    expect(engine.status()).toBe('stopped')
    // Only the record of the stop.
    expect(
      kafkaAt(log, 'info')
        .slice(before)
        .map(record => record.fields),
    ).toEqual([{ drained: true }])

    await app.close()
  })

  it('neither reports nor retries a reopen that fails after the container stopped', async () => {
    const gate = deferred<void>()
    const broker = new FakeBroker({
      consumeGate: (_groupID, attempt) => (attempt === 2 ? gate.promise : undefined),
      consumeError: (_groupID, attempt) => (attempt === 2 ? new ErrBoom('cannot reopen') : undefined),
    })
    const { app, engine } = await boot(broker)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const observed = errorsOf(engine)
    const lost = new ErrBoom('stream lost')
    broker.failStream('lc-group', lost)
    await flush()
    await vi.advanceTimersByTimeAsync(1000)
    await broker.consumesOf('lc-group', 2)

    const stopping = engine.stop()
    gate.resolve()
    await stopping
    await vi.advanceTimersByTimeAsync(1 * Minute)
    await flush()

    expect(observed.errors).toHaveLength(1)
    expect(observed.errors[0]!.error).toBe(lost)
    expect(consumeCount(broker)).toBe(2)

    await app.close()
  })

  it('reopens a failed consumer even when the old one cannot be closed', async () => {
    const broker = new FakeBroker()
    const clients = broker.clients()
    let closes = 0
    const { app, engine } = await boot(broker, {
      clients: {
        ...clients,
        createConsumer: (config, groupID, instance) => {
          const consumer = clients.createConsumer(config, groupID, instance)
          return {
            ...consumer,
            close: force => {
              closes++
              return closes === 1 ? Promise.reject(new ErrBoom('cannot close')) : consumer.close(force)
            },
          }
        },
      },
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    broker.failStream('lc-group', new ErrBoom('stream lost'))
    await flush()
    expect([closes, engine.status()]).toEqual([1, 'failed'])
    await vi.advanceTimersByTimeAsync(1000)
    await broker.consumesOf('lc-group', 2)
    await flush()

    expect(engine.status()).toBe('running')

    vi.useRealTimers()
    await app.close()
  })

  it('keeps trying to reopen when a reopen fails and its consumer cannot be closed either', async () => {
    const cannotReopen = new ErrBoom('cannot reopen')
    const broker = new FakeBroker({
      consumeError: (_groupID, attempt) => (attempt === 2 ? cannotReopen : undefined),
    })
    const clients = broker.clients()
    let consumers = 0
    const { app, engine } = await boot(broker, {
      clients: {
        ...clients,
        createConsumer: (config, groupID, instance) => {
          const consumer = clients.createConsumer(config, groupID, instance)
          consumers++
          return consumers === 2 ? { ...consumer, close: () => Promise.reject(new ErrBoom('cannot close')) } : consumer
        },
      },
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const observed = errorsOf(engine)
    const lost = new ErrBoom('stream lost')

    broker.failStream('lc-group', lost)
    await flush()
    await vi.advanceTimersByTimeAsync(1 * Second)
    await flush()
    // The reopen's own error is the one reported.
    expect(observed.errors.map(payload => payload.error)).toEqual([lost, cannotReopen])
    expect(engine.status()).toBe('failed')

    await vi.advanceTimersByTimeAsync(2 * Second)
    await broker.consumesOf('lc-group', 3)
    await flush()
    expect(engine.status()).toBe('running')

    vi.useRealTimers()
    await app.close()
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

    expect(observed.errors).toEqual([{ groupID: 'lc-group', error: boom }])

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

  it('logs a failed reopen and the reopen that follows, with the failures so far', async () => {
    lcHandled = deferred()
    const boom = new ErrBoom('cannot reopen')
    const log = new RecordingLogger()
    const broker = new FakeBroker({ consumeError: (_g, n) => (n === 2 ? boom : undefined) })
    const { app, engine } = await boot(broker, { log })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const observed = errorsOf(engine)

    const failed = observed.next()
    broker.failStream('lc-group', new ErrBoom('stream lost'))
    await failed
    const reopenFailed = observed.next()
    await vi.advanceTimersByTimeAsync(1000)
    await reopenFailed
    await vi.advanceTimersByTimeAsync(2000)
    await broker.consumesOf('lc-group', 3)
    await flush()

    const reopen = kafkaAt(log, 'error').filter(record => 'failures' in record.fields)
    expect(reopen.map(record => record.fields)).toStrictEqual([
      { groupId: 'lc-group', err: { type: 'ErrBoom', message: boom.message }, failures: 1 },
    ])
    expect(
      kafkaAt(log, 'info')
        .filter(record => 'failures' in record.fields)
        .map(r => r.fields),
    ).toStrictEqual([{ groupId: 'lc-group', failures: 2 }])
    expect(engine.status()).toBe('running')

    vi.useRealTimers()
    await app.close()
  })

  it('re-emits a leave and keeps the status', async () => {
    const log = new RecordingLogger()
    const broker = new FakeBroker()
    const { app, engine } = await boot(broker, { log })
    const events: KafkaConsumerEventPayload[] = []
    engine.on('consumer:group:leave', payload => events.push(payload))

    broker.fireEvent('consumer:group:leave', 'lc-group', { reason: 'leaving' })

    expect(events).toStrictEqual([{ groupID: 'lc-group', detail: { reason: 'leaving' } }])
    expect(engine.status()).toBe('running')
    expect(kafkaAt(log, 'info').filter(record => 'groupId' in record.fields)).toEqual([])
    expect(kafkaAt(log, 'warn')).toEqual([])

    await app.close()
  })

  it('logs a rebalance and a join, with the generation and the count of partitions assigned', async () => {
    const log = new RecordingLogger()
    const broker = new FakeBroker()
    const { app } = await boot(broker, { log })

    broker.fireEvent('consumer:group:rebalance', 'lc-group')
    broker.rejoin('lc-group', {
      generationId: 4,
      assignments: [
        { topic: 'lc-topic', partitions: [0, 1] },
        { topic: 'other', partitions: [3] },
      ],
    })

    expect(
      kafkaAt(log, 'info')
        .filter(record => 'groupId' in record.fields)
        .map(r => r.fields),
    ).toStrictEqual([{ groupId: 'lc-group' }, { groupId: 'lc-group', generationId: 4, partitions: 3 }])

    await app.close()
  })
})

describe('disconnect grace', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('reports disconnected only once a broker disconnect outlasts the grace, and running again on a heartbeat', async () => {
    const log = new RecordingLogger()
    const broker = new FakeBroker()
    const { app, engine } = await boot(broker, { log })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    broker.fireEvent('client:broker:disconnect', 'lc-group', { broker: { host: 'b', port: 9092 } })
    await vi.advanceTimersByTimeAsync(10 * Second - 1)
    expect(engine.status()).toBe('running')
    expect(kafkaAt(log, 'warn')).toEqual([])

    await vi.advanceTimersByTimeAsync(1)
    expect(engine.status()).toBe('disconnected')
    expect(kafkaAt(log, 'warn').map(record => record.fields)).toStrictEqual([
      { groupId: 'lc-group', disconnectGraceMs: 10_000 },
    ])

    broker.fireEvent('consumer:heartbeat:end', 'lc-group')
    expect(engine.status()).toBe('running')
    expect(
      kafkaAt(log, 'info')
        .filter(record => Object.keys(record.fields).join() === 'groupId')
        .map(r => r.fields),
    ).toEqual([{ groupId: 'lc-group' }])

    vi.useRealTimers()
    await app.close()
  })

  it.each([
    ['a connect', (broker: FakeBroker) => broker.fireEvent('client:broker:connect', 'lc-group', {})],
    ['a join', (broker: FakeBroker) => broker.fireEvent('consumer:group:join', 'lc-group', { generationId: 2 })],
  ])('reports running again on %s of the disconnected consumer', async (_name, sign) => {
    const log = new RecordingLogger()
    const broker = new FakeBroker()
    const { app, engine } = await boot(broker, { log })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    broker.fireEvent('client:broker:disconnect', 'lc-group', {})
    await vi.advanceTimersByTimeAsync(10 * Second)
    expect(engine.status()).toBe('disconnected')

    sign(broker)

    expect(engine.status()).toBe('running')
    expect(
      kafkaAt(log, 'info')
        .filter(record => Object.keys(record.fields).join() === 'groupId')
        .map(record => record.fields),
    ).toStrictEqual([{ groupId: 'lc-group' }])

    vi.useRealTimers()
    await app.close()
  })

  it('reports running again once the disconnected consumer reads a record', async () => {
    lcHandled = deferred()
    const held = deferred<void>()
    lcHeld = held.promise
    const log = new RecordingLogger()
    const broker = new FakeBroker()
    const { app, engine } = await boot(broker, { log })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    broker.fireEvent('client:broker:disconnect', 'lc-group', {})
    await vi.advanceTimersByTimeAsync(10 * Second)
    expect(engine.status()).toBe('disconnected')

    broker.produce({ topic: 'lc-topic', value: 1 })
    // The listener still holds the record: the read alone is the sign.
    await lcHandled.promise
    expect(engine.status()).toBe('running')
    expect(
      kafkaAt(log, 'info')
        .filter(record => Object.keys(record.fields).join() === 'groupId')
        .map(record => record.fields),
    ).toStrictEqual([{ groupId: 'lc-group' }])

    held.resolve()
    lcHeld = Promise.resolve()
    vi.useRealTimers()
    await app.close()
  })

  it('keeps running through a disconnect a heartbeat answers within the grace', async () => {
    const log = new RecordingLogger()
    const broker = new FakeBroker()
    const { app, engine } = await boot(broker, { log })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    broker.fireEvent('client:broker:disconnect', 'lc-group', {})
    await vi.advanceTimersByTimeAsync(5 * Second)
    broker.fireEvent('consumer:heartbeat:end', 'lc-group')
    await vi.advanceTimersByTimeAsync(10 * Second)

    expect(engine.status()).toBe('running')
    expect(kafkaAt(log, 'warn')).toEqual([])

    vi.useRealTimers()
    await app.close()
  })

  it('ignores an idle disconnect', async () => {
    const log = new RecordingLogger()
    const broker = new FakeBroker()
    const { app, engine } = await boot(broker, { log })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    broker.fireEvent('client:broker:disconnect', 'lc-group', { reason: 'idle' })
    await vi.advanceTimersByTimeAsync(1 * Minute)

    expect(engine.status()).toBe('running')
    expect(kafkaAt(log, 'warn')).toEqual([])

    vi.useRealTimers()
    await app.close()
  })

  it('stays disconnected when only another group shows it works', async () => {
    const log = new RecordingLogger()
    const broker = new FakeBroker()
    const { app, engine } = await boot(broker, { log, profiles: ['lc-two'] })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    broker.fireEvent('client:broker:disconnect', 'lc-group', {})
    await vi.advanceTimersByTimeAsync(10 * Second)
    broker.fireEvent('consumer:heartbeat:end', 'lc-two')

    expect(engine.status()).toBe('disconnected')
    expect(kafkaAt(log, 'info').filter(record => Object.keys(record.fields).join() === 'groupId')).toEqual([])

    vi.useRealTimers()
    await app.close()
  })

  // Boots a consumer whose first stream failed and was reopened, with the listeners the first consumer registered:
  // closing a consumer clears them in the fake broker. `first(event)` is the last of them for `event`.
  async function bootReplaced(log: RecordingLogger, configure?: BootOptions['configure']) {
    const broker = new FakeBroker()
    const base = broker.clients()
    const kept: Array<Array<[string, (payload: KafkaConsumerEventPayload) => void]>> = []
    const clients: KafkaClients = {
      ...base,
      createConsumer: (config, groupID, instance): ConsumerClient => {
        const consumer = base.createConsumer(config, groupID, instance)
        const listeners: Array<[string, (payload: KafkaConsumerEventPayload) => void]> = []
        kept.push(listeners)
        return {
          ...consumer,
          on: (event, listener) => {
            listeners.push([event, listener])
            consumer.on?.(event, listener)
          },
        }
      },
    }
    const { app, engine } = await boot(broker, { log, clients, configure })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const observed = errorsOf(engine)

    const failed = observed.next()
    broker.failStream('lc-group', new ErrBoom('stream lost'))
    await failed
    await vi.advanceTimersByTimeAsync(1000)
    await broker.consumesOf('lc-group', 2)
    await flush()
    expect(kept).toHaveLength(2)

    const first = (event: string) => kept[0]!.filter(([registered]) => registered === event).at(-1)![1]
    return { app, engine, broker, first }
  }

  it.each(['consumer:heartbeat:end', 'client:broker:connect', 'consumer:group:join'])(
    'takes no %s from a consumer the supervisor already replaced',
    async event => {
      const log = new RecordingLogger()
      const { app, engine, broker, first } = await bootReplaced(log)
      broker.fireEvent('client:broker:disconnect', 'lc-group', {})
      await vi.advanceTimersByTimeAsync(10 * Second)
      expect(engine.status()).toBe('disconnected')

      first(event)({ groupID: 'lc-group' })

      expect(engine.status()).toBe('disconnected')
      expect(kafkaAt(log, 'info').filter(record => Object.keys(record.fields).join() === 'groupId')).toEqual([])

      vi.useRealTimers()
      await app.close()
    },
  )

  it('takes no disconnect from a consumer the supervisor already replaced', async () => {
    const log = new RecordingLogger()
    const { app, engine, first } = await bootReplaced(log)

    first('client:broker:disconnect')({ groupID: 'lc-group', detail: {} })
    await vi.advanceTimersByTimeAsync(10 * Second)

    expect(engine.status()).toBe('running')
    expect(kafkaAt(log, 'warn')).toEqual([])

    vi.useRealTimers()
    await app.close()
  })

  it('takes no lost membership from a consumer the supervisor already replaced', async () => {
    const log = new RecordingLogger()
    const { app, engine, broker, first } = await bootReplaced(log)
    const observed = errorsOf(engine)

    first('lost')({ groupID: 'lc-group', error: new ErrBoom('late') })

    expect(observed.errors).toEqual([])
    expect(engine.status()).toBe('running')
    expect(consumeCount(broker)).toBe(2)

    vi.useRealTimers()
    await app.close()
  })

  it('takes no end of a rebalance from a consumer the supervisor already replaced', async () => {
    const log = new RecordingLogger()
    const { app, engine, broker, first } = await bootReplaced(log, k => k.consumer({ groupProtocol: 'consumer' }))
    broker.fireEvent('consumer:group:rebalance', 'lc-group')

    first('assignments')({ groupID: 'lc-group', detail: { generationId: 1, assignments: [] } })

    expect(engine.status()).toBe('rebalancing')

    vi.useRealTimers()
    await app.close()
  })

  it('measures the grace from the first disconnect, and warns once while the consumer stays down', async () => {
    const log = new RecordingLogger()
    const broker = new FakeBroker()
    const { app, engine } = await boot(broker, { log })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    broker.fireEvent('client:broker:disconnect', 'lc-group', {})
    await vi.advanceTimersByTimeAsync(5 * Second)
    broker.fireEvent('client:broker:disconnect', 'lc-group', {})
    await vi.advanceTimersByTimeAsync(5 * Second)
    expect(engine.status()).toBe('disconnected')

    broker.fireEvent('client:broker:disconnect', 'lc-group', {})
    await vi.advanceTimersByTimeAsync(10 * Second)

    expect(engine.status()).toBe('disconnected')
    expect(kafkaAt(log, 'warn').map(record => record.fields)).toStrictEqual([
      { groupId: 'lc-group', disconnectGraceMs: 10_000 },
    ])

    vi.useRealTimers()
    await app.close()
  })

  it('never reports a consumer down while it drains for a stop past the grace', async () => {
    lcHandled = deferred()
    const held = deferred<void>()
    lcHeld = held.promise
    const log = new RecordingLogger()
    const broker = new FakeBroker()
    const { app, engine } = await boot(broker, { log })
    broker.produce({ topic: 'lc-topic', value: 1 })
    await lcHandled.promise
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    broker.fireEvent('client:broker:disconnect', 'lc-group', {})
    const stopping = engine.stop()
    await vi.advanceTimersByTimeAsync(10 * Second)

    expect(engine.status()).toBe('stopped')
    expect(kafkaAt(log, 'warn')).toEqual([])

    held.resolve()
    lcHeld = Promise.resolve()
    await stopping
    expect(kafkaAt(log, 'warn')).toEqual([])

    vi.useRealTimers()
    await app.close()
  })

  it('reports stopped during a slow drain, even once the grace passed', async () => {
    const gate = deferred<void>()
    const broker = new FakeBroker({ closeGate: gate.promise })
    const { app, engine } = await boot(broker)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    broker.fireEvent('client:broker:disconnect', 'lc-group', {})
    const closing = app.close()
    await vi.advanceTimersByTimeAsync(10 * Second)

    expect(engine.status()).toBe('stopped')

    gate.resolve()
    vi.useRealTimers()
    await closing
    expect(engine.status()).toBe('stopped')
  })

  it('stays starting until every consumer opened, whatever a join of the first says', async () => {
    const gate = deferred<void>()
    const broker = new FakeBroker({ consumeGate: groupID => (groupID === 'lc-two' ? gate.promise : undefined) })
    const app = createApplication({ profiles: ['lc-two'] }).install(
      KafkaWithClients(broker.clients(), k => k.brokers('b').groupID('lc-group')),
    )
    const running = app.run()
    await broker.consumesOf('lc-two', 1)
    const engine = app.container.get<KafkaListenerContainer>(IKafkaListenerContainer('default'))

    broker.fireEvent('consumer:group:join', 'lc-group')
    expect(engine.status()).toBe('starting')

    gate.resolve()
    await running
    expect(engine.status()).toBe('running')
    await app.close()
  })

  it('stays rebalancing while any group rebalances', async () => {
    const broker = new FakeBroker()
    const { app, engine } = await boot(broker, { profiles: ['lc-two'] })

    broker.fireEvent('consumer:group:rebalance', 'lc-group')
    broker.fireEvent('consumer:group:rebalance', 'lc-two')
    broker.fireEvent('consumer:group:join', 'lc-group')
    expect(engine.status()).toBe('rebalancing')

    broker.fireEvent('consumer:group:join', 'lc-two')
    expect(engine.status()).toBe('running')
    await app.close()
  })

  it('reports disconnected at once with a grace of 0', async () => {
    const broker = new FakeBroker()
    const { app, engine } = await boot(broker, { configure: k => k.health({ disconnectGrace: 0 }) })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    broker.fireEvent('client:broker:disconnect', 'lc-group', {})
    expect(engine.status()).toBe('running')
    await vi.advanceTimersByTimeAsync(0)
    expect(engine.status()).toBe('disconnected')

    vi.useRealTimers()
    await app.close()
  })
})
