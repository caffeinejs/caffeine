import { notNil } from '../internal/util/assert/not_nil.js'
import { NamedToken } from '../key.js'
import type { Scope } from '../scope.js'
import { extendInjectableAttributes, extendMemberInjectableAttributes } from './registrar/index.js'
import { defineClassOrMemberDecorator } from './util/index.js'

/** Sets the scope of the component. Register a custom one with `bindScope` before the container is constructed. */
export function Lifetime(scopeID: NamedToken<Scope>) {
  notNil(scopeID, `@${Lifetime.name}(): parameter scopeID is required.`)

  return defineClassOrMemberDecorator(
    (target, ctx) => extendInjectableAttributes(ctx.metadata, target, config => config.scope(scopeID)),
    ctx => extendMemberInjectableAttributes(ctx.metadata, ctx.name!, config => config.scope(scopeID)),
  )
}
