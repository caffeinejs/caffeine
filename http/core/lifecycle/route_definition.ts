import type { ByteSize } from '@caffeinejs/std/bytes'
import type { Duration } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'

import type { IContext } from '../../context.js'
import type { RouteScopeServer } from '../../plugin.js'
import { ErrConfiguration } from '../error/common.js'
import type { RouteDetail } from '../routing/detail.js'
import type { RouteOptions } from '../routing/options.js'
import type { IRoute, IRouteGroup, Route, RouteGroup } from '../routing/route.js'
import type { BodyMode, RouteValidationSchema } from '../routing/spec.js'
import type { HookBatch } from './batch.js'
import type { RequestHookMethods, RequestHookName, RequestHooks } from './lifecycle.js'

/** Request hooks as written, by point, in the order they were added. */
export type AuthoredHooks = { readonly [K in RequestHookName]?: readonly RequestHooks[K][] }

/** A hook or a guard as {@link RouteDefinition.trace} is handed it: `arg` is what a hook's point hands beside the context. */
export type HookRun = (ctx: IContext, arg?: unknown) => unknown

/**
 * One route as an `onRoute` hook reads and writes it: the last write wins. Its `on…` methods add hooks for this route
 * alone.
 *
 * @throws ErrConfiguration from an `on…` method for position `'first'` on a point other than `onSend`.
 */
export interface RouteDefinition<R = unknown> extends Route<R>, RequestHookMethods {
  methods: readonly string[]
  url: string
  schema?: RouteValidationSchema
  bodyLimit?: ByteSize
  timeout?: Duration
  accept: readonly string[]
  contentType: string
  header: ReadonlyMap<string, string | string[]>
  statusCode?: number
  bodyAs?: BodyMode
  detail?: RouteDetail
  /** What serves the route: the one it compiled, until a hook writes another. */
  handler: (ctx: IContext) => unknown
  /**
   * Wraps each hook and guard of this route, to time them. What it returns runs in place of `run`: it must call `run`
   * and return its result, or a promise of it, or the hook or guard is skipped.
   */
  trace?: (point: RequestHookName | 'guard', name: string, run: HookRun) => HookRun
  /**
   * What the route and its groups declared, and what `onRoute` hooks wrote, read at request time as `ctx.options`.
   * Write keys of your own, and replace a nested value rather than mutate it, since other routes may share it.
   */
  readonly options: Partial<RouteOptions>
  // Each takes `options` on top of the method it overrides: a route's own hook may be placed among the others.
  onRequest(fn: RequestHooks['onRequest'], options?: RouteHookOptions): this
  onBeforeValidation(fn: RequestHooks['onBeforeValidation'], options?: RouteHookOptions): this
  onBeforeHandler(fn: RequestHooks['onBeforeHandler'], options?: RouteHookOptions): this
  onBeforeSerialization(fn: RequestHooks['onBeforeSerialization'], options?: RouteHookOptions): this
  onSend(fn: RequestHooks['onSend'], options?: RouteHookOptions): this
  onResponse(fn: RequestHooks['onResponse'], options?: RouteHookOptions): this
  onError(fn: RequestHooks['onError'], options?: RouteHookOptions): this
  onRequestAborted(fn: RequestHooks['onRequestAborted'], options?: RouteHookOptions): this
  onRequestEnd(fn: RequestHooks['onRequestEnd'], options?: RouteHookOptions): this
}

/** Where a hook a {@link RouteDefinition} adds runs among the others of its point. */
export interface RouteHookOptions {
  /**
   * `'last'` runs after the hooks of that point added without a position. `'first'`, on `onSend` only, runs before
   * every other hook of it.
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
  /** Freezes `options`. */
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

/** The read view of `route` on one server, which holds `group` and `options` themselves, not copies. */
export function routeOf<R>(
  route: Omit<Route<R>, 'methods' | 'url' | 'group' | 'options'>,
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
  handler: (ctx: IContext) => unknown,
): OpenDefinition<R> {
  const added: { [K in RequestHookName]?: RequestHooks[K][] } = {}
  const first: { [K in RequestHookName]?: RequestHooks[K][] } = {}
  const last: { [K in RequestHookName]?: RequestHooks[K][] } = {}

  const add = <K extends RequestHookName>(
    name: K,
    fn: RequestHooks[K],
    options: RouteHookOptions | undefined,
  ): void => {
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
    handler,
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
    onBeforeSerialization(fn, options) {
      add('onBeforeSerialization', fn, options)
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
      Object.freeze(definition.options)
    },
  }
}

/** Calls every `onRoute` of `batches`, in order, each with its own batch's context and the route's `server`. */
export function callOnRoute<R>(
  batches: readonly HookBatch[],
  definition: RouteDefinition<R>,
  server: RouteScopeServer,
): void {
  for (const batch of batches) {
    for (const onRoute of batch.onRoute) {
      onRoute(definition as unknown as RouteDefinition, { ...batch.kit, server })
    }
  }
}
