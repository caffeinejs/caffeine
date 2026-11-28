import { kQueryString, type QueryString } from './decorators/params/query.js'
import type { MethodSpec } from './decorators/registrar/index.js'
import {
  ErrFetchyInvalidPathArgument,
  ErrFetchyMissingPathArgument,
  invalidQueryArgument,
  malformedArgument,
} from './errors.js'
import { FetchyHeaders } from './headers.js'
import { isFormData, isFormDataLike } from './internal/form_data.js'
import type { ParamDescriptor, URLParamDescriptor } from './internal/param_descriptor.js'
import { FetchyRequest } from './request.js'
import { appendPart, JSONRequestBodyConverter, type RequestBodyConverter } from './request_body_converter.js'

const PLACEHOLDER = /\{(\w+)\}/g

// A path segment that sends a call to another path: nothing, a dot or two dots, written as such or as `%2e`. A URL
// parser drops a "." segment and resolves ".." against the segment before it, and many servers merge the slashes around
// an empty one.
const MOVING_SEGMENT = /^(?:\.|%2e){0,2}$/i

// What a written query cannot hold: a "#", which would end it; anything outside "!" to "~", which a transport drops,
// refuses or sends as raw bytes: fetch drops a newline, undici refuses a space; and `"`, `'`, `<` and `>`, which fetch
// percent-encodes and undici sends raw.
const UNSENDABLE_QUERY = /[^\x21\x24-\x26\x28-\x3b\x3d\x3f-\x7e]/

