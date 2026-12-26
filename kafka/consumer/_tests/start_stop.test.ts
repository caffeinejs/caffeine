import { createApplication } from '@caffeinejs/application'
import { Hour, Minute, Second } from '@caffeinejs/std/duration'
import { AuthenticationError, NetworkError } from '@platformatic/kafka'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { deferred, FakeBroker, type FakeBrokerOptions, KafkaWithClients } from '../../broker.testkit.js'
import type { KafkaClients } from '../../config.js'
import { KafkaHandler } from '../../decorators/kafka_handler.js'
import { KafkaListener } from '../../decorators/kafka_listener.js'
import { KafkaParams } from '../../decorators/kafka_params.js'
import { KafkaRetry } from '../../decorators/kafka_retry.js'
import { ErrKafkaAuthentication } from '../../errors.js'
import type { KafkaBuilder } from '../../kafka_builder.js'
import { RecordingLogger } from '../../log.testkit.js'
import type { KafkaFailure } from '../../observability/observability.js'
import { KafkaProducer } from '../../producer.js'
import { retryTopics } from '../../retry/retry.js'
import { IKafkaListenerContainer } from '../../symbols.js'
import type { KafkaListenerContainer } from '../consumer.js'
import type { KafkaContext } from '../context.js'

class ErrBoom extends Error {
  override name = 'ErrBoom'
}

// --- handlers (module scope: every app in this file runs all of them; each test resets what it uses) ---------
// Workers open together, in the order ss-a, ss-b, ss-b, ss-b.ss-rt-ss-b-retry-0, ss-pick.

let ssHandled: unknown[] = []
let ssStarted = deferred<void>()
let ssHeld: Promise<void> = Promise.resolve()
let ssThrow = false
let ssAck = false
let ssAckDetached = false
let ssFinished = deferred<void>()

@KafkaHandler()
class SsA {
  @KafkaListener({ topics: 'ss-a', groupID: 'ss-a' })
  @KafkaParams(k => [k.context()])
  async onA(ctx: KafkaContext): Promise<void> {
    try {
      ssHandled.push(ctx.value)
      ssStarted.resolve()
      await ssHeld
      if (ssAck) {
        await ctx.ack()
      }
      if (ssAckDetached) {
        // Acknowledged without waiting for the commit to land.
        ctx.ack().catch(() => undefined)
      }
      if (ssThrow) {
        throw new ErrBoom('failed after the drain gave up')
      }
    } finally {
      ssFinished.resolve()
    }
  }
}

let ssbAttempts = 0
let ssbFailed = deferred<void>()

@KafkaHandler()
class SsB {
  @KafkaListener({ topics: 'ss-b', groupID: 'ss-b' })
  @KafkaRetry({ attempts: 3, backoff: { type: 'fixed', delay: 1 * Minute } })
  onB(): void {
    ssbAttempts++
    ssbFailed.resolve()
    throw new ErrBoom('always fails')
  }
}

let ssRtCalls = 0

@KafkaHandler()
class SsRt {
  @KafkaListener({ topics: 'ss-rt', groupID: 'ss-b' })
  @KafkaRetry(retryTopics({ attempts: 2 }))
  onRt(): void {
    ssRtCalls++
  }
}

let ssPickCalls = 0
let ssPickStarted = deferred<void>()
let ssPickHeld: Promise<void> = Promise.resolve()

@KafkaHandler()
class SsPick {
  @KafkaListener({ topics: 'ss-pick', groupID: 'ss-pick' })
  @KafkaParams(k => [
    k.pick(
      async message => {
        ssPickStarted.resolve()
        await ssPickHeld
        return message.value
      },
      { async: true },
    ),
  ])
  onPick(): void {
    ssPickCalls++
  }
}

// Runs every pending microtask chain; `setImmediate` is never faked in this file.
function flush(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve))
}

let app: ReturnType<typeof createApplication> | undefined

async function boot(
  options: FakeBrokerOptions = {},
  configure: (k: KafkaBuilder) => KafkaBuilder = k => k,
  logger?: RecordingLogger,
) {
  const broker = new FakeBroker(options)
  app = createApplication({ logger }).install(KafkaWithClients(broker.clients(), k => configure(k.brokers('b'))))
  return { broker, app }
}

