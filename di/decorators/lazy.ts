import { extendInjectableAttributes, extendMemberInjectableAttributes } from './registrar/index.js'
import { defineClassOrMemberDecorator } from './util/index.js'

/**
 * Builds the component on first use instead of during `init()`. Pass `false` to override the container's `lazy` option.
 */
export function Lazy(lazy = true) {
  return defineClassOrMemberDecorator(
    (target, ctx) => extendInjectableAttributes(ctx.metadata, target, config => config.lazy(lazy)),
    ctx => extendMemberInjectableAttributes(ctx.metadata, ctx.name!, config => config.lazy(lazy)),
  )
}