// The characters `encodeURIComponent` leaves alone that RFC 3986 does not count as unreserved. Of these, fetch's URL
// parser encodes `'` in a query and undici sends it raw.
const RESERVED_IN_QUERY = /[!'()*]/g

// The labels `fetch` gives these bodies when nothing names a content-type. Applied here so that every transport
// sends the same header, undici included.
const TEXT_PLAIN_UTF8 = 'text/plain;charset=UTF-8'
const FORM_URL_ENCODED_UTF8 = 'application/x-www-form-urlencoded;charset=UTF-8'

// A parameter the compiled path does not already place. `key` is ready to use as is: a query key is encoded and
// carries its `=`, a header name is lowercased.
interface CompiledParam {
  kind: Exclude<ParamDescriptor['kind'], 'path'>
  key: string
  index: number
}

function isURLParam(param: ParamDescriptor): param is URLParamDescriptor {
  return param.kind === 'path' || param.kind === 'query' || param.kind === 'query-map' || param.kind === 'query-name'
}

// A query key or value, percent-encoded so that only RFC 3986's unreserved characters stay as they are.
function encodeQuery(text: string): string {
  return encodeURIComponent(text).replace(RESERVED_IN_QUERY, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
}

// A query key, encoded and carrying its `=`.
function queryKey(key: string): string {
  return `${encodeQuery(key)}=`
}

function compileParam(param: Exclude<ParamDescriptor, { kind: 'path' }>): CompiledParam {
  switch (param.kind) {
    case 'query':
      return { kind: param.kind, key: queryKey(param.key), index: param.index }
    case 'header':
      return { kind: param.kind, key: param.key.toLowerCase(), index: param.index }
    case 'form-field':
    case 'part':
      return { kind: param.kind, key: param.key, index: param.index }
    default:
      return { kind: param.kind, key: '', index: param.index }
  }
}

/**
 * Builds a {@link FetchyRequest} from a method's metadata and its call arguments.
 *
 * @throws TypeError when `baseURL` is not empty and is not an absolute URL.
 */
export class RequestBuilder {
  // The path split around its placeholders: `segments[i]` precedes the argument at `slots[i]`, whose placeholder is
  // `slotKeys[i]` and sits in the query the path writes when `slotInQuery[i]`, and the last segment closes the path.
  private readonly segments: string[] = []
  private readonly slots: number[] = []
  private readonly slotKeys: string[] = []
  private readonly slotInQuery: boolean[] = []
  private readonly params: CompiledParam[] = []
  private readonly headers: Record<string, string> = {}
  private readonly bodyConverter: RequestBodyConverter
  private readonly origin: string = ''
  // What opens the query the parameters add: `?`, or `&` after a query the path writes, as in
  // `@GET('/search?type=user')`, and nothing after one it leaves open, as in `@GET('/search?')`.
  private readonly querySeparator: string

  constructor(
    baseURL: string,
    private readonly meta: MethodSpec,
  ) {
    // A base URL's own path, as in `https://api.test/v1`, prefixes every method's path.
    let segment = ''
    let last = 0

    if (baseURL) {
      const url = new URL(baseURL)
      this.origin = url.origin
      segment = url.pathname === '/' ? '' : url.pathname
    }

    // A query the path writes ends at its fragment, if it has one.
    const written = meta.path.split('#', 1)[0]
    const queryStart = written.indexOf('?')

    for (const match of meta.path.matchAll(PLACEHOLDER)) {
      // The client refuses a route with a placeholder no `@Param` fills before it builds any request.
      const param = meta.params.find(p => p.kind === 'path' && p.key === match[1])!

      this.segments.push(segment + meta.path.slice(last, match.index))
      this.slots.push(param.index)
      this.slotKeys.push(match[1])
      this.slotInQuery.push(queryStart !== -1 && match.index > queryStart && match.index < written.length)
      segment = ''
      last = match.index + match[0].length
    }

    this.segments.push(segment + meta.path.slice(last))

    // An operation that adds no path calls the base URL as written, and the root when that has no path either.
    if (this.slots.length === 0 && this.segments[0] === '') {
      this.segments[0] = '/'
    }

    this.querySeparator = queryStart === -1 ? '?' : /[?&]$/.test(written) ? '' : '&'

    for (const param of meta.params) {
      if (param.kind !== 'path') {
        this.params.push(compileParam(param))
      }
    }

    for (const [name, value] of meta.headers) {
      this.headers[name] = value
    }

    this.bodyConverter = meta.requestBodyConverter ?? JSONRequestBodyConverter
  }

  /**
   * @throws {@link ErrFetchyMissingPathArgument} when a path parameter's argument is `undefined` or `null`.
   * @throws {@link ErrFetchyInvalidPathArgument} when a path parameter's argument makes its segment empty, `"."` or
   * `".."`, alone or with the text around its placeholder.
   * @throws `ErrFetchyInvalidArgument` when a keyless Query() argument cannot be sent as a query, or a path or query
   * argument holds a lone surrogate.
   */
  toRequest(args: readonly unknown[]): FetchyRequest {
    let path = this.segments[0]
    // The arguments that may make such a segment, three numbers each: the slot, then where its text starts and ends.
    let suspects: number[] | undefined

    for (let i = 0; i < this.slots.length; i++) {
      const value = args[this.slots[i]]

      if (value === undefined || value === null) {
        throw new ErrFetchyMissingPathArgument(this.meta.httpMethod, this.meta.path, this.slotKeys[i], value)
      }

      const encoded = this.encode(value, this.slotInQuery[i] ? encodeQuery : encodeURIComponent, i)

      // `encodeURIComponent` leaves a dot alone and encodes `%`, so only these arguments can make such a segment.
      if (encoded.length < 3 && (encoded === '' || encoded === '.' || encoded === '..')) {
        suspects ??= []
        suspects.push(i, path.length, path.length + encoded.length)
      }

      path += encoded + this.segments[i + 1]
    }

    if (suspects !== undefined) {
      this.refuseMovingSegment(path, suspects)
    }

    let query = ''
    const headers = new FetchyHeaders(this.headers)
    let formFields: URLSearchParams | undefined
    let parts: FormData | undefined
    // `BodyInit` is a DOM-lib-only type name, unavailable in this package's `lib` set — `RequestInit`
    // (the standard Fetch API type) is available via `@types/node`'s ambient fetch globals, so its
    // own `body` member type is referenced directly here instead.
    let body: RequestInit['body'] = null
    let bodyValue: unknown
    let signal: AbortSignal | undefined

    for (const param of this.params) {
      const value = args[param.index]

      switch (param.kind) {
        case 'query':
          query = this.appendQueryEntry(query, param.key, value, param)
          break
        case 'query-map':
          query = this.appendQueryArgument(query, value, param)
          break
        case 'query-name':
          if (value !== undefined && value !== null) {
            query += `${query === '' ? '?' : '&'}${this.encode(value, encodeQuery, param)}`
          }
          break
        case 'header':
          if (value !== undefined && value !== null) {
            headers.append(param.key, String(value))
          }
          break
        case 'body':
          bodyValue = value
          body = this.bodyConverter.convert(value)
          break
        case 'form-field':
          formFields ??= new URLSearchParams()
          if (value !== undefined && value !== null) {
            formFields.append(param.key, String(value))
          }
          break
        case 'signal':
          signal = (value as AbortSignal | null | undefined) ?? undefined
          break
        // Last, and setting the body itself, so an operation without parts pays nothing for them.
        case 'part':
          parts ??= new FormData()
          appendPart(parts, param.key, value)
          body = parts
          break
      }
    }

    if (formFields) {
      body = formFields.toString()
    }

    // Labelled after every argument is applied, so a content-type the declaration or an argument set wins wherever it
    // sits. Without a label a JSON-stringified body reaches the server as `text/plain`, which a strict one answers
    // with 415.
    if (body !== null && body !== undefined) {
      // Except over a FormData, of any implementation: the transport labels it with the boundary it encodes it under, so
      // any type set here would name no boundary, and the server would find no part.
      if (typeof body === 'object' && (isFormData(body) || isFormDataLike(body))) {
        headers.delete('content-type')
      } else if (!headers.has('content-type')) {
        const mediaType =
          (bodyValue === undefined ? undefined : this.bodyConverter.contentType?.(bodyValue)) ??
          (typeof body === 'string'
            ? TEXT_PLAIN_UTF8
            : body instanceof URLSearchParams
              ? FORM_URL_ENCODED_UTF8
              : undefined)

        if (mediaType !== undefined) {
          headers.set('content-type', mediaType)
        }
      }
    }

    // undici cannot send a URLSearchParams, and fetch would only stringify it the same way.
    if (body instanceof URLSearchParams) {
      body = body.toString()
    }

    // The query was built to open the URL's. After a query the path writes, it continues that one instead.
    if (query !== '' && this.querySeparator !== '?') {
      query = this.querySeparator + query.slice(1)
    }

    // Ahead of a fragment the path writes, as in `@GET('/search?type=user#section')`: fetch sends nothing after a `#`.
    // Only the path can hold one: an argument's `#` is encoded.
    if (query !== '') {
      const fragment = path.indexOf('#')
      path = fragment === -1 ? path + query : path.slice(0, fragment) + query + path.slice(fragment)
    }

    return new FetchyRequest(this.meta.httpMethod, this.origin, path, headers, body, signal)
  }

  // `encode(text)` for an argument. encodeURIComponent throws a URIError for a lone surrogate, and only then.
  // `at` is the path slot a path argument fills, or the compiled parameter of a query argument: read only on failure, so
  // the happy path builds nothing for the error.
  private encode(value: unknown, encode: (text: string) => string, at: number | CompiledParam): string {
    const text = String(value)

    try {
      return encode(text)
    } catch (error) {
      if (error instanceof URIError) {
        const parameter: URLParamDescriptor =
          typeof at === 'number'
            ? { kind: 'path', key: this.slotKeys[at], index: this.slots[at] }
            : this.parameterOf(at)
        throw malformedArgument(this.meta.httpMethod, this.meta.path, parameter)
      }
      throw error
    }
  }

  // The parameter as an error names it. Read on the error path only, from the declaration, since `param.key` is encoded.
  private parameterOf(param: CompiledParam): URLParamDescriptor {
    return this.meta.params.find(
      (p): p is URLParamDescriptor => isURLParam(p) && p.index === param.index && p.kind === param.kind,
    )!
  }

  private appendQueryEntry(query: string, key: string, value: unknown, param: CompiledParam): string {
    if (value === undefined || value === null) {
      return query
    }

    if (Array.isArray(value)) {
      for (const element of value) {
        if (element !== undefined && element !== null) {
          query += `${query === '' ? '?' : '&'}${key}${this.encode(element, encodeQuery, param)}`
        }
      }
      return query
    }

    return `${query}${query === '' ? '?' : '&'}${key}${this.encode(value, encodeQuery, param)}`
  }

  // A keyless Query() argument: a whole query, appended after the entries before it.
  private appendQueryArgument(query: string, value: unknown, param: CompiledParam): string {
    if (value === undefined || value === null) {
      return query
    }

    if (typeof (value as Partial<QueryString>)[kQueryString] === 'function') {
      const result: unknown = (value as QueryString)[kQueryString]()

      if (typeof result !== 'string') {
        throw invalidQueryArgument(this.meta.httpMethod, this.meta.path, param.index, 'result', result)
      }

      if (UNSENDABLE_QUERY.test(result)) {
        const problem = result.includes('#') ? 'fragment' : 'unencoded'
        throw invalidQueryArgument(this.meta.httpMethod, this.meta.path, param.index, problem)
      }

      return result === '' ? query : `${query}${query === '' ? '?' : '&'}${result}`
    }

    if (value instanceof Map || value instanceof URLSearchParams) {
      for (const [key, entry] of value) {
        query = this.appendQueryEntry(query, this.encode(key, queryKey, param), entry, param)
      }

      return query
    }

    throw invalidQueryArgument(this.meta.httpMethod, this.meta.path, param.index, 'type', value)
  }

  // Reads the segment each suspect argument falls in, with the text the path writes around it, and refuses one that
  // would send the call to another path. An argument in a query the path writes, as in `/search?q={q}`, is no segment.
  private refuseMovingSegment(path: string, suspects: readonly number[]): void {
    const query = path.search(/[?#]/)
    const pathEnd = query === -1 ? path.length : query

    for (let k = 0; k < suspects.length; k += 3) {
      const start = suspects[k + 1]

      if (start > pathEnd) {
        continue
      }

      const next = path.indexOf('/', suspects[k + 2])
      const segment = path.slice(path.lastIndexOf('/', start - 1) + 1, next === -1 || next > pathEnd ? pathEnd : next)

      if (MOVING_SEGMENT.test(segment)) {
        throw new ErrFetchyInvalidPathArgument(
          this.meta.httpMethod,
          this.meta.path,
          this.slotKeys[suspects[k]],
          segment,
        )
      }
    }
  }
}
