import type { APIParameterSpec } from './api_parameter_spec.js'

/** Binds an `AbortSignal` argument, which cancels the call beside its timeout. */
export function Signal(): APIParameterSpec {
  return {
    apply({ spec, index }) {
      spec.param({ kind: 'signal', index })
    },
  }
}
