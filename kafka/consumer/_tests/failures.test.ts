import { AsyncLocalStorage } from 'node:async_hooks'
import { subscribe, tracingChannel, unsubscribe } from 'node:diagnostics_channel'
import { inspect } from 'node:util'

import { createApplication } from '@caffeinejs/application'
import { Profile } from '@caffeinejs/di'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { deferred, FakeBroker, type FakeBrokerOptions, KafkaWithClients } from '../../broker.testkit.js'
import type { KafkaMessage } from '../../config.js'
import { KafkaHandler } from '../../decorators/kafka_handler.js'
import { KafkaListener } from '../../decorators/kafka_listener.js'
import { KafkaParams } from '../../decorators/kafka_params.js'
import { ErrKafkaDeserialization, ErrKafkaInvalidRetryAttempt } from '../../errors.js'
import type { KafkaBuilder } from '../../kafka_builder.js'
import { type LogRecord, RecordingLogger } from '../../log.testkit.js'
import { KAFKA_CHANNELS, type KafkaFailure, type KafkaHandleContext } from '../../observability/observability.js'
import type { RetryDelivery, RetryStrategy } from '../../retry/retry.js'
import { IKafkaListenerContainer, RetryHeaders } from '../../symbols.js'
import type { KafkaListenerContainer } from '../consumer.js'
import type { KafkaContext } from '../context.js'

class ErrListener extends Error {
  override name = 'ErrListener'
}
class ErrSink extends Error {
  override name = 'ErrSink'
}

// --- handlers (module scope; each test resets the state it uses) -----------------------------------------------

// Every error a listener or deserializer of this file threw, in order.
let thrown: unknown[] = []

// Always fails, quoting the record's value in its message and in its cause's.
@KafkaHandler()
@Profile('fl-forward')
class ForwardConsumer {
  @KafkaListener({ topics: 'fl-forward', groupID: 'fl-g' })
  on(message: KafkaMessage): void {
    const error = new ErrListener(`cannot handle ${String(message.value)}`, {
      cause: new Error(`root of ${String(message.value)}`),
    })
    thrown.push(error)
    throw error
  }
}

// Fails its first two attempts.
@KafkaHandler()
@Profile('fl-block')
class BlockConsumer {
  @KafkaListener({ topics: 'fl-block', groupID: 'fl-bg' })
  @KafkaParams(k => [k.context()])
  on(ctx: KafkaContext): void {
    if (ctx.attempt < 3) {
      const error = new ErrListener(`attempt ${ctx.attempt}`)
      thrown.push(error)
      throw error
    }
  }
}

function syntaxDeserializer(data: unknown): never {
  const error = new SyntaxError(`cannot parse ${String(data)}`)
  thrown.push(error)
  throw error
}

@KafkaHandler()
@Profile('fl-deser')
class DeserConsumer {
  @KafkaListener({ topics: 'fl-deser', groupID: 'fl-dg', deserializers: { value: syntaxDeserializer as never } })
  on(): void {}
}

// Rejects with an upstream's parsed JSON answer, as it came.
@KafkaHandler()
@Profile('fl-upstream')
class UpstreamConsumer {
  @KafkaListener({ topics: 'fl-upstream', groupID: 'fl-ug' })
  on(): void {
    const answer = JSON.parse('{"toString":"unavailable"}') as unknown
    thrown.push(answer)
    throw answer
  }
}

// --- helpers ---------------------------------------------------------------------------------------------------

const running: Array<{ close(): Promise<void> }> = []
const cleanups: Array<() => void> = []

afterEach(async () => {
  vi.useRealTimers()
  for (const cleanup of cleanups.splice(0)) {
    cleanup()
  }
  for (const app of running.splice(0)) {
    await app.close()
  }
})

