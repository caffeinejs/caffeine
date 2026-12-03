import type { ParameterPickOptions } from '@caffeinejs/application/framework'
import type { Ctor, InjectionToken } from '@caffeinejs/di'
import type { ByteSize } from '@caffeinejs/std/bytes'
import type { Duration } from '@caffeinejs/std/duration'

import type { HTTPPlugin } from '../../plugin.js'
import type { ErrorHandlerRef } from '../error/handler.js'
import type { Guard } from '../guards/guard.js'
import {
  assertHookName,
  REQUEST_HOOK_NAMES,
  type OnErrorHook,
  type OnSendHook,
  type RequestHook,
  type RequestHookMethods,
  type RequestHookName,
  type RequestHooks,
} from '../lifecycle/lifecycle.js'
import type { AuthoredHooks } from '../lifecycle/route_definition.js'
import type { MiddlewareResolvable, MiddlewareTarget, UsedMiddlewareFn } from '../middleware/middleware.js'
import { useEntry, type UseEntry } from '../middleware/use_list.js'
import { mergeValue } from './_merge.js'
import { foldAuthz } from './inherit.js'
import type { RouteOptionsInput, RouteOptionsLevel } from './options.js'
import { normalizeGroupPath, normalizeRoutePath } from './paths.js'
import type { LiteralGroupPath } from './programmatic/types.js'
import type {
  BodyMode,
  RouteAuthz,
  RouteAuthzOptions,
  RouteDetail,
  RouteGroupDetail,
  RouteGroupSpec,
  RouteInvoker,
  RouteSpec,
  RouteValidationSchema,
} from './spec.js'

export class RouteGroupBuilder implements RequestHookMethods {
  #path?: string
  #prefix?: string
  #header?: Map<string, string | string[]>
  #consumes?: string[]
  #produces: string = ''
  #routes?: RouteBuilder[]
  #bodyLimit?: ByteSize
  #timeout?: Duration
  #authorize?: RouteAuthz
  #options?: RouteOptionsInput[]
  // One level for every spec built from the same options: the compiler resolves a level once, so a configurer runs once
  // however often the group is built.
  #levels?: RouteOptionsLevel[]
  #detail?: RouteGroupDetail
  #errorHandlers?: Array<[Ctor<Error>, string | symbol]>
  #catchBy?: ErrorHandlerRef[]
  #guards?: InjectionToken<Guard>[]
  #uses?: UseEntry[]
  #labels?: Map<symbol, unknown>
  #hooks?: Hooks
  #methodHooks?: Array<[RequestHookName, string | symbol]>

  path<P extends string>(path: LiteralGroupPath<P>) {
    this.#path = path
    return this
  }

  header(name: string, value: string | string[]) {
    this.#header ??= new Map()
    this.#header.set(name, value)
    return this
  }

  consumes(consumes: string | string[]) {
    this.#consumes ??= []
    this.#consumes.push(...(Array.isArray(consumes) ? consumes : [consumes]))
    return this
  }

  produces(produces: string) {
    this.#produces = produces
    return this
  }

  errorHandlers(handlers: Array<[Ctor<Error>, string | symbol]>) {
    this.#errorHandlers = handlers
    return this
  }

  catchBy(handlers: ErrorHandlerRef[]) {
    this.#catchBy ??= []
    this.#catchBy.push(...handlers)
    return this
  }

  routes(routes: RouteBuilder | RouteBuilder[]) {
    this.#routes ??= []
    this.#routes.push(...(Array.isArray(routes) ? routes : [routes]))
    return this
  }

  prefix<P extends string>(prefix: LiteralGroupPath<P>) {
    this.#prefix = prefix
    return this
  }

  bodyLimit(limit: ByteSize) {
    this.#bodyLimit = limit
    return this
  }

  timeout(timeout: Duration) {
    this.#timeout = timeout
    return this
  }

  /** Adds a declaration to the group's. Calling it again adds another; nothing is replaced. */
  authorize(opts: RouteAuthzOptions = {}) {
    this.#authorize = foldAuthz(this.#authorize, opts)
    return this
  }

  guards(guards: InjectionToken<Guard>[]) {
    this.#guards ??= []
    this.#guards.push(...guards)
    return this
  }

  /**
   * Puts a middleware or a plugin ahead of those already added. Only a controller's group reads it; a router takes
   * them with `router.use(...)`.
   *
   * @throws ErrConfiguration when the target is a feature or no target at all.
   */
  use(target: HTTPPlugin): this
  use<V = Record<never, never>, Conf = Record<never, never>, R = void>(target: UsedMiddlewareFn<V, Conf, R>): this
  use(target: InjectionToken<HTTPPlugin> | MiddlewareResolvable): this
  use(target: MiddlewareTarget): this {
    const entry = useEntry(undefined, target, undefined, false)
    // Decorators apply bottom-up, so the list comes out in the order a reader sees the decorators only if it
    // is reversed. Prepending keeps the written order.
    this.#uses ??= []
    this.#uses.unshift(entry)
    return this
  }

