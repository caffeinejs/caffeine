import { type Ctor, type InjectionsFor, Injectable, Label } from '@caffeinejs/di'

import { DEFAULT_INSTANCE, kHandler } from '../symbols.js'
import { registerHandler } from './registrar.js'

export interface KafkaHandlerOptions {
  /** The named kafka instance this handler belongs to. Defaults to the unnamed default instance. */
  instance?: string
}

/**
 * Marks a class whose `@KafkaListener` methods receive records, and registers it as an injectable component. A handler
 * of `Scopes.REQUEST` needs a request scope opened in `KafkaBuilder.wrap`: without one every record fails, and is
 * skipped when nothing recovers it.
 */
export function KafkaHandler(
  options?: KafkaHandlerOptions,
): (target: Ctor<unknown, []>, context: ClassDecoratorContext) => void
/**
 * Marks a class whose `@KafkaListener` methods receive records, and registers it as an injectable component. A handler
 * of `Scopes.REQUEST` needs a request scope opened in `KafkaBuilder.wrap`: without one every record fails, and is
 * skipped when nothing recovers it.
 *
 * @param dependencies - Constructor injections, in parameter order.
 *
 * @example
 * ```ts
 * @KafkaHandler([OrderRepository], { instance: 'orders' })
 * class OrdersConsumer {
 *   constructor(readonly repository: OrderRepository) {}
 * }
 * ```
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
