import type { APIParameterSpec } from './api_parameter_spec.js'

/**
 * Binds an argument as the request body. `JSONRequestBodyConverter` converts it, unless `@FormURLEncoded()`,
 * `@Multipart()` or `@UseRequestBodyConverter()` sets another converter.
 */
export function Body(): APIParameterSpec {
  return {
    apply({ spec, index }) {
      spec.param({ kind: 'body', index })
    },
  }
}
