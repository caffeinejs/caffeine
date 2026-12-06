import { configureMember } from './decorator_util.js'

/**
 * Opts a method (or field-declared operation) into Node-style callback invocation via
 * `CallbackCallAdapterFactory` (`@caffeinejs/fetchy/callback`) — the last call argument becomes an
 * `(error, response) => void` callback instead of the method returning a `Promise`.
 */
export function Callback() {
  return function (_value: unknown, context: ClassMethodDecoratorContext | ClassFieldDecoratorContext): void {
    configureMember('Callback', context, spec => spec.callback(true))
  }
}
