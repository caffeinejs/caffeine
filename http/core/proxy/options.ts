import type { Duration } from '@caffeinejs/std/duration'

import type { IContext } from '../../context.js'
import type { ProxyHeaders, ProxyResponse, ProxyTransport } from './transport.js'

/**
 * When and how often a failed attempt is sent again. A proxy with no `retry` makes one attempt.
 *
 * A request whose body is a stream is never sent twice, whatever is set here: the stream is spent by the first
 * attempt. Only a request with no body, or a body held in memory, is retried.
 */
export interface ProxyRetryOptions {
  /** The most attempts in all, the first one included. Default: `3`. A whole number above 0. */
  maxAttempts?: number
  /**
   * The request methods that are retried, in any case. Default: the safe ones, `GET`, `HEAD`, `OPTIONS`, `TRACE` and
   * `QUERY`. `PUT` and `DELETE` may be added. Any other method is refused: an upstream may have acted on a request whose
   * answer was lost, and would act on it twice.
   */
  methods?: readonly string[]
  /** The answers that are retried, by status, from 200 to 599. Default: `502`, `503` and `504`. */
  statuses?: readonly number[]
  /** The wait before the second attempt. Each further wait doubles it, within `maxDelay`. Default: `100 * Millisecond`. May be `0`. */
  backoff?: Duration
  /**
   * The longest wait between two attempts. Default: `5 * Second`.
   *
   * An answer whose `Retry-After` asks for longer is not retried: it goes to the client as it came.
   */
  maxDelay?: Duration
}

/**
 * Chooses the upstream of one attempt, from `upstreams`, the configured ones as written. The attempt goes to the one
 * returned.
 *
 * It can name no host the application did not configure: an answer outside `upstreams` is an `ErrConfiguration`.
 */
export type ProxyPick = (ctx: IContext, upstreams: readonly string[]) => string | Promise<string>

/** What a reverse proxy is created with. */
export interface ProxyOptions {
  /**
   * The upstream, an absolute `http:` or `https:` URL, or several. An upstream may carry a path, such as
   * `https://billing.internal/v2`, which every request is sent under. It carries no credentials, query or fragment.
   *
   * Which of several takes a request is `pick`'s call, round-robin unless set. A request is moved to another upstream
   * only by a retry.
   */
  upstream: string | readonly string[]
  /** Chooses the upstream of each attempt. Default: round-robin over `upstream`. */
  pick?: ProxyPick
  /** What sends the requests. Default: `httpTransport()`. A proxy closes only a transport it created itself. */
  transport?: ProxyTransport
  /**
   * How long one attempt waits for the head of the upstream's answer. Default: `30 * Second`.
   *
   * It restarts with each chunk of the upload taken, so a long upload is not cut while it makes progress.
   */
  timeout?: Duration
  /**
   * How long the answer's body may wait for its next chunk before the request fails with a gateway timeout. Default:
   * `5 * Minute`. `false` waits without limit.
   *
   * It only counts while the client is ready for more: a client that reads slowly does not trip it.
   */
  idleTimeout?: Duration | false
  /** Retries of a failed attempt. Unset, one attempt is made. */
  retry?: ProxyRetryOptions
  /**
   * What happens to the forwarding headers the client sent: `Forwarded`, `X-Real-IP` and `X-Forwarded-*`. Default:
   * `'replace'`.
   *
   * - `'replace'` drops them and writes three: `X-Forwarded-For` from the address of the peer, and `X-Forwarded-Host` and
   *   `X-Forwarded-Proto` from `ctx.req.host` and `ctx.req.protocol`, which believe a peer the server's `trustProxy`
   *   trusts.
   * - `'append'` adds the peer to the `X-Forwarded-For` chain the client sent, and keeps its other forwarding
   *   headers, only when the server's `trustProxy` trusts the peer. From any other peer it acts as `'replace'`.
   * - `false` leaves them all as the client sent them, and adds none.
   */
  forwarded?: 'replace' | 'append' | false
  /**
   * The pseudonym this proxy adds to the `Via` header of the upstream request. Default: `false`, which adds none. The HTTP
   * version beside it is the client's on Node, and `1.1` on a runtime that does not tell it, such as Bun.
   *
   * An upstream may treat a request that carries `Via` differently: nginx compresses no answer to one unless its
   * `gzip_proxied` says so.
   */
  via?: string | false
  /** Sends the client's `Host` to the upstream, not the upstream's own. Default: `false`. */
  preserveHost?: boolean
  /**
   * Changes the headers of the request sent to the upstream, after the proxy has filtered them. The names are
   * lower-case. What it returns is filtered again for connection and framing fields, and `host` is set when it is
   * missing.
   */
  rewriteRequestHeaders?: (headers: ProxyHeaders, ctx: IContext) => ProxyHeaders | Promise<ProxyHeaders>
  /**
   * Changes the upstream's answer before it is sent to the client. The proxy does not decode the body: a hook that
   * decodes it must remove `content-encoding` from `headers` itself.
   *
   * A hook that returns another body loses `content-length`, the one it returns included: the new body goes out with no
   * length. The upstream's own body is let go of once the new one ends.
   */
  rewriteResponse?: (response: ProxyResponse, ctx: IContext) => ProxyResponse | Promise<ProxyResponse>
}

/** What one `forward(...)` call sets over the proxy's options and the client's request. */
export interface ForwardOptions {
  /**
   * The path sent to the upstream, under its base path. Default: the request's path, without the application's
   * base path, as received but for the characters a URL path cannot hold, which go out escaped.
   *
   * A path written as a string is sent as written. A route parameter belongs in the segment-list form, such as
   * `['v2', 'invoices', id]`, which encodes each segment: a `/` in a parameter, written in a string, would otherwise
   * reach another endpoint of the upstream. A path that could lead out of the upstream's base path is refused with a
   * 400.
   */
  path?: string | readonly string[]
  /** The query sent. Default: the request's, with quotes and angle brackets escaped. `''` sends none. */
  query?: string | URLSearchParams | Record<string, string>
  /** The method sent, in any case. Default: the request's. */
  method?: string
  /** Headers laid over the request's. `undefined` removes one. */
  headers?: Record<string, string | string[] | undefined>
  /**
   * The body sent, in place of the request's. `null` sends none. The request's `content-*` headers are dropped with its
   * body: name the new one's type in `headers`.
   */
  body?: string | Uint8Array | ReadableStream<Uint8Array> | null
  /** In place of the proxy's `timeout`. */
  timeout?: Duration
  /** In place of the proxy's `retry`, as a whole. `false` turns the proxy's retries off for this call. */
  retry?: ProxyRetryOptions | false
  /** In place of the proxy's `rewriteResponse`. */
  rewriteResponse?: NonNullable<ProxyOptions['rewriteResponse']>
}
