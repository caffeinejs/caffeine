import { CaffeineIoC, Profile } from '@caffeinejs/di'
import { describe, expect, it } from 'vitest'

import { kHandler } from '../symbols.js'
import { KafkaHandler } from './kafka_handler.js'
import { KafkaListener } from './kafka_listener.js'
import { getHandlerInstance } from './registrar.js'

describe('@KafkaHandler', () => {
  it('puts a class that names no instance on the default one', () => {
    @KafkaHandler()
    class UnnamedConsumer {
      @KafkaListener({ topic: 't' })
      on() {}
    }

    expect(getHandlerInstance(UnnamedConsumer)).toBe('default')
  })

  it('puts a class on the instance it names', () => {
    @KafkaHandler({ instance: 'orders' })
    class OrdersConsumer {
      @KafkaListener({ topic: 't' })
      on() {}
    }

    expect(getHandlerInstance(OrdersConsumer)).toBe('orders')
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
  await container.init()

  return container.getManyOptional(kHandler).some(handler => handler instanceof ProfiledConsumer)
}

describe('@KafkaHandler + @Profile', () => {
  it('does not wire a profiled handler when the profile is inactive', async () => {
    expect(await isWired(new CaffeineIoC())).toBe(false)
  })

  it('wires a profiled handler when the profile is active', async () => {
    expect(await isWired(new CaffeineIoC({ profiles: ['kafka'] }))).toBe(true)
  })
})
