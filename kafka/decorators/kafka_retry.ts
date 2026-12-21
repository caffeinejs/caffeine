import type { FeatureConfigureKit } from '@caffeinejs/application'
import type { ConfigSnapshot } from '@caffeinejs/application/config'

import type { RetryPolicy } from '../retry/error_handling.js'
import type { RetryStrategy } from '../retry/retry.js'
import { configureListener } from './registrar.js'

// A RetryStrategy has a `dispatch` method; a RetryPolicy is a plain `{ attempts, backoff? }` object.
function isStrategy(value: object): value is RetryStrategy {
  return typeof (value as RetryStrategy).dispatch === 'function'
}

/**
 * Returns a listener's retry policy or strategy from the application configuration.
 *
 * It runs once per application, at start-up. `config` is the start-up snapshot: a later reload does not change
 * the listener. It must be synchronous. What it throws fails start-up with `ErrKafkaListenerConfiguration`.
 */
export type KafkaRetryConfigurer<C = unknown> = (
  kit: Pick<FeatureConfigureKit<C>, 'config'>,
) => RetryPolicy | RetryStrategy

/**
 * Sets a per-listener retry policy or strategy, overriding the instance default from `.install(Kafka(k => k.retry(...)))`.
 * A {@link RetryPolicy} becomes blocking retry; pass a strategy (`retryTopics(...)` or a custom
 * one) for non-blocking retry on just this listener.
 *
 * ```ts
 * @KafkaListener({ topics: 'orders' })
 * @KafkaRetry({ attempts: 3, backoff: { type: 'exponential', delay: 500 * Millisecond } })   // blocking
 * onOrder(order: Order) { ... }
 *
 * @KafkaListener({ topics: 'emails' })
 * @KafkaRetry(retryTopics({ attempts: 4, backoff: { type: 'fixed', delay: 1 * Second } }))   // non-blocking
 * onEmail(email: Email) { ... }
 * ```
 *
 * Pass a function that returns the policy or the strategy from the application configuration. The decorator does not
 * know which application it runs in, so name the configuration's type.
 *
 * ```ts
 * @KafkaListener({ topics: 'orders' })
 * @KafkaRetry<AppConfig>(({ config }) => retryTopics(config.retry))
 * onOrder(message: KafkaMessage<Order>) { ... }
 * ```
 */
export function KafkaRetry<C = unknown>(policy: RetryPolicy | RetryStrategy | KafkaRetryConfigurer<C>) {
  return function (_target: Function, context: ClassMethodDecoratorContext): void {
    configureListener(context, (builder, config) => {
      const own =
        typeof policy === 'function' && !isStrategy(policy) ? policy({ config: config as ConfigSnapshot<C> }) : policy
      if (isStrategy(own)) {
        builder.retryStrategy(own)
      } else {
        builder.retry(own)
      }
    })
  }
}
