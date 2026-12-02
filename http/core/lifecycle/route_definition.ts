import { errMessage } from '@caffeinejs/std/err'

import { ErrConfiguration } from '../error/common.js'
import type { RouteOptions } from '../routing/options.js'
import type { IRoute, IRouteGroup } from '../routing/route.js'
import type { HookBatch } from './batch.js'
import { assertHookName, isThenable, REQUEST_HOOK_NAMES, type RequestHookName, type RequestHooks } from './lifecycle.js'

/** Request hooks as written, by point, in the order they were added. */
export type AuthoredHooks = { readonly [K in RequestHookName]?: readonly RequestHooks[K][] }

/**
 * One route as an `onRoute` hook sees it.
 *
 * Everything the route declares is read before `onRoute` runs, so changing `route` or `group` here changes nothing the
 * server does; `route.detail` may be enriched for readers that come later, such as a generated document. What the
 * server itself reads off the options, such as access-control exemption and constraints, it read when the route
 * compiled, before any hook writes. The limits `multipart()` writes are the exception: the server reads them as it
 * serves a request, to leave a multipart body unread. What a hook adds for this route alone goes through {@link hook},
 * and what it records for it through {@link options}.
 */
export interface RouteDefinition<R = unknown> {
  /** Upper-case, as declared. The automatic HEAD route of a GET is not listed. */
  readonly methods: readonly string[]
  /** The first path the route serves: the group's prefix included, the application's base path not. */
  readonly url: string
  readonly route: Readonly<IRoute<R>>
  readonly group: Readonly<IRouteGroup<R>>
  /**
   * What the route and its groups declared with `config(...)` or `@RouteOptions(...)`, and what `onRoute` hooks wrote
   * for this route on this server. A plugin writes keys of its own, and a later hook sees what an earlier one wrote.
   * Frozen once `onRoute` returns, and read at request time as `ctx.options`. Replace a nested value, never mutate one:
   * a declared value is shared by every route it covers.
   */
  readonly options: Partial<RouteOptions>

  /**
   * Adds a hook to this route alone. Without a position it runs after the server's, the scopes' and the route's own
   * hooks of that point, in the order `onRoute` hooks add them; `options.position` places it elsewhere.
   *
   * @throws ErrConfiguration once `onRoute` has returned, for a point that is not a request hook, and for position
   * `'first'` on a point other than `onSend`.
   */
  hook<K extends RequestHookName>(name: K, fn: RequestHooks[K], options?: RouteHookOptions): this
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

/** A route as a request sees it, `ctx.route`: its options are frozen, read and never written. */
export type ServedRoute<R = unknown> = Omit<RouteDefinition<R>, 'options'> & {
  readonly options: Readonly<Partial<RouteOptions>>
}

/** A definition still open to `onRoute`: what its hooks added, and how to close it. */
export interface OpenDefinition<R> {
  readonly definition: RouteDefinition<R>
  /** The hooks added without a position. */
  readonly added: AuthoredHooks
  /** The hooks added with one. */
  readonly placed: { readonly first: AuthoredHooks; readonly last: AuthoredHooks }
  /** Refuses every later `hook(...)`. */
  close(): void
}

/** Opens the definition `onRoute` hooks are handed for one route. */
export function openDefinition<R>(
  route: IRoute<R>,
  group: IRouteGroup<R>,
  methods: readonly string[],
  url: string,
): OpenDefinition<R> {
  const added: { [K in RequestHookName]?: RequestHooks[K][] } = {}
  const first: { [K in RequestHookName]?: RequestHooks[K][] } = {}
  const last: { [K in RequestHookName]?: RequestHooks[K][] } = {}
  let open = true

  const definition: RouteDefinition<R> = {
    methods,
    url,
    route,
    group,
    // A copy: what a hook writes is this route's on this server, never the compiled route's every server shares.
    options: { ...route.options },
    hook<K extends RequestHookName>(name: K, fn: RequestHooks[K], options?: RouteHookOptions) {
      if (!open) {
        throw new ErrConfiguration(
          errMessage(`Cannot add a hook to "${methods.join('|')} ${url}": onRoute has returned`)
            .solutions('Call route.hook(...) inside the onRoute hook')
            .reference('@caffeinejs/http', ErrConfiguration)
            .build(),
        )
      }

      assertHookName(name, REQUEST_HOOK_NAMES, 'from onRoute')
      const position = options?.position
      if (position === 'first' && name !== 'onSend') {
        throw new ErrConfiguration(
          errMessage(
            `Cannot add a ${name} hook to "${methods.join('|')} ${url}" at position 'first': only onSend takes it`,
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

      into[name] ??= []
      ;(into[name] as RequestHooks[K][]).push(fn)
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
