import { ErrFetchyInvalidDecoratorTarget } from '../errors.js'
import type { MethodBuilder, SpecBuilder } from './registrar/builders.js'
import { configureClass, configureMethod } from './registrar/registrar.js'

/**
 * Builds a decorator for a class, an instance method or an instance field, which applies `configure` to what it sits
 * on.
 */
export function classOrMember(
  decoratorName: string,
  configure: (spec: SpecBuilder) => void,
): (
  // `unknown`: a class decorator gets the constructor, a method decorator the function and a field decorator
  // `undefined`, which `Function` would refuse.
  target: unknown,
  context: ClassDecoratorContext | ClassMethodDecoratorContext | ClassFieldDecoratorContext,
) => void {
  return function (
    _target: unknown,
    context: ClassDecoratorContext | ClassMethodDecoratorContext | ClassFieldDecoratorContext,
  ): void {
    if (context.kind === 'class') {
      configureClass(context, configure)
      return
    }

    if ((context.kind === 'method' || context.kind === 'field') && !context.static) {
      configureMethod(context, configure)
      return
    }

    throw new ErrFetchyInvalidDecoratorTarget(decoratorName, 'a class, an instance method, or an instance field')
  }
}

/**
 * Applies `configure` to the operation a member-only decorator sits on.
 *
 * @throws {@link ErrFetchyInvalidDecoratorTarget} on anything but an instance method or field.
 */
export function configureMember(
  decoratorName: string,
  context: ClassMethodDecoratorContext | ClassFieldDecoratorContext,
  configure: (spec: MethodBuilder) => void,
): MethodBuilder {
  if ((context.kind !== 'method' && context.kind !== 'field') || context.static) {
    throw new ErrFetchyInvalidDecoratorTarget(decoratorName, 'an instance method or field')
  }

  return configureMethod(context, configure)
}
