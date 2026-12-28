import { type Application, createApplication } from '@caffeinejs/application'
import { Profile } from '@caffeinejs/di'
import { Millisecond, Second } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { FakeBroker, type FakeBrokerOptions, KafkaWithClients } from '../../broker.testkit.js'
import type { KafkaConsumerEventPayload } from '../../config.js'
import { KafkaHandler } from '../../decorators/kafka_handler.js'
import { KafkaListener } from '../../decorators/kafka_listener.js'
import { KafkaParams } from '../../decorators/kafka_params.js'
import { KafkaRetry } from '../../decorators/kafka_retry.js'
import type { KafkaBuilder } from '../../kafka_builder.js'
import { RecordingLogger } from '../../log.testkit.js'
import type { KafkaFailure } from '../../observability/observability.js'
import type { RetryStrategy } from '../../retry/retry.js'
import { IKafkaListenerContainer } from '../../symbols.js'
import type { KafkaListenerContainer } from '../consumer.js'
import type { KafkaContext } from '../context.js'

// Each handler lives in this file and is activated by its own profile: a handler that must fail the start would
// otherwise join every other test's application.

@KafkaHandler()
@Profile('bad-concurrency-0')
class BadConcurrencyZero {
  @KafkaListener({ topics: 'cc-bad-0', groupID: 'cg', concurrency: 0 })
  onBad(): void {}
}

@KafkaHandler()
@Profile('bad-concurrency-fraction')
class BadConcurrencyFraction {
  @KafkaListener({ topics: 'cc-bad-fraction', groupID: 'cg', concurrency: 1.5 })
  onBad(): void {}
}

@KafkaHandler()
@Profile('bad-buffered-0')
class BadBufferedZero {
  @KafkaListener({ topics: 'cc-buffered-0', groupID: 'cg', maxBuffered: 0 })
  onBad(): void {}
}

@KafkaHandler()
@Profile('bad-buffered-fraction')
class BadBufferedFraction {
  @KafkaListener({ topics: 'cc-buffered-fraction', groupID: 'cg', maxBuffered: 1.5 })
  onBad(): void {}
}

async function startError(profile: string): Promise<Error & { code?: string }> {
  const broker = new FakeBroker()
  const app = createApplication({ profiles: [profile] }).install(
    KafkaWithClients(broker.clients(), k => k.brokers('b')),
  )
  try {
    await app.run()
  } catch (error) {
    return error as Error & { code?: string }
  } finally {
    await app.close()
  }
  throw new Error(`run() resolved, but profile "${profile}" must fail the start`)
}

const firstLine = (error: Error) => error.message.split('\n')[0]

describe('listener concurrency and maxBuffered', () => {
  it.each([
    ['bad-concurrency-0', 'concurrency', 0],
    ['bad-concurrency-fraction', 'concurrency', 1.5],
    ['bad-buffered-0', 'maxBuffered', 0],
    ['bad-buffered-fraction', 'maxBuffered', 1.5],
  ] as const)('refuses a listener with a %s value that is not a positive integer', async (profile, option, value) => {
    const error = await startError(profile)

    expect(error.code).toBe('ERR_KAFKA_INVALID_OPTION')
    expect(firstLine(error)).toBe(`Cannot configure Kafka ${option}: ${value} is not a positive integer`)
  })
})

class ErrBoom extends Error {
  override name = 'ErrBoom'
}

class ErrFatal extends Error {
  override name = 'ErrFatal'
}

interface Gate {
  readonly started: Promise<void>
  release(): void
}

/**
 * What the pump scenarios' handlers do, set per test: which values to hold, to fail, or to leave unacked, and what
 * they handled, in start order. A value can be held once per delivery: each `hold` covers the next one.
 */
class Script {
  readonly handled: string[] = []
  readonly saved = new Map<string, KafkaContext>()
  readonly #holds = new Map<string, Array<{ started: PromiseWithResolvers<void>; held: PromiseWithResolvers<void> }>>()
  readonly #fails = new Map<string, (attempt: number) => Error | undefined>()
  readonly #unacked = new Set<string>()
  readonly #ackedFirst = new Set<string>()
  readonly #gates: Array<PromiseWithResolvers<void>> = []
  #waits: Array<() => boolean> = []

  hold(value: string): Gate {
    const gate = { started: Promise.withResolvers<void>(), held: Promise.withResolvers<void>() }
    this.#holds.set(value, [...(this.#holds.get(value) ?? []), gate])
    this.#gates.push(gate.held)
    return { started: gate.started.promise, release: () => gate.held.resolve() }
  }

  /** Releases every hold, so a failed test never leaves a handler blocking the close. */
  releaseAll(): void {
    for (const held of this.#gates) {
      held.resolve()
    }
  }

  fail(value: string, error: (attempt: number) => Error | undefined): void {
    this.#fails.set(value, error)
  }

  /** Under `manual`, the handler of `value` saves its context and returns without acking. */
  leaveUnacked(value: string): void {
    this.#unacked.add(value)
  }

  /** Under `auto`, the handler of `value` acks before it fails. */
  ackBeforeFail(value: string): void {
    this.#ackedFirst.add(value)
  }

  /** Resolves once `count` deliveries of values matching `match` were handled. */
  until(match: (value: string) => boolean, count: number): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>()
    const check = (): boolean => {
      if (this.handled.filter(match).length < count) {
        return false
      }
      resolve()
      return true
    }
    if (!check()) {
      this.#waits.push(check)
    }
    return promise
  }

  /** A gate the test opens, opened by `releaseAll` too, so a failed test never leaves a close waiting on it. */
  gate(): PromiseWithResolvers<void> {
    const gate = Promise.withResolvers<void>()
    this.#gates.push(gate)
    return gate
  }

  /** Waits for the release of the next hold of `value`, if any, as a handler of it does. */
  async wait(value: string): Promise<void> {
    const gate = this.#holds.get(value)?.shift()
    if (gate !== undefined) {
      gate.started.resolve()
      await gate.held.promise
    }
  }

  async handle(ctx: KafkaContext): Promise<void> {
    const value = String(ctx.value)
    await this.wait(value)
    this.handled.push(value)
    this.#waits = this.#waits.filter(wait => !wait())

    if (this.#ackedFirst.has(value)) {
      await ctx.ack()
    }
    const error = this.#fails.get(value)?.(ctx.attempt)
    if (error !== undefined) {
      throw error
    }
    if (this.#unacked.has(value)) {
      this.saved.set(value, ctx)
      return
    }
    if (ctx.message.headers.get('x-ack')?.toString() === 'self') {
      await ctx.ack()
    }
  }
}

let script = new Script()

// One profile per scenario: its group, its topic, and only its own handler.
function scenario(name: string, topic: string) {
  @KafkaHandler()
  @Profile(name)
  class Scenario {
    @KafkaListener({ topics: topic, groupID: `${name}-g` })
    @KafkaParams(k => [k.context()])
    onRecord(ctx: KafkaContext): Promise<void> {
      return script.handle(ctx)
    }
  }
  return Scenario
}

scenario('parallel', 'pp')
scenario('order', 'po')
scenario('watermark', 'pw')
scenario('keys', 'pk')
scenario('buffered', 'pb')
scenario('buffered-done', 'pbd')
scenario('read-fails', 'prf')
scenario('rejoin', 'prj')
scenario('late-ack', 'pla')
scenario('commit-cap', 'pcc')
scenario('fail-fast', 'pff')
scenario('outlived', 'pol')
scenario('backoff', 'pbo')
scenario('stale-count', 'psc')
scenario('held-revoked', 'phr')
scenario('ack-after-stop', 'pas')
scenario('ack-resets', 'par')
scenario('drain-held', 'pdh')
scenario('late-revoke', 'plr')
scenario('failed-drain', 'pfd')
scenario('auto-ack', 'paa')
scenario('stale-reject', 'psr')
scenario('revoked-recover', 'prv')
scenario('recount', 'prc')
scenario('auto-reacquired', 'pra')
scenario('revoked-forward', 'pfw')
scenario('auto-join', 'paj')
scenario('skipped-commit', 'psk')
scenario('buffered-stop', 'pbs')
scenario('no-generation', 'png')
scenario('kept-count', 'pkc')
scenario('early-join', 'pej')
scenario('held-kept', 'phk')
scenario('late-invoke', 'pli')
scenario('evict', 'pev')
scenario('commit-refused', 'pcr')
scenario('ack-refused', 'pak')

