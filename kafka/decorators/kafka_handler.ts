import { type Ctor, type InjectionsFor, Injectable, Label, Lifetime, Scopes } from '@caffeinejs/di'

import { DEFAULT_INSTANCE, kHandler } from '../symbols.js'
import { registerHandler } from './registrar.js'

/** Options for {@link KafkaHandler}. */
export interface KafkaHandlerOptions {
  /** The named kafka instance this handler belongs to. Defaults to the unnamed default instance. */
  instance?: string
}

/**
 * Marks a class as a Kafka message handler. It is registered as an injectable DI component and belongs to one kafka
 * instance, whose `KafkaListenerContainer` calls its `@KafkaListener` methods. A handler is a singleton, whatever the
 * container's default scope: one object handles every record. Plays the same role for Kafka that `@Controller` plays for HTTP.
 *
 * ```ts
 * @KafkaHandler({ instance: 'orders' })
 * class OrdersConsumer {
 *   @KafkaListener({ topic: 'orders', groupId: 'orders-service' })
 *   onOrder(message: KafkaMessage) { ... }
 * }
 * ```
 */
export function KafkaHandler(
  options?: KafkaHandlerOptions,
): (target: Ctor<unknown, []>, context: ClassDecoratorContext) => void
/**
 * Marks a class as a Kafka message handler. It is registered as an injectable DI component and belongs to one kafka
 * instance, whose `KafkaListenerContainer` calls its `@KafkaListener` methods. A handler is a singleton, whatever the
 * container's default scope: one object handles every record. Plays the same role for Kafka that `@Controller` plays for HTTP.
 *
 * ```ts
 * @KafkaHandler([OrderRepository], { instance: 'orders' })
 * class OrdersConsumer {
 *   constructor(readonly repository: OrderRepository) {}
 *
 *   @KafkaListener({ topic: 'orders', groupId: 'orders-service' })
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
    Lifetime(Scopes.SINGLETON)(target, context)

    registerHandler(context.metadata, target, instance)
  }
}
