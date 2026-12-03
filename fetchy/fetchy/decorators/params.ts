import { configureMember } from './decorator_util.js'
import type { APIParameterSpec } from './params/api_parameter_spec.js'

/**
 * Binds a method's arguments to request parts, in declaration order. TC39 has no parameter
 * decorators, so this single method decorator accepts an ordered array of parameter specs
 * (`Param`, `Query`, `QueryName`, `Header`, `Body`, `Field`, `Part`, `Signal`) instead.
 */
export function Params(specs: APIParameterSpec[]) {
  return function (_value: unknown, context: ClassMethodDecoratorContext | ClassFieldDecoratorContext): void {
    configureMember('Params', context, spec => {
      specs.forEach((s, index) => s.apply({ spec, index }))
    })
  }
}
