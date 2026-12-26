import { createApplication } from '@caffeinejs/application'
import { Profile } from '@caffeinejs/di'
import { Millisecond, Second } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { deferred, FakeBroker, KafkaWithClients } from '../../broker.testkit.js'
import type { KafkaConsumerEventPayload, KafkaMessage } from '../../config.js'
import { KafkaHandler } from '../../decorators/kafka_handler.js'
import { KafkaListener } from '../../decorators/kafka_listener.js'
import { KafkaParams } from '../../decorators/kafka_params.js'
import { KafkaRetry } from '../../decorators/kafka_retry.js'
import { ErrKafkaNackExhausted } from '../../errors.js'
import type { KafkaConfigurer } from '../../feature.js'
import type { KafkaFailure } from '../../observability/observability.js'
import { KafkaProducer } from '../../producer.js'
import type { RecoverContext } from '../../retry/error_handling.js'
import { retryTopics } from '../../retry/retry.js'
import { IKafkaListenerContainer } from '../../symbols.js'
import type { KafkaListenerContainer } from '../consumer.js'
import { KafkaContext } from '../context.js'

const GROUP = 'ep-group'

class ErrTransient extends Error {
  override name = 'ErrTransient'
}
class ErrPoison extends Error {
  override name = 'ErrPoison'
}

// --- handlers (module scope; state assigned per test before producing) --------------------------------------

// `committed` counts the commits each attempt saw when it started.
let retryState: {
  attempts: number
  done: ReturnType<typeof deferred<number>>
  commits: () => number
  committed: number[]
}

@KafkaHandler()
class RetryConsumer {
  @KafkaListener({ topics: 'ep-retry' })
  onEvent(): void {
    retryState.committed.push(retryState.commits())
    retryState.attempts++
    if (retryState.attempts < 3) {
      throw new ErrTransient(`fail ${retryState.attempts}`)
    }
    retryState.done.resolve(retryState.attempts)
  }
}

let poisonState: { attempts: number; error: unknown }

@KafkaHandler()
class PoisonConsumer {
  @KafkaListener({ topics: 'ep-poison' })
  onEvent(): void {
    poisonState.attempts++
    throw new ErrTransient('always')
  }
}

let dltReceived: ReturnType<typeof deferred<KafkaMessage>>

@KafkaHandler()
class DltSink {
  @KafkaListener({ topics: 'ep-poison-ep-group.DLT' })
  onEvent(message: KafkaMessage): void {
    dltReceived.resolve(message)
  }
}

let notRetryState: { attempts: number; onFailure: ReturnType<typeof deferred<KafkaFailure>> }

@KafkaHandler()
class NotRetryableConsumer {
  @KafkaListener({ topics: 'ep-notretry' })
  onEvent(): void {
    notRetryState.attempts++
    throw new ErrPoison('bad data')
  }
}

let manualDone: ReturnType<typeof deferred<void>>

@KafkaHandler()
class ManualAckConsumer {
  @KafkaListener({ topics: 'ep-manual' })
  @KafkaParams(k => [k.context()])
  async onEvent(ctx: KafkaContext): Promise<void> {
    await ctx.ack()
    manualDone.resolve()
  }
}

let nackState: { attempts: number; done: ReturnType<typeof deferred<number>> }

@KafkaHandler()
class NackConsumer {
  @KafkaListener({ topics: 'ep-nack' })
  @KafkaParams(k => [k.context()])
  onEvent(ctx: KafkaContext): void {
    nackState.attempts++
    if (nackState.attempts < 2) {
      ctx.nack(1)
      return
    }
    nackState.done.resolve(nackState.attempts)
  }
}

let nackDelayState: {
  attempts: number
  first: ReturnType<typeof deferred<void>>
  second: ReturnType<typeof deferred<void>>
}

@KafkaHandler()
class NackDelayConsumer {
  @KafkaListener({ topics: 'ep-nack-delay' })
  @KafkaParams(k => [k.context()])
  onEvent(ctx: KafkaContext): void {
    nackDelayState.attempts++
    if (nackDelayState.attempts === 1) {
      ctx.nack(1 * Second)
      nackDelayState.first.resolve()
      return
    }
    nackDelayState.second.resolve()
  }
}