// Collects what the failure channel publishes; `until(n)` resolves once `n` failures arrived.
function observeFailures() {
  const seen: KafkaFailure[] = []
  let waits: Array<{ count: number; resolve: () => void }> = []
  const onMessage = (message: unknown): void => {
    seen.push(message as KafkaFailure)
    for (const wait of waits.filter(w => seen.length >= w.count)) {
      wait.resolve()
    }
    waits = waits.filter(w => seen.length < w.count)
  }
  subscribe(KAFKA_CHANNELS.failure, onMessage)
  cleanups.push(() => unsubscribe(KAFKA_CHANNELS.failure, onMessage))
  return {
    seen,
    until: (count: number): Promise<void> => {
      if (seen.length >= count) {
        return Promise.resolve()
      }
      const { promise, resolve } = Promise.withResolvers<void>()
      waits.push({ count, resolve })
      return promise
    },
  }
}

async function boot(profiles: string[], configure: (k: KafkaBuilder) => KafkaBuilder, options: FakeBrokerOptions = {}) {
  thrown = []
  const broker = new FakeBroker(options)
  const rec = new RecordingLogger()
  const hooked: KafkaFailure[] = []
  const app = createApplication({ profiles, logger: rec }).install(
    KafkaWithClients(broker.clients(), k =>
      configure(
        k.brokers('b').onFailure(failure => {
          hooked.push(failure)
        }),
      ),
    ),
  )
  running.push(app)
  await app.run()
  const engine = app.container.get<KafkaListenerContainer>(IKafkaListenerContainer('default'))
  const errored = deferred<unknown>()
  engine.on('error', payload => errored.resolve(payload.error))
  const kafkaLogs = (): LogRecord[] => rec.records.filter(record => record.bindings.name === 'kafka')
  return {
    broker,
    hooked,
    errored: errored.promise,
    kafkaLogs,
    failureLogs: () => kafkaLogs().filter(record => 'stage' in record.fields),
    loopLogs: () => kafkaLogs().filter(record => record.level === 'error' && !('stage' in record.fields)),
  }
}

// What `errorView` keeps under the default `message` level.
function messageView(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) {
    return { type: '_OTHER', message: String(error) }
  }
  const code = (error as { code?: unknown }).code
  return { type: error.name, ...(typeof code === 'string' ? { code } : {}), message: error.message }
}

type Row = [stage: string, attempt: number, capped: boolean, topic: string, offset: bigint]

// Asserts the failures, in order: their fields, each error by identity, the same objects through onFailure, and one
// log line per failure with the keys and level it is logged with.
function expectFailures(
  seen: readonly KafkaFailure[],
  hooked: readonly KafkaFailure[],
  logs: readonly LogRecord[],
  rows: Row[],
  errors: unknown[],
): void {
  expect(seen.map(f => [f.stage, f.attempt, f.capped, f.topic, f.offset])).toEqual(rows)
  expect(seen.map(f => f.partition)).toEqual(rows.map(() => 0))
  expect(seen).toHaveLength(errors.length)
  for (const [index, failure] of seen.entries()) {
    expect(failure.error).toBe(errors[index])
    expect(failure.instance).toBe('default')
    expect(hooked[index]).toBe(failure)
  }
  expect(hooked).toHaveLength(seen.length)
  expect(logs).toHaveLength(seen.length)
  for (const [index, failure] of seen.entries()) {
    const severe = failure.stage !== 'retry'
    expect(logs[index]!.level).toBe(severe ? 'error' : 'warn')
    expect(logs[index]!.fields).toStrictEqual({
      groupId: failure.groupID,
      stage: failure.stage,
      topic: failure.topic,
      partition: failure.partition,
      offset: String(failure.offset),
      attempt: failure.attempt,
      err: messageView(failure.error),
      ...(severe ? { capped: failure.capped } : {}),
    })
  }
}

const committedOffsets = (broker: FakeBroker, topic: string) =>
  broker.committed.filter(m => m.topic === topic).map(m => m.offset)

// --- tests -----------------------------------------------------------------------------------------------------