  /**
   * Adds a hook that runs once the route is matched. Like every `on…` method, it covers every route of the group,
   * after the hooks already added.
   */
  onRequest(fn: RequestHook): this {
    this.#hooks = addHooks(this.#hooks, 'onRequest', [fn], false)
    return this
  }

  onBeforeHandler(fn: RequestHook): this {
    this.#hooks = addHooks(this.#hooks, 'onBeforeHandler', [fn], false)
    return this
  }

  onSend(fn: OnSendHook): this {
    this.#hooks = addHooks(this.#hooks, 'onSend', [fn], false)
    return this
  }

  onResponse(fn: RequestHook): this {
    this.#hooks = addHooks(this.#hooks, 'onResponse', [fn], false)
    return this
  }

  onError(fn: OnErrorHook): this {
    this.#hooks = addHooks(this.#hooks, 'onError', [fn], false)
    return this
  }

  onRequestAborted(fn: RequestHook): this {
    this.#hooks = addHooks(this.#hooks, 'onRequestAborted', [fn], false)
    return this
  }

  onRequestEnd(fn: RequestHook): this {
    this.#hooks = addHooks(this.#hooks, 'onRequestEnd', [fn], false)
    return this
  }

  /** Puts hooks ahead of those already added: what a decorator, applied bottom-up, writes in the order read. */
  prependHooks<K extends RequestHookName>(name: K, fns: readonly RequestHooks[K][]): this {
    this.#hooks = addHooks(this.#hooks, name, fns, true)
    return this
  }

  /** Records controller methods that are hooks, in declaration order. */
  methodHooks(hooks: Array<[RequestHookName, string | symbol]>): this {
    this.#methodHooks ??= []
    this.#methodHooks.push(...hooks)
    return this
  }

  /** Adds route options covering every route of the group, after those already added. */
  options<C = unknown>(...inputs: RouteOptionsInput<C>[]): this {
    this.#options = [...(this.#options ?? []), ...(inputs as RouteOptionsInput[])]
    this.#levels = undefined
    return this
  }

  /** Where a package attaches its own per-group metadata, under the namespace it owns. */
  detail<K extends keyof RouteGroupDetail>(key: K, value: RouteGroupDetail[K]): this {
    this.#detail ??= {}
    this.#detail[key] = mergeValue(this.#detail[key], value) as RouteGroupDetail[K]
    return this
  }

  /**
   * Labels the group under `key`, for whoever selects groups by it. A later label under the same key replaces an
   * earlier one.
   */
  label(key: symbol, value: unknown): this {
    this.#labels ??= new Map()
    this.#labels.set(key, value)
    return this
  }

