import type { APIParameterSpec } from './api_parameter_spec.js'

/**
 * Binds an `AbortSignal` argument, used to cancel the outgoing request. It combines with the operation's timeout:
 * whichever aborts first ends the call, with its reason.
 */
export function Signal(): APIParameterSpec {
  return {
    apply({ spec, index }) {
      spec.param({ kind: 'signal', index })
    },
  }
}
