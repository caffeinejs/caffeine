import { notNil } from '../internal/util/assert/not_nil.js'
import { extendInjectableAttributes, extendMemberInjectableAttributes } from './registrar/index.js'
import { defineClassOrMemberDecorator } from './util/index.js'

/** Adds labels, which group components for `getBindingsByLabel` and `$i.labeled`. */
export function Label(label: symbol, ...labels: symbol[]) {
  notNil(label, `@${Label.name}(): parameter label is required.`)

  const lbls = [label, ...labels]

  return defineClassOrMemberDecorator(
    (target, ctx) => extendInjectableAttributes(ctx.metadata, target, config => config.labels(lbls)),
    ctx => extendMemberInjectableAttributes(ctx.metadata, ctx.name!, config => config.labels(lbls)),
  )
}
