import type { IContext } from '../../context.js'
import { Responder, type ActionResult, type ResponderKit } from '../../response.js'
import type { Context } from '../server/context.js'
import { exchange, type Rotation } from './_exchange.js'
import { resolveCall, resolveOptions, type ResolvedCall, type ResolvedOptions } from './_options.js'
import type { ForwardOptions, ProxyOptions } from './options.js'

/** Forwards requests to the upstreams it was created with. */
export interface ReverseProxy {
  /**
   * The answer of an upstream to this request, to return from a handler or a `@Catch` handler.
   *
   * The request goes on as the client sent it, to the same path and query, unless `options` says otherwise: its method,
   * its body and its headers but for those that describe a connection. The answer comes back the same way, whatever its
   * status: an upstream's 404 or 500 is the answer, not a failure.
   *
   * A body is forwarded as it arrives, so the route leaves it unread with `.body('stream')`, and holds it to the route's
   * `bodyLimit`.
   *
   * It fails, through the application's error handlers, with an `ErrHTTPBadGateway` when no upstream answered, an
   * `ErrHTTPGatewayTimeout` when one did not in time, and an `ErrHTTPBadRequest` for a path that could reach outside the
   * upstream, or for a `GET` or a `HEAD` that declares a body. Once the answer has begun, a failure can only cut it.
   *
   * Over HTTP/2 a client may send a body no header declares. It is not sent on for a method that takes none, such as
   * `GET` or `HEAD`, nor from a route that parses its body. A request whose route has timed out is not forwarded: from a handler of that timeout, it fails
   * with the timeout's own error.
   *
   * @throws ErrConfiguration for an option that is not one, or whose value cannot be used.
   */
  forward(options?: ForwardOptions): Responder

  /** Closes the connections to the upstreams. A transport the proxy was given is left open, for its owner to close. */
  close(): Promise<void>
}

/**
 * Creates a reverse proxy: what a handler answers with is what an upstream answered.
 *
 * ```ts
 * const billing = createProxy({ upstream: 'https://billing.internal', timeout: 10 * Second })
 *
 * router.get('/invoices/:id', ctx => billing.forward({ path: ['v2', 'invoices', ctx.req.param('id')!] }))
 *
 * router
 *   .post('/invoices')
 *   .body('stream')
 *   .handler(() => billing.forward({ path: '/v2/invoices' }))
 *
 * app.onClose(() => billing.close())
 * ```
 *
 * Write a path that holds a route parameter as a list of segments, as above: each is encoded, so a `/` the client put in
 * one cannot reach another endpoint.
 *
 * It is created once and shared by every request: it holds the connections. `proxy()` mounts a whole path prefix instead.
 *
 * @throws ErrConfiguration for an option that is not one, or whose value cannot be used.
 */
export function createProxy(options: ProxyOptions): ReverseProxy {
  const inner = newProxy(options)

  return { forward: (call = {}) => inner.forward(call), close: () => inner.close() }
}

/** A proxy whose `forward` also takes where its upstream is served, for `proxy()`. */
export function newProxy(options: ProxyOptions): {
  forward(call: ForwardOptions, servedAt?: string): Responder
  close(): Promise<void>
} {
  const resolved = resolveOptions(options)
  const rotation: Rotation = { next: 0 }

  return {
    forward: (call, servedAt) => new Forward(resolved, { ...resolveCall(resolved, call), servedAt }, rotation),
    close: async () => {
      if (resolved.ownsTransport) {
        await resolved.transport.close?.()
      }
    },
  }
}

class Forward extends Responder {
  readonly #options: ResolvedOptions
  readonly #call: ResolvedCall
  readonly #rotation: Rotation

  constructor(options: ResolvedOptions, call: ResolvedCall, rotation: Rotation) {
    super()
    this.#options = options
    this.#call = call
    this.#rotation = rotation
  }

  respond(ctx: IContext, kit: ResponderKit): ActionResult {
    return exchange(ctx as unknown as Context, kit, this.#options, this.#call, this.#rotation)
  }
}
