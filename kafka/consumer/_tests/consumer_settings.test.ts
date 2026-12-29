import { createApplication } from '@caffeinejs/application'
import { Profile } from '@caffeinejs/di'
import { Millisecond, Minute, Second } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { FakeBroker, KafkaWithClients } from '../../broker.testkit.js'
import { KafkaHandler } from '../../decorators/kafka_handler.js'
import { KafkaListener } from '../../decorators/kafka_listener.js'
import { ErrKafkaInvalidDuration, ErrKafkaInvalidOption } from '../../errors.js'
import type { KafkaBuilder } from '../../kafka_builder.js'

// Every listener of an instance is planned and checked before any consumer opens, so each handler has its own profile
// and group: an invalid listener would otherwise fail the start of every other test.

@KafkaHandler()
@Profile('cs-over')
class OverInstance {
  @KafkaListener({
    topics: 'cs-over',
    groupID: 'cs-over',
    consumer: { fetchMaxWait: 900 * Millisecond, highWaterMark: 16 },
  })
  onRecord(): void {}
}

@KafkaHandler()
@Profile('cs-undefined')
class UndefinedKey {
  @KafkaListener({
    topics: 'cs-undefined',
    groupID: 'cs-undefined',
    consumer: { fetchMaxWait: undefined, highWaterMark: 16 },
  })
  onRecord(): void {}
}

@KafkaHandler()
@Profile('cs-falsy')
class FalsyValues {
  @KafkaListener({
    topics: 'cs-falsy',
    groupID: 'cs-falsy',
    consumer: { recoverFetchErrors: false, leaveGroupTimeout: 0 },
  })
  onRecord(): void {}
}

@KafkaHandler()
@Profile('cs-none')
class NoSettings {
  @KafkaListener({ topics: 'cs-none', groupID: 'cs-none' })
  onRecord(): void {}
}

@KafkaHandler()
@Profile('cs-retry')
class WithRetryTopic {
  @KafkaListener({
    topics: 'cs-retry',
    groupID: 'cs-retry',
    consumer: { fetchMaxWait: 900 * Millisecond, highWaterMark: 16 },
  })
  onRecord(): void {}
}

@KafkaHandler()
@Profile('cs-pair')
class Pair {
  @KafkaListener({ topics: 'cs-pair-own', groupID: 'cs-pair-own', consumer: { fetchMaxWait: 900 * Millisecond } })
  onOwn(): void {}

  @KafkaListener({ topics: 'cs-pair-plain', groupID: 'cs-pair-plain' })
  onPlain(): void {}
}

@KafkaHandler()
@Profile('cs-bad-buffer')
class BadBuffer {
  @KafkaListener({ topics: 'cs-bad-buffer', groupID: 'cs-bad-buffer', consumer: { highWaterMark: 0 } })
  onBadBuffer(): void {}
}

@KafkaHandler()
@Profile('cs-bad-timeouts')
class BadTimeouts {
  @KafkaListener({
    topics: 'cs-bad-timeouts',
    groupID: 'cs-bad-timeouts',
    consumer: { sessionTimeout: 10 * Second, rebalanceTimeout: 20 * Second },
  })
  onRecord(): void {}
}

// Two classes in one group on one topic, their methods named alike.
@KafkaHandler()
@Profile('cs-static')
class StaticA {
  @KafkaListener({ topics: 'cs-static', groupID: 'cs-static' })
  onRecord(): void {}
}

@KafkaHandler()
@Profile('cs-static')
class StaticB {
  @KafkaListener({ topics: 'cs-static', groupID: 'cs-static' })
  onRecord(): void {}
}

@KafkaHandler()
@Profile('cs-static-own')
class StaticOwn {
  @KafkaListener({ topics: 'cs-static-own', groupID: 'cs-static-own', consumer: { groupInstanceId: 'pod-0-a' } })
  onA(): void {}

