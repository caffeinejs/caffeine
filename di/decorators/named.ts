import { notNil } from '../internal/util/assert/not_nil.js'
import { Identifier } from '../key.js'
import { extendInjectableAttributes, extendMemberInjectableAttributes } from './registrar/index.js'
import { defineClassOrMemberDecorator } from './util/index.js'

/**
 * Adds names the component also resolves by. Several components may share one: inject them all with `$i.allOf`, or mark
 * one `@Primary`.
 */
export function Named(name: Identifier, ...names: Identifier[]) {
  notNil(name, `@${Named.name} name parameter is required.`)

  const nms = [name, ...names]

  return defineClassOrMemberDecorator(
    (target, ctx) => extendInjectableAttributes(ctx.metadata, target, config => config.names(nms)),
    ctx => extendMemberInjectableAttributes(ctx.metadata, ctx.name!, config => config.names(nms)),
  )
}
