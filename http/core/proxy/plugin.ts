import type { ByteSize } from '@caffeinejs/std/bytes'
import type { Duration } from '@caffeinejs/std/duration'

import type { IContext } from '../../context.js'
import type { HTTPPlugin, HTTPPluginConfigurer } from '../../plugin.js'
import type { ErrConfiguration } from '../error/common.js'
import { Router } from '../routing/programmatic/programmatic.js'
import { isBodyLimit } from '../server/body.js'
import { configurationError } from '../server/error.js'
import { HEADER_NAME } from '../server/settings.js'
import { firstSegments, requestTarget, stripSegments } from './_target.js'
import type { ProxyOptions, ProxyPick, ProxyRetryOptions } from './options.js'
import { newProxy } from './proxy.js'
import type { ProxyTransport } from './transport.js'

export const kBuild: unique symbol = Symbol('caffeine.http.proxy.build')

const DEFAULT_METHODS: readonly string[] = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'QUERY']

/** The options of a `proxy()` that only a function can hold: they are set with the builder's methods, never `config(...)`. */
type ProxyHooks = Pick<ProxyOptions, 'pick' | 'transport' | 'rewriteRequestHeaders' | 'rewriteResponse'>

/** One `proxy()`'s settings: a proxy's options, and where and for which requests it is mounted. */
export interface ProxyConfig extends Partial<Omit<ProxyOptions, keyof ProxyHooks>> {
  /** The literal path the proxy is mounted under. Default: `''`, the router's own path. */
  prefix?: string
  /** Leaves the prefix out of the path sent to the upstream. Default: `true`. */
  stripPrefix?: boolean
  /** The request methods forwarded. Default: `GET`, `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE`, `OPTIONS` and `QUERY`. */
  methods?: readonly string[]
  /** The largest request body forwarded. Default: the server's `bodyLimit`. */
  bodyLimit?: ByteSize
}

/** What {@link ProxyBuilder} resolves to: the settings `config(...)` can hold, and the functions only a method sets. */
export type ProxySettings = ProxyConfig & ProxyHooks

/**
 * Authors one `proxy()`'s settings. The callback runs while the plugin registers, handed the same
 * `HTTPSetupContext` the plugin gets, so a setting can come from the configuration.
 *
 * The two list methods, {@link ProxyBuilder.upstream} and {@link ProxyBuilder.methods}, add to their own list. What a
 * fluent method sets replaces the same member of what {@link ProxyBuilder.config} handed over.
 */
export class ProxyBuilder {
  #config: ProxyConfig | undefined
  // What the fluent methods set, each member replacing the same member of `#config`.
  readonly #set: {
    -readonly [K in keyof ProxySettings]?: K extends 'upstream' | 'methods' ? string[] : ProxySettings[K]
  } = {}

  /** Reads the settings from a node of the configuration tree, e.g. `config.app.billing`, once, as the plugin is built. */
  config(config: ProxyConfig): this {
    this.#config = config
    return this
  }

  /** The literal path the proxy is mounted under, such as `'/billing'`. It holds no parameter or wildcard. */
  prefix(path: string): this {
    this.#set.prefix = path
    return this
  }

  /** The upstreams, each an absolute `http:` or `https:` URL, as `ProxyOptions.upstream` says. Adds to the ones already listed. */
  upstream(...urls: string[]): this {
    this.#set.upstream = [...(this.#set.upstream ?? []), ...urls]
    return this
  }

  /** Chooses the upstream of each attempt, as `ProxyOptions.pick` says. */
  pick(pick: ProxyPick): this {
    this.#set.pick = pick
    return this
  }

  /** What sends the requests. Unset, the proxy creates its own and closes it with the application. A transport given here is left open. */
  transport(transport: ProxyTransport): this {
    this.#set.transport = transport
    return this
  }

  /** How long one attempt waits for the head of the upstream's answer, such as `10 * Second`. */
  timeout(timeout: Duration): this {
    this.#set.timeout = timeout
    return this
  }

  /** How long the answer's body may wait for its next chunk, such as `1 * Minute`. `false` waits without limit. */
  idleTimeout(timeout: Duration | false): this {
    this.#set.idleTimeout = timeout
    return this
  }

  /** Retries of a failed attempt. It replaces the whole block `config(...)` handed over. */
  retry(options: ProxyRetryOptions): this {
    this.#set.retry = options
    return this
  }

  /** What happens to the forwarding headers the client sent, as `ProxyOptions.forwarded` says. */
  forwarded(mode: 'replace' | 'append' | false): this {
    this.#set.forwarded = mode
    return this
  }

  /** The pseudonym added to the `Via` header of the upstream request. `false` adds none. */
  via(pseudonym: string | false): this {
    this.#set.via = pseudonym
    return this
  }

  /** Sends the client's `Host` to the upstream, not the upstream's own. */
  preserveHost(preserve = true): this {
    this.#set.preserveHost = preserve
    return this
  }

  /** Whether the prefix is left out of the path sent to the upstream. */
  stripPrefix(strip = true): this {
    this.#set.stripPrefix = strip
    return this
  }

  /** The request methods forwarded, such as `'GET'`. Adds to the ones already listed; once any is named, the default list no longer applies. */
  methods(...methods: string[]): this {
    this.#set.methods = [...(this.#set.methods ?? []), ...methods]
    return this
  }

  /** The largest request body forwarded, such as `10 * MiB`. */
  bodyLimit(limit: ByteSize): this {
    this.#set.bodyLimit = limit
    return this
  }

  /** Changes the headers of the request sent to the upstream, as `ProxyOptions.rewriteRequestHeaders` says. */
  rewriteRequestHeaders(rewrite: NonNullable<ProxyOptions['rewriteRequestHeaders']>): this {
    this.#set.rewriteRequestHeaders = rewrite
    return this
  }

  /** Changes the upstream's answer before it is sent to the client, as `ProxyOptions.rewriteResponse` says. */
  rewriteResponse(rewrite: NonNullable<ProxyOptions['rewriteResponse']>): this {
    this.#set.rewriteResponse = rewrite
    return this
  }

  [kBuild](): ProxySettings {
    return overlay(this.#config ?? {}, this.#set)
  }
}

