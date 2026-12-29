import type { APIParameterSpec } from './api_parameter_spec.js'

/** Binds an argument to a query entry that has no value, such as `?flag`. */
export function QueryName(): APIParameterSpec {
  return {
    apply({ spec, index }) {
      spec.param({ kind: 'query-name', index })
    },
  }
}
