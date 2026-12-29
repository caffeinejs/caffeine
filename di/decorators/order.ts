import { extendInjectableAttributes, extendMemberInjectableAttributes } from './registrar/index.js'
import { defineClassOrMemberDecorator } from './util/index.js'

/**
 * Sets the position in a sorted collection, such as `$i.ordered`, and among aspects: the lowest comes first, and a
 * component without an order last.
 */
export function Order(order: number) {
  return defineClassOrMemberDecorator(
    (target, ctx) => extendInjectableAttributes(ctx.metadata, target, config => config.order(order)),
    ctx => extendMemberInjectableAttributes(ctx.metadata, ctx.name!, config => config.order(order)),
  )
}
