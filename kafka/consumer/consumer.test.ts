import { newNoopLogger } from '@caffeinejs/application/logger'
import { describe, expect, it } from 'vitest'

import { FakeBroker } from '../broker.testkit.js'
import { defaultDeserializers, defaultSerializers } from '../clients.js'
import { resolveConfig } from '../config.js'
import type { KafkaRuntime } from '../runtime.js'
import { KafkaTemplate } from '../template.js'
import { KafkaListenerContainer } from './consumer.js'
import { Handlers } from './handlers.js'

describe('KafkaListenerContainer', () => {
  it('stops without opening a consumer when it never started', async () => {
    const broker = new FakeBroker()
    const runtime: KafkaRuntime = {
      name: 'default',
      config: resolveConfig({ brokers: 'b' }, { serializers: defaultSerializers, deserializers: defaultDeserializers }),
      clients: broker.clients(),
      log: newNoopLogger(),
    }
    const engine = new KafkaListenerContainer(
      runtime,
      new KafkaTemplate(runtime),
      new Handlers('default', {}, () => []),
    )

    await engine.stop()

    expect(engine.status()).toBe('stopped')
    expect(broker.consumes).toEqual([])
    expect(broker.closed).toEqual([])
  })
})
