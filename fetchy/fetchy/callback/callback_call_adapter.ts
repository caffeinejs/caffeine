import type { CallAdapter } from '../call_adapter.js'
import { ErrFetchyMissingCallbackArgument } from '../errors.js'

type Callback = (error: Error | null, response: unknown) => void

/** Calls the last argument of a call with `(error, response)` instead of returning a promise. */
export class CallbackCallAdapter implements CallAdapter<(...args: unknown[]) => void> {
  static readonly INSTANCE = new CallbackCallAdapter()

  adapt(invoker: (...args: unknown[]) => Promise<unknown>): (...args: unknown[]) => void {
    return (...args: unknown[]): void => {
      const callback = args[args.length - 1]

      if (typeof callback !== 'function') {
        throw new ErrFetchyMissingCallbackArgument()
      }

      invoker(...args).then(
        response => (callback as Callback)(null, response),
        error => (callback as Callback)(error, null),
      )
    }
  }
}
