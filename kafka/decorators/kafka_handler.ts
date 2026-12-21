import { type Ctor, type InjectionsFor, Injectable, Label } from '@caffeinejs/di'

import { DEFAULT_INSTANCE, kHandler } from '../symbols.js'
import { registerHandler } from './registrar.js'

/** Options for {@link KafkaHandler}. */
export interface KafkaHandlerOptions {
  /** The named kafka instance this handler belongs to. Defaults to the unnamed default instance. */
  instance?: string
}

/**
 * Marks a class as a Kafka message handler. It is registered as an injectable DI component and belongs to one kafka
 * instance, whose `KafkaListenerContainer` calls its `@KafkaListener` methods. Plays the same role for Kafka that
 * `@Controller` plays for HTTP.
 *
 * Its lifetime is the one `@Lifetime` gives it, else the container's default. A transient one is refused at start-up with
 * `ErrKafkaInvalidHandlerLifetime`.
 *
 * A handler of `Scopes.REQUEST` needs a request scope open around each delivery, which `KafkaBuilder.wrap` can open.
 * Without one, the application starts and every record fails with `ErrOutOfScope`: a record that no retry topic,
 * dead-letter topic or recoverer takes is logged and skipped.
 *
 * ```ts
 * @KafkaHandler({ instance: 'orders' })
 * class OrdersConsumer {
 *   @KafkaListener({ topics: 'orders', groupID: 'orders-service' })
 *   onOrder(message: KafkaMessage) { ... }
 * }
 * ```
 */
export function KafkaHandler(
  options?: KafkaHandlerOptions,
): (target: Ctor<unknown, []>, context: ClassDecoratorContext) => void
/**
 * Marks a class as a Kafka message handler. It is registered as an injectable DI component and belongs to one kafka
 * instance, whose `KafkaListenerContainer` calls its `@KafkaListener` methods. Plays the same role for Kafka that
 * `@Controller` plays for HTTP.
 *
 * Its lifetime is the one `@Lifetime` gives it, else the container's default. A transient one is refused at start-up with
 * `ErrKafkaInvalidHandlerLifetime`.
 *
 * A handler of `Scopes.REQUEST` needs a request scope open around each delivery, which `KafkaBuilder.wrap` can open.
 * Without one, the application starts and every record fails with `ErrOutOfScope`: a record that no retry topic,
 * dead-letter topic or recoverer takes is logged and skipped.
 *
 * ```ts
 * @KafkaHandler([OrderRepository], { instance: 'orders' })
 * class OrdersConsumer {
 *   constructor(readonly repository: OrderRepository) {}
 *
 *   @KafkaListener({ topics: 'orders', groupID: 'orders-service' })
 *   onOrder(message: KafkaMessage) { ... }
 * }
 * ```
 *
 * @param dependencies - Constructor injections, in parameter order.
 */
export function KafkaHandler<A extends unknown[]>(
  dependencies: [...InjectionsFor<A>],
  options?: KafkaHandlerOptions,
): (target: Ctor<unknown, A>, context: ClassDecoratorContext) => void
export function KafkaHandler<A extends unknown[]>(
  dependenciesOrOptions: [...InjectionsFor<A>] | KafkaHandlerOptions = {},
  handlerOptions: KafkaHandlerOptions = {},
) {
  const dependencies = Array.isArray(dependenciesOrOptions) ? dependenciesOrOptions : undefined
  const options = Array.isArray(dependenciesOrOptions) ? handlerOptions : dependenciesOrOptions
  const instance = options.instance ?? DEFAULT_INSTANCE

  return function (target: Ctor<unknown, A>, context: ClassDecoratorContext): void {
    if (dependencies === undefined) {
      Injectable()(target as Ctor<unknown, []>, context)
    } else {
      Injectable(dependencies)(target, context)
    }
    Label(kHandler)(target, context)

    registerHandler(context.metadata, target, instance)
  }
}
