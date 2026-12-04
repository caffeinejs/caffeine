import type { LiteralGroupPath } from '../core/routing/programmatic/types.js'
import { configureRouteGroup } from './registrar/registrar.js'

export function Prefix<P extends string>(prefix: LiteralGroupPath<P>) {
  return function (target: Function, context: ClassDecoratorContext): void {
    configureRouteGroup(context, target, spec => spec.prefix(prefix))
  }
}
