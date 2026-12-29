import type { RouteValidationSchema } from '../core/routing/spec.js'
import { configureRoute } from './registrar/registrar.js'

/** Declares the schemas of what a route accepts and of what it answers, by status. */
export function Schema<S extends RouteValidationSchema>(schema: S) {
  return function (_target: Function, context: ClassMemberDecoratorContext): void {
    configureRoute(context, spec => spec.schema(schema))
  }
}