// Throws what the test sets, or succeeds without acknowledging when it is undefined.
let outcomeState: { attempts: number; error: Error | undefined }

@KafkaHandler()
class OutcomeConsumer {
  @KafkaListener({ topics: 'ep-outcome' })
  onEvent(): void {
    outcomeState.attempts++
    if (outcomeState.error !== undefined) {
      throw outcomeState.error
    }
  }
}

@KafkaHandler()
class CommitConsumer {
  @KafkaListener({ topics: 'ep-commit' })
  @KafkaParams(k => [k.context()])
  async onEvent(ctx: KafkaContext): Promise<void> {
    await ctx.commit()
  }
}

let alwaysNackAttempts = 0

@KafkaHandler()
class AlwaysNackConsumer {
  @KafkaListener({ topics: 'ep-nack-always' })
  @KafkaParams(k => [k.context()])
  onEvent(ctx: KafkaContext): void {
    alwaysNackAttempts++
    ctx.nack()
  }
}

class ErrHandler extends Error {
  override name = 'ErrHandler'
}
class ErrBoom extends Error {
  override name = 'ErrBoom'
}
class ErrRec extends Error {
  override name = 'ErrRec'
}

// How many times each failing handler below ran, by topic.
const handledOn: Record<string, number> = {}

@KafkaHandler()
@Profile('recover-rejects')
class RecoverRejectsConsumer {
  @KafkaListener({ topics: 'recover-orders', groupID: 'recover-g' })
  onEvent(): void {
    handledOn['recover-orders']++
    throw new ErrHandler('always')
  }
}

@KafkaHandler()
@Profile('dlt-rejects')
class DltRejectsConsumer {
  @KafkaListener({ topics: 'dlt-orders', groupID: 'dlt-g' })
  onEvent(): void {
    handledOn['dlt-orders']++
    throw new ErrHandler('always')
  }
}

@KafkaHandler()
@Profile('recover-capped')
class RecoverCappedConsumer {
  @KafkaListener({ topics: 'capped-orders', groupID: 'capped-g' })
  onEvent(): void {
    handledOn['capped-orders']++
    throw new ErrHandler('always')
  }
}

// Runs every pending microtask chain; `setImmediate` is never faked in this file.
function flush(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve))
}

