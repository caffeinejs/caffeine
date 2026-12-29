import { configureMember } from './decorator_util.js'
import type { APIParameterSpec } from './params/api_parameter_spec.js'

/**
 * Binds an operation's arguments to parts of the request, in order, with specs such as `Param('id')`, `Query('page')`
 * and `Body()`.
 */
export function Params(specs: APIParameterSpec[]) {
  return function (_value: unknown, context: ClassMethodDecoratorContext | ClassFieldDecoratorContext): void {
    configureMember('Params', context, spec => {
      specs.forEach((s, index) => s.apply({ spec, index }))
    })
  }
}
