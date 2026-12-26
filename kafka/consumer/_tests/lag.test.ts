import { createApplication } from '@caffeinejs/application'
import { Profile } from '@caffeinejs/di'
import { Second } from '@caffeinejs/std/duration'
import { afterEach, describe, expect, it } from 'vitest'

import { deferred, FakeBroker, type FakeBrokerOptions, KafkaWithClients } from '../../broker.testkit.js'
import { KafkaHandler } from '../../decorators/kafka_handler.js'
import { KafkaListener } from '../../decorators/kafka_listener.js'
import { KafkaRetry } from '../../decorators/kafka_retry.js'
import type { KafkaBuilder } from '../../kafka_builder.js'
import { RecordingLogger } from '../../log.testkit.js'
import { retryTopics } from '../../retry/retry.js'
import { IKafkaListenerContainer } from '../../symbols.js'
import type { KafkaListenerContainer } from '../consumer.js'

// --- handlers (module scope; the profile of each test picks the ones it boots) ----------------------------------

@KafkaHandler()
@Profile('lg-one', 'lg-two')
class LagFirst {
  @KafkaListener({ topics: 'lg-t', groupID: 'lg-g' })
  on(): void {}
}

@KafkaHandler()
@Profile('lg-two')
class LagSecond {
  @KafkaListener({ topics: 'lg-u', groupID: 'lg-h' })
  on(): void {}
}

@KafkaHandler()
@Profile('lg-retry')
class LagRetried {
  @KafkaListener({ topics: 'lg-r', groupID: 'lg-rg' })
  @KafkaRetry(retryTopics({ attempts: 2 }))
  on(): void {}
}

// --- helpers ---------------------------------------------------------------------------------------------------

const running: Array<{ close(): Promise<void> }> = []

afterEach(async () => {
  for (const app of running.splice(0)) {
    await app.close()
  }
})

async function boot(
  profile: string,
  configure: (k: KafkaBuilder) => KafkaBuilder = k => k,
  options: FakeBrokerOptions = {},
) {
  const broker = new FakeBroker(options)
  const app = createApplication({ profiles: [profile], logger: new RecordingLogger() }).install(
    KafkaWithClients(broker.clients(), k => configure(k.brokers('b'))),
  )
  running.push(app)
  await app.run()
  return { broker, app }
}

// --- tests -----------------------------------------------------------------------------------------------------

describe('lag monitoring', () => {
  it('starts no monitoring without lagInterval', async () => {
    const { broker } = await boot('lg-one')

    expect(broker.consumes.map(call => call.groupID)).toEqual(['lg-g'])
    expect(broker.lagMonitors).toEqual([])
  })

  it('monitors every main consumer with its topics and the interval', async () => {
    const { broker } = await boot('lg-two', k => k.lagInterval(30 * Second))

    expect(broker.lagMonitors.toSorted((a, b) => a.groupID.localeCompare(b.groupID))).toEqual([
      { groupID: 'lg-g', topics: ['lg-t'], interval: 30 * Second },
      { groupID: 'lg-h', topics: ['lg-u'], interval: 30 * Second },
    ])
  })

  it('takes the interval from the configuration block', async () => {
    const { broker } = await boot('lg-one', k => k.config({ lagInterval: 5 * Second }))

    expect(broker.lagMonitors).toEqual([{ groupID: 'lg-g', topics: ['lg-t'], interval: 5 * Second }])
  })

  it('monitors no retry consumer', async () => {
    const { broker } = await boot('lg-retry', k => k.lagInterval(1 * Second))

    // The listener has a retry consumer of its own, and only the main one is monitored.
    expect(broker.consumes.map(call => call.groupID)).toHaveLength(2)
    expect(broker.lagMonitors).toEqual([{ groupID: 'lg-rg', topics: ['lg-r'], interval: 1 * Second }])
  })

  it('starts no monitoring for a consumer whose open finishes after the stop', async () => {
    const gate = deferred<void>()
    const broker = new FakeBroker({ consumeGate: groupID => (groupID === 'lg-g' ? gate.promise : undefined) })
    const app = createApplication({ profiles: ['lg-one'], logger: new RecordingLogger() }).install(
      KafkaWithClients(broker.clients(), k => k.brokers('b').lagInterval(30 * Second)),
    )
    running.push(app)
    const starting = app.run()
    await broker.consumesOf('lg-g', 1)
    const engine = app.container.get<KafkaListenerContainer>(IKafkaListenerContainer('default'))

    const stopping = engine.stop()
    gate.resolve()
    await stopping
    await starting

    expect(broker.lagMonitors).toEqual([])
    expect(engine.status()).toBe('stopped')
  })
})