// The broker's clients, with the consumers of `ss-a` closing and then rejecting with what `closeError` returns.
function clientsWithCloseError(broker: FakeBroker, closeError: () => Error | undefined): KafkaClients {
  const clients = broker.clients()
  return {
    ...clients,
    createConsumer: (config, groupID, instance) => {
      const consumer = clients.createConsumer(config, groupID, instance)
      return {
        ...consumer,
        close: async force => {
          await consumer.close(force)
          const error = groupID === 'ss-a' ? closeError() : undefined
          if (error !== undefined) {
            throw error
          }
        },
      }
    },
  }
}

// The instance's records that report a stop: the only ones with a `drained` field.
const stopRecords = (log: RecordingLogger) =>
  log.records
    .filter(record => record.bindings.name === 'kafka' && 'drained' in record.fields)
    .map(record => [record.level, record.fields])

// Every commit the broker saw for `topic`, on time or after its stream closed, as offsets.
function committedOffsets(broker: FakeBroker, topic: string): bigint[] {
  return [...broker.committed, ...broker.lateCommits].filter(m => m.topic === topic).map(m => m.offset)
}

const countOf = (values: readonly string[], value: string) => values.filter(v => v === value).length

function engineOf(application: ReturnType<typeof createApplication>): KafkaListenerContainer {
  return application.container.get<KafkaListenerContainer>(IKafkaListenerContainer('default'))
}

