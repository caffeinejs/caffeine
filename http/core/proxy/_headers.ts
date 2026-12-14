import { appendVary } from '../../vary.js'
import { coversCORS } from '../cors/cors.js'
import { connectionFields } from '../server/answer.js'
import { kDecodeBody, type Context } from '../server/context.js'
import type { ResolvedCall, ResolvedOptions } from './_options.js'
import type { ProxyHeaders } from './transport.js'

// What belongs to the client's message or to its exchange with this server, beside what describes its connection: the
// proxy writes its own `host` and framing, this server has answered `expect` already, and `proxy-authorization` is for
// the proxy the client meant (RFC 9110 §11.7.2).
const NOT_FORWARDED = new Set(['host', 'content-length', 'expect', 'http2-settings', 'proxy-authorization'])

/**
 * The headers of the request to `url`: the client's, without what its connection carried, then what the proxy says of
 * the client, then the call's own.
 *
 * What the client's `Connection` names is dropped first, so it can never name a field the proxy adds.
 */
export function requestHeaders(ctx: Context, options: ResolvedOptions, call: ResolvedCall, url: URL): ProxyHeaders {
  const headers = clientHeaders(ctx, call)
  forwardClient(ctx, options, headers)

  const hops = hopsLeft(ctx)
  if (hops !== undefined) {
    headers['max-forwards'] = String(hops - 1n)
  }

  if (options.via !== false) {
    const platform = ctx.platform
    const version = platform.name === 'node' ? platform.incoming.httpVersion : '1.1'
    const via = `${version} ${options.via}`
    headers.via = headers.via === undefined ? via : `${headers.via as string}, ${via}`
  }

  headers.host = options.preserveHost ? ctx.req.host : url.host

  for (const [key, value] of Object.entries(call.headers ?? {})) {
    const name = key.toLowerCase()
    if (value === undefined) {
      delete headers[name]
    } else {
      headers[name] = value
    }
  }

  return headers
}

/** How many more times the request may be forwarded; `undefined` when it sets no limit. */
export function hopsLeft(ctx: Context): bigint | undefined {
  const { method } = ctx.req
  // RFC 9110 §7.6.2: the field means nothing on any other method.
  const limit = method === 'OPTIONS' || method === 'TRACE' ? ctx.req.wireHeader('max-forwards') : undefined
  return limit !== undefined && /^\d+$/.test(limit) ? BigInt(limit) : undefined
}

/** The client's headers, without those of its connection, of its exchange with this server, or of a body not sent on. */
function clientHeaders(ctx: Context, call: ResolvedCall): ProxyHeaders {
  const headers: ProxyHeaders = Object.create(null)

  const isConnectionField = connectionFields({ get: name => ctx.req.wireHeader(name) ?? null })
  // A body `decompression()` decodes is sent on decoded, and one the call replaced is not what these describe.
  const decoded = ctx.req[kDecodeBody] !== undefined
  const replaced = call.body !== undefined
  // The names a cache withholds are not listed; the values are the client's, not what a schema made of them.
  for (const name of Object.keys(ctx.req.header())) {
    const value = ctx.req.wireHeader(name)
    if (
      value === undefined ||
      isConnectionField(name) ||
      NOT_FORWARDED.has(name) ||
      (decoded && name === 'content-encoding') ||
      (replaced && name.startsWith('content-'))
    ) {
      continue
    }
    headers[name] = value
  }

  return headers
}

/** Says who the client is and what it asked for, in place of what the request claims of it, or after it. */
function forwardClient(ctx: Context, options: ResolvedOptions, headers: ProxyHeaders): void {
  if (options.forwarded === false) {
    return
  }

  const peer = ctx.remoteAddress
  // Only a proxy the server trusts may speak for the clients behind it.
  if (options.forwarded === 'append' && ctx.req.peerTrusted) {
    const chain = headers['x-forwarded-for']
    if (peer !== undefined) {
      headers['x-forwarded-for'] = chain === undefined ? peer : `${chain as string}, ${peer}`
    }
    headers['x-forwarded-host'] ??= ctx.req.host
    headers['x-forwarded-proto'] ??= ctx.req.protocol
    return
  }

  for (const name of Object.keys(headers)) {
    if (name === 'forwarded' || name === 'x-real-ip' || name.startsWith('x-forwarded-')) {
      delete headers[name]
    }
  }

  if (peer !== undefined) {
    headers['x-forwarded-for'] = peer
  }
  headers['x-forwarded-host'] = ctx.req.host
  headers['x-forwarded-proto'] = ctx.req.protocol
}

/**
 * The headers as they go to the transport, whatever the application made of them: no field describing a connection,
 * the length of the body that is sent, and one `host`.
 */
export function finishHeaders(headers: ProxyHeaders, length: number | undefined, url: URL): ProxyHeaders {
  const finished = lowerCased(headers)
  dropConnectionFields(finished)

  delete finished['content-length']
  if (length !== undefined) {
    finished['content-length'] = String(length)
  }

  if (typeof finished.host !== 'string' || finished.host === '') {
    finished.host = url.host
  }
  return finished
}

/**
 * Writes the upstream's headers to the answer, over what hooks wrote there, but for `Set-Cookie` and `Vary`. `headers` is
 * by lower-case name, and loses the fields of the connection.
 */
export function writeResponseHeaders(ctx: Context, headers: ProxyHeaders): void {
  dropConnectionFields(headers)

  // Where `cors()` answers, the upstream has no say in who may read the answer. A request no route matched may be under
  // a server-wide one, which its options do not show.
  const ownCORS = ctx.route === undefined || coversCORS(ctx.options)

  for (const [name, value] of Object.entries(headers)) {
    if (ownCORS && name.startsWith('access-control-')) {
      continue
    }

    if (name === 'vary') {
      appendVary(
        ctx,
        joined(value)!
          .split(',')
          .map(field => field.trim())
          .filter(Boolean),
      )
      continue
    }

    const [first, ...rest] = Array.isArray(value) ? value : [value]
    if (first !== undefined) {
      ctx.header(name, first, { append: name === 'set-cookie' })
      for (const item of rest) {
        ctx.header(name, item, { append: true })
      }
    }
  }
}

export function lowerCased(headers: ProxyHeaders): ProxyHeaders {
  const lower: ProxyHeaders = Object.create(null)
  for (const [name, value] of Object.entries(headers)) {
    // A hook that removes a field by setting it to undefined, which its type does not let it do, has removed it.
    if (value !== undefined) {
      lower[name.toLowerCase()] = value
    }
  }
  return lower
}

function dropConnectionFields(headers: ProxyHeaders): void {
  const isConnectionField = connectionFields({ get: name => joined(headers[name]) })
  for (const name of Object.keys(headers)) {
    if (isConnectionField(name)) {
      delete headers[name]
    }
  }
}

function joined(value: string | string[] | undefined): string | null {
  if (value === undefined) {
    return null
  }
  return Array.isArray(value) ? value.join(', ') : value
}
