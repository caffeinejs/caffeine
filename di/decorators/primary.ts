import { extendInjectableAttributes, extendMemberInjectableAttributes } from './registrar/index.js'
import { defineClassOrMemberDecorator } from './util/index.js'

/** Picks this component when several answer to the same key. */
export function Primary() {
  return defineClassOrMemberDecorator(
    (target, ctx) => extendInjectableAttributes(ctx.metadata, target, config => config.primary()),
    ctx => extendMemberInjectableAttributes(ctx.metadata, ctx.name!, config => config.primary()),
  )
}
