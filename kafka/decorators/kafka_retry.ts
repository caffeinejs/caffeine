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
 * Returns a listener's retry policy or strategy from the application's start-up configuration. It must be synchronous,
 * and what it throws fails start-up with `ErrKafkaListenerConfiguration`.
 */
export type KafkaRetryConfigurer<C = unknown> = (
  kit: Pick<FeatureConfigureKit<C>, 'config'>,
) => RetryPolicy | RetryStrategy

/**
 * Sets this listener's retry, over the instance's. A {@link RetryPolicy} retries in place; pass `retryTopics(...)` to
 * retry through topics of their own.
 *
 * @example
 * ```ts
 * @KafkaRetry<AppConfig>(({ config }) => retryTopics(config.retry))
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