  @KafkaListener({ topics: 'cs-static-own', groupID: 'cs-static-own', consumer: { groupInstanceId: 'pod-0-b' } })
  onB(): void {}
}

@KafkaHandler()
@Profile('cs-rejoin')
class RejoinPair {
  @KafkaListener({ topics: 'cs-rejoin-own', groupID: 'cs-rejoin-own', consumer: { groupLostRejoinDelay: 5 * Second } })
  onOwn(): void {}

  @KafkaListener({ topics: 'cs-rejoin-plain', groupID: 'cs-rejoin-plain' })
  onPlain(): void {}
}

@KafkaHandler()
@Profile('cs-protocol')
class ProtocolPair {
  @KafkaListener({ topics: 'cs-protocol-own', groupID: 'cs-protocol-own', consumer: { groupProtocol: 'consumer' } })
  onOwn(): void {}

  @KafkaListener({ topics: 'cs-protocol-plain', groupID: 'cs-protocol-plain' })
  onPlain(): void {}
}

// The second group is the one the engine reads the first listener's retry topic in.
@KafkaHandler()
@Profile('cs-static-retry')
class StaticRetry {
  @KafkaListener({ topics: 'cs-static-retry', groupID: 'cs-static-retry' })
  onRecord(): void {}

  @KafkaListener({ topics: 'cs-static-late', groupID: 'cs-static-retry.later' })
  onLate(): void {}
}

@KafkaHandler()
@Profile('cs-static-retry-reversed')
class StaticRetryReversed {
  @KafkaListener({ topics: 'cs-static-late', groupID: 'cs-static-retry.later' })
  onLate(): void {}

  @KafkaListener({ topics: 'cs-static-retry', groupID: 'cs-static-retry' })
  onRecord(): void {}
}

const instanceSettings = { fetchMaxWait: 100 * Millisecond, checkCrcs: true }

const settingsOf = (broker: FakeBroker, groupID: string) =>
  broker.created.filter(c => c.groupID === groupID).map(c => c.settings)

async function boot(profile: string, configure: (k: KafkaBuilder) => KafkaBuilder = k => k) {
  const broker = new FakeBroker()
  const app = createApplication({ profiles: [profile] }).install(
    KafkaWithClients(broker.clients(), k => configure(k.brokers('b').consumer(instanceSettings))),
  )
  await app.run()
  return { broker, app }
}

async function startError(profile: string, configure: (k: KafkaBuilder) => KafkaBuilder = k => k) {
  const broker = new FakeBroker()
  const app = createApplication({ profiles: [profile] }).install(
    KafkaWithClients(broker.clients(), k => configure(k.brokers('b'))),
  )
  try {
    await app.run()
  } catch (error) {
    return { broker, error: error as Error & { code?: string } }
  } finally {
    await app.close()
  }
  throw new Error(`run() resolved, but profile "${profile}" must fail the start`)
}