describe('start and stop', () => {
  afterEach(async () => {
    vi.useRealTimers()
    await app?.close()
    app = undefined
  })

  it('closes every consumer when one fails to open', async () => {
    const boom = new ErrBoom('cannot open ss-b')
    const { broker, app } = await boot({ consumeError: groupID => (groupID === 'ss-b' ? boom : undefined) })

    await expect(app.run()).rejects.toBe(boom)

    expect([...broker.closed].sort()).toEqual(broker.consumes.map(c => c.groupID).sort())
    expect(engineOf(app).status()).toBe('stopped')
  })

  it('rejects a failed start only once every consumer still opening has settled', async () => {
    const boom = new ErrBoom('cannot open ss-b')
    const reached = deferred<void>()
    const gate = deferred<void>()
    const { broker, app } = await boot({
      consumeGate: groupID => {
        if (groupID !== 'ss-a') {
          return undefined
        }
        reached.resolve()
        return gate.promise
      },
      consumeError: groupID => (groupID === 'ss-b' ? boom : undefined),
    })

    let settled = false
    const failed = app.run().then(
      () => undefined,
      (error: unknown) => error,
    )
    void failed.finally(() => {
      settled = true
    })
    await reached.promise
    await flush()

    // ss-b failed and the start stopped, but ss-a is still opening.
    expect(settled).toBe(false)
    gate.resolve()
    expect(await failed).toBe(boom)
    expect(broker.streams.every(stream => stream.isClosed)).toBe(true)
    expect(engineOf(app).status()).toBe('stopped')
  })

  it('rejects a failed start with the failure that came first, not that of a consumer listed before it', async () => {
    const first = new ErrBoom('cannot open ss-b')
    const later = new ErrBoom('cannot open ss-a')
    const reached = deferred<void>()
    const gate = deferred<void>()
    const { broker, app } = await boot({
      consumeGate: groupID => {
        if (groupID !== 'ss-a') {
          return undefined
        }
        reached.resolve()
        return gate.promise
      },
      consumeError: groupID => (groupID === 'ss-b' ? first : groupID === 'ss-a' ? later : undefined),
    })

    const failed = app.run().then(
      () => undefined,
      (error: unknown) => error,
    )
    await reached.promise
    await flush()
    gate.resolve()

    expect(await failed).toBe(first)
    expect([...broker.closed].sort()).toEqual(broker.consumes.map(c => c.groupID).sort())
    expect(engineOf(app).status()).toBe('stopped')
  })

  it('reports why the start failed, not that a consumer it had opened could not be closed', async () => {
    const boom = new ErrBoom('cannot open ss-b')
    const broker = new FakeBroker({ consumeError: groupID => (groupID === 'ss-b' ? boom : undefined) })
    const clients = clientsWithCloseError(broker, () => new ErrBoom('cannot close ss-a'))
    app = createApplication({}).install(KafkaWithClients(clients, k => k.brokers('b')))

    await expect(app.run()).rejects.toBe(boom)

    expect(broker.closed).toContain('ss-a')
  })

  it('starts again after a stop that could not close a consumer', async () => {
    const boom = new ErrBoom('cannot close ss-a')
    let closeError: Error | undefined
    const broker = new FakeBroker()
    app = createApplication({}).install(
      KafkaWithClients(
        clientsWithCloseError(broker, () => closeError),
        k => k.brokers('b'),
      ),
    )
    await app.run()
    const engine = engineOf(app)

    closeError = boom
    const stopping = engine.stop().catch((error: unknown) => error)
    const starting = engine.start()
    expect(await stopping).toBe(boom)
    closeError = undefined
    await starting

    expect(engine.status()).toBe('running')
  })

  it('stops a start queued behind a stop that failed, without failing for it', async () => {
    const boom = new ErrBoom('cannot close ss-a')
    let closeError: Error | undefined
    const broker = new FakeBroker()
    app = createApplication({}).install(
      KafkaWithClients(
        clientsWithCloseError(broker, () => closeError),
        k => k.brokers('b'),
      ),
    )
    await app.run()
    const engine = engineOf(app)
    const opened = broker.consumes.length

    closeError = boom
    const first = engine.stop()
    const queued = engine.start()
    const second = engine.stop()
    const outcomes = await Promise.allSettled([first, queued, second])
    closeError = undefined

    expect(outcomes).toEqual([
      { status: 'rejected', reason: boom },
      { status: 'fulfilled', value: undefined },
      { status: 'fulfilled', value: undefined },
    ])
    expect(broker.consumes).toHaveLength(opened)
    expect(engine.status()).toBe('stopped')
  })

  it('ends a start that was stopped while a consumer opened, even when the late stream cannot be closed', async () => {
    const reached = deferred<void>()
    const gate = deferred<void>()
    const broker = new FakeBroker({
      consumeGate: (groupID, attempt) => {
        if (groupID !== 'ss-a' || attempt !== 2) {
          return undefined
        }
        reached.resolve()
        return gate.promise
      },
    })
    const clients = broker.clients()
    let stopped = false
    let closes = 0
    app = createApplication({}).install(
      KafkaWithClients(
        {
          ...clients,
          createConsumer: (config, groupID, instance) => {
            const consumer = clients.createConsumer(config, groupID, instance)
            return {
              ...consumer,
              consume: async options => {
                const stream = await consumer.consume(options)
                if (stopped && groupID === 'ss-a') {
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
        k => k.brokers('b'),
      ),
    )
    await app.run()
    const engine = engineOf(app)
    await engine.stop()

    const starting = engine.start()
    await reached.promise
    const stopping = engine.stop()
    stopped = true
    gate.resolve()

    await expect(Promise.all([starting, stopping])).resolves.toEqual([undefined, undefined])
    expect(closes).toBe(1)
    expect(engine.status()).toBe('stopped')
  })

  it('fails start-up with ErrKafkaAuthentication when the broker refuses the credentials', async () => {
    const refused = new NetworkError('Connection to b:9092 failed.', {
      cause: new AuthenticationError('SASL authentication failed.'),
    })
    const { broker, app } = await boot({ consumeError: () => refused }, k =>
      k.sasl({ mechanism: 'SCRAM-SHA-256', username: 'u', password: 'start-stop-password' }),
    )

    const error = await app.run().catch((reason: unknown) => reason)

    expect(error).toBeInstanceOf(ErrKafkaAuthentication)
    expect(error).toMatchObject({ code: 'ERR_KAFKA_AUTHENTICATION' })
    expect((error as Error).cause).toBe(refused)
    expect((error as Error).message).not.toContain('start-stop-password')
    expect(broker.consumes.length).toBeGreaterThan(0)
  })

  it('lets an in-flight handler finish and commits it before closing', async () => {
    ssHandled = []
    ssStarted = deferred()
    ssThrow = false
    ssAck = false
    const held = deferred<void>()
    ssHeld = held.promise
    const log = new RecordingLogger()
    const { broker, app } = await boot({}, k => k, log)
    await app.run()
    const engine = engineOf(app)

    broker.produce({ topic: 'ss-a', value: 'r1' })
    broker.produce({ topic: 'ss-a', value: 'r2' })
    await ssStarted.promise

    const stopping = engine.stop()
    // Stopping stops fetching at once, before the drain.
    expect(broker.streams.filter(s => s.groupID === 'ss-a').map(s => s.isPaused)).toEqual([true])
    held.resolve()
    await stopping

    // r2 was read ahead while r1 ran, but never started.
    expect(broker.delivered.filter(m => m.topic === 'ss-a').map(m => m.value)).toEqual(['r1', 'r2'])

    expect(broker.committed.filter(m => m.topic === 'ss-a').map(m => m.offset)).toEqual([0n])
    expect(broker.lateCommits).toEqual([])
    expect(broker.closed).toContain('ss-a')
    // Stopping dispatches nothing more: r2 stays uncommitted for the next consumer of the group.
    expect(ssHandled).toEqual(['r1'])
    expect(stopRecords(log)).toStrictEqual([['info', { drained: true }]])
  })

  it('closes without committing or recovering a handler that outlives drainTimeout', async () => {
    ssHandled = []
    ssStarted = deferred()
    ssFinished = deferred()
    ssThrow = true
    ssAck = false
    const held = deferred<void>()
    ssHeld = held.promise
    const log = new RecordingLogger()
    const { broker, app } = await boot({}, k => k.drainTimeout(1 * Second).deadLetter(), log)
    await app.run()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const engine = engineOf(app)

    broker.produce({ topic: 'ss-a', value: 'r1' })
    await ssStarted.promise

    let settled = false
    const stopping = engine.stop().then(() => {
      settled = true
    })
    await vi.advanceTimersByTimeAsync(999)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await stopping

    expect(committedOffsets(broker, 'ss-a')).toEqual([])
    expect(broker.closed).toContain('ss-a')
    expect(stopRecords(log)).toStrictEqual([['warn', { drained: false, drainTimeoutMs: 1000, inFlight: 1 }]])

    // The handler outlives the drain and then fails: the container neither commits nor dead-letters it.
    held.resolve()
    await ssFinished.promise
    await flush()

    expect(committedOffsets(broker, 'ss-a')).toEqual([])
    expect(broker.sent.filter(m => m.topic === 'ss-a-ss-a.DLT')).toEqual([])
  })

  it('counts the records of the consumers that opened when a start that failed part-way outlives drainTimeout', async () => {
    ssHandled = []
    ssStarted = deferred()
    ssFinished = deferred()
    ssThrow = false
    ssAck = false
    const held = deferred<void>()
    ssHeld = held.promise
    const opening = deferred<void>()
    const boom = new ErrBoom('cannot open ss-b')
    const log = new RecordingLogger()
    const { broker, app } = await boot(
      {
        consumeGate: groupID => (groupID === 'ss-b' ? opening.promise : undefined),
        consumeError: groupID => (groupID === 'ss-b' ? boom : undefined),
      },
      k => k.drainTimeout(1 * Second),
      log,
    )
    broker.produce({ topic: 'ss-a', value: 'r1' })
    const running = app.run().catch((reason: unknown) => reason)
    await ssStarted.promise
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    opening.resolve()
    await flush()
    await vi.advanceTimersByTimeAsync(1 * Second)

    expect(await running).toBe(boom)
    expect(stopRecords(log)).toStrictEqual([['warn', { drained: false, drainTimeoutMs: 1000, inFlight: 1 }]])

    held.resolve()
    await ssFinished.promise
  })

  it('ends a blocking-retry backoff when the container stops instead of retrying after it', async () => {
    ssbAttempts = 0
    ssbFailed = deferred()
    const failures: KafkaFailure[] = []
    const { broker, app } = await boot({}, k => k.onFailure(failure => failures.push(failure)))
    await app.run()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    broker.produce({ topic: 'ss-b', value: 1 })
    await ssbFailed.promise
    await flush()
    expect(vi.getTimerCount()).toBe(1) // the backoff before attempt 2

    await app.close()
    await vi.advanceTimersByTimeAsync(1 * Minute)
    await flush()

    expect(ssbAttempts).toBe(1)
    expect(committedOffsets(broker, 'ss-b')).toEqual([])
    // Reported before the backoff it waited in; nothing after the stop.
    expect(failures.map(failure => [failure.stage, failure.attempt, failure.capped])).toEqual([['retry', 1, false]])
    expect(failures[0]!.error).toBeInstanceOf(ErrBoom)
  })

  it('ends a retry-topic delay when the container stops instead of handling the record after it', async () => {
    ssRtCalls = 0
    const { broker, app } = await boot()
    await app.run()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    broker.produce({
      topic: 'ss-rt-ss-b-retry-0',
      value: 1,
      headers: {
        'x-original-topic': 'ss-rt',
        'x-retry-attempt': '2',
        'x-retry-not-before': String(Date.now() + 1 * Hour),
      },
    })
    await broker.deliveredTo('ss-rt-ss-b-retry-0', 1)
    await flush()
    expect(vi.getTimerCount()).toBe(1) // the not-before wait

    await app.close()
    await vi.advanceTimersByTimeAsync(1 * Hour)
    await flush()

    expect(ssRtCalls).toBe(0)
    expect(committedOffsets(broker, 'ss-rt-ss-b-retry-0')).toEqual([])
  })
  it('waits for a commit still landing before it closes the consumer', async () => {
    ssHandled = []
    ssStarted = deferred()
    ssHeld = Promise.resolve()
    ssThrow = false
    ssAck = false
    const { broker, app } = await boot({ holdCommits: true })
    await app.run()

    broker.produce({ topic: 'ss-a', value: 'r1' })
    broker.produce({ topic: 'ss-a', value: 'r2' })
    await flush()
    // The commits are issued, not awaited: r2 is handled while r1's commit is still landing.
    expect(ssHandled).toEqual(['r1', 'r2'])

    let settled = false
    const stopping = engineOf(app)
      .stop()
      .then(() => {
        settled = true
      })
    await flush()
    expect(settled).toBe(false)
    expect(broker.closed).not.toContain('ss-a')

    broker.releaseCommits()
    await stopping
    expect(broker.committed.filter(m => m.topic === 'ss-a').map(m => m.offset)).toEqual([0n, 1n])
    expect(broker.closed).toContain('ss-a')
  })

  it('joins a second start made while the first is under way instead of opening a second run', async () => {
    const { broker, app } = await boot()
    await app.run()
    const engine = engineOf(app)
    await engine.stop()

    await Promise.all([engine.start(), engine.start()])
    await engine.stop()

    const groups = broker.consumes.map(c => c.groupID)
    expect(countOf(groups, 'ss-a')).toBe(2)
    expect(countOf(broker.closed, 'ss-a')).toBe(2)
    expect(engine.status()).toBe('stopped')
  })

  it('opens nothing more when started while already running', async () => {
    const { broker, app } = await boot()
    await app.run()
    const opened = broker.consumes.length

    await engineOf(app).start()

    expect(broker.consumes).toHaveLength(opened)
    expect(engineOf(app).status()).toBe('running')
  })

  it('stops a start called just before it', async () => {
    const { broker, app } = await boot()
    await app.run()
    const engine = engineOf(app)
    await engine.stop()

    await Promise.allSettled([engine.start(), engine.stop()])

    const groups = broker.consumes.map(c => c.groupID)
    expect(countOf(broker.closed, 'ss-a')).toBe(countOf(groups, 'ss-a'))
    expect(engine.status()).toBe('stopped')
  })

  it('opens every consumer at once, and a stop while one opens closes them all', async () => {
    let restarting = false
    const reached = deferred<void>()
    const gate = deferred<void>()
    const { broker, app } = await boot({
      consumeGate: groupID => {
        if (!restarting || groupID !== 'ss-a') {
          return undefined
        }
        reached.resolve()
        return gate.promise
      },
    })
    await app.run()
    const engine = engineOf(app)
    await engine.stop()
    const opened = broker.consumes.length

    restarting = true
    const starting = engine.start()
    await reached.promise

    expect(
      broker.consumes
        .slice(opened)
        .map(c => c.groupID)
        .sort(),
    ).toEqual(['ss-a', 'ss-b', 'ss-b', 'ss-b.ss-rt-ss-b-retry-0', 'ss-pick'])

    const stopping = engine.stop()
    gate.resolve()
    await Promise.all([starting, stopping])

    expect(broker.streams.every(stream => stream.isClosed)).toBe(true)
    expect([...broker.closed].sort()).toEqual(broker.consumes.map(c => c.groupID).sort())
    expect(engine.status()).toBe('stopped')
  })

  it('joins a second stop to the one under way: it waits for the same drain and closes nothing twice', async () => {
    ssHandled = []
    ssStarted = deferred()
    ssThrow = false
    ssAck = false
    const held = deferred<void>()
    ssHeld = held.promise
    const { broker, app } = await boot()
    await app.run()
    const engine = engineOf(app)
    broker.produce({ topic: 'ss-a', value: 'r1' })
    await ssStarted.promise

    const first = engine.stop()
    let secondSettled = false
    const second = engine.stop().then(() => {
      secondSettled = true
    })
    await flush()
    expect(secondSettled).toBe(false)
    held.resolve()
    await Promise.all([first, second])

    expect(broker.committed.filter(m => m.topic === 'ss-a').map(m => m.offset)).toEqual([0n])
    expect([...broker.closed].sort()).toEqual(broker.consumes.map(call => call.groupID).sort())
  })

  it('closes every consumer and rejects with the error when a stream fails to close', async () => {
    const boom = new ErrBoom('cannot close the stream')
    const broker = new FakeBroker()
    const clients = broker.clients()
    app = createApplication({}).install(
      KafkaWithClients(
        {
          ...clients,
          createConsumer: (config, groupID, instance) => {
            const consumer = clients.createConsumer(config, groupID, instance)
            return {
              ...consumer,
              consume: async options => {
                const stream = await consumer.consume(options)
                if (groupID === 'ss-a') {
                  const close = stream.close.bind(stream)
                  stream.close = async () => {
                    await close()
                    throw boom
                  }
                }
                return stream
              },
            }
          },
        },
        k => k.brokers('b'),
      ),
    )
    await app.run()

    await expect(engineOf(app).stop()).rejects.toBe(boom)

    expect([...broker.closed].sort()).toEqual(broker.consumes.map(call => call.groupID).sort())
  })

  it('makes no commit for ctx.ack() under ackMode auto once the drain gave up', async () => {
    ssHandled = []
    ssStarted = deferred()
    ssFinished = deferred()
    ssThrow = false
    ssAck = true
    const held = deferred<void>()
    ssHeld = held.promise
    const { broker, app } = await boot({}, k => k.ackMode('auto').drainTimeout(1 * Second))
    await app.run()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    broker.produce({ topic: 'ss-a', value: 'r1' })
    await ssStarted.promise
    const stopping = engineOf(app).stop()
    await vi.advanceTimersByTimeAsync(1 * Second)
    await stopping

    held.resolve()
    await ssFinished.promise
    await flush()

    expect(broker.lateCommits).toEqual([])
  })

  it('never starts a handler whose arguments resolve after the drain gave up', async () => {
    ssPickCalls = 0
    ssPickStarted = deferred()
    const held = deferred<void>()
    ssPickHeld = held.promise
    const { broker, app } = await boot({}, k => k.drainTimeout(1 * Second))
    await app.run()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    broker.produce({ topic: 'ss-pick', value: 'p1' })
    await ssPickStarted.promise
    const stopping = engineOf(app).stop()
    await vi.advanceTimersByTimeAsync(1 * Second)
    await stopping

    held.resolve()
    await flush()

    expect(ssPickCalls).toBe(0)
    expect(committedOffsets(broker, 'ss-pick')).toEqual([])
  })

  it('closes a producer opened after the container stopped when the application closes', async () => {
    const { broker, app } = await boot()
    await app.run()
    await engineOf(app).stop()

    await app.container.get<KafkaProducer>(KafkaProducer).send('ss-a', 1)
    await app.close()

    expect(broker.openProducers).toBe(0)
  })
  it('leaves a run that has already been replaced alone when its late start fails', async () => {
    const boom = new ErrBoom('the first open fails late')
    const gate = deferred<void>()
    const { broker, app } = await boot({
      consumeGate: (groupID, attempt) => (groupID === 'ss-a' && attempt === 2 ? gate.promise : undefined),
      consumeError: (groupID, attempt) => (groupID === 'ss-a' && attempt === 2 ? boom : undefined),
    })
    await app.run()
    const engine = engineOf(app)
    await engine.stop()

    const stale = engine.start().catch((error: unknown) => error)
    await flush()
    await engine.stop()
    await engine.start()
    expect(engine.status()).toBe('running')

    gate.resolve()
    expect(await stale).toBe(boom)

    expect(engine.status()).toBe('running')
    expect(
      countOf(
        broker.consumes.map(c => c.groupID),
        'ss-a',
      ) - countOf(broker.closed, 'ss-a'),
    ).toBe(1)
  })

  it('makes every later start wait for a stop still closing, even when a queued start was stopped', async () => {
    const gate = deferred<void>()
    const { broker, app } = await boot({ closeGate: gate.promise })
    await app.run()
    const engine = engineOf(app)

    const first = engine.stop()
    const queued = engine.start()
    const second = engine.stop()
    const restarted = engine.start()
    await flush()

    expect(
      countOf(
        broker.consumes.map(c => c.groupID),
        'ss-a',
      ),
    ).toBe(1)

    gate.resolve()
    await Promise.all([first, queued, second, restarted])
    expect(
      countOf(
        broker.consumes.map(c => c.groupID),
        'ss-a',
      ),
    ).toBe(2)
    expect(engine.status()).toBe('running')
  })

  it('waits for the commit a manual ctx.ack() issued before it closes the consumer', async () => {
    ssHandled = []
    ssStarted = deferred()
    ssFinished = deferred()
    ssHeld = Promise.resolve()
    ssThrow = false
    ssAck = false
    ssAckDetached = true
    const { broker, app } = await boot({ holdCommits: true }, k => k.ackMode('manual'))
    await app.run()

    broker.produce({ topic: 'ss-a', value: 'r1' })
    await ssFinished.promise
    await flush()

    let settled = false
    const stopping = engineOf(app)
      .stop()
      .then(() => {
        settled = true
      })
    await flush()
    expect(settled).toBe(false)

    broker.releaseCommits()
    await stopping
    ssAckDetached = false
    expect(broker.committed.filter(m => m.topic === 'ss-a').map(m => m.offset)).toEqual([0n])
  })

  it('keeps the stream until a record handled during the drain has committed', async () => {
    ssHandled = []
    ssStarted = deferred()
    ssFinished = deferred()
    ssThrow = false
    ssAck = false
    const held = deferred<void>()
    ssHeld = held.promise
    const { broker, app } = await boot({ holdCommits: true })
    await app.run()

    broker.produce({ topic: 'ss-a', value: 'r1' })
    await ssStarted.promise
    const stopping = engineOf(app).stop()
    held.resolve()
    await ssFinished.promise
    await flush()

    broker.releaseCommits()
    await stopping

    expect(broker.committed.filter(m => m.topic === 'ss-a').map(m => m.offset)).toEqual([0n])
    expect(broker.lateCommits).toEqual([])
  })

  it('rounds a fractional drainTimeout up to the next millisecond', async () => {
    ssHandled = []
    ssStarted = deferred()
    ssThrow = false
    ssAck = false
    const held = deferred<void>()
    ssHeld = held.promise
    const { broker, app } = await boot({}, k => k.drainTimeout(1.5))
    await app.run()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    broker.produce({ topic: 'ss-a', value: 'r1' })
    await ssStarted.promise
    let settled = false
    const stopping = engineOf(app)
      .stop()
      .then(() => {
        settled = true
      })
    await vi.advanceTimersByTimeAsync(1)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await stopping
    expect(settled).toBe(true)

    held.resolve()
  })

  it('drains only for the time the application has left, less the 2 seconds kept to close', async () => {
    ssHandled = []
    ssStarted = deferred()
    ssThrow = false
    ssAck = false
    const held = deferred<void>()
    ssHeld = held.promise
    const log = new RecordingLogger()
    const { broker, app } = await boot({}, undefined, log)
    app.shutdown(s => s.drainDelay(0).shutdownTimeout(3 * Second))
    await app.run()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })

    broker.produce({ topic: 'ss-a', value: 'r1' })
    await ssStarted.promise
    const closing = app.close()
    await vi.advanceTimersByTimeAsync(999)
    expect(stopRecords(log)).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(stopRecords(log)).toStrictEqual([['warn', { drained: false, drainTimeoutMs: 1000, inFlight: 1 }]])
    await closing

    expect(broker.closed).toContain('ss-a')
    expect(committedOffsets(broker, 'ss-a')).toEqual([])

    held.resolve()
  })
})
