import { configureMember } from './decorator_util.js'

/**
 * Makes an operation take an `(error, response)` callback as its last argument instead of returning a promise. The
 * client needs a `CallbackCallAdapterFactory`, from `@caffeinejs/fetchy/callback`.
 */
export function Callback() {
  return function (_value: unknown, context: ClassMethodDecoratorContext | ClassFieldDecoratorContext): void {
    configureMember('Callback', context, spec => spec.callback(true))
  }
}