describe('failed recovery', () => {
  let running: { close(): Promise<void> } | undefined

  afterEach(async () => {
    if (vi.isFakeTimers()) {
      await vi.runOnlyPendingTimersAsync()
      vi.useRealTimers()
    }
    await running?.close()
    running = undefined
  })

  // The file's unprofiled handlers join every application and name no group of their own, so each one sets `GROUP`.
  // Boots a profile's application, then fakes the timers the supervisor's backoff waits on. `errored` settles on the
  // first `error` event; `errors` collects every payload.
  async function boot(broker: FakeBroker, profile: string, configure: KafkaConfigurer) {
    handledOn['recover-orders'] = 0
    handledOn['dlt-orders'] = 0
    handledOn['capped-orders'] = 0
    const app = createApplication({ profiles: [profile] }).install(KafkaWithClients(broker.clients(), configure))
    await app.run()
    running = app
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    const engine = app.container.get<KafkaListenerContainer>(IKafkaListenerContainer('default'))
    const errors: KafkaConsumerEventPayload[] = []
    const errored = deferred<void>()
    engine.on('error', payload => {
      errors.push(payload)
      errored.resolve()
    })
    return { engine, errors, errored: errored.promise }
  }

  it('leaves the record uncommitted when the recoverer rejects, and recovers it after the reopen', async () => {
    const broker = new FakeBroker()
    const boom = new ErrBoom('dlt down')
    let recoveries = 0
    const { engine, errors, errored } = await boot(broker, 'recover-rejects', k =>
      k
        .brokers('b')
        .groupID(GROUP)
        .retry({ attempts: 1 })
        .recoverer(() => {
          recoveries++
          if (recoveries === 1) {
            throw boom
          }
        }),
    )

    broker.produce({ topic: 'recover-orders', value: 1 })
    await errored

    expect(errors).toHaveLength(1)
    expect(errors[0].groupID).toBe('recover-g')
    expect(errors[0].error).toBe(boom)
    expect(engine.status()).toBe('failed')
    expect(broker.committed.filter(m => m.topic === 'recover-orders')).toEqual([])

    await flush()
    await vi.advanceTimersByTimeAsync(1000)
    await broker.consumesOf('recover-g', 2)
    const committed = await broker.committedOn('recover-orders', 1)

    expect(handledOn['recover-orders']).toBe(2)
    expect(recoveries).toBe(2)
    expect(committed.map(m => m.offset)).toEqual([0n])
  })

  it('leaves the record uncommitted when the dead-letter publish rejects, and publishes it after the reopen', async () => {
    const boom = new ErrBoom('dlt down')
    const broker = new FakeBroker({
      sendError: (message, attempt) => (message.topic === 'dlt-orders-dlt-g.DLT' && attempt === 1 ? boom : undefined),
    })
    const { engine, errors, errored } = await boot(broker, 'dlt-rejects', k =>
      k.brokers('b').groupID(GROUP).retry({ attempts: 1 }).deadLetter(),
    )

    broker.produce({ topic: 'dlt-orders', value: 1 })
    await errored

    expect(errors).toHaveLength(1)
    expect(errors[0].groupID).toBe('dlt-g')
    expect(errors[0].error).toBe(boom)
    expect(engine.status()).toBe('failed')
    expect(broker.committed.filter(m => m.topic === 'dlt-orders')).toEqual([])

    await flush()
    await vi.advanceTimersByTimeAsync(1000)
    await broker.consumesOf('dlt-g', 2)
    const committed = await broker.committedOn('dlt-orders', 1)

    expect(handledOn['dlt-orders']).toBe(2)
    expect(await broker.sentTo('dlt-orders-dlt-g.DLT', 1)).toHaveLength(1)
    expect(committed.map(m => m.offset)).toEqual([0n])
  })

  it('commits the record at the nth failed recovery when maxRecoveryFailures caps it', async () => {
    const broker = new FakeBroker()
    const seen: KafkaFailure[] = []
    const { errors, errored } = await boot(broker, 'recover-capped', k =>
      k
        .brokers('b')
        .groupID(GROUP)
        .retry({ attempts: 1 })
        .maxRecoveryFailures(2)
        .onFailure(failure => seen.push(failure))
        .recoverer(() => {
          throw new ErrRec('always')
        }),
    )

    broker.produce({ topic: 'capped-orders', value: 1 })
    await errored
    await flush()
    await vi.advanceTimersByTimeAsync(1000)
    const committed = await broker.committedOn('capped-orders', 1)

    expect(committed.map(m => m.offset)).toEqual([0n])
    expect(errors).toHaveLength(1)
    expect(handledOn['capped-orders']).toBe(2)
    expect(seen.map(f => [f.stage, f.attempt, f.capped, (f.error as Error).constructor, f.offset])).toEqual([
      ['recover', 1, false, ErrHandler, 0n],
      ['recoverer', 1, false, ErrRec, 0n],
      ['recover', 1, false, ErrHandler, 0n],
      ['recoverer', 1, true, ErrRec, 0n],
    ])
  })
})

@KafkaHandler()
@Profile('attempt')
class AttemptConsumer {
  @KafkaListener({ topics: 'attempt-orders', groupID: 'attempt-g' })
  @KafkaRetry(retryTopics({ attempts: 3 }))
  onEvent(): void {
    handledOn['attempt-orders']++
  }
}

@KafkaHandler()
@Profile('attempt-custom')
class AttemptCustomConsumer {
  @KafkaListener({ topics: 'attempt-custom-orders', groupID: 'attempt-custom-g' })
  @KafkaRetry(retryTopics({ attempts: 3 }))
  onEvent(): void {
    handledOn['attempt-custom-orders']++
  }
}