  toRouteGroup<R>(): RouteGroupSpec<R> {
    if (this.#options !== undefined) {
      this.#levels ??= [{ inputs: this.#options }]
    }

    return {
      path: normalizeGroupPath(this.#path ?? ''),
      prefix: this.#prefix === undefined ? undefined : normalizeGroupPath(this.#prefix),
      routes: (this.#routes ?? []).map(route => route.toRoute<R>()),
      header: this.#header,
      accept: [...(this.#consumes ?? [])],
      contentType: this.#produces,
      bodyLimit: this.#bodyLimit,
      timeout: this.#timeout,
      authz: this.#authorize,
      options: this.#levels,
      detail: this.#detail,
      errorHandlers: this.#errorHandlers,
      catchBy: this.#catchBy,
      guards: this.#guards,
      uses: this.#uses,
      labels: this.#labels,
      hooks: copyHooks(this.#hooks),
      methodHooks: this.#methodHooks === undefined ? undefined : [...this.#methodHooks],
    }
  }
}

export class RouteBuilder implements RequestHookMethods {
  #header?: Map<string, string | string[]>
  #path?: string
  #method?: string[]
  #name?: string | symbol
  #handle?: RouteInvoker
  #parameters?: ParameterPickOptions<never>[]
  #consumes?: string[]
  #produces: string = ''
  #schema?: RouteValidationSchema
  #bodyLimit?: ByteSize
  #timeout?: Duration
  #statusCode?: number
  #bodyAs?: BodyMode
  #authorize?: RouteAuthz
  #options?: RouteOptionsInput[]
  #detail?: RouteDetail
  #catchBy?: ErrorHandlerRef[]
  #guards?: InjectionToken<Guard>[]
  #hooks?: Hooks

  header(name: string, value: string | string[]) {
    this.#header ??= new Map()
    this.#header.set(name, value)
    return this
  }

  path(path: string) {
    this.#path = path
    return this
  }

  method(method: string | string[]): this {
    this.#method ??= []
    this.#method.push(...(Array.isArray(method) ? method : [method]))
    return this
  }

  name(name: string | symbol): this {
    this.#name = name
    return this
  }

  handle(fn: RouteInvoker): this {
    this.#handle = fn
    return this
  }

  parameters(parameters: ParameterPickOptions<never> | ParameterPickOptions<never>[]) {
    this.#parameters ??= []
    this.#parameters.push(...(Array.isArray(parameters) ? parameters : [parameters]))
    return this
  }

  consumes(consumes: string | string[]) {
    this.#consumes ??= []
    this.#consumes.push(...(Array.isArray(consumes) ? consumes : [consumes]))
    return this
  }

  produces(produces: string) {
    this.#produces = produces
    return this
  }

  schema<S extends RouteValidationSchema>(schema: S): this {
    this.#schema = schema
    return this
  }

  bodyLimit(limit: ByteSize): this {
    this.#bodyLimit = limit
    return this
  }

  timeout(timeout: Duration): this {
    this.#timeout = timeout
    return this
  }

  statusCode(code: number): this {
    this.#statusCode = code
    return this
  }

  /** Delivers the raw body as a `Buffer` or as an unparsed stream. See {@link BodyMode}. */
  bodyAs(mode: BodyMode): this {
    this.#bodyAs = mode
    return this
  }

  /** Adds a declaration to the route's. Calling it again adds another; nothing is replaced. */
  authorize(opts: RouteAuthzOptions = {}): this {
    this.#authorize = foldAuthz(this.#authorize, opts)
    return this
  }

  catchBy(handlers: ErrorHandlerRef[]): this {
    this.#catchBy ??= []
    this.#catchBy.push(...handlers)
    return this
  }

  guards(guards: InjectionToken<Guard>[]): this {
    this.#guards ??= []
    this.#guards.push(...guards)
    return this
  }

  /** Adds route options for this route alone, after those already added. */
  options<C = unknown>(...inputs: RouteOptionsInput<C>[]): this {
    this.#options = [...(this.#options ?? []), ...(inputs as RouteOptionsInput[])]
    return this
  }

  /**
   * Adds a hook that runs once the route is matched. Like every `on…` method, it covers this route alone, after the
   * hooks already added.
   */
  onRequest(fn: RequestHook): this {
    this.#hooks = addHooks(this.#hooks, 'onRequest', [fn], false)
    return this
  }

  onBeforeHandler(fn: RequestHook): this {
    this.#hooks = addHooks(this.#hooks, 'onBeforeHandler', [fn], false)
    return this
  }

  onSend(fn: OnSendHook): this {
    this.#hooks = addHooks(this.#hooks, 'onSend', [fn], false)
    return this
  }

  onResponse(fn: RequestHook): this {
    this.#hooks = addHooks(this.#hooks, 'onResponse', [fn], false)
    return this
  }

  onError(fn: OnErrorHook): this {
    this.#hooks = addHooks(this.#hooks, 'onError', [fn], false)
    return this
  }

  onRequestAborted(fn: RequestHook): this {
    this.#hooks = addHooks(this.#hooks, 'onRequestAborted', [fn], false)
    return this
  }

  onRequestEnd(fn: RequestHook): this {
    this.#hooks = addHooks(this.#hooks, 'onRequestEnd', [fn], false)
    return this
  }

  /** Puts hooks ahead of those already added: what a decorator, applied bottom-up, writes in the order read. */
  prependHooks<K extends RequestHookName>(name: K, fns: readonly RequestHooks[K][]): this {
    this.#hooks = addHooks(this.#hooks, name, fns, true)
    return this
  }

  /** Where a package attaches its own per-route metadata, under the namespace it owns. */
  detail<K extends keyof RouteDetail>(key: K, value: RouteDetail[K]): this {
    this.#detail ??= {}
    this.#detail[key] = mergeValue(this.#detail[key], value) as RouteDetail[K]
    return this
  }

  toRoute<R>(): RouteSpec<R> {
    return {
      path: normalizeRoutePath(this.#path ?? ''),
      method: [...(this.#method ?? [])],
      accept: [...(this.#consumes ?? [])],
      contentType: this.#produces ?? '',
      parameters: [...(this.#parameters ?? [])] as ParameterPickOptions<R>[],
      name: this.#name ?? '',
      handle: this.#handle,
      schema: this.#schema,
      bodyLimit: this.#bodyLimit,
      timeout: this.#timeout,
      header: this.#header,
      statusCode: this.#statusCode,
      bodyAs: this.#bodyAs,
      authz: this.#authorize,
      options: this.#options === undefined ? undefined : [...this.#options],
      detail: this.#detail,
      catchBy: this.#catchBy,
      guards: this.#guards,
      hooks: copyHooks(this.#hooks),
    }
  }
}

type Hooks = { [K in RequestHookName]?: RequestHooks[K][] }

function addHooks<K extends RequestHookName>(
  hooks: Hooks | undefined,
  name: K,
  fns: readonly RequestHooks[K][],
  front: boolean,
): Hooks {
  assertHookName(name, REQUEST_HOOK_NAMES, 'on a route')

  const all = hooks ?? {}
  const list = (all[name] ??= []) as RequestHooks[K][]

  if (front) {
    list.unshift(...fns)
  } else {
    list.push(...fns)
  }

  return all
}

// Copied, so a spec taken from a builder does not change when the builder takes another hook.
function copyHooks(hooks: Hooks | undefined): AuthoredHooks | undefined {
  if (hooks === undefined) {
    return undefined
  }

  const copy: Hooks = {}
  for (const name of REQUEST_HOOK_NAMES) {
    const list = hooks[name]
    if (list !== undefined) {
      ;(copy as Record<string, unknown[]>)[name] = [...list]
    }
  }

  return copy
}
