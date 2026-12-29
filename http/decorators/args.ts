import type { HTTPPickers, Picks } from '../core/routing/picker.js'
import { resolveParams } from './_params.js'
import { configureRoute } from './registrar/registrar.js'

/**
 * Declares how a route handler's arguments are picked from the request: a list of `$p` pickers, or a function that is
 * handed them and returns the list.
 */
export function Args(params: Picks): (target: Function, ctx: ClassMethodDecoratorContext) => void
export function Args(build: (p: HTTPPickers) => Picks): (target: Function, ctx: ClassMethodDecoratorContext) => void
export function Args(arg: Picks | ((p: HTTPPickers) => Picks)) {
  const params = resolveParams(arg)

  return function (_target: Function, context: ClassMethodDecoratorContext): void {
    configureRoute(context, spec => spec.parameters(params))
  }
}
