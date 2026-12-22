import { errMessage } from '@caffeinejs/std/err'

import { ErrConfiguration } from '../error/common.js'
import type { RouteOptions } from '../routing/options.js'
import type { IRoute, IRouteGroup, Route, RouteGroup } from '../routing/route.js'
import type { HookBatch } from './batch.js'
import { isThenable, type RequestHookMethods, type RequestHookName, type RequestHooks } from './lifecycle.js'

/** Request hooks as written, by point, in the order they were added. */
export type AuthoredHooks = { readonly [K in RequestHookName]?: readonly RequestHooks[K][] }

/**
 * One route as an `onRoute` hook sees it.
 *
 * Everything the route declares is read before `onRoute` runs, so changing a field here changes nothing the server
 * does; `detail` may be enriched for readers that come later, such as a generated document. What the server itself
 * reads off the options, such as constraints, it read when the route compiled, before any hook writes. The limits
 * `multipart()` writes are the exception: the server reads them as it serves a request, to leave a multipart body
 * unread. What a hook adds for this route alone goes through its `on…` methods, such as `route.onRequest(...)`: without a position it runs after the server's, the scopes' and the route's
 * own hooks of that point, in the order `onRoute` hooks add them, and {@link RouteHookOptions} places it elsewhere.
 * What a hook records for the route goes through {@link options}.
 *
 * @throws ErrConfiguration from an `on…` method once the last `onRoute` hook for this route has returned, and for
 * position `'first'` on a point other than `onSend`. Until then, a hook may add through a definition an earlier hook
 * kept.
 */
export interface RouteDefinition<R = unknown> extends Route<R>, RequestHookMethods {
  /**
   * What the route and its groups declared with `config(...)` or `@RouteOptions(...)`, and what `onRoute` hooks wrote
   * for this route on this server. A plugin writes keys of its own, and a later hook sees what an earlier one wrote.
   * Frozen once the last `onRoute` hook for this route returns, and read at request time as `ctx.options`. Replace a
   * nested value, never mutate one: a declared value is shared by every route it covers.
   */
  readonly options: Partial<RouteOptions>
  // Each takes `options` on top of the method it overrides: a route's own hook may be placed among the others.
  onRequest(fn: RequestHooks['onRequest'], options?: RouteHookOptions): this
  onBeforeValidation(fn: RequestHooks['onBeforeValidation'], options?: RouteHookOptions): this
  onBeforeHandler(fn: RequestHooks['onBeforeHandler'], options?: RouteHookOptions): this
  onAfterHandler(fn: RequestHooks['onAfterHandler'], options?: RouteHookOptions): this
  onSend(fn: RequestHooks['onSend'], options?: RouteHookOptions): this
  onResponse(fn: RequestHooks['onResponse'], options?: RouteHookOptions): this
  onError(fn: RequestHooks['onError'], options?: RouteHookOptions): this
  onRequestAborted(fn: RequestHooks['onRequestAborted'], options?: RouteHookOptions): this
  onRequestEnd(fn: RequestHooks['onRequestEnd'], options?: RouteHookOptions): this
}

/** Where a hook a {@link RouteDefinition} adds runs among the others of its point. */
export interface RouteHookOptions {
  /**
   * `'last'`: after every hook of that point that is not itself `'last'`, whichever plugin added it; `'last'` hooks run
   * in the order added. `'first'`, on `onSend` only: before every hook the application and its plugins added, after
   * the framework's own. A request-side hook that ran first would run ahead of the gates and guards.
   */
  position?: 'first' | 'last'
}

/** A definition still open to `onRoute`: what its hooks added, and how to close it. */
export interface OpenDefinition<R> {
  readonly definition: RouteDefinition<R>
  /** The hooks added without a position. */
  readonly added: AuthoredHooks
  /** The hooks added with one. */
  readonly placed: { readonly first: AuthoredHooks; readonly last: AuthoredHooks }
  /** Refuses every later hook. */
  close(): void
}

/** The read view of `group` on one server: one per group, shared by the group's routes. */
export function groupOf<R>(group: IRouteGroup<R>): RouteGroup {
  return {
    name: group.name,
    path: group.path,
    target: group.target,
    detail: group.detail,
    boundTo: group.boundTo,
  }
}

