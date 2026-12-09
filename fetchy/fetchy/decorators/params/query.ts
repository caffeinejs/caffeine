import type { APIParameterSpec } from './api_parameter_spec.js'

/**
 * Marks an object that writes a whole query string for a keyless `Query()`. The method returns the query already
 * percent-encoded and without its leading `?`, such as `"filter[name]=ada&ids=1,2"`, and it is appended as written.
 * An empty string adds nothing. A result holding `#`, `"`, `'`, `<`, `>`, or any character other than `!` through `~`,
 * such as a space or a non-ASCII character, fails the call with `ErrFetchyInvalidArgument`.
 */
export const kQueryString: unique symbol = Symbol('@caffeinejs/fetchy:query-string')

/** An object a keyless `Query()` sends through {@link kQueryString}. */
export interface QueryString {
  [kQueryString](): string
}

/**
 * Binds an argument to the query string.
 *
 * With a key, the argument is one parameter. Its key and value are percent-encoded except for RFC 3986's unreserved
 * characters, `A-Z`, `a-z`, `0-9`, `-`, `.`, `_` and `~`: a space is sent as `%20`, a `+` as `%2B` and a `'` as `%27`.
 * Array values produce one `key=value` entry per element. `undefined` and `null`, alone or in an array, add no entry.
 *
 * Without a key, the argument is a whole query. The entries of a `Map` or a `URLSearchParams` are encoded as
 * `Query(key)` encodes a value. A {@link QueryString} writes its own query. `undefined` and `null` add nothing. Any
 * other value fails the call with `ErrFetchyInvalidArgument`.
 *
 * Entries follow any query string the operation's path writes, as in `@GET('/search?type=user')`, in the order of
 * `@Params([...])`.
 *
 * A `Date` is sent as its ISO 8601 text, as `toISOString()` writes it. An invalid one fails the call with
 * `ErrFetchyInvalidArgument`.
 *
 * An argument holding a lone surrogate, which a URL cannot carry, fails the call with `ErrFetchyInvalidArgument`.
 */
export function Query(key?: string): APIParameterSpec {
  return {
    apply({ spec, index }) {
      spec.param(key === undefined ? { kind: 'query-map', index } : { kind: 'query', key, index })
    },
  }
}
