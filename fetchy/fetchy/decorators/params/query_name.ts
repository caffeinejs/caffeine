import type { APIParameterSpec } from './api_parameter_spec.js'

/**
 * Binds an argument as a value-less query fragment (e.g. `?flag` instead of `?flag=value`).
 *
 * Encoded as `Query(key)` encodes a value. A `Date` is sent as its ISO 8601 text.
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
