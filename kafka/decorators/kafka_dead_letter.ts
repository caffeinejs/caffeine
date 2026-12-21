import type { FeatureConfigureKit } from '@caffeinejs/application'
import type { ConfigSnapshot } from '@caffeinejs/application/config'

import type { DeadLetterOptions } from '../retry/error_handling.js'
import { configureListener } from './registrar.js'

/**
 * Writes a listener's dead-letter options from the application configuration.
 *
 * It runs once per application, at start-up. `config` is the start-up snapshot: a later reload does not change
 * the listener. It must be synchronous. What it throws fails start-up with `ErrKafkaListenerConfiguration`.
 */
export type KafkaDeadLetterConfigurer<C = unknown> = (
  options: DeadLetterOptions,
  kit: Pick<FeatureConfigureKit<C>, 'config'>,
) => void | undefined

/**
 * Enables dead-letter recovery for this listener, overriding the instance default. With no options the failed
 * record is republished to `${topic}-${groupID}.DLT`.
 *
 * The builder's `deadLetter(...)` says when the topic must exist.
 *
 * ```ts
 * @KafkaListener({ topics: 'orders' })
 * @KafkaDeadLetter()
 * onOrder(order: Order) { ... }
 * ```
 *
 * Pass a function to take the options from the application configuration. The decorator does not know which
 * application it runs in, so name the configuration's type.
 *
 * ```ts
 * @KafkaListener({ topics: 'orders' })
 * @KafkaDeadLetter<AppConfig>((o, { config }) => {
 *   o.topic = () => config.topics.dead
 * })
 * onOrder(message: KafkaMessage<Order>) { ... }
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
