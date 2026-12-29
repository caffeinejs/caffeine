import type { FeatureConfigureKit } from '@caffeinejs/application'
import type { ConfigSnapshot } from '@caffeinejs/application/config'

import type { DeadLetterOptions } from '../retry/error_handling.js'
import { configureListener } from './registrar.js'

/**
 * Writes a listener's dead-letter options from the application's start-up configuration. It must be synchronous, and
 * what it throws fails start-up with `ErrKafkaListenerConfiguration`.
 */
export type KafkaDeadLetterConfigurer<C = unknown> = (
  options: DeadLetterOptions,
  kit: Pick<FeatureConfigureKit<C>, 'config'>,
) => void | undefined

/**
 * Publishes this listener's failed records to a dead-letter topic, over the instance's setting. The topic is
 * `${topic}-${groupID}.DLT` by default; create it yourself unless `retryTopics` declares it.
 *
 * @example
 * ```ts
 * @KafkaDeadLetter<AppConfig>((options, { config }) => {
 *   options.topic = () => config.topics.dead
 * })
 * ```
 */
export function KafkaDeadLetter<C = unknown>(options: DeadLetterOptions | KafkaDeadLetterConfigurer<C> = {}) {
  return function (_target: Function, context: ClassMethodDecoratorContext): void {
    configureListener(context, (builder, config) => {
      let own: DeadLetterOptions
      if (typeof options === 'function') {
        own = {}
        options(own, { config: config as ConfigSnapshot<C> })
      } else {
        own = options
      }
      builder.deadLetter(own)
    })
  }
}
