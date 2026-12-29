import type { APIParameterSpec } from './api_parameter_spec.js'

/**
 * Binds an argument to a `{key}` placeholder of the path, percent-encoded. The call fails when the argument is
 * `undefined` or `null`, or makes its path segment empty, `.` or `..`.
 */
export function Param(key: string): APIParameterSpec {
  return {
    apply({ spec, index }) {
      spec.param({ kind: 'path', key, index })
    },
  }
}
