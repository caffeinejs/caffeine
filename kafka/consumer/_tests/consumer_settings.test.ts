import { createApplication } from '@caffeinejs/application'
import { Profile } from '@caffeinejs/di'
import { Millisecond, Minute, Second } from '@caffeinejs/std/duration'
import { describe, expect, it } from 'vitest'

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
})
