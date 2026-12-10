import { newNoopLogger } from '@caffeinejs/application/logger'
import type { Container } from '@caffeinejs/di'
import { describe, expect, it } from 'vitest'

import { FakeBroker } from '../broker.testkit.js'
import { defaultDeserializers, defaultSerializers } from '../clients.js'
import { resolveConfig } from '../config.js'
import type { KafkaRuntime } from '../runtime.js'
import { KafkaTemplate } from '../template.js'
import { KafkaListenerContainer } from './consumer.js'

describe('KafkaListenerContainer', () => {
  it('stops without opening a consumer when it never started', async () => {
    const broker = new FakeBroker()
    const runtime: KafkaRuntime = {
      name: 'default',
      container: {} as Container,
      config: resolveConfig({ brokers: 'b' }, { serializers: defaultSerializers, deserializers: defaultDeserializers }),
      clients: broker.clients(),
      log: newNoopLogger(),
    }
    const engine = new KafkaListenerContainer(runtime, new KafkaTemplate(runtime))

    await engine.stop()

    expect(engine.status()).toBe('stopped')
    expect(broker.consumes).toEqual([])
    expect(broker.closed).toEqual([])
  })
})