describe('a retry-topic record with an invalid attempt header', () => {
  const headers = [undefined, '', 'abc', '0', '-1', '1.5', '9007199254740993']

  // Produced onto the retry topic by hand, with no `x-original-topic`: the topic alone says which source it retries.
  function produceInvalid(broker: FakeBroker, topic: string, attempt: string | undefined): void {
    broker.produce({
      topic,
      value: 1,
      headers: attempt === undefined ? {} : { 'x-retry-attempt': attempt },
    })
  }

  it.each(headers)('recovers it at attempt 0 without running the listener (header %j)', async attempt => {
    handledOn['attempt-custom-orders'] = 0
    const broker = new FakeBroker()
    const recovered = deferred<{ error: unknown; ctx: RecoverContext }>()
    const app = createApplication({ profiles: ['attempt-custom'] }).install(
      KafkaWithClients(broker.clients(), k =>
        k
          .brokers('b')
          .groupID(GROUP)
          .recoverer((_record, error, ctx) => recovered.resolve({ error, ctx })),
      ),
    )
    await app.run()

    try {
      produceInvalid(broker, 'attempt-custom-orders-attempt-custom-g-retry-0', attempt)
      const { error, ctx } = await recovered.promise
      await broker.committedOn('attempt-custom-orders-attempt-custom-g-retry-0', 1)

      expect((error as { code: string }).code).toBe('ERR_KAFKA_INVALID_RETRY_ATTEMPT')
      expect(ctx.attempt).toBe(0)
      expect(ctx.sourceTopic).toBe('attempt-custom-orders')
      expect(handledOn['attempt-custom-orders']).toBe(0)
    } finally {
      await app.close()
    }
  })

  it.each(headers)('dead-letters it to the source topic .DLT (header %j)', async attempt => {
    handledOn['attempt-orders'] = 0
    const broker = new FakeBroker()
    const app = createApplication({ profiles: ['attempt'] }).install(
      KafkaWithClients(broker.clients(), k => k.brokers('b').groupID(GROUP).deadLetter()),
    )
    await app.run()

    try {
      produceInvalid(broker, 'attempt-orders-attempt-g-retry-0', attempt)
      const sent = await broker.sentTo('attempt-orders-attempt-g.DLT', 1)
      await broker.committedOn('attempt-orders-attempt-g-retry-0', 1)

      expect(sent).toHaveLength(1)
      expect(handledOn['attempt-orders']).toBe(0)
    } finally {
      await app.close()
    }
  })
})

