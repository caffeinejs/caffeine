import type { Factory, FactoryContext } from '../../../factory.js'
import type { ResolutionContext } from '../../../resolution_context.js'

export function keyedFactory<T>(factory: (ctx: FactoryContext) => T): Factory<T> {
  return (ctx: ResolutionContext): T => factory({ key: ctx.key })
}
