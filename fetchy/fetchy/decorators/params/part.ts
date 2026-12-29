import type { APIParameterSpec } from './api_parameter_spec.js'

/**
 * Binds an argument to a part of a `multipart/form-data` body: a string, number, boolean, bigint, `Blob` or `File`, or
 * an array of them. Requires `@Multipart()` on the same method or class.
 */
export function Part(name: string): APIParameterSpec {
  return {
    apply({ spec, index }) {
      spec.param({ kind: 'part', key: name, index })
    },
  }
}