describe('error pipeline', () => {
  it('retries a retryable failure until it succeeds', async () => {
    retryState = { attempts: 0, done: deferred(), commits: () => 0, committed: [] }
    const broker = new FakeBroker()
    const app = createApplication({}).install(
      KafkaWithClients(broker.clients(), k =>
        k
          .brokers('b')
          .groupID(GROUP)
          .retry({ attempts: 3, backoff: { type: 'fixed', delay: 1 } }),
      ),
    )
    const built = app
    await built.run()

    await built.container.get<KafkaProducer>(KafkaProducer).send('ep-retry', { x: 1 })
    expect(await retryState.done.promise).toBe(3)

    await built.close()
  })

  it('dead-letters a poison message after retries are exhausted', async () => {
    poisonState = { attempts: 0, error: undefined }
    dltReceived = deferred()
    const observed: KafkaFailure[] = []
    const broker = new FakeBroker()
    const app = createApplication({}).install(
      KafkaWithClients(broker.clients(), k =>
        k
          .brokers('b')
          .groupID(GROUP)
          .retry({ attempts: 2, backoff: { type: 'fixed', delay: 1 } })
          .deadLetter()
          .onFailure(failure => observed.push(failure)),
      ),
    )
    const built = app
    await built.run()

    await built.container.get<KafkaProducer>(KafkaProducer).send('ep-poison', { x: 1 })

    const dlt = await dltReceived.promise
    expect(poisonState.attempts).toBe(2)
    expect(dlt.topic).toBe('ep-poison-ep-group.DLT')
    expect(dlt.headers.get('x-exception-class')?.toString()).toBe('ErrTransient')
    expect(dlt.headers.get('x-original-topic')?.toString()).toBe('ep-poison')
    expect(observed.map(f => [f.stage, f.attempt, f.capped])).toEqual([
      ['retry', 1, false],
      ['recover', 2, false],
    ])
    expect(observed.every(f => f.error instanceof ErrTransient)).toBe(true)

    await built.close()
  })

  it('does not retry a not-retryable exception', async () => {
    notRetryState = { attempts: 0, onFailure: deferred() }
    const broker = new FakeBroker()
    const app = createApplication({}).install(
      KafkaWithClients(broker.clients(), k =>
        k
          .brokers('b')
          .groupID(GROUP)
          .retry({ attempts: 5, backoff: { type: 'fixed', delay: 1 } })
          .notRetryable(ErrPoison)
          .onFailure(failure => notRetryState.onFailure.resolve(failure)),
      ),
    )
    const built = app
    await built.run()

    await built.container.get<KafkaProducer>(KafkaProducer).send('ep-notretry', { x: 1 })

    const failure = await notRetryState.onFailure.promise
    expect(failure.error).toBeInstanceOf(ErrPoison)
    expect([failure.stage, failure.attempt]).toEqual(['recover', 1])
    expect(notRetryState.attempts).toBe(1)

    await built.close()
  })

  it('commits after each success in record ack mode', async () => {
    const broker = new FakeBroker()
    retryState = {
      attempts: 0,
      done: deferred(),
      commits: () => broker.committed.filter(m => m.topic === 'ep-retry').length,
      committed: [],
    }
    const app = createApplication({}).install(
      KafkaWithClients(broker.clients(), k =>
        k
          .brokers('b')
          .groupID(GROUP)
          .ackMode('record')
          .retry({ attempts: 3, backoff: { type: 'fixed', delay: 1 } }),
      ),
    )
    const built = app
    await built.run()

    await built.container.get<KafkaProducer>(KafkaProducer).send('ep-retry', { x: 1 })
    await retryState.done.promise
    await broker.committedOn('ep-retry', 1)
    await built.close()

    // committed once, only after the 3rd (successful) attempt
    expect(retryState.committed).toEqual([0, 0, 0])
    expect(broker.committed.filter(m => m.topic === 'ep-retry')).toHaveLength(1)
  })

  it('commits when the handler calls ctx.ack() in manual mode', async () => {
    manualDone = deferred()
    const broker = new FakeBroker()
    const app = createApplication({}).install(
      KafkaWithClients(broker.clients(), k => k.brokers('b').groupID(GROUP).ackMode('manual')),
    )
    const built = app
    await built.run()

    await built.container.get<KafkaProducer>(KafkaProducer).send('ep-manual', { x: 1 })
    await manualDone.promise

    // The ack marks the record: the engine commits it once the handler returned.
    expect((await broker.committedOn('ep-manual', 1)).map(m => m.offset)).toEqual([0n])

    await built.close()
  })

  it('re-delivers in-process on ctx.nack()', async () => {
    nackState = { attempts: 0, done: deferred() }
    const broker = new FakeBroker()
    const app = createApplication({}).install(
      KafkaWithClients(broker.clients(), k =>
        k
          .brokers('b')
          .groupID(GROUP)
          .ackMode('manual')
          .retry({ attempts: 3, backoff: { type: 'fixed', delay: 1 } }),
      ),
    )
    const built = app
    await built.run()

    await built.container.get<KafkaProducer>(KafkaProducer).send('ep-nack', { x: 1 })
    expect(await nackState.done.promise).toBe(2)

    await built.close()
  })

  it('waits the delay ctx.nack() asks for before re-delivering', async () => {
    nackDelayState = { attempts: 0, first: deferred(), second: deferred() }
    const broker = new FakeBroker()
    const built = createApplication({}).install(
      KafkaWithClients(broker.clients(), k => k.brokers('b').groupID(GROUP).ackMode('manual').retry({ attempts: 3 })),
    )
    await built.run()
    // Faked before the send: the engine arms its wait the moment the handler returns.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    try {
      await built.container.get<KafkaProducer>(KafkaProducer).send('ep-nack-delay', { x: 1 })
      await nackDelayState.first.promise

      await vi.advanceTimersByTimeAsync(999 * Millisecond)
      expect(nackDelayState.attempts).toBe(1)

      await vi.advanceTimersByTimeAsync(1 * Millisecond)
      await nackDelayState.second.promise
      expect(nackDelayState.attempts).toBe(2)
    } finally {
      vi.useRealTimers()
      await built.close()
    }
  })

  it.each([
    ['ErrTransient', new ErrTransient('x'), 3],
    ['ErrPoison', new ErrPoison('x'), 3],
    ['any other error', new ErrHandler('x'), 1],
  ])('retries only the errors every retryable() call named: %s', async (_name, error, attempts) => {
    outcomeState = { attempts: 0, error }
    const broker = new FakeBroker()
    const app = createApplication({}).install(
      KafkaWithClients(broker.clients(), k =>
        k
          .brokers('b')
          .groupID(GROUP)
          .retry({ attempts: 3, backoff: { type: 'fixed', delay: 0 } })
          .retryable(ErrTransient)
          .retryable(ErrPoison),
      ),
    )
    await app.run()

    broker.produce({ topic: 'ep-outcome', value: 1 })
    await broker.committedOn('ep-outcome', 1)
    await app.close()

    expect(outcomeState.attempts).toBe(attempts)
  })

  it('lets classifier() decide each attempt, whatever retryable() and notRetryable() say', async () => {
    const error = new ErrPoison('bad data')
    outcomeState = { attempts: 0, error }
    const asked: Array<{ error: unknown; attempt: number }> = []
    const broker = new FakeBroker()
    const app = createApplication({}).install(
      KafkaWithClients(broker.clients(), k =>
        k
          .brokers('b')
          .groupID(GROUP)
          .retry({ attempts: 5, backoff: { type: 'fixed', delay: 0 } })
          .retryable(ErrTransient)
          .notRetryable(ErrPoison)
          .classifier((thrown, attempt) => {
            asked.push({ error: thrown, attempt })
            return attempt < 2
          }),
      ),
    )
    await app.run()

    broker.produce({ topic: 'ep-outcome', value: 1 })
    await broker.committedOn('ep-outcome', 1)
    await app.close()

    expect(outcomeState.attempts).toBe(2)
    expect(asked.map(call => call.attempt)).toEqual([1, 2])
    expect(asked.every(call => call.error === error)).toBe(true)
  })

  it('dead-letters and commits a record nacked on every attempt, so it does not block its partition', async () => {
    alwaysNackAttempts = 0
    const observed: KafkaFailure[] = []
    const broker = new FakeBroker()
    const app = createApplication({}).install(
      KafkaWithClients(broker.clients(), k =>
        k
          .brokers('b')
          .groupID(GROUP)
          .retry({ attempts: 3, backoff: { type: 'fixed', delay: 0 } })
          .deadLetter()
          .onFailure(failure => observed.push(failure)),
      ),
    )
    await app.run()

    broker.produce({ topic: 'ep-nack-always', value: 'n' })
    await broker.committedOn('ep-nack-always', 1)
    await app.close()

    expect(alwaysNackAttempts).toBe(3)
    expect(broker.sent.map(message => [message.topic, message.value])).toEqual([['ep-nack-always-ep-group.DLT', 'n']])
    expect(observed.map(failure => [failure.stage, failure.attempt])).toEqual([['recover', 3]])
    expect(observed[0]!.error).toBeInstanceOf(ErrKafkaNackExhausted)
  })

  it('tells a custom strategy whether the handler acknowledged the record, with ack() or commit()', async () => {
    manualDone = deferred()
    outcomeState = { attempts: 0, error: undefined }
    const acked = new Map<string, boolean>()
    const broker = new FakeBroker()
    const app = createApplication({}).install(
      KafkaWithClients(broker.clients(), k =>
        k
          .brokers('b')
          .groupID(GROUP)
          .ackMode('manual')
          .retryStrategy({
            topics: () => [],
            dispatch: async delivery => {
              delivery.reset(delivery.initialAttempt)
              await delivery.invoke()
              acked.set(delivery.sourceTopic, delivery.acked)
              await delivery.commitAdvance()
            },
          }),
      ),
    )
    await app.run()

    const topics = ['ep-manual', 'ep-commit', 'ep-outcome']
    for (const topic of topics) {
      broker.produce({ topic, value: 1 })
    }
    await Promise.all(topics.map(topic => broker.committedOn(topic, 1)))
    await app.close()

    expect(acked).toEqual(
      new Map([
        ['ep-manual', true],
        ['ep-commit', true],
        ['ep-outcome', false],
      ]),
    )
  })
})