/**
 * A reverse proxy for a path prefix: every request under it is forwarded to an upstream, and the upstream's answer
 * is the answer.
 *
 * ```ts
 * app.mount(
 *   new Router('/gateway')
 *     .authorize()
 *     .use(proxy(p => p.prefix('/billing').upstream('https://billing.internal').timeout(10 * Second))),
 * )
 * ```
 *
 * It serves `/billing` and everything under it, for the methods it forwards. Access control is the application's, as
 * for any route: mount it under `.authorize()` or a fallback policy, which needs `Authentication(...)` installed and
 * `authentication()` used. The prefix is stripped from the path sent to the upstream, so `/gateway/billing/invoices`
 * reaches it as `/invoices`, unless `stripPrefix(false)`.
 *
 * A redirect to a path under the upstream's base path, or to the same on the upstream's own origin, is sent back under
 * the prefix, which `rewriteResponse` finds done. Any other goes out as the upstream sent it, one that names this server's
 * host included.
 *
 * An upload is held to the server's `bodyLimit`, `1 * MiB` by default, and larger ones answer 413 unless
 * `bodyLimit(...)` raises it.
 *
 * On a router that also uses `cors()` with no prefix between them, leave `OPTIONS` out with `methods(...)`: both
 * would serve it, and start-up fails with `ErrRouteConflict`.
 *
 * The proxy closes its own transport with the application. A transport given with `transport(...)` is left open.
 *
 * @throws ErrConfiguration at start-up for a setting that is not one or cannot be used, a `prefix` that is not a
 * literal path, a method that is not a method name, and a `bodyLimit` that is not a whole number of bytes above 0.
 */
export function proxy<C = unknown>(configure: HTTPPluginConfigurer<ProxyBuilder, C>): HTTPPlugin<C> {
  return context => {
    const builder = new ProxyBuilder()
    configure(builder, context)

    // Resolved as the plugin registers: a bad setting fails start-up where it was written.
    const { prefix = '', stripPrefix = true, methods = DEFAULT_METHODS, bodyLimit, ...options } = builder[kBuild]()
    checkPlugin(prefix, stripPrefix, methods, bodyLimit)

    const handle = newProxy(options as ProxyOptions)
    const forward = (ctx: IContext) => {
      if (!stripPrefix) {
        return handle.forward({}, ctx.req.basePath)
      }
      const { path } = requestTarget(ctx.req.url)
      const count = prefixSegments(ctx)
      return handle.forward({ path: stripSegments(path, count) }, ctx.req.basePath + firstSegments(path, count))
    }

    const router = new Router(prefix).detail('http', { internal: true })
    if (bodyLimit !== undefined) {
      router.bodyLimit(bodyLimit)
    }
    const forwarded = [...new Set(methods)]
    for (const path of ['/', '/*'] as const) {
      router.route(forwarded, path).body('stream').handler(forward)
    }

    context.server.mount(router)
    context.server.onClose(() => handle.close())
  }
}

// The segments of the route's path that the client's request spends on reaching the proxy: its own prefix and every
// one above it, never the `*` that takes the rest.
function prefixSegments(ctx: IContext): number {
  return ctx.route!.url.split('/').filter(segment => segment !== '' && segment !== '*').length
}

function checkPlugin(prefix: unknown, stripPrefix: unknown, methods: unknown, bodyLimit: unknown): void {
  if (typeof prefix !== 'string') {
    throw refusal('"prefix" must be a path', 'Write "prefix: \'/billing\'"')
  }

  if (typeof stripPrefix !== 'boolean') {
    throw refusal('"stripPrefix" must be true or false', 'Write "stripPrefix: false", or leave it out')
  }

  if (!Array.isArray(methods) || methods.length === 0) {
    throw refusal('"methods" must be a list of method names, with at least one', "Write \"methods: ['GET', 'POST']\"")
  }

  for (const method of methods as unknown[]) {
    if (typeof method !== 'string' || !HEADER_NAME.test(method)) {
      throw refusal(`"${String(method)}" is not a method name`, 'Write a method, such as "GET"')
    }
  }

  if (bodyLimit !== undefined) {
    checkBodyLimit(bodyLimit)
  }
}

function checkBodyLimit(limit: unknown): void {
  if (!isBodyLimit(limit)) {
    throw refusal(
      `"bodyLimit" must be a whole number of bytes above 0, not "${String(limit)}"`,
      'Write a size, such as 10 * MiB',
    )
  }
}

/** `base` with every member of `over` that is not `undefined` written over it. */
function overlay(base: ProxyConfig, over: object): ProxySettings {
  return { ...base, ...Object.fromEntries(Object.entries(over).filter(([, value]) => value !== undefined)) }
}

function refusal(reason: string, ...solutions: string[]): ErrConfiguration {
  return configurationError(`Cannot build proxy(): ${reason}`, ...solutions)
}
