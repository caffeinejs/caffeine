import { expectTypeOf } from 'vitest'

import { KafkaDeadLetter } from '../index.js'

/**
 * What `@KafkaDeadLetter` takes when it reads the application configuration. Nothing at run time checks it, so
 * `npx tsc --build kafka/tsconfig.json` is the test.
 */

interface AppConfig {
  topics: { dead: string }
}

class Orders {
  @KafkaDeadLetter()
  onDefault(): void {}

  @KafkaDeadLetter({ topic: () => 'dead' })
  onOptions(): void {}

  @KafkaDeadLetter<AppConfig>((o, { config }) => {
    o.topic = () => config.topics.dead
  })
  onCallback(): void {}

  // @ts-expect-error — a callback is synchronous: nothing waits on a promise.
  @KafkaDeadLetter<AppConfig>(async (o, { config }) => {
    o.topic = () => config.topics.dead
  })
  async onAsync(): Promise<void> {}

  // The callback is handed the configuration alone: not the container, nor the store.
  @KafkaDeadLetter<AppConfig>((_options, kit) => {
    expectTypeOf<keyof typeof kit>().toEqualTypeOf<'config'>()
  })
  onKit(): void {}
}

void Orders
