import type { APIParameterSpec } from './api_parameter_spec.js'

/**
 * The method of a {@link QueryString}. It returns a whole query, already percent-encoded and without its leading `?`.
 */
export const kQueryString: unique symbol = Symbol('@caffeinejs/fetchy:query-string')

/** An object a keyless `Query()` sends through {@link kQueryString}. */
export interface QueryString {
  [kQueryString](): string
}

/**
 * Binds an argument to the query parameter `key`, sent once for each element of an array. Without a key, the argument
 * is a whole query: a `Map`, a `URLSearchParams` or a {@link QueryString}.
 */
export function Query(key?: string): APIParameterSpec {
  return {
    apply({ spec, index }) {
      spec.param(key === undefined ? { kind: 'query-map', index } : { kind: 'query', key, index })
    },
  }
}
