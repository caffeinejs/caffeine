import { expectTypeOf } from 'vitest'

import { KafkaRetry, retryTopics, type RetryStrategy } from '../index.js'

/** The configuration `@KafkaRetry` reads in these tests, which only the type checker runs. */

interface AppConfig {
  retry: { attempts: number }
}

declare const strategy: RetryStrategy

class Orders {
  @KafkaRetry({ attempts: 3 })
  onPolicy(): void {}

  @KafkaRetry(strategy)
  onStrategy(): void {}

  @KafkaRetry<AppConfig>(({ config }) => ({ attempts: config.retry.attempts }))
  onPolicyCallback(): void {}

  @KafkaRetry<AppConfig>(({ config }) => retryTopics(config.retry))
  onStrategyCallback(): void {}

  // @ts-expect-error — a callback returns the policy or the strategy: nothing is written for it.
  @KafkaRetry<AppConfig>(() => undefined)
  onNothing(): void {}

  // @ts-expect-error — a callback is synchronous: nothing waits on a promise.
  @KafkaRetry<AppConfig>(async ({ config }) => ({ attempts: config.retry.attempts }))
  async onAsync(): Promise<void> {}

  // The callback is handed the configuration alone: not the container, nor the store.
  @KafkaRetry<AppConfig>(kit => {
    expectTypeOf<keyof typeof kit>().toEqualTypeOf<'config'>()
    return kit.config.retry
  })
  onKit(): void {}
}

void Orders
