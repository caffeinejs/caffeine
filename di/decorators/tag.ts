import { notNil } from '../internal/util/assert/not_nil.js'
import { extendInjectableAttributes, extendMemberInjectableAttributes } from './registrar/index.js'
import { defineClassOrMemberDecorator } from './util/index.js'

/** Attaches metadata for tools and frameworks to read. */
export function Tag(key: symbol, value: unknown) {
  notNil(key, `@${Tag.name}(): parameter key is required.`)
  notNil(value, `@${Tag.name}(): parameter value is required.`)

  const tags = new Map([[key, value]])

  return defineClassOrMemberDecorator(
    (target, ctx) => extendInjectableAttributes(ctx.metadata, target, config => config.tags(tags)),
    ctx => extendMemberInjectableAttributes(ctx.metadata, ctx.name!, config => config.tags(tags)),
  )
}
