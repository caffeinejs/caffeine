import { extendInjectableAttributes, extendMemberInjectableAttributes } from './registrar/index.js'
import { defineClassOrMemberDecorator } from './util/index.js'

/** Leaves the component out of the container's post-processors. */
export function ByPassPostProcessors() {
  return defineClassOrMemberDecorator(
    (target, ctx) => extendInjectableAttributes(ctx.metadata, target, config => config.byPassPostProcessors()),
    ctx => extendMemberInjectableAttributes(ctx.metadata, ctx.name!, config => config.byPassPostProcessors()),
  )
}
