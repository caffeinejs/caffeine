import { CaffeineIoC, Profile } from '@caffeinejs/di'
import { describe, expect, it } from 'vitest'

import { Keys } from '../symbols.js'
import { KafkaHandler } from './kafka_handler.js'
import { KafkaListener } from './kafka_listener.js'

describe('@KafkaHandler', () => {
  it('labels the class for discovery and tags it with the default instance', async () => {
    @KafkaHandler()
    class LabelledConsumer {
      @KafkaListener({ topic: 't' })
      on() {}
    }

    const container = new CaffeineIoC()
    await container.compile()
    const discovered = container.getBindingsByLabel(Keys.KAFKA_HANDLER)
    const found = discovered.find(d => d.binding.type === LabelledConsumer)
    expect(found).toBeDefined()
    expect(found!.binding.tags.get(Keys.KAFKA_INSTANCE)).toBe('default')
  })

  it('tags the class with an explicit instance name', async () => {
    @KafkaHandler({ instance: 'orders' })
    class OrdersScoped {
      @KafkaListener({ topic: 't' })
      on() {}
    }

    const container = new CaffeineIoC()
    await container.compile()
    const found = container.getBindingsByLabel(Keys.KAFKA_HANDLER).find(d => d.binding.type === OrdersScoped)
    expect(found!.binding.tags.get(Keys.KAFKA_INSTANCE)).toBe('orders')
  })
})

// `@KafkaHandler` classes register globally like `@Controller`. `@Profile` is the built-in way to scope which
// handlers a given application actually wires — no kafka-specific mechanism needed.
@KafkaHandler()
@Profile('kafka')
class ProfiledConsumer {
  @KafkaListener({ topic: 't' })
  on(): void {}
}

async function isWired(container: CaffeineIoC): Promise<boolean> {
  await container.compile()

  return container.getBindingsByLabel(Keys.KAFKA_HANDLER).some(d => d.binding.type === ProfiledConsumer)
}

describe('@KafkaHandler + @Profile', () => {
  it('does not wire a profiled handler when the profile is inactive', async () => {
    expect(await isWired(new CaffeineIoC())).toBe(false)
  })

  it('wires a profiled handler when the profile is active', async () => {
    expect(await isWired(new CaffeineIoC({ profiles: ['kafka'] }))).toBe(true)
  })
})