/** The read view of `route` on one server. It holds `group` and `options` themselves, not copies. */
export function routeOf<R>(
  route: IRoute<R>,
  group: RouteGroup,
  methods: readonly string[],
  url: string,
  options: Readonly<Partial<RouteOptions>>,
): Route<R> {
  return {
    methods,
    url,
    name: route.name,
    group,
    accept: route.accept,
    contentType: route.contentType,
    parameters: route.parameters,
    schema: route.schema,
    bodyLimit: route.bodyLimit,
    timeout: route.timeout,
    header: route.header,
    statusCode: route.statusCode,
    bodyAs: route.bodyAs,
    detail: route.detail,
    guards: route.guards,
    authorization: route.authorization,
    options,
  }
}

/** Opens the definition `onRoute` hooks are handed for one route. */
export function openDefinition<R>(
  route: IRoute<R>,
  group: RouteGroup,
  methods: readonly string[],
  url: string,
): OpenDefinition<R> {
  const added: { [K in RequestHookName]?: RequestHooks[K][] } = {}
  const first: { [K in RequestHookName]?: RequestHooks[K][] } = {}
  const last: { [K in RequestHookName]?: RequestHooks[K][] } = {}
  let open = true

  const add = <K extends RequestHookName>(
    name: K,
    fn: RequestHooks[K],
    options: RouteHookOptions | undefined,
  ): void => {
    if (!open) {
      throw new ErrConfiguration(
        errMessage(`Cannot add a hook to "${methods.join('|')} ${url}": onRoute has returned`)
          .solutions(`Call route.${name}(...) inside the onRoute hook`)
          .reference('@caffeinejs/http', ErrConfiguration)
          .build(),
      )
    }

    const position = options?.position
    if (position === 'first' && name !== 'onSend') {
      throw new ErrConfiguration(
        errMessage(
          `Cannot add an ${name} hook to "${methods.join('|')} ${url}" at position 'first': only onSend takes it`,
        )
          .solutions(
            "Use position 'last', or no position: an earlier hook here would run ahead of the gates and guards",
          )
          .reference('@caffeinejs/http', ErrConfiguration)
          .build(),
      )
    }

    let into = added
    if (position === 'first') {
      into = first
    } else if (position === 'last') {
      into = last
    }

    ;((into[name] ??= []) as RequestHooks[K][]).push(fn)
  }

  // A copy: what a hook writes is this route's, never the compiled route's.
  const options: Partial<RouteOptions> = { ...route.options }
  const definition: RouteDefinition<R> = {
    ...routeOf(route, group, methods, url, options),
    onRequest(fn, options) {
      add('onRequest', fn, options)
      return this
    },
    onBeforeValidation(fn, options) {
      add('onBeforeValidation', fn, options)
      return this
    },
    onBeforeHandler(fn, options) {
      add('onBeforeHandler', fn, options)
      return this
    },
    onAfterHandler(fn, options) {
      add('onAfterHandler', fn, options)
      return this
    },
    onSend(fn, options) {
      add('onSend', fn, options)
      return this
    },
    onResponse(fn, options) {
      add('onResponse', fn, options)
      return this
    },
    onError(fn, options) {
      add('onError', fn, options)
      return this
    },
    onRequestAborted(fn, options) {
      add('onRequestAborted', fn, options)
      return this
    },
    onRequestEnd(fn, options) {
      add('onRequestEnd', fn, options)
      return this
    },
  }

  return {
    definition,
    added,
    placed: { first, last },
    close: () => {
      open = false
      Object.freeze(definition.options)
    },
  }
}

/**
 * Calls every `onRoute` of `batches`, in order, each with its own batch's context.
 *
 * @throws ErrConfiguration when one returns a promise: it runs while routes register, and nothing would wait on it.
 */
export function callOnRoute<R>(batches: readonly HookBatch[], definition: RouteDefinition<R>): void {
  for (const batch of batches) {
    for (const onRoute of batch.onRoute) {
      const result: unknown = onRoute(definition as unknown as RouteDefinition, batch.kit)

      if (isThenable(result)) {
        // Observed, so the rejection the hook may still make is not reported as unhandled over this refusal.
        Promise.resolve(result).catch(() => undefined)

        throw new ErrConfiguration(
          errMessage(
            `Cannot run the onRoute hook for "${definition.methods.join('|')} ${definition.url}": it returned a promise`,
          )
            .solutions('Make onRoute synchronous: it runs while routes register')
            .reference('@caffeinejs/http', ErrConfiguration)
            .build(),
        )
      }
    }
  }
}