describe('failure reporting', () => {
  it('reports a rejected retry-topic forward with its record', async () => {
    const sendError = new ErrSink('retry topic down')
    const failures = observeFailures()
    const { broker, hooked, errored, failureLogs, loopLogs } = await boot(
      ['fl-forward'],
      k => k.retryTopics({ attempts: 2 }),
      {
        sendError: (message, attempt) =>
          message.topic === 'fl-forward-fl-g-retry-0' && attempt === 1 ? sendError : undefined,
      },
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    broker.produce({ topic: 'fl-forward', value: 'f1' })
    expect(await errored).toBe(sendError)

    expectFailures(
      failures.seen,
      hooked,
      failureLogs(),
      [
        ['retry', 1, false, 'fl-forward', 0n],
        ['forward', 1, false, 'fl-forward', 0n],
      ],
      [thrown[0], sendError],
    )
    expect(failures.seen.map(f => f.groupID)).toEqual(['fl-g', 'fl-g'])
    expect(failures.seen[0]!.record.value).toBe('f1')
    expect(failures.seen[1]!.record).toBe(failures.seen[0]!.record)
    // The forward's error is the loop's: it is logged once, as the record's failure.
    expect(loopLogs()).toEqual([])
    expect(committedOffsets(broker, 'fl-forward')).toEqual([])
  })

  it('reports each blocking retry before its backoff', async () => {
    const failures = observeFailures()
    const { broker, hooked, failureLogs } = await boot(['fl-block'], k => k.retry({ attempts: 3 }))

    broker.produce({ topic: 'fl-block', value: 'b1' })
    await broker.committedOn('fl-block', 1)

    expectFailures(
      failures.seen,
      hooked,
      failureLogs(),
      [
        ['retry', 1, false, 'fl-block', 0n],
        ['retry', 2, false, 'fl-block', 0n],
      ],
      thrown,
    )
    expect(thrown).toHaveLength(2)
  })

  it('reports the retry, then the recovery, of a record whose attempts all failed', async () => {
    const failures = observeFailures()
    const { broker, hooked, failureLogs } = await boot(['fl-forward'], k => k.retry({ attempts: 2 }).deadLetter())

    broker.produce({ topic: 'fl-forward', value: 'f1' })
    await broker.committedOn('fl-forward', 1)

    expectFailures(
      failures.seen,
      hooked,
      failureLogs(),
      [
        ['retry', 1, false, 'fl-forward', 0n],
        ['recover', 2, false, 'fl-forward', 0n],
      ],
      thrown,
    )
    expect(await broker.sentTo('fl-forward-fl-g.DLT', 1)).toHaveLength(1)
  })

  it('reports a rejected dead-letter publish apart from the failure it recovered', async () => {
    const sendError = new ErrSink('dead-letter topic down')
    const failures = observeFailures()
    const { broker, hooked, errored, failureLogs, loopLogs } = await boot(['fl-forward'], k => k.deadLetter(), {
      sendError: message => (message.topic === 'fl-forward-fl-g.DLT' ? sendError : undefined),
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    broker.produce({ topic: 'fl-forward', value: 'f1' })
    expect(await errored).toBe(sendError)

    expectFailures(
      failures.seen,
      hooked,
      failureLogs(),
      [
        ['recover', 1, false, 'fl-forward', 0n],
        ['dead-letter', 1, false, 'fl-forward', 0n],
      ],
      [thrown[0], sendError],
    )
    expect(loopLogs()).toEqual([])
  })

  it('reports a dead-letter publish that reached maxRecoveryFailures as capped, and commits the record', async () => {
    const sendError = new ErrSink('dead-letter topic down')
    const failures = observeFailures()
    const { broker, hooked, failureLogs } = await boot(['fl-forward'], k => k.deadLetter().maxRecoveryFailures(1), {
      sendError: message => (message.topic === 'fl-forward-fl-g.DLT' ? sendError : undefined),
    })

    broker.produce({ topic: 'fl-forward', value: 'f1' })
    await broker.committedOn('fl-forward', 1)

    expectFailures(
      failures.seen,
      hooked,
      failureLogs(),
      [
        ['recover', 1, false, 'fl-forward', 0n],
        ['dead-letter', 1, true, 'fl-forward', 0n],
      ],
      [thrown[0], sendError],
    )
  })

  it('reports a rejected custom recoverer as recoverer', async () => {
    const recoverError = new ErrSink('sink down')
    const failures = observeFailures()
    const { broker, hooked, errored, failureLogs } = await boot(['fl-forward'], k =>
      k.recoverer(() => Promise.reject(recoverError)),
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    broker.produce({ topic: 'fl-forward', value: 'f1' })
    expect(await errored).toBe(recoverError)

    expectFailures(
      failures.seen,
      hooked,
      failureLogs(),
      [
        ['recover', 1, false, 'fl-forward', 0n],
        ['recoverer', 1, false, 'fl-forward', 0n],
      ],
      [thrown[0], recoverError],
    )
  })

  it('reports a deserialization failure as recover, then a rejected recoverer', async () => {
    const handlerError = new ErrSink('handler down')
    const failures = observeFailures()
    const { broker, hooked, errored, failureLogs } = await boot(
      ['fl-deser'],
      k => k.deadLetter().recoverer(() => Promise.reject(handlerError)),
      { applyDeserializers: true },
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    broker.produce({ topic: 'fl-deser', value: 'd1' })
    expect(await errored).toBe(handlerError)

    expectFailures(
      failures.seen,
      hooked,
      failureLogs(),
      [
        ['recover', 0, false, 'fl-deser', 0n],
        ['recoverer', 0, false, 'fl-deser', 0n],
      ],
      [failures.seen[0]!.error, handlerError],
    )
    expect(failures.seen[0]!.error).toBeInstanceOf(ErrKafkaDeserialization)
    expect((failures.seen[0]!.error as ErrKafkaDeserialization).cause).toBe(thrown[0])
  })

  it('reports a retry-topic record with an invalid attempt header as recover at attempt 0', async () => {
    const failures = observeFailures()
    const { broker, hooked, failureLogs } = await boot(['fl-forward'], k => k.retryTopics({ attempts: 2 }))

    broker.produce({ topic: 'fl-forward-fl-g-retry-0', value: 'r1', headers: { [RetryHeaders.ATTEMPT]: 'zero' } })
    await broker.committedOn('fl-forward-fl-g-retry-0', 1)

    expect(failures.seen).toHaveLength(1)
    const error = failures.seen[0]!.error
    expect(error).toBeInstanceOf(ErrKafkaInvalidRetryAttempt)
    expectFailures(
      failures.seen,
      hooked,
      failureLogs(),
      [['recover', 0, false, 'fl-forward-fl-g-retry-0', 0n]],
      [error],
    )
    expect(failures.seen[0]!.groupID).toBe('fl-g.fl-forward-fl-g-retry-0')
    expect(thrown).toEqual([])
  })

  it('reports no failure stage for a listener error a custom strategy lets escape, and logs the loop failure once', async () => {
    const failures = observeFailures()
    const { broker, hooked, errored, kafkaLogs, loopLogs } = await boot(['fl-forward'], k =>
      k.retryStrategy({ topics: () => [], dispatch: delivery => delivery.invoke() }),
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    broker.produce({ topic: 'fl-forward', value: 'f1' })
    expect(await errored).toBe(thrown[0])

    expect(failures.seen).toEqual([])
    expect(hooked).toEqual([])
    expect(loopLogs()).toHaveLength(1)
    expect(loopLogs()[0]!.fields).toStrictEqual({ groupId: 'fl-g', err: messageView(thrown[0]) })
    expect(kafkaLogs().filter(record => 'stage' in record.fields)).toEqual([])
  })

  // A custom strategy that tries the record twice, then `last` decides how it ends.
  function invokeTwice(last: (delivery: RetryDelivery, error: unknown) => Promise<void>): RetryStrategy {
    return {
      topics: () => [],
      dispatch: async delivery => {
        let failure: unknown
        for (let attempt = 1; attempt <= 2; attempt++) {
          delivery.reset(attempt)
          try {
            await delivery.invoke()
            await delivery.commitSuccess()
            return
          } catch (error) {
            failure = error
          }
        }
        await last(delivery, failure)
        await delivery.commitAdvance()
      },
    }
  }

  it('reports a listener error as retry, at its own attempt, when a custom strategy invokes the listener again', async () => {
    const failures = observeFailures()
    const { broker, hooked, failureLogs } = await boot(['fl-forward'], k =>
      k.retryStrategy(invokeTwice((delivery, error) => delivery.recover(error))),
    )

    broker.produce({ topic: 'fl-forward', value: 'f1' })
    await broker.committedOn('fl-forward', 1)

    expect(thrown).toHaveLength(2)
    expectFailures(
      failures.seen,
      hooked,
      failureLogs(),
      [
        ['retry', 1, false, 'fl-forward', 0n],
        ['recover', 2, false, 'fl-forward', 0n],
      ],
      thrown,
    )
  })

  it('reports a listener error as retry when a custom strategy forwards the record', async () => {
    const failures = observeFailures()
    const { broker, hooked, failureLogs } = await boot(['fl-forward'], k =>
      k.retryStrategy(invokeTwice(delivery => delivery.forward('fl-forward-parked'))),
    )

    broker.produce({ topic: 'fl-forward', value: 'f1' })
    await broker.committedOn('fl-forward', 1)

    expect((await broker.sentTo('fl-forward-parked', 1)).map(m => m.value)).toEqual(['f1'])
    expectFailures(
      failures.seen,
      hooked,
      failureLogs(),
      [
        ['retry', 1, false, 'fl-forward', 0n],
        ['retry', 2, false, 'fl-forward', 0n],
      ],
      thrown,
    )
  })

  it('reports a listener error as retry when a custom strategy recovers another error', async () => {
    const other = new ErrSink('gave up')
    const failures = observeFailures()
    const { broker, hooked, failureLogs } = await boot(['fl-forward'], k =>
      k.retryStrategy(invokeTwice(delivery => delivery.recover(other))),
    )

    broker.produce({ topic: 'fl-forward', value: 'f1' })
    await broker.committedOn('fl-forward', 1)

    expectFailures(
      failures.seen,
      hooked,
      failureLogs(),
      [
        ['retry', 1, false, 'fl-forward', 0n],
        ['retry', 2, false, 'fl-forward', 0n],
        ['recover', 2, false, 'fl-forward', 0n],
      ],
      [...thrown, other],
    )
  })

  it('logs one loop failure for a custom strategy that rejects with undefined', async () => {
    const failures = observeFailures()
    const { broker, errored, loopLogs } = await boot(['fl-forward'], k =>
      // oxlint-disable-next-line prefer-promise-reject-errors -- a strategy may reject with anything
      k.retryStrategy({ topics: () => [], dispatch: () => Promise.reject(undefined) }),
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    broker.produce({ topic: 'fl-forward', value: 'f1' })
    expect(await errored).toBe(undefined)

    expect(failures.seen).toEqual([])
    expect(loopLogs()).toHaveLength(1)
    expect(loopLogs()[0]!.fields).toStrictEqual({ groupId: 'fl-g', err: { type: '_OTHER', message: 'undefined' } })
  })

  // The hook never settles in the last case, a promise of its own each call: the record is committed without waiting.
  it.each([
    [
      'throws',
      () => {
        throw new ErrSink('hook failed')
      },
    ],
    ['rejects', () => Promise.reject(new ErrSink('hook failed'))],
    ['returns a promise that never settles', () => new Promise<void>(() => undefined)],
  ])('recovers and commits the record when onFailure %s', async (_name, hook) => {
    const rejections: unknown[] = []
    const onRejection = (reason: unknown): void => {
      rejections.push(reason)
    }
    process.on('unhandledRejection', onRejection)
    try {
      const failures = observeFailures()
      const calls: KafkaFailure[] = []
      const { broker, loopLogs } = await boot(['fl-forward'], k =>
        k.onFailure(failure => {
          calls.push(failure)
          return (hook as () => void)()
        }),
      )

      broker.produce({ topic: 'fl-forward', value: 'f1' })
      await broker.committedOn('fl-forward', 1)
      await new Promise(resolve => setImmediate(resolve))

      expect(failures.seen.map(f => [f.stage, f.attempt])).toEqual([['recover', 1]])
      expect(calls).toHaveLength(1)
      expect(calls[0]).toBe(failures.seen[0])
      expect(committedOffsets(broker, 'fl-forward')).toEqual([0n])
      expect(loopLogs()).toEqual([])
      expect(rejections).toEqual([])
    } finally {
      process.off('unhandledRejection', onRejection)
    }
  })

  it('recovers a record whose listener rejected with a value that cannot be turned into text', async () => {
    const recovered = deferred<unknown>()
    const { broker, errored, failureLogs } = await boot(['fl-upstream'], k =>
      k.recoverer((_record, error) => {
        recovered.resolve(error)
      }),
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    broker.produce({ topic: 'fl-upstream', value: 'u1' })
    const outcome = await Promise.race([recovered.promise, errored.then(error => ({ loopFailed: error }))])

    expect(outcome).toBe(thrown[0])
    await broker.committedOn('fl-upstream', 1)
    expect(failureLogs().map(record => record.fields.err)).toStrictEqual([
      { type: '_OTHER', message: '[object Object]' },
    ])
  })

  it('logs a forward rejected with a string once, as the record failure', async () => {
    const failures = observeFailures()
    const { broker, errored, kafkaLogs } = await boot(['fl-forward'], k => k.retryTopics({ attempts: 2 }), {
      sendError: message => (message.topic === 'fl-forward-fl-g-retry-0' ? 'down' : undefined),
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    broker.produce({ topic: 'fl-forward', value: 'f1' })
    expect(await errored).toBe('down')

    expect(failures.seen.map(f => f.stage)).toEqual(['retry', 'forward'])
    const errors = kafkaLogs().filter(record => record.level === 'error')
    expect(errors).toHaveLength(1)
    expect(errors[0]!.fields.err).toStrictEqual({ type: '_OTHER', message: 'down' })
  })

  it('logs a loop failure whose error a record reported earlier', async () => {
    const failures = observeFailures()
    const { broker, errored, loopLogs } = await boot(['fl-forward'], k => k)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    broker.produce({ topic: 'fl-forward', value: 'f1' })
    await broker.committedOn('fl-forward', 1)
    expect(failures.seen.map(f => f.error)).toEqual([thrown[0]])
    broker.failStream('fl-g', thrown[0])
    expect(await errored).toBe(thrown[0])

    expect(loopLogs()).toHaveLength(1)
    expect(loopLogs()[0]!.fields).toStrictEqual({ groupId: 'fl-g', err: messageView(thrown[0]) })
  })

  it('publishes failures inside the context a handle subscriber entered', async () => {
    const correlation = new AsyncLocalStorage<string>()
    const stores: Array<string | undefined> = []
    const handle = tracingChannel<KafkaHandleContext>(KAFKA_CHANNELS.handle)
    const handlers = { start: (ctx: KafkaHandleContext) => ctx.wrap(fn => correlation.run(`id-${ctx.offset}`, fn)) }
    handle.subscribe(handlers as never)
    cleanups.push(() => handle.unsubscribe(handlers as never))
    const onFailure = (): void => {
      stores.push(correlation.getStore())
    }
    subscribe(KAFKA_CHANNELS.failure, onFailure)
    cleanups.push(() => unsubscribe(KAFKA_CHANNELS.failure, onFailure))
    const { broker } = await boot(['fl-forward'], k => k.retry({ attempts: 2 }))

    broker.produce({ topic: 'fl-forward', value: 'f1' })
    await broker.committedOn('fl-forward', 1)

    expect(stores).toEqual(['id-0', 'id-0'])
  })
})

describe('error detail in failure logs', () => {
  const MARKER = 'marker-7f3a'

  // Each input fails with an error whose text quotes the record's marker.
  const inputs: Array<{
    name: string
    profile: string
    configure: (k: KafkaBuilder) => KafkaBuilder
    options: FakeBrokerOptions
    produce: (broker: FakeBroker) => void
    settled: (broker: FakeBroker) => Promise<unknown>
  }> = [
    {
      name: 'a listener error',
      profile: 'fl-forward',
      configure: k => k,
      options: {},
      produce: broker => broker.produce({ topic: 'fl-forward', value: MARKER }),
      settled: broker => broker.committedOn('fl-forward', 1),
    },
    {
      name: 'a deserializer SyntaxError',
      profile: 'fl-deser',
      configure: k => k,
      options: { applyDeserializers: true },
      produce: broker => broker.produce({ topic: 'fl-deser', value: MARKER }),
      settled: broker => broker.committedOn('fl-deser', 1),
    },
    {
      name: 'a malformed attempt header',
      profile: 'fl-forward',
      configure: k => k.retryTopics({ attempts: 2 }),
      options: {},
      produce: broker =>
        broker.produce({ topic: 'fl-forward-fl-g-retry-0', value: 'r1', headers: { [RetryHeaders.ATTEMPT]: MARKER } }),
      settled: broker => broker.committedOn('fl-forward-fl-g-retry-0', 1),
    },
  ]
  const levels: Array<[string, (k: KafkaBuilder) => KafkaBuilder]> = [
    ['errorDetail minimal', k => k.errorDetail('minimal')],
    ['a configured level that is not one', k => k.config({ errorDetail: 'loud' as never })],
  ]

  for (const input of inputs) {
    it.each(levels)(`keeps the record's marker out of every log line for ${input.name} under %s`, async (_, level) => {
      const failures = observeFailures()
      const { broker, kafkaLogs } = await boot([input.profile], k => level(input.configure(k)), input.options)

      input.produce(broker)
      await input.settled(broker)

      expect(failures.seen).toHaveLength(1)
      // The error itself quotes the marker, so the log lines below could hold it.
      expect(inspect(failures.seen[0]!.error)).toContain(MARKER)
      expect(kafkaLogs().filter(record => 'stage' in record.fields)).toHaveLength(1)
      // The whole record, its message and bindings included.
      for (const record of kafkaLogs()) {
        expect(inspect(record, { depth: Infinity })).not.toContain(MARKER)
      }
    })
  }

  it('logs the message of a listener error by default, without its stack or cause', async () => {
    const { broker, failureLogs } = await boot(['fl-forward'], k => k)

    broker.produce({ topic: 'fl-forward', value: MARKER })
    await broker.committedOn('fl-forward', 1)

    const error = thrown[0] as Error
    expect(failureLogs()).toHaveLength(1)
    expect(failureLogs()[0]!.fields.err).toStrictEqual({ type: 'ErrListener', message: error.message })
    expect(error.message).toContain(MARKER)
  })

  it('logs the stack and the cause of a listener error under errorDetail debug', async () => {
    const { broker, failureLogs } = await boot(['fl-forward'], k => k.errorDetail('debug'))

    broker.produce({ topic: 'fl-forward', value: MARKER })
    await broker.committedOn('fl-forward', 1)

    const error = thrown[0] as Error
    const cause = error.cause as Error
    expect(failureLogs()).toHaveLength(1)
    expect(failureLogs()[0]!.fields.err).toStrictEqual({
      type: 'ErrListener',
      message: error.message,
      stack: error.stack,
      cause: { type: 'Error', message: cause.message, stack: cause.stack },
    })
  })
})
