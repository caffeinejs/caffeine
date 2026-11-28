import type { APIParameterSpec } from './api_parameter_spec.js'

/**
 * Binds an argument as a value-less query fragment (e.g. `?flag` instead of `?flag=value`).
 *
 * Encoded as `Query(key)` encodes a value.
 *
 * An argument holding a lone surrogate, which a URL cannot carry, fails the call with `ErrFetchyInvalidArgument`.
 */
export function QueryName(): APIParameterSpec {
  return {
    apply({ spec, index }) {
      spec.param({ kind: 'query-name', index })
    },
  }
}