@KafkaHandler()
@Profile('revoked-args')
class RevokedArgs {
  @KafkaListener({ topics: 'pag', groupID: 'revoked-args-g' })
  @KafkaParams(k => [k.context(), k.pick(() => script.wait('args'), { async: true })])
  onRecord(ctx: KafkaContext): Promise<void> {
    return script.handle(ctx)
  }
}

@KafkaHandler()
@Profile('revoked-retry')
class RevokedRetry {
  @KafkaListener({ topics: 'prr', groupID: 'revoked-retry-g' })
  @KafkaRetry({ attempts: 3, backoff: { type: 'fixed', delay: 10 * Second } })
  @KafkaParams(k => [k.context()])
  onRecord(ctx: KafkaContext): Promise<void> {
    return script.handle(ctx)
  }
}

@KafkaHandler()
@Profile('two-closing')
class TwoClosing {
  @KafkaListener({ topics: 'ptc-a', groupID: 'two-closing-a' })
  @KafkaParams(k => [k.context()])
  onA(ctx: KafkaContext): Promise<void> {
    return script.handle(ctx)
  }

  @KafkaListener({ topics: 'ptc-b', groupID: 'two-closing-b' })
  @KafkaParams(k => [k.context()])
  onB(ctx: KafkaContext): Promise<void> {
    return script.handle(ctx)
  }
}

@KafkaHandler()
@Profile('own-concurrency')
class OwnConcurrency {
  @KafkaListener({ topics: 'cc-own-a', groupID: 'cg', concurrency: 2 })
  @KafkaParams(k => [k.context()])
  onA(ctx: KafkaContext): Promise<void> {
    return script.handle(ctx)
  }

  @KafkaListener({ topics: 'cc-own-b', groupID: 'cg' })
  @KafkaParams(k => [k.context()])
  onB(ctx: KafkaContext): Promise<void> {
    return script.handle(ctx)
  }
}

@KafkaHandler()
@Profile('own-buffered')
class OwnBuffered {
  @KafkaListener({ topics: 'cc-buf-a', groupID: 'cg', maxBuffered: 1 })
  @KafkaParams(k => [k.context()])
  onA(ctx: KafkaContext): Promise<void> {
    return script.handle(ctx)
  }

  @KafkaListener({ topics: 'cc-buf-b', groupID: 'cg', maxBuffered: 3 })
  @KafkaParams(k => [k.context()])
  onB(ctx: KafkaContext): Promise<void> {
    return script.handle(ctx)
  }
}

@KafkaHandler()
@Profile('fail-sleeping')
class FailSleeping {
  @KafkaListener({ topics: 'pfs', groupID: 'fail-sleeping-g' })
  @KafkaRetry({ attempts: 3, backoff: { type: 'fixed', delay: 10 * Second } })
  @KafkaParams(k => [k.context()])
  onRecord(ctx: KafkaContext): Promise<void> {
    return script.handle(ctx)
  }
}

const flush = (): Promise<void> => new Promise(resolve => setImmediate(resolve))

interface Started {
  readonly app: Application
  readonly broker: FakeBroker
  readonly engine: KafkaListenerContainer
  readonly errors: KafkaConsumerEventPayload[]
  readonly errored: Promise<void>
}

const apps: Application[] = []

async function start(
  profile: string,
  configure: (k: KafkaBuilder) => KafkaBuilder = k => k,
  options: FakeBrokerOptions = {},
): Promise<Started> {
  const broker = new FakeBroker(options)
  const app = createApplication({ profiles: [profile] }).install(
    KafkaWithClients(broker.clients(), k => configure(k.brokers('b'))),
  )
  apps.push(app)
  await app.run()
  const engine = app.container.get<KafkaListenerContainer>(IKafkaListenerContainer('default'))
  const errors: KafkaConsumerEventPayload[] = []
  const first = Promise.withResolvers<void>()
  engine.on('error', payload => {
    errors.push(payload)
    first.resolve()
  })
  return { app, broker, engine, errors, errored: first.promise }
}

// Watches the two places a record's failure is reported to: `stages` gives the stage of each report, per place.
function observeReports() {
  const hook: KafkaFailure[] = []
  const log = new RecordingLogger()
  return {
    hook,
    configure: (k: KafkaBuilder): KafkaBuilder => k.logger(log).onFailure(failure => void hook.push(failure)),
    stages: () => ({
      hook: hook.map(failure => failure.stage),
      log: log.records.flatMap(record => ('stage' in record.fields ? [record.fields.stage] : [])),
    }),
  }
}

const UNREPORTED = { hook: [], log: [] }

const offsetsOf = (broker: FakeBroker, topic: string, partition = 0): bigint[] =>
  broker.committed.filter(m => m.topic === topic && m.partition === partition).map(m => m.offset)