describe("a listener's consumer settings", () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it("creates a listener's consumer with its own settings over the instance's, key by key", async () => {
    const { broker, app } = await boot('cs-over')

    expect(settingsOf(broker, 'cs-over')).toEqual([
      { fetchMaxWait: 900 * Millisecond, checkCrcs: true, highWaterMark: 16 },
    ])

    await app.close()
  })

  it("keeps the instance's value for a key a listener sets to undefined", async () => {
    const { broker, app } = await boot('cs-undefined')

    expect(settingsOf(broker, 'cs-undefined')).toEqual([
      { fetchMaxWait: 100 * Millisecond, checkCrcs: true, highWaterMark: 16 },
    ])

    await app.close()
  })

  it('lets a listener turn off, or set to 0, what the instance sets', async () => {
    const { broker, app } = await boot('cs-falsy', k =>
      k.consumer({ recoverFetchErrors: true, leaveGroupTimeout: 5 * Second }),
    )

    expect(settingsOf(broker, 'cs-falsy')).toEqual([{ recoverFetchErrors: false, leaveGroupTimeout: 0 }])

    await app.close()
  })

  it("creates the consumer of a listener without settings with the instance's", async () => {
    const { broker, app } = await boot('cs-none')

    expect(settingsOf(broker, 'cs-none')).toEqual([{ fetchMaxWait: 100 * Millisecond, checkCrcs: true }])

    await app.close()
  })

  it("keeps one listener's settings off the other listeners of its instance", async () => {
    const { broker, app } = await boot('cs-pair')

    expect(settingsOf(broker, 'cs-pair-own')).toEqual([{ fetchMaxWait: 900 * Millisecond, checkCrcs: true }])
    expect(settingsOf(broker, 'cs-pair-plain')).toEqual([{ fetchMaxWait: 100 * Millisecond, checkCrcs: true }])

    await app.close()
  })

  it("creates a listener's retry-topic consumers with the listener's settings", async () => {
    const { broker, app } = await boot('cs-retry', k => k.retryTopics({ attempts: 2 }))

    const retryConsumers = broker.created.filter(c => c.groupID.startsWith('cs-retry.'))
    expect(retryConsumers).toHaveLength(1)
    expect(retryConsumers[0]?.settings).toEqual({ fetchMaxWait: 900 * Millisecond, checkCrcs: true, highWaterMark: 16 })

    await app.close()
  })

  it('has a rebalance wait for the commits of a listener, and not for those of its retry topics', async () => {
    const { broker, app } = await boot('cs-retry', k =>
      k.retryTopics({ attempts: 2 }).consumer({ sessionTimeout: 2 * Minute, waitForPendingCommitsOnRebalance: true }),
    )

    const own = settingsOf(broker, 'cs-retry')
    const retry = broker.created.filter(c => c.groupID.startsWith('cs-retry.')).map(c => c.settings)
    expect(own).toHaveLength(1)
    expect(own[0]?.waitForPendingCommitsOnRebalance).toBe(true)
    expect(retry).toHaveLength(1)
    expect(retry[0]?.waitForPendingCommitsOnRebalance).toBeUndefined()
    expect(retry[0]?.rebalanceTimeout).toBe(2 * Minute)

    await app.close()
  })

  it('fails start-up, naming the listener, when one of its settings is out of range', async () => {
    const { broker, error } = await startError('cs-bad-buffer')

    expect(error).toBeInstanceOf(ErrKafkaInvalidOption)
    expect(error.code).toBe('ERR_KAFKA_INVALID_OPTION')
    // The message is the only place the listener is named.
    expect(error.message).toContain('onBadBuffer')
    expect(broker.created).toEqual([])
  })

  it('fails start-up, naming the listener, when its settings break the group timeouts once merged', async () => {
    const { broker, error } = await startError('cs-bad-timeouts', k => k.consumer({ heartbeatInterval: 15 * Second }))

    expect(error).toBeInstanceOf(ErrKafkaInvalidDuration)
    expect(error.code).toBe('ERR_KAFKA_INVALID_DURATION')
    // The message is the only place the listener is named.
    expect(error.message).toContain('@KafkaListener "onRecord" consumer.')
    expect(broker.created).toEqual([])
  })

  it('fails start-up, naming both listeners, when two of one group have the same instance id', async () => {
    const { broker, error } = await startError('cs-static', k => k.consumer({ groupInstanceId: 'pod-0' }))

    expect(error).toBeInstanceOf(ErrKafkaInvalidOption)
    expect(error.code).toBe('ERR_KAFKA_INVALID_OPTION')
    // The message is the only place the listeners are named.
    expect(error.message).toContain(`${StaticA.name}.onRecord`)
    expect(error.message).toContain(`${StaticB.name}.onRecord`)
    expect(broker.created).toEqual([])
  })

  it.each([
    ['cs-static-retry', StaticRetry],
    ['cs-static-retry-reversed', StaticRetryReversed],
  ])(
    'fails start-up when a listener has the instance id of a retry consumer in its group (%s)',
    async (profile, handler) => {
      const namer = (source: string) => (source === 'cs-static-retry' ? 'later' : `${source}-later`)

      const { broker, error } = await startError(profile, k =>
        k.retryTopics({ attempts: 2 }, { topicNamer: namer }).consumer({ groupInstanceId: 'pod-0' }),
      )

      expect(error).toBeInstanceOf(ErrKafkaInvalidOption)
      // The message is the only place the listeners and the group are named.
      expect(error.message).toContain(`${handler.name}.onRecord`)
      expect(error.message).toContain(`${handler.name}.onLate`)
      expect(error.message).toContain('"cs-static-retry.later"')
      expect(broker.created).toEqual([])
    },
  )

  it('creates the consumers of a listener, retry topics included, with its instance id as written', async () => {
    const { broker, app } = await boot('cs-static-own', k =>
      k.retryTopics({ attempts: 2 }).consumer({ groupInstanceId: 'pod-0' }),
    )

    const idsOf = (retry: boolean) =>
      broker.created
        .filter(c => c.groupID.startsWith('cs-static-own.') === retry)
        .map(c => c.settings.groupInstanceId)
        .sort()
    expect(idsOf(false)).toEqual(['pod-0-a', 'pod-0-b'])
    expect(idsOf(true)).toEqual(['pod-0-a', 'pod-0-b'])

    await app.close()
  })

  it('lets listeners of different groups share an instance id', async () => {
    const { broker, app } = await boot('cs-pair', k => k.consumer({ groupInstanceId: 'pod-0' }))

    expect(broker.created.map(c => c.settings.groupInstanceId)).toEqual(['pod-0', 'pod-0'])

    await app.close()
  })

  it('reopens a failed consumer with the instance id it had, so it takes its membership back', async () => {
    const { broker, app } = await boot('cs-none', k => k.consumer({ groupInstanceId: 'pod-0' }))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    broker.failStream('cs-none', new Error('the stream broke'))
    await new Promise(resolve => setImmediate(resolve))
    await vi.advanceTimersByTimeAsync(1 * Second)
    await broker.consumesOf('cs-none', 2)

    expect(settingsOf(broker, 'cs-none').map(settings => settings.groupInstanceId)).toEqual(['pod-0', 'pod-0'])

    vi.useRealTimers()
    await app.close()
  })

  it('leaves only the listener that sets groupLostRejoinDelay to the library', async () => {
    const { broker, app } = await boot('cs-rejoin')

    broker.loseGroup('cs-rejoin-own', new Error('group lost'))
    broker.loseGroup('cs-rejoin-plain', new Error('group lost'))
    await new Promise(resolve => setImmediate(resolve))

    expect(broker.closed).toEqual(['cs-rejoin-plain'])

    await app.close()
  })

  it('reopens only the listener that sets the consumer protocol, whose lost membership no library rejoins', async () => {
    const { broker, app } = await boot('cs-protocol', k => k.consumer({ groupLostRejoinDelay: 5 * Second }))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    broker.loseGroup('cs-protocol-own', new Error('removed'))
    broker.loseGroup('cs-protocol-plain', new Error('group lost'))
    await new Promise(resolve => setImmediate(resolve))
    await vi.advanceTimersByTimeAsync(1 * Second)
    await broker.consumesOf('cs-protocol-own', 2)

    expect(broker.closed).toEqual(['cs-protocol-own'])
    const protocolsOf = (groupID: string) => settingsOf(broker, groupID).map(settings => settings.groupProtocol)
    expect(protocolsOf('cs-protocol-own')).toEqual(['consumer', 'consumer'])
    expect(protocolsOf('cs-protocol-plain')).toEqual([undefined])

    vi.useRealTimers()
    await app.close()
  })
})
