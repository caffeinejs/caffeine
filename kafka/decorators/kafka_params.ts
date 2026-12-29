import { $k, type KafkaPickers, type Picks } from '../consumer/pickers.js'
import { configureListener } from './registrar.js'

/**
 * Declares what a `@KafkaListener` method receives, one pick per argument. Without it, the method receives the whole
 * {@link KafkaMessage}, or the array of them on a batch listener.
 *
 * @example
 * ```ts
 * @KafkaListener({ topics: 'orders' })
 * @KafkaParams(k => [k.value(), k.key(), k.header('trace')])
 * onOrder(order: Order, key: string, trace: string) {}
 * ```
 */
export function KafkaParams(params: Picks): (target: Function, ctx: ClassMethodDecoratorContext) => void
export function KafkaParams(
  build: (k: KafkaPickers) => Picks,
): (target: Function, ctx: ClassMethodDecoratorContext) => void
export function KafkaParams(arg: Picks | ((k: KafkaPickers) => Picks)) {
  const params = typeof arg === 'function' ? arg($k) : arg

  return function (_target: Function, context: ClassMethodDecoratorContext): void {
    // Copied here: a list reused and changed for another class must not change this listener.
    const own = [...params]
    configureListener(context, builder => {
      builder.parameters(own)
    })
  }
}