describe('the pump', () => {
  afterEach(async () => {
    script.releaseAll()
    if (vi.isFakeTimers()) {
      await vi.runOnlyPendingTimersAsync()
      vi.useRealTimers()
    }
    for (const app of apps.splice(0)) {
      await app.close()
    }
    script = new Script()
  })

  it('handles records of different partitions at once', async () => {
    const { broker } = await start('parallel')
    const p0 = script.hold('p0')

    broker.produce({ topic: 'pp', partition: 0, value: 'p0' })
    await p0.started
    broker.produce({ topic: 'pp', partition: 1, value: 'p1' })

    // Serial handling never reaches p1 while p0 is held.
    await script.until(value => value === 'p1', 1)
    p0.release()
    await broker.committedOn('pp', 2)
    expect(script.handled).toEqual(['p1', 'p0'])
  })

  it('handles the records of one partition in offset order and commits each (guard)', async () => {
    const { app, broker } = await start('order')

    for (const value of ['r0', 'r1', 'r2']) {
      broker.produce({ topic: 'po', value })
    }
    await script.until(() => true, 3)
    await app.close()

    expect(script.handled).toEqual(['r0', 'r1', 'r2'])
    expect(offsetsOf(broker, 'po')).toEqual([0n, 1n, 2n])
  })

  it('commits a record only once every earlier record of its partition settled', async () => {
    const { app, broker } = await start('watermark', k => k.concurrency(2))
    const a = script.hold('a0')

    broker.produce({ topic: 'pw', key: 'a', value: 'a0' })
    broker.produce({ topic: 'pw', key: 'b', value: 'b1' })
    await script.until(value => value === 'b1', 1)
    await flush()

    expect(offsetsOf(broker, 'pw')).toEqual([])
    a.release()
    await script.until(value => value === 'a0', 1)
    await app.close()
    expect(offsetsOf(broker, 'pw')).toEqual([1n])
  })

  it('keeps one key in order and runs other keys alongside at concurrency 4', async () => {
    const { broker } = await start('keys', k => k.concurrency(4))
    const first = script.hold('k1-0')

    for (const [key, value] of [
      ['k1', 'k1-0'],
      ['k2', 'k2-0'],
      ['k1', 'k1-1'],
      ['k2', 'k2-1'],
    ]) {
      broker.produce({ topic: 'pk', key, value })
    }
    await script.until(value => value.startsWith('k2'), 2)
    await flush()

    expect(script.handled.filter(value => value.startsWith('k1'))).toEqual([])
    first.release()
    await script.until(value => value.startsWith('k1'), 2)
    expect(script.handled.filter(value => value.startsWith('k1'))).toEqual(['k1-0', 'k1-1'])
  })

  it('runs each listener of a group at its own concurrency', async () => {
    const { broker } = await start('own-concurrency')
    const a1 = script.hold('a1')
    const a2 = script.hold('a2')
    const b1 = script.hold('b1')
    const b2 = script.hold('b2')
    let b2Started = false
    void b2.started.then(() => {
      b2Started = true
    })

    broker.produce({ topic: 'cc-own-a', partition: 0, key: 'k1', value: 'a1' })
    broker.produce({ topic: 'cc-own-a', partition: 0, key: 'k2', value: 'a2' })
    broker.produce({ topic: 'cc-own-b', partition: 0, key: 'k1', value: 'b1' })
    broker.produce({ topic: 'cc-own-b', partition: 0, key: 'k2', value: 'b2' })
    await Promise.all([a1.started, a2.started, b1.started])
    await flush()

    // Both of A's records started; B's second waits for its first.
    expect(b2Started).toBe(false)
    b1.release()
    await b2.started
    a1.release()
    a2.release()
    b2.release()
  })

  it('stops reading once maxBuffered records wait for a start', async () => {
    const { broker } = await start('buffered', k => k.maxBuffered(2))
    const r0 = script.hold('r0')

    broker.produce({ topic: 'pb', value: 'r0' })
    await r0.started
    for (const value of ['r1', 'r2', 'r3', 'r4']) {
      broker.produce({ topic: 'pb', value })
    }
    await broker.deliveredTo('pb', 3)
    await flush()

    // r0 runs, r1 and r2 wait: the bound stops the reads, so r3 and r4 stay in the stream.
    expect(broker.delivered.filter(m => m.topic === 'pb').map(m => m.value)).toEqual(['r0', 'r1', 'r2'])
    r0.release()
    await script.until(() => true, 5)
    expect(script.handled).toEqual(['r0', 'r1', 'r2', 'r3', 'r4'])
  })

  it('bounds each listener of a group by its own maxBuffered', async () => {
    const { broker } = await start('own-buffered')
    const a0 = script.hold('a0')
    const b0 = script.hold('b0')

    broker.produce({ topic: 'cc-buf-a', value: 'a0' })
    broker.produce({ topic: 'cc-buf-b', value: 'b0' })
    await Promise.all([a0.started, b0.started])
    for (const index of [1, 2, 3, 4]) {
      broker.produce({ topic: 'cc-buf-a', value: `a${index}` })
      broker.produce({ topic: 'cc-buf-b', value: `b${index}` })
    }
    await broker.deliveredTo('cc-buf-a', 2)
    await broker.deliveredTo('cc-buf-b', 4)
    await flush()

    // Each runs its first record and holds as many more as its own bound allows.
    expect(broker.delivered.filter(m => m.topic === 'cc-buf-a').map(m => m.value)).toEqual(['a0', 'a1'])
    expect(broker.delivered.filter(m => m.topic === 'cc-buf-b').map(m => m.value)).toEqual(['b0', 'b1', 'b2', 'b3'])
    a0.release()
    b0.release()
    await script.until(() => true, 10)
  })

  it('counts records settled behind a running one against maxBuffered', async () => {
    const { broker } = await start('buffered-done', k => k.maxBuffered(3).concurrency(4))
    const r0 = script.hold('r0')

    broker.produce({ topic: 'pbd', key: 'k0', value: 'r0' })
    await r0.started
    for (const [index, value] of ['r1', 'r2', 'r3'].entries()) {
      broker.produce({ topic: 'pbd', key: `k${index + 1}`, value })
      await script.until(handled => handled === value, 1)
      await flush()
    }
    broker.produce({ topic: 'pbd', key: 'k4', value: 'r4' })
    broker.produce({ topic: 'pbd', key: 'k5', value: 'r5' })
    await flush()

    // r1–r3 settled behind r0 fill the bound; only the read already waiting takes r4.
    expect(broker.delivered.filter(m => m.topic === 'pbd').map(m => m.value)).toEqual(['r0', 'r1', 'r2', 'r3', 'r4'])
    r0.release()
    await script.until(() => true, 6)
  })

  it('reports a failure at once, before the records of other partitions settle', async () => {
    let recoveries = 0
    const { broker, engine, errors, errored } = await start('fail-fast', k =>
      k.recoverer(() => {
        recoveries++
        return recoveries === 1 ? Promise.reject(new ErrBoom('dlt down')) : Promise.resolve()
      }),
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const p1 = script.hold('p1')
    script.fail('p0', () => new ErrFatal('poison'))

    broker.produce({ topic: 'pff', partition: 1, value: 'p1' })
    await p1.started
    broker.produce({ topic: 'pff', partition: 0, value: 'p0' })
    await errored
    await flush()

    expect(errors.map(payload => (payload.error as Error).message)).toEqual(['dlt down'])
    expect(engine.status()).toBe('failed')
    p1.release()
    await broker.committedOn('pff', 1)
    await vi.advanceTimersByTimeAsync(1000)
    await broker.consumesOf('fail-fast-g', 2)
    await broker.committedOn('pff', 2)

    expect(offsetsOf(broker, 'pff', 1)).toEqual([0n])
    expect(offsetsOf(broker, 'pff', 0)).toEqual([0n])
  })

  it('aborts the waits of the other records when one fails', async () => {
    let recoveries = 0
    const { broker, errored } = await start('fail-sleeping', k =>
      k.notRetryable(ErrFatal).recoverer(() => {
        recoveries++
        return recoveries === 1 ? Promise.reject(new ErrBoom('dlt down')) : Promise.resolve()
      }),
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    script.fail('p1', attempt => (attempt < 3 ? new ErrBoom('again') : undefined))
    script.fail('p0', () => new ErrFatal('poison'))

    broker.produce({ topic: 'pfs', partition: 1, value: 'p1' })
    await script.until(value => value === 'p1', 1)
    broker.produce({ topic: 'pfs', partition: 0, value: 'p0' })
    await errored

    // p1's 10 s backoff was aborted: the reopen comes after the 1 s restart backoff alone.
    await vi.advanceTimersByTimeAsync(1000)
    await broker.consumesOf('fail-sleeping-g', 2)
    expect(offsetsOf(broker, 'pfs', 1)).toEqual([])
  })

  it('starts no queued record after a read fails', async () => {
    const { broker, errors, errored } = await start('read-fails')
    const r0 = script.hold('r0')

    broker.produce({ topic: 'prf', value: 'r0' })
    await r0.started
    broker.produce({ topic: 'prf', value: 'r1' })
    await broker.deliveredTo('prf', 2)
    const boom = new ErrBoom('read failed')
    broker.failStream('read-fails-g', boom)
    await errored
    r0.release()
    await script.until(() => true, 1)
    await flush()

    expect(script.handled).toEqual(['r0'])
    expect(errors[0].error).toBe(boom)
  })

  it('commits nothing for a record whose handler outlived its stream', async () => {
    let recoveries = 0
    const { broker, errored } = await start('outlived', k =>
      k.drainTimeout(100).recoverer(() => {
        recoveries++
        return recoveries === 1 ? Promise.reject(new ErrBoom('dlt down')) : Promise.resolve()
      }),
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const stale = script.hold('p1')
    const replayed = script.hold('p1')
    script.fail('p0', attempt => (recoveries === 0 ? new ErrFatal(`poison ${attempt}`) : undefined))

    broker.produce({ topic: 'pol', partition: 1, value: 'p1' })
    await stale.started
    broker.produce({ topic: 'pol', partition: 0, value: 'p0' })
    await errored
    // The wait for p1 expires, then the restart backoff: the new stream replays both records.
    await vi.advanceTimersByTimeAsync(100)
    await vi.advanceTimersByTimeAsync(1000)
    await broker.consumesOf('outlived-g', 2)
    await replayed.started

    stale.release()
    await flush()
    expect(offsetsOf(broker, 'pol', 1)).toEqual([])
    replayed.release()
    await broker.committedOn('pol', 2)
    expect(offsetsOf(broker, 'pol', 1)).toEqual([0n])
  })

  it('stops handling and committing a partition a group join revokes', async () => {
    const { broker } = await start('rejoin')
    const r0 = script.hold('r0')

    broker.produce({ topic: 'prj', value: 'r0' })
    await r0.started
    broker.produce({ topic: 'prj', value: 'r1' })
    await broker.deliveredTo('prj', 2)
    broker.rejoin('rejoin-g', { generationId: 2, assignments: [{ topic: 'prj', partitions: [1] }] })
    r0.release()
    await script.until(() => true, 1)
    broker.produce({ topic: 'prj', value: 'r2' })
    await broker.deliveredTo('prj', 3)
    await flush()

    expect(script.handled).toEqual(['r0'])
    expect(offsetsOf(broker, 'prj')).toEqual([])
  })

  it('does not run a record again once a join revoked its partition while it waited to retry', async () => {
    const { broker, errors } = await start('revoked-retry')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    script.fail('x', () => new ErrBoom('again'))

    broker.produce({ topic: 'prr', value: 'x' })
    await script.until(value => value === 'x', 1)
    await flush()
    broker.rejoin('revoked-retry-g', { generationId: 2, assignments: [{ topic: 'prr', partitions: [1] }] })
    await vi.advanceTimersByTimeAsync(10_000)
    await flush()

    expect(script.handled).toEqual(['x'])
    expect(errors).toEqual([])
  })

  it.each<[string, string, string, (k: KafkaBuilder) => KafkaBuilder]>([
    ['in place', 'revoked-retry', 'prr', k => k],
    [
      'through a retry topic',
      'revoked-forward',
      'pfw',
      k => k.retryTopics({ attempts: 2, backoff: { type: 'fixed', delay: 100 * Millisecond } }),
    ],
    [
      'with a strategy that invokes it again',
      'late-invoke',
      'pli',
      k =>
        k.retryStrategy({
          topics: () => [],
          async dispatch(delivery) {
            await delivery.invoke().catch(() => delivery.invoke())
            await delivery.commitSuccess()
          },
        }),
    ],
  ])(
    'reports no retry of a record whose partition a join revoked while its listener ran, %s',
    async (_name, profile, topic, configure) => {
      const reports = observeReports()
      const { broker, errors } = await start(profile, k => configure(reports.configure(k)))
      const x = script.hold('x')
      script.fail('x', () => new ErrBoom('again'))

      broker.produce({ topic, value: 'x' })
      await x.started
      broker.rejoin(`${profile}-g`, { generationId: 2, assignments: [{ topic, partitions: [1] }] })
      x.release()
      broker.produce({ topic, value: 'other', partition: 1 })
      await script.until(value => value === 'other', 1)
      await flush()

      expect(script.handled.toSorted()).toEqual(['other', 'x'])
      expect(reports.stages()).toEqual(UNREPORTED)
      expect(errors).toEqual([])
    },
  )

  it('reports a record that fails while a stop waits for it, and leaves it uncommitted', async () => {
    const reports = observeReports()
    const { broker, engine } = await start('revoked-retry', reports.configure)
    const boom = new ErrBoom('stopping')
    const x = script.hold('x')
    script.fail('x', () => boom)

    broker.produce({ topic: 'prr', value: 'x' })
    await x.started
    const stopping = engine.stop()
    x.release()
    await stopping

    expect(script.handled).toEqual(['x'])
    expect(reports.stages()).toEqual({ hook: ['retry'], log: ['retry'] })
    expect(reports.hook[0]!.error).toBe(boom)
    expect(offsetsOf(broker, 'prr')).toEqual([])
  })

  it('reports no retry of a record whose listener outlived the drain', async () => {
    const reports = observeReports()
    const { broker, engine } = await start('revoked-retry', k => reports.configure(k).drainTimeout(100))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const x = script.hold('x')
    script.fail('x', () => new ErrBoom('late'))

    broker.produce({ topic: 'prr', value: 'x' })
    await x.started
    const stopping = engine.stop()
    await vi.advanceTimersByTimeAsync(100)
    await stopping
    x.release()
    await script.until(value => value === 'x', 1)
    await flush()

    expect(reports.stages()).toEqual(UNREPORTED)
  })

  it('reports no retry of a record whose listener outlived its stream', async () => {
    const reports = observeReports()
    const { broker, errored } = await start('revoked-retry', k => reports.configure(k).drainTimeout(100))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let late = false
    const stale = script.hold('x')
    script.fail('x', () => (late ? new ErrBoom('late') : undefined))

    broker.produce({ topic: 'prr', value: 'x' })
    await stale.started
    broker.failStream('revoked-retry-g', new ErrBoom('read failed'))
    await errored
    // The wait for the held record starts once the pump has seen the failure.
    await flush()
    await vi.advanceTimersByTimeAsync(100)
    await vi.advanceTimersByTimeAsync(1000)
    await broker.consumesOf('revoked-retry-g', 2)
    await script.until(value => value === 'x', 1)

    // The new stream handled the record; the listener of the old one fails now.
    late = true
    stale.release()
    await script.until(value => value === 'x', 2)
    await flush()

    expect(reports.stages()).toEqual(UNREPORTED)
  })

  it('ends the retry wait of a record once a join revoked its partition', async () => {
    const { broker } = await start('revoked-retry')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    script.fail('x', () => new ErrBoom('again'))

    broker.produce({ topic: 'prr', value: 'x' })
    await script.until(value => value === 'x', 1)
    await flush()
    // The only timer is the record's 10 s backoff.
    expect(vi.getTimerCount()).toBe(1)
    broker.rejoin('revoked-retry-g', { generationId: 2, assignments: [{ topic: 'prr', partitions: [1] }] })
    await flush()

    expect(vi.getTimerCount()).toBe(0)
  })

  it('counts recovery failures afresh once a join revoked the partition', async () => {
    const { broker, engine, errors, errored } = await start('recount', k =>
      k.maxRecoveryFailures(2).recoverer(() => Promise.reject(new ErrBoom('down'))),
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    script.fail('x', () => new ErrFatal('poison'))

    // The first delivery's recovery fails once; the replay is held while a join revokes the partition.
    broker.produce({ topic: 'prc', value: 'x' })
    await errored
    const replay = script.hold('x')
    await vi.advanceTimersByTimeAsync(1000)
    await replay.started
    broker.rejoin('recount-g', { generationId: 2, assignments: [{ topic: 'prc', partitions: [1] }] })
    replay.release()
    await script.until(value => value === 'x', 2)
    await flush()

    // The partition comes back; a failed read replays x on a reopened stream.
    broker.rejoin('recount-g', { generationId: 3, assignments: [{ topic: 'prc', partitions: [0] }] })
    const failed = Promise.withResolvers<void>()
    engine.on('error', () => failed.resolve())
    broker.failStream('recount-g', new ErrBoom('read failed'))
    await failed.promise
    await vi.advanceTimersByTimeAsync(2000)
    await script.until(value => value === 'x', 3)
    await flush()

    // Its first failure since the partition came back: one, below the cap of two.
    expect(offsetsOf(broker, 'prc')).toEqual([])
    expect(errors).toHaveLength(3)
  })

  it('commits nothing for an ack under auto of a record fetched before its partition was revoked and acquired again', async () => {
    const { broker } = await start('auto-reacquired', k => k.ackMode('auto'))
    script.leaveUnacked('a')

    broker.produce({ topic: 'pra', value: 'a' })
    await script.until(value => value === 'a', 1)
    await flush()
    broker.rejoin('auto-reacquired-g', { generationId: 2, assignments: [{ topic: 'pra', partitions: [1] }] })
    broker.rejoin('auto-reacquired-g', { generationId: 3, assignments: [{ topic: 'pra', partitions: [0] }] })
    await script.saved.get('a')!.ack()
    // A record fetched after the partition came back acks as usual.
    broker.produce({ topic: 'pra', value: 'b', headers: { 'x-ack': 'self' } })
    await script.until(value => value === 'b', 1)
    await flush()

    expect(offsetsOf(broker, 'pra')).toEqual([1n])
  })

  it('commits nothing for an ack under auto made by a join listener of the join that revokes the partition', async () => {
    const { broker, engine } = await start('auto-join', k => k.ackMode('auto'))
    script.leaveUnacked('a')

    broker.produce({ topic: 'paj', value: 'a' })
    await script.until(value => value === 'a', 1)
    await flush()
    engine.on('consumer:group:join', () => {
      void script.saved.get('a')!.ack()
    })
    broker.rejoin('auto-join-g', { generationId: 2, assignments: [{ topic: 'paj', partitions: [1] }] })
    await flush()

    expect(offsetsOf(broker, 'paj')).toEqual([])
  })

  it('keeps the restart backoff when the commit of the record that failed is dropped for a revoked partition', async () => {
    let deliveries = 0
    const { broker, engine, errored } = await start('skipped-commit', k =>
      k.ackMode('manual').recoverer(() => Promise.reject(new ErrBoom('down'))),
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    script.fail('x', () => (++deliveries === 1 ? new ErrFatal('poison') : undefined))
    script.leaveUnacked('x')

    broker.produce({ topic: 'psk', value: 'x' })
    await errored
    await vi.advanceTimersByTimeAsync(1000)
    await broker.consumesOf('skipped-commit-g', 2)
    await script.until(value => value === 'x', 2)
    await flush()
    // The late ack issues the commit; the partition is revoked and acquired again before it is made.
    const acked = script.saved.get('x')!.ack()
    broker.rejoin('skipped-commit-g', { generationId: 2, assignments: [{ topic: 'psk', partitions: [1] }] })
    broker.rejoin('skipped-commit-g', { generationId: 3, assignments: [{ topic: 'psk', partitions: [0] }] })
    await acked
    await flush()
    expect(offsetsOf(broker, 'psk')).toEqual([])

    // No commit passed x: the second failure waits 2 s, not 1 s.
    const second = Promise.withResolvers<void>()
    engine.on('error', () => second.resolve())
    broker.failStream('skipped-commit-g', new ErrBoom('read failed'))
    await second.promise
    let reopened = false
    void broker.consumesOf('skipped-commit-g', 3).then(() => {
      reopened = true
    })
    await vi.advanceTimersByTimeAsync(1999)
    await flush()
    expect(reopened).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await broker.consumesOf('skipped-commit-g', 3)
  })

  it('forwards nothing to a retry topic for a record whose partition a join revoked', async () => {
    const { broker } = await start('revoked-forward', k =>
      k.retryTopics({ attempts: 2, backoff: { type: 'fixed', delay: 100 * Millisecond } }),
    )
    const f = script.hold('f')
    script.fail('f', () => new ErrBoom('again'))

    broker.produce({ topic: 'pfw', value: 'f' })
    await f.started
    broker.rejoin('revoked-forward-g', { generationId: 2, assignments: [{ topic: 'pfw', partitions: [1] }] })
    f.release()
    await script.until(value => value === 'f', 1)
    await flush()
    await flush()

    expect(broker.sent.filter(m => m.topic === 'pfw-revoked-forward-g-retry-0')).toEqual([])
  })

  it('ends the retry-topic wait of a record once a join revoked its partition', async () => {
    const retryTopic = 'pfw-revoked-forward-g-retry-0'
    const { broker } = await start('revoked-forward', k =>
      k.retryTopics({ attempts: 2, backoff: { type: 'fixed', delay: 100 * Millisecond } }),
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })

    broker.produce({
      topic: retryTopic,
      value: 'w',
      headers: { 'x-retry-attempt': '2', 'x-retry-not-before': String(Date.now() + 10_000) },
    })
    await broker.deliveredTo(retryTopic, 1)
    await flush()
    // The only timer is the record's wait for its not-before time.
    expect(vi.getTimerCount()).toBe(1)
    broker.rejoin(`revoked-forward-g.${retryTopic}`, {
      generationId: 2,
      assignments: [{ topic: retryTopic, partitions: [1] }],
    })
    await flush()

    expect(vi.getTimerCount()).toBe(0)
    expect(script.handled).toEqual([])
  })

  it('starts no handler whose partition a join revoked while its arguments resolved', async () => {
    const { broker } = await start('revoked-args')
    const resolving = script.hold('args')

    broker.produce({ topic: 'pag', value: 'a' })
    await resolving.started
    broker.rejoin('revoked-args-g', { generationId: 2, assignments: [{ topic: 'pag', partitions: [1] }] })
    resolving.release()
    await flush()
    await flush()

    expect(script.handled).toEqual([])
  })

  it('neither recovers nor fails the consumer for a record whose partition a join revoked', async () => {
    let recovered = 0
    const { broker, errors } = await start('revoked-recover', k =>
      k.recoverer(() => {
        recovered++
        return Promise.reject(new ErrBoom('down'))
      }),
    )
    const y = script.hold('y')
    script.fail('y', () => new ErrFatal('poison'))

    broker.produce({ topic: 'prv', value: 'y' })
    await y.started
    broker.rejoin('revoked-recover-g', { generationId: 2, assignments: [{ topic: 'prv', partitions: [1] }] })
    y.release()
    await script.until(value => value === 'y', 1)
    await flush()
    await flush()

    expect(recovered).toBe(0)
    expect(errors).toEqual([])
    expect(broker.closed).toEqual([])
  })

  it('commits a late ack through the watermark', async () => {
    const { app, broker } = await start('late-ack', k => k.ackMode('manual').concurrency(2))
    const a = script.hold('a0')
    script.leaveUnacked('b1')

    broker.produce({ topic: 'pla', key: 'a', value: 'a0', headers: { 'x-ack': 'self' } })
    broker.produce({ topic: 'pla', key: 'b', value: 'b1' })
    await script.until(value => value === 'b1', 1)
    await flush()
    await script.saved.get('b1')!.ack()
    a.release()
    await script.until(value => value === 'a0', 1)
    await app.close()

    expect(offsetsOf(broker, 'pla')).toEqual([1n])
  })

  it('never has more than 1024 commits landing, across partitions', async () => {
    const { broker } = await start('commit-cap', k => k, { holdCommits: true })

    for (let offset = 0; offset < 1100; offset++) {
      broker.produce({ topic: 'pcc', partition: 0, value: `a${offset}` })
      broker.produce({ topic: 'pcc', partition: 1, value: `b${offset}` })
    }
    await script.until(() => true, 1024)
    for (let i = 0; i < 5; i++) {
      await flush()
    }

    expect(broker.heldCommits).toBe(1024)
    // Bounded, so a broken limit fails the assertion below instead of spinning past the test's timeout.
    for (let round = 0; script.handled.length < 2200 && round < 10_000; round++) {
      broker.releaseCommits()
      await flush()
    }
    broker.releaseCommits()
    expect(script.handled).toHaveLength(2200)
  })

  it('keeps growing the restart backoff while the same record keeps failing, whatever other partitions commit', async () => {
    const { broker, engine, errored } = await start('backoff', k =>
      k.recoverer(() => Promise.reject(new ErrBoom('down'))),
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    script.fail('p0', () => new ErrFatal('poison'))

    broker.produce({ topic: 'pbo', partition: 1, value: 'h1' })
    await broker.committedOn('pbo', 1)
    broker.produce({ topic: 'pbo', partition: 0, value: 'p0' })
    await errored
    // Held in the reopened session, so a record of the other partition commits before p0 fails again.
    const again = script.hold('p0')
    await vi.advanceTimersByTimeAsync(1000)
    await broker.consumesOf('backoff-g', 2)
    await again.started
    broker.produce({ topic: 'pbo', partition: 1, value: 'h2' })
    await broker.committedOn('pbo', 2)

    const second = Promise.withResolvers<void>()
    engine.on('error', () => second.resolve())
    again.release()
    await second.promise
    let reopened = false
    void broker.consumesOf('backoff-g', 3).then(() => {
      reopened = true
    })
    await vi.advanceTimersByTimeAsync(1999)
    await flush()

    // h2's commit is on another partition: the backoff stays at its second step, 2 s.
    expect(reopened).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await broker.consumesOf('backoff-g', 3)
  })

  it('lets no handler that outlived its stream change the recovery count of the replay', async () => {
    let staleReturns = false
    const { broker, engine, errored } = await start('stale-count', k =>
      k
        .drainTimeout(100)
        .maxRecoveryFailures(2)
        .recoverer(() => Promise.reject(new ErrBoom('down'))),
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    // The first delivery is held, then succeeds after its stream was replaced; every replay fails.
    script.fail('x', () => (staleReturns ? undefined : new ErrFatal('poison')))
    const stale = script.hold('x')

    broker.produce({ topic: 'psc', value: 'x' })
    await stale.started
    broker.failStream('stale-count-g', new ErrBoom('read failed'))
    await errored
    // The wait for the held record starts once the pump has seen the failure.
    await flush()
    await vi.advanceTimersByTimeAsync(100)
    const second = Promise.withResolvers<void>()
    engine.on('error', () => second.resolve())
    await vi.advanceTimersByTimeAsync(1000)
    await second.promise

    // The stale handler succeeds now: it must not clear the replay's first recovery failure.
    staleReturns = true
    stale.release()
    await flush()
    staleReturns = false
    await vi.advanceTimersByTimeAsync(2000)
    expect((await broker.committedOn('psc', 1)).map(m => m.offset)).toEqual([0n])
  })

  it('drops a commit waiting for a slot when a join revokes its partition', async () => {
    const { broker } = await start('held-revoked', k => k, { holdCommits: true })
    const p1 = script.hold('p1')

    broker.produce({ topic: 'phr', partition: 1, value: 'p1' })
    await p1.started
    for (let offset = 0; offset < 1024; offset++) {
      broker.produce({ topic: 'phr', partition: 0, value: `a${offset}` })
    }
    await script.until(value => value.startsWith('a'), 1024)
    await flush()
    expect(broker.heldCommits).toBe(1024)
    // p1 settles with every commit slot taken: its commit waits for a slot.
    p1.release()
    await script.until(value => value === 'p1', 1)
    await flush()
    broker.rejoin('held-revoked-g', { generationId: 2, assignments: [{ topic: 'phr', partitions: [0] }] })
    broker.releaseCommits()
    await flush()
    broker.releaseCommits()
    await flush()

    expect(offsetsOf(broker, 'phr', 1)).toEqual([])
    expect(broker.lateCommits.filter(m => m.partition === 1)).toEqual([])
  })

  it('commits nothing for an ack that arrives after the engine stopped', async () => {
    const { broker, engine } = await start('ack-after-stop', k => k.ackMode('manual'))
    script.leaveUnacked('r0')

    broker.produce({ topic: 'pas', value: 'r0' })
    await script.until(() => true, 1)
    await flush()
    await engine.stop()
    await script.saved.get('r0')!.ack()
    await flush()

    expect(offsetsOf(broker, 'pas')).toEqual([])
    expect(broker.lateCommits).toEqual([])
  })

  it('resets the restart backoff once a late ack commits the record that failed', async () => {
    let deliveries = 0
    const { broker, engine, errored } = await start('ack-resets', k =>
      k.ackMode('manual').recoverer(() => Promise.reject(new ErrBoom('down'))),
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    script.fail('x', () => (++deliveries === 1 ? new ErrFatal('poison') : undefined))
    script.leaveUnacked('x')

    broker.produce({ topic: 'par', value: 'x' })
    await errored
    await vi.advanceTimersByTimeAsync(1000)
    await broker.consumesOf('ack-resets-g', 2)
    await script.until(value => value === 'x', 2)
    await flush()
    await script.saved.get('x')!.ack()
    await broker.committedOn('par', 1)

    const second = Promise.withResolvers<void>()
    engine.on('error', () => second.resolve())
    broker.failStream('ack-resets-g', new ErrBoom('read failed'))
    await second.promise
    let reopened = false
    void broker.consumesOf('ack-resets-g', 3).then(() => {
      reopened = true
    })
    await vi.advanceTimersByTimeAsync(999)
    await flush()
    expect(reopened).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await broker.consumesOf('ack-resets-g', 3)
  })

  it('drains a commit that was waiting for a slot when the engine stopped', async () => {
    const { broker, engine } = await start('drain-held', k => k, { holdCommits: true })
    const p1 = script.hold('p1')

    broker.produce({ topic: 'pdh', partition: 1, value: 'p1' })
    await p1.started
    for (let offset = 0; offset < 1024; offset++) {
      broker.produce({ topic: 'pdh', partition: 0, value: `a${offset}` })
    }
    await script.until(value => value.startsWith('a'), 1024)
    await flush()
    p1.release()
    await script.until(value => value === 'p1', 1)
    await flush()

    const stopping = engine.stop()
    broker.releaseCommits()
    await flush()
    broker.releaseCommits()
    await stopping

    expect(offsetsOf(broker, 'pdh', 1)).toEqual([0n])
    expect(broker.lateCommits).toEqual([])
  })

  it('issues no commit for a partition a join revokes before the commit is made', async () => {
    const { broker } = await start('late-revoke', k => k.ackMode('manual'))
    script.leaveUnacked('r0')

    broker.produce({ topic: 'plr', value: 'r0' })
    await script.until(() => true, 1)
    await flush()
    // The late ack names the commit; the join revokes the partition in the same turn, before the commit is made.
    const acked = script.saved.get('r0')!.ack()
    broker.rejoin('late-revoke-g', { generationId: 2, assignments: [{ topic: 'plr', partitions: [1] }] })
    await acked
    await flush()

    expect(offsetsOf(broker, 'plr')).toEqual([])
    expect(broker.lateCommits).toEqual([])
  })

  it('commits nothing for an ack on one consumer while another consumer of the engine is still closing', async () => {
    const gate = script.gate()
    const { broker, engine } = await start('two-closing', k => k.ackMode('manual'), { closeGate: gate.promise })
    script.leaveUnacked('b0')

    broker.produce({ topic: 'ptc-b', value: 'b0' })
    await script.until(() => true, 1)
    await flush()
    const stopping = engine.stop()
    // The drain has nothing to wait for; the first consumer's close waits on the gate.
    await flush()
    await script.saved.get('b0')!.ack()
    gate.resolve()
    await stopping

    expect(offsetsOf(broker, 'ptc-b')).toEqual([])
    expect(broker.lateCommits).toEqual([])
  })

  it('lets no record of a failed stream reset the restart backoff while the failed record is uncommitted', async () => {
    let poisoned = true
    const { broker, engine, errored } = await start(
      'failed-drain',
      k => k.drainTimeout(100).recoverer(() => Promise.reject(new ErrBoom('down'))),
      { holdCommits: true },
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    script.fail('x', () => (poisoned ? new ErrFatal('poison') : undefined))

    broker.produce({ topic: 'pfd', partition: 0, value: 'x' })
    await errored
    poisoned = false
    await vi.advanceTimersByTimeAsync(1000)
    await broker.consumesOf('failed-drain-g', 2)
    // The replay of x succeeds, but its commit stays held by the broker: no progress yet.
    await script.until(value => value === 'x', 2)
    const h = script.hold('h')
    broker.produce({ topic: 'pfd', partition: 1, value: 'h' })
    await h.started

    const second = Promise.withResolvers<void>()
    engine.on('error', () => second.resolve())
    broker.failStream('failed-drain-g', new ErrBoom('read failed'))
    await second.promise
    // h settles while the failed stream drains.
    h.release()
    await flush()
    await vi.advanceTimersByTimeAsync(100)

    let reopened = false
    void broker.consumesOf('failed-drain-g', 3).then(() => {
      reopened = true
    })
    await vi.advanceTimersByTimeAsync(1999)
    await flush()
    expect(reopened).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await broker.consumesOf('failed-drain-g', 3)
  })

  it('resets the restart backoff once an explicit ack under auto commits the record that failed', async () => {
    let poisoned = true
    const { broker, engine, errored } = await start('auto-ack', k =>
      k.ackMode('auto').recoverer(() => Promise.reject(new ErrBoom('down'))),
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    script.fail('x', () => (poisoned ? new ErrFatal('poison') : undefined))

    broker.produce({ topic: 'paa', value: 'x', headers: { 'x-ack': 'self' } })
    await errored
    poisoned = false
    await vi.advanceTimersByTimeAsync(1000)
    await broker.consumesOf('auto-ack-g', 2)
    await broker.committedOn('paa', 1)

    const second = Promise.withResolvers<void>()
    engine.on('error', () => second.resolve())
    broker.failStream('auto-ack-g', new ErrBoom('read failed'))
    await second.promise
    let reopened = false
    void broker.consumesOf('auto-ack-g', 3).then(() => {
      reopened = true
    })
    await vi.advanceTimersByTimeAsync(999)
    await flush()
    expect(reopened).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await broker.consumesOf('auto-ack-g', 3)
  })

  it('lets no recovery rejection of a stream that was replaced count against the replay', async () => {
    const recoveries: Array<PromiseWithResolvers<void>> = []
    const { broker, engine, errored } = await start('stale-reject', k =>
      k
        .drainTimeout(100)
        .maxRecoveryFailures(2)
        .recoverer(() => {
          const recovery = Promise.withResolvers<void>()
          recoveries.push(recovery)
          return recovery.promise
        }),
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    script.fail('x', () => new ErrFatal('poison'))

    broker.produce({ topic: 'psr', value: 'x' })
    await script.until(() => true, 1)
    await flush()
    // The first recovery is held while its stream fails and is replaced.
    broker.failStream('stale-reject-g', new ErrBoom('read failed'))
    await errored
    await flush()
    await vi.advanceTimersByTimeAsync(100)
    await vi.advanceTimersByTimeAsync(1000)
    await broker.consumesOf('stale-reject-g', 2)
    await script.until(() => true, 2)
    await flush()

    recoveries[0].reject(new ErrBoom('stale'))
    await flush()
    const second = Promise.withResolvers<void>()
    engine.on('error', () => second.resolve())
    recoveries[1].reject(new ErrBoom('down'))
    await second.promise
    await flush()

    // The replay's first failed recovery is its first count: below the cap of 2, nothing is committed.
    expect(offsetsOf(broker, 'psr')).toEqual([])
  })

  it('stops reading at once when the container stops while the pump waits for room', async () => {
    const { broker, engine } = await start('buffered-stop', k => k.maxBuffered(2))
    const r0 = script.hold('r0')

    broker.produce({ topic: 'pbs', value: 'r0' })
    await r0.started
    for (const value of ['r1', 'r2', 'r3', 'r4']) {
      broker.produce({ topic: 'pbs', value })
    }
    await broker.deliveredTo('pbs', 3)
    await flush()

    const stopping = engine.stop()
    await flush()
    r0.release()
    await stopping

    expect(script.handled).toEqual(['r0'])
    expect(broker.delivered.filter(m => m.topic === 'pbs').map(m => m.value)).toEqual(['r0', 'r1', 'r2'])
    expect(offsetsOf(broker, 'pbs')).toEqual([0n])
    expect(engine.status()).toBe('stopped')
  })

  it('handles a record of a partition gained before the join of a cooperative rebalance', async () => {
    const { broker } = await start('rejoin')
    broker.rejoin('rejoin-g', { generationId: 1, assignments: [{ topic: 'prj', partitions: [0] }] })

    // The library reads the partition it gained in the first round, before the second one ends with a join.
    broker.streams[0]!.generation = 2
    broker.fireEvent('assignments', 'rejoin-g', {
      generationId: 2,
      assignments: [{ topic: 'prj', partitions: [1] }],
    })
    broker.produce({ topic: 'prj', partition: 1, value: 'gained' })
    broker.rejoin('rejoin-g', { generationId: 3, assignments: [{ topic: 'prj', partitions: [1] }] })

    expect((await broker.committedOn('prj', 1)).map(m => m.value)).toEqual(['gained'])
    expect(script.handled).toEqual(['gained'])
  })

  it('commits nothing for a partition given up before the join of a cooperative rebalance', async () => {
    const { broker } = await start('rejoin')
    const r0 = script.hold('r0')
    broker.produce({ topic: 'prj', value: 'r0' })
    await r0.started

    broker.fireEvent('assignments', 'rejoin-g', { generationId: 2, assignments: [{ topic: 'prj', partitions: [1] }] })
    r0.release()
    await flush()

    expect(offsetsOf(broker, 'prj')).toEqual([])
  })

  it('stops handling and committing a partition the consumer protocol takes away, the last one included', async () => {
    const { broker } = await start('rejoin', k => k.consumer({ groupProtocol: 'consumer' }))
    const r0 = script.hold('r0')
    broker.produce({ topic: 'prj', value: 'r0' })
    broker.produce({ topic: 'prj', value: 'r1' })
    await r0.started
    await broker.deliveredTo('prj', 2)

    broker.fireEvent('assignments', 'rejoin-g', { generationId: 2, assignments: [] })
    r0.release()
    await flush()

    expect(script.handled).toEqual(['r0'])
    expect(offsetsOf(broker, 'prj')).toEqual([])
  })

  it('handles a record of a partition the consumer protocol gave it later', async () => {
    const { broker } = await start('rejoin', k => k.consumer({ groupProtocol: 'consumer' }))
    broker.fireEvent('assignments', 'rejoin-g', { generationId: 1, assignments: [{ topic: 'prj', partitions: [0] }] })
    broker.streams[0]!.generation = 1
    broker.produce({ topic: 'prj', partition: 1, value: 'not-owned' })
    await broker.deliveredTo('prj', 1)
    await flush()
    expect(script.handled).toEqual([])

    broker.streams[0]!.generation = 2
    broker.fireEvent('assignments', 'rejoin-g', {
      generationId: 2,
      assignments: [{ topic: 'prj', partitions: [0, 1] }],
    })
    broker.produce({ topic: 'prj', partition: 1, value: 'gained' })

    expect((await broker.committedOn('prj', 1)).map(m => m.value)).toEqual(['gained'])
    expect(script.handled).toEqual(['gained'])
  })

  it('drops what it read of a partition before the consumer protocol took it away and gave it back', async () => {
    const { broker } = await start('rejoin', k => k.maxBuffered(1).consumer({ groupProtocol: 'consumer' }))
    const both = [{ topic: 'prj', partitions: [0, 1] }]
    const stream = broker.streams[0]!
    stream.generation = 1
    broker.fireEvent('assignments', 'rejoin-g', { generationId: 1, assignments: both })
    const kept = script.hold('kept-0')
    broker.produce({ topic: 'prj', partition: 1, value: 'kept-0' })
    await kept.started
    broker.produce({ topic: 'prj', partition: 1, value: 'kept-1' })
    await broker.deliveredTo('prj', 2)
    // The buffer is full: these wait in the stream while another consumer handles and commits both.
    broker.produce({ topic: 'prj', partition: 0, value: 'moved-0' })
    broker.produce({ topic: 'prj', partition: 0, value: 'moved-1' })

    broker.fireEvent('assignments', 'rejoin-g', { generationId: 1, assignments: [{ topic: 'prj', partitions: [1] }] })
    stream.generation = 3
    broker.fireEvent('assignments', 'rejoin-g', { generationId: 3, assignments: both })
    kept.release()
    broker.produce({ topic: 'prj', partition: 0, value: 'moved-2' })
    await broker.committedOn('prj', 3)

    expect(script.handled).toEqual(['kept-0', 'kept-1', 'moved-2'])
    expect(offsetsOf(broker, 'prj', 0)).toEqual([2n])
    expect(offsetsOf(broker, 'prj', 1)).toEqual([0n, 1n])
  })

  it('keeps the records it read through a rebalance reported with nothing assigned, before the join gives them back', async () => {
    const { broker } = await start('rejoin')
    broker.rejoin('rejoin-g', { generationId: 1, assignments: [{ topic: 'prj', partitions: [0] }] })
    const r0 = script.hold('r0')
    broker.produce({ topic: 'prj', value: 'r0' })
    broker.produce({ topic: 'prj', value: 'r1' })
    await r0.started
    await broker.deliveredTo('prj', 2)

    // A member the group dropped owns nothing until it joined again, and a rebalance may interrupt that join.
    broker.fireEvent('assignments', 'rejoin-g', { generationId: 2, assignments: [] })
    broker.rejoin('rejoin-g', { generationId: 3, assignments: [{ topic: 'prj', partitions: [0] }] })
    r0.release()
    await flush()

    expect(script.handled).toEqual(['r0', 'r1'])
    expect(offsetsOf(broker, 'prj')).toEqual([0n, 1n])
  })

  it('goes on with a partition kept through the first round of a cooperative rebalance', async () => {
    const { broker } = await start('rejoin')
    const both = [{ topic: 'prj', partitions: [0, 1] }]
    broker.rejoin('rejoin-g', { generationId: 1, assignments: both })
    const r0 = script.hold('r0')
    broker.produce({ topic: 'prj', value: 'r0' })
    broker.produce({ topic: 'prj', value: 'r1' })
    await r0.started
    await broker.deliveredTo('prj', 2)

    broker.fireEvent('assignments', 'rejoin-g', { generationId: 2, assignments: [{ topic: 'prj', partitions: [0] }] })
    r0.release()
    await flush()

    expect(script.handled).toEqual(['r0', 'r1'])
    expect(offsetsOf(broker, 'prj')).toEqual([0n, 1n])
  })

  it('stops handling a partition a join without a generation id revokes', async () => {
    const { broker } = await start('no-generation')
    const r0 = script.hold('r0')

    broker.produce({ topic: 'png', value: 'r0' })
    await r0.started
    broker.produce({ topic: 'png', value: 'r1' })
    await broker.deliveredTo('png', 2)
    broker.rejoin('no-generation-g', { assignments: [{ topic: 'png', partitions: [1] }] })
    r0.release()
    await script.until(() => true, 1)
    broker.produce({ topic: 'png', value: 'r2' })
    await broker.deliveredTo('png', 3)
    await flush()

    expect(script.handled).toEqual(['r0'])
    expect(offsetsOf(broker, 'png')).toEqual([])
  })

  it('keeps counting recovery failures across a join that keeps the partition', async () => {
    const { broker, errors, errored } = await start('kept-count', k =>
      k.maxRecoveryFailures(2).recoverer(() => Promise.reject(new ErrBoom('down'))),
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    script.fail('x', () => new ErrFatal('poison'))

    // The first delivery's recovery fails once; the replay is held while a join keeps the partition.
    broker.produce({ topic: 'pkc', value: 'x' })
    await errored
    const replay = script.hold('x')
    await vi.advanceTimersByTimeAsync(1000)
    await replay.started
    broker.rejoin('kept-count-g', { generationId: 2, assignments: [{ topic: 'pkc', partitions: [0] }] })
    replay.release()

    // The replay's failed recovery is the second: it reaches the cap of two, so x is committed.
    expect((await broker.committedOn('pkc', 1)).map(m => m.offset)).toEqual([0n])
    expect(errors).toHaveLength(1)
  })

  it('applies a join that arrives before consume() returns', async () => {
    const gate = script.gate()
    const broker = new FakeBroker({
      consumeGate: (groupID, attempt) => (groupID === 'early-join-g' && attempt === 1 ? gate.promise : undefined),
    })
    const app = createApplication({ profiles: ['early-join'] }).install(
      KafkaWithClients(broker.clients(), k => k.brokers('b')),
    )
    apps.push(app)

    const running = app.run()
    await broker.consumesOf('early-join-g', 1)
    broker.rejoin('early-join-g', { generationId: 0, assignments: [{ topic: 'pej', partitions: [1] }] })
    gate.resolve()
    await running
    broker.produce({ topic: 'pej', partition: 0, value: 'p0' })
    broker.produce({ topic: 'pej', partition: 1, value: 'p1' })
    await script.until(value => value === 'p1', 1)
    await flush()

    expect(script.handled).toEqual(['p1'])
    expect(offsetsOf(broker, 'pej', 0)).toEqual([])
    expect(offsetsOf(broker, 'pej', 1)).toEqual([0n])
  })

  it('keeps a commit waiting for a slot when a join keeps its partition', async () => {
    const { broker } = await start('held-kept', k => k, { holdCommits: true })
    const p1 = script.hold('p1')

    broker.produce({ topic: 'phk', partition: 1, value: 'p1' })
    await p1.started
    for (let offset = 0; offset < 1024; offset++) {
      broker.produce({ topic: 'phk', partition: 0, value: `a${offset}` })
    }
    await script.until(value => value.startsWith('a'), 1024)
    await flush()
    expect(broker.heldCommits).toBe(1024)
    // p1 settles with every commit slot taken: its commit waits for a slot.
    p1.release()
    await script.until(value => value === 'p1', 1)
    await flush()
    broker.rejoin('held-kept-g', { generationId: 2, assignments: [{ topic: 'phk', partitions: [0, 1] }] })
    broker.releaseCommits()
    await flush()
    broker.releaseCommits()
    await flush()

    expect(offsetsOf(broker, 'phk', 1)).toEqual([0n])
  })

  it('starts no handler a custom strategy invokes after a join revoked the partition', async () => {
    const dispatched = Promise.withResolvers<void>()
    const held = script.gate()
    const strategy: RetryStrategy = {
      topics: () => [],
      async dispatch(delivery) {
        dispatched.resolve()
        await held.promise
        await delivery.invoke()
        await delivery.commitSuccess()
      },
    }
    const { broker } = await start('late-invoke', k => k.retryStrategy(strategy))

    broker.produce({ topic: 'pli', value: 'x' })
    await dispatched.promise
    broker.rejoin('late-invoke-g', { generationId: 2, assignments: [{ topic: 'pli', partitions: [1] }] })
    held.resolve()
    await flush()
    await flush()

    expect(script.handled).toEqual([])
    expect(offsetsOf(broker, 'pli')).toEqual([])
  })

  it('forgets the recovery count of a record no longer read, and keeps the count of the one failing now', async () => {
    const { broker, engine, errors, errored } = await start('evict', k =>
      k
        .ackMode('auto')
        .concurrency(1)
        .maxRecoveryFailures(2)
        .recoverer(() => Promise.reject(new ErrBoom('down'))),
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    script.fail('a', () => new ErrFatal('poison'))
    script.fail('b', () => new ErrFatal('poison'))
    script.ackBeforeFail('a')

    // a commits through its ack, then its recovery fails once: the reopen replays from b.
    broker.produce({ topic: 'pev', value: 'a' })
    broker.produce({ topic: 'pev', value: 'b' })
    await errored
    const second = Promise.withResolvers<void>()
    engine.on('error', () => second.resolve())
    await vi.advanceTimersByTimeAsync(1000)
    await broker.consumesOf('evict-g', 2)
    // b's first failed recovery drops the count of a, which is no longer read.
    await second.promise
    await vi.advanceTimersByTimeAsync(2000)
    await broker.consumesOf('evict-g', 3)
    // b's second failed recovery reaches the cap of two: b counts as recovered and the session goes on.
    await script.until(value => value === 'b', 2)
    broker.produce({ topic: 'pev', value: 'c' })
    await script.until(value => value === 'c', 1)

    expect(script.handled).toEqual(['a', 'b', 'b', 'c'])
    expect(errors).toHaveLength(2)
  })

  it('ignores a commit the broker rejects and keeps consuming', async () => {
    const { broker, engine, errors } = await start('commit-refused', k => k, {
      commitError: message => (message.value === 'r0' ? new ErrBoom('refused') : undefined),
    })

    broker.produce({ topic: 'pcr', value: 'r0' })
    broker.produce({ topic: 'pcr', value: 'r1' })
    await broker.committedOn('pcr', 1)
    await flush()

    expect(script.handled).toEqual(['r0', 'r1'])
    expect(offsetsOf(broker, 'pcr')).toEqual([1n])
    expect(errors).toEqual([])
    expect(engine.status()).toBe('running')
  })

  it('rejects ctx.ack() under auto with the error of the commit the broker rejects', async () => {
    const { broker, errors } = await start('ack-refused', k => k.ackMode('auto'), {
      commitError: () => new ErrBoom('refused'),
    })
    script.leaveUnacked('a')

    broker.produce({ topic: 'pak', value: 'a' })
    await script.until(value => value === 'a', 1)
    await flush()
    await expect(script.saved.get('a')!.ack()).rejects.toThrow('refused')
    await flush()

    expect(errors).toEqual([])
    expect(offsetsOf(broker, 'pak')).toEqual([])
  })
})
