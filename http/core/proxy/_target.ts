import { ErrHTTPBadRequest } from '../error/http.js'
import { trimTrailingSlashes } from '../routing/paths.js'
import { pathEnd, pathFromAbsoluteURL, queryAfter } from '../server/context.js'
import { configurationError } from '../server/error.js'

/** A configured upstream, as requests are sent to it. */
export interface Upstream {
  /** As the application wrote it. */
  readonly text: string
  readonly origin: string
  /** What every path is put under: `''`, or a path with no trailing `/`. */
  readonly basePath: string
}

/**
 * Reads the URL of an upstream.
 *
 * @throws ErrConfiguration for anything but an absolute `http:` or `https:` URL, one carrying credentials, a query or a
 * fragment, and one whose path a request's path would be refused for.
 */
export function parseUpstream(text: string): Upstream {
  const url = typeof text === 'string' && URL.canParse(text) ? new URL(text) : undefined
  if (url === undefined || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
    // Not shown: what could not be read may hold credentials.
    throw configurationError(
      'Cannot create the proxy: an upstream is not an absolute http or https URL',
      'Write the upstream with its scheme, such as "https://billing.internal"',
    )
  }

  if (url.username !== '' || url.password !== '') {
    throw configurationError(
      `Cannot create the proxy: the upstream "${url.host}" carries credentials in its URL`,
      'Take the credentials out of the URL and set the Authorization header in rewriteRequestHeaders',
    )
  }

  if (/[?#]/.test(text)) {
    throw configurationError(
      `Cannot create the proxy: the upstream "${url.origin}" carries a query or a fragment`,
      'Write the upstream as an origin and a path only, such as "https://billing.internal/v2"',
    )
  }

  // Read from the text: the parser has already resolved the dot segments of the URL.
  const afterScheme = text.slice(text.indexOf(':') + 1).replace(/^[/\\]+/, '')
  const pathStart = afterScheme.search(/[/\\]/)
  if (pathStart !== -1 && pathProblem(afterScheme.slice(pathStart).trimEnd()) !== undefined) {
    throw configurationError(
      `Cannot create the proxy: the path of the upstream "${url.origin}" holds a dot segment, a backslash, a control character or a malformed escape`,
      'Write the path out in full, such as "https://billing.internal/v2"',
    )
  }

  return { text, origin: url.origin, basePath: trimTrailingSlashes(url.pathname) }
}

/**
 * The path and the query of a request target, both still encoded, and neither its `?` nor a fragment.
 *
 * @throws ErrHTTPBadRequest for a target that names no path.
 */
export function requestTarget(url: string): { readonly path: string; readonly query: string } {
  const end = pathEnd(url)
  const written = url.slice(0, end)
  const path = written.startsWith('/') ? written : pathFromAbsoluteURL(written)
  if (path?.startsWith('/') !== true) {
    throw new ErrHTTPBadRequest('Cannot forward the request: its target names no path')
  }

  return { path, query: queryAfter(url, end) }
}

/**
 * `path` without its first `count` segments, rooted. It counts the segments as they were sent: an escape is decoded
 * nowhere, so what is left is what the client wrote.
 */
export function stripSegments(path: string, count: number): string {
  return `/${path
    .split('/')
    .slice(count + 1)
    .join('/')}`
}

/** The first `count` segments of `path`, as sent: what {@link stripSegments} leaves out. `''` for none. */
export function firstSegments(path: string, count: number): string {
  return path
    .split('/')
    .slice(0, count + 1)
    .join('/')
}

/**
 * The path of `segments`, each encoded, so that a `/` in one stays in it.
 *
 * @throws ErrHTTPBadRequest for an empty segment, `.` or `..`: a route parameter may hold any of them.
 * @throws ErrConfiguration for a segment that is not a string, such as a parameter the route does not have.
 */
export function joinSegments(segments: readonly string[]): string {
  return `/${segments
    .map(segment => {
      if (typeof segment !== 'string') {
        throw configurationError(
          'Cannot forward the request: a segment of its path is not a string',
          'Read each parameter by the name the route gives it, such as ctx.req.param("id") under "/invoices/:id"',
        )
      }
      if (segment === '' || segment === '.' || segment === '..') {
        throw refused('holds an empty or a dot segment')
      }
      try {
        return encodeURIComponent(segment)
      } catch {
        throw refused('is not valid text')
      }
    })
    .join('/')}`
}

/**
 * The URL `path` and `query` are sent to on `upstream`, always under its origin and its base path.
 *
 * @throws ErrHTTPBadRequest for a path that could lead out of the base path: one holding a dot segment however it is
 * encoded, a backslash, a control character, a malformed escape, or a `?` or a `#` of its own.
 * @throws ErrConfiguration for a path that does not start with `/`: the application wrote it.
 */
export function targetURL(upstream: Upstream, path: string, query: string): URL {
  if (!path.startsWith('/')) {
    throw configurationError(
      'Cannot forward the request: the path does not start with "/"',
      'Start the path with "/", such as "/v2/invoices"',
      'Pass the path as a list of segments, such as ["v2", "invoices", id]',
    )
  }

  const problem = pathProblem(path)
  if (problem !== undefined) {
    throw refused(problem)
  }

  const url = new URL(`${upstream.origin}${upstream.basePath}${path.replaceAll(' ', '%20')}`)
  // The setter takes one leading "?" for the delimiter: without it, one of the query's own would be lost.
  url.search = query === '' ? '' : `?${query}`
  // What the parser made of it is what is sent, so that is what is checked last.
  if (url.origin !== upstream.origin || !url.pathname.startsWith(`${upstream.basePath}/`)) {
    throw refused('leads outside the upstream')
  }
  return url
}

/**
 * Where `location`, an answer of `upstream` to the request to `url`, leads a client that reaches the base path of
 * `upstream` at `servedAt`. As it is when it leads anywhere else.
 */
export function mappedLocation(location: string, url: URL, upstream: Upstream, servedAt: string): string {
  const to = URL.canParse(location, url) ? new URL(location, url) : undefined
  if (to?.origin !== upstream.origin || !`${to.pathname}/`.startsWith(`${upstream.basePath}/`)) {
    return location
  }

  const path = `${servedAt}${to.pathname.slice(upstream.basePath.length)}` || '/'
  // Cut from the text, where an empty query or fragment still shows: a browser carries its own fragment over without one.
  const rest = to.href.slice(to.href.indexOf('/', to.protocol.length + 2) + to.pathname.length)
  // A browser reads a path that starts so as the name of another host.
  return /^\/[/\\]/.test(path) ? location : `${path}${rest}`
}

// Why `path` could reach what it does not name on an upstream that decodes or resolves it; `undefined` when it cannot.
function pathProblem(path: string): string | undefined {
  if (/[?#]/.test(path)) {
    return 'holds a "?" or a "#"'
  }

  let decoded: string
  try {
    decoded = decodeURIComponent(path)
  } catch {
    return 'holds a malformed escape'
  }

  // oxlint-disable-next-line no-control-regex -- control characters are what it looks for
  if (/[\x00-\x1f\x7f\\]/.test(decoded)) {
    return 'holds a backslash or a control character'
  }

  // An upstream may drop the parameters of a segment, `;v=1`, before it resolves the dots.
  const dots = decoded.split('/').some(segment => {
    const name = segment.split(';', 1)[0]!
    return name === '.' || name === '..'
  })
  return dots ? 'holds a dot segment' : undefined
}

function refused(problem: string): ErrHTTPBadRequest {
  return new ErrHTTPBadRequest(`Cannot forward the request: its path ${problem}`)
}
