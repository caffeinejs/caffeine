import { errMessage } from '@caffeinejs/std/err'

import type { IContext } from '../../context.js'
import type { HTTPSetupContext, RouteScopeServer } from '../../plugin.js'
import { ErrConfiguration } from '../error/common.js'
import type { BodyMode } from '../routing/spec.js'
import type {
  BodyOf,
  BodyParserArgs,
  BodyParserMethods,
  BodyParserOp,
  BodyParserSource,
  BodyParserType,
} from '../server/body_parser.js'
import type { RouteDefinition } from './route_definition.js'

/** What goes out as a body: text, bytes, a stream, or none. */
export type SendPayload = string | Uint8Array | ReadableStream<Uint8Array> | null

/** A request hook: runs for each request at its point, and answers with `ctx.body(...)` or fails by throwing. */
export type RequestHook<V = Record<never, never>, C = Record<never, never>> = (
  ctx: IContext<V, C>,
) => void | Promise<void>

/**
 * Runs the rest of a request in a callback, such as that of `AsyncLocalStorage.run`: calls `next` once, before it returns,
 * and returns what `next` returned.
 */
export type RequestWrapper = <T>(next: () => T) => T

/**
 * Runs once the request is routed, ahead of every guard: what it answers goes to a caller no guard has checked. It may
 * return a {@link RequestWrapper}, which the rest of the request then runs inside.
 *
 * @example
 * ```ts
 * app.onRequest(ctx => next => tenancy.run(ctx.req.header('x-tenant'), next))
 * ```
 */
export type OnRequestHook<V = Record<never, never>, C = Record<never, never>> = (
  ctx: IContext<V, C>,
) => void | RequestWrapper | Promise<void | RequestWrapper>

/**
 * Runs before the answer goes out: it may write the status and headers, and replace the body. Returning `undefined`
 * keeps the payload, and returning `null` sends no body.
 */
export type OnSendHook<V = Record<never, never>, C = Record<never, never>> = (
  ctx: IContext<V, C>,
  payload: SendPayload,
) => SendPayload | void | Promise<SendPayload | void>

/** Observes a request that failed, and cannot handle the error. What it throws is logged. */
export type OnErrorHook<V = Record<never, never>, C = Record<never, never>> = (
  ctx: IContext<V, C>,
  err: Error,
) => void | Promise<void>

/**
 * Runs once the body is read, before the request is validated, and returns the body to validate. Returning `undefined`
 * or the context keeps the body, and `null` is a body.
 */
export type OnBeforeValidationHook<V = Record<never, never>, C = Record<never, never>> = (
  ctx: IContext<V, C>,
  body: unknown,
) => unknown

/**
 * Runs right before a value is written as JSON, and returns the value to write. Returning `undefined` or the context
 * keeps the value, and `null` is a value.
 */
export type OnBeforeSerializationHook<V = Record<never, never>, C = Record<never, never>> = (
  ctx: IContext<V, C>,
  value: unknown,
) => unknown

/**
 * The function of each request hook point. `V` is what `ctx.vars` holds once the `.vars(...)` functions have run, and
 * `H` what it holds at the points that also run for a request they did not run for.
 */
export interface RequestHooks<V = Record<never, never>, C = Record<never, never>, H = V> {
  onRequest: OnRequestHook<H, C>
  onBeforeValidation: OnBeforeValidationHook<V, C>
  onBeforeHandler: RequestHook<V, C>
  onBeforeSerialization: OnBeforeSerializationHook<H, C>
  onSend: OnSendHook<H, C>
  onResponse: RequestHook<H, C>
  onError: OnErrorHook<H, C>
  onRequestAborted: RequestHook<H, C>
  onRequestEnd: RequestHook<H, C>
}

/** The server lifecycle, handed the context of the plugin or application that added the hook. */
export interface ServerHooks<C = unknown> {
  /**
   * Runs for every request the plugin covers, as soon as its context exists and before the request scope opens. It must
   * be synchronous and must not answer; inject nothing request-scoped, and use `ctx`.
   */
  onContext: (ctx: IContext<Record<never, never>, C>, kit: HTTPSetupContext<C>) => void
  /**
   * Runs once for each route, before the server reads it: it may write the route's fields and add hooks to it. It must
   * be synchronous.
   */
  onRoute: (
    route: RouteDefinition,
    kit: Omit<HTTPSetupContext<C>, 'server'> & { readonly server: RouteScopeServer },
  ) => void | undefined | RouteDefinition
  /** Runs once the server is built, before it serves a request. */
  onReady: (kit: HTTPSetupContext<C>) => void | Promise<void>
  /**
   * Runs in the background once every server of the application listens, so `server.address` is set. A failure is
   * logged, and a server that never listens does not run it.
   */
  onListen: (kit: HTTPSetupContext<C>) => void | Promise<void>
  /**
   * Runs once the server begins to close, while the requests in flight still run. End the answers the plugin holds open
   * here, such as a stream, so that the close does not wait for them.
   */
  onBeforeClose: (kit: HTTPSetupContext<C>) => void | Promise<void>
  /** Runs once the server has stopped serving and every request in flight has been answered. */
  onClose: (kit: HTTPSetupContext<C>) => void | Promise<void>
}

export type RequestHookName = keyof RequestHooks

export type HookName = RequestHookName | keyof ServerHooks

/** The function a hook at `K` takes. */
export type HookFn<K extends HookName, C = unknown> = (RequestHooks<Record<never, never>, C> & ServerHooks<C>)[K]

/** One method per request hook point: each adds `fn` at the point it is named after. */
export interface RequestHookMethods<V = Record<never, never>, C = Record<never, never>, H = V> {
  /**
   * Adds a hook that runs once the request is routed, ahead of every guard: see {@link OnRequestHook}. On a server, it
   * also runs for a request no route matched, with `ctx.route` undefined.
   */
  onRequest(fn: OnRequestHook<H, C>): this
  /**
   * Adds a hook that runs once the body is read, before the request is validated, and may replace the body: see
   * {@link OnBeforeValidationHook}.
   */
  onBeforeValidation(fn: OnBeforeValidationHook<V, C>): this
  /** Adds a hook that runs right before the handler, once the request is validated. */
  onBeforeHandler(fn: RequestHook<V, C>): this
  /**
   * Adds a hook that runs right before a value is written as JSON, whoever answered with it, and may replace that value:
   * see {@link OnBeforeSerializationHook}.
   */
  onBeforeSerialization(fn: OnBeforeSerializationHook<H, C>): this
  /** Adds a hook that runs before the answer goes out, and may replace its body: see {@link OnSendHook}. */
  onSend(fn: OnSendHook<H, C>): this
  /** Adds a hook that runs once the answer has left. It does not run for an aborted request. */
  onResponse(fn: RequestHook<H, C>): this
  /** Adds a hook that observes a failure, and cannot handle it: see {@link OnErrorHook}. */
  onError(fn: OnErrorHook<H, C>): this
  /**
   * Adds a hook that runs when a request ends before its answer has left whole, in place of `onResponse`. The handler
   * may still be running: release what a request holds in `onRequestEnd`.
   */
  onRequestAborted(fn: RequestHook<H, C>): this
  /** Adds a hook that runs last, for a request answered or aborted. The handler may still be running. */
  onRequestEnd(fn: RequestHook<H, C>): this
}

/** One method per server hook point. */
export interface ServerHookMethods<C = unknown> {
  /**
   * Adds a hook that runs for every request to the scope's routes as soon as its context exists. It is synchronous:
   * see {@link ServerHooks.onContext}.
   */
  onContext(fn: ServerHooks<C>['onContext']): this
  /** Adds a hook that runs once for each route, before it serves. It is synchronous: see {@link ServerHooks}. */
  onRoute(fn: ServerHooks<C>['onRoute']): this
  /** Adds a hook that runs once the server is built, before it serves a request. */
  onReady(fn: ServerHooks<C>['onReady']): this
  /** Adds a hook that runs in the background once the servers listen: see {@link ServerHooks.onListen}. */
  onListen(fn: ServerHooks<C>['onListen']): this
  /**
   * Adds a hook that runs once when the server begins to close, while requests in flight still run: see
   * {@link ServerHooks.onBeforeClose}.
   */
  onBeforeClose(fn: ServerHooks<C>['onBeforeClose']): this
  /** Adds a hook that runs once the server has stopped serving and answered every request in flight. */
  onClose(fn: ServerHooks<C>['onClose']): this
}

export const kAddHook = Symbol('@caffeinejs/http:addHook')
export const kAddBodyParser = Symbol('@caffeinejs/http:addBodyParser')

export abstract class RequestHookAdder<
  V = Record<never, never>,
  C = Record<never, never>,
  H = V,
> implements RequestHookMethods<V, C, H> {
  onRequest(fn: OnRequestHook<H, C>): this {
    this[kAddHook]('onRequest', fn)
    return this
  }

  onBeforeValidation(fn: OnBeforeValidationHook<V, C>): this {
    this[kAddHook]('onBeforeValidation', fn)
    return this
  }

  onBeforeHandler(fn: RequestHook<V, C>): this {
    this[kAddHook]('onBeforeHandler', fn)
    return this
  }

  onBeforeSerialization(fn: OnBeforeSerializationHook<H, C>): this {
    this[kAddHook]('onBeforeSerialization', fn)
    return this
  }

  onSend(fn: OnSendHook<H, C>): this {
    this[kAddHook]('onSend', fn)
    return this
  }

  onResponse(fn: RequestHook<H, C>): this {
    this[kAddHook]('onResponse', fn)
    return this
  }

  onError(fn: OnErrorHook<H, C>): this {
    this[kAddHook]('onError', fn)
    return this
  }

  onRequestAborted(fn: RequestHook<H, C>): this {
    this[kAddHook]('onRequestAborted', fn)
    return this
  }

  onRequestEnd(fn: RequestHook<H, C>): this {
    this[kAddHook]('onRequestEnd', fn)
    return this
  }

  /** Adds `fn` at `name`. */
  protected abstract [kAddHook](name: RequestHookName, fn: RequestHooks<V, C, H>[RequestHookName]): void
}

export abstract class HookAdder<C = unknown>
  extends RequestHookAdder<Record<never, never>, C>
  implements ServerHookMethods<C>, BodyParserMethods
{
  onContext(fn: ServerHooks<C>['onContext']): this {
    this[kAddHook]('onContext', fn)
    return this
  }

  onRoute(fn: ServerHooks<C>['onRoute']): this {
    this[kAddHook]('onRoute', fn)
    return this
  }

  onReady(fn: ServerHooks<C>['onReady']): this {
    this[kAddHook]('onReady', fn)
    return this
  }

  onListen(fn: ServerHooks<C>['onListen']): this {
    this[kAddHook]('onListen', fn)
    return this
  }

  onBeforeClose(fn: ServerHooks<C>['onBeforeClose']): this {
    this[kAddHook]('onBeforeClose', fn)
    return this
  }

  onClose(fn: ServerHooks<C>['onClose']): this {
    this[kAddHook]('onClose', fn)
    return this
  }

  /**
   * Adds a parser for request bodies of `type` to this server: see {@link BodyParserMethods.bodyParser}.
   *
   * @throws ErrPipelineSealed on a listener once its server is built, and ErrConfiguration on a plugin's
   *   `context.server` once the plugin has returned.
   */
  bodyParser<M extends BodyMode = 'buffer'>(
    type: BodyParserType,
    parser: BodyParserSource<BodyOf<M>>,
    ...[options]: BodyParserArgs<M>
  ): this {
    this[kAddBodyParser]('bodyParser', { kind: 'add', type, parser, body: options?.body ?? 'buffer' })
    return this
  }

  /**
   * Removes the parser this server has for each `type`: see {@link BodyParserMethods.removeBodyParser}.
   *
   * @throws ErrPipelineSealed on a listener once its server is built, and ErrConfiguration on a plugin's
   *   `context.server` once the plugin has returned.
   */
  removeBodyParser(type: BodyParserType): this {
    this[kAddBodyParser]('removeBodyParser', { kind: 'remove', type })
    return this
  }

  /**
   * Removes every parser of this server: see {@link BodyParserMethods.removeAllBodyParsers}.
   *
   * @throws ErrPipelineSealed on a listener once its server is built, and ErrConfiguration on a plugin's
   *   `context.server` once the plugin has returned.
   */
  removeAllBodyParsers(): this {
    this[kAddBodyParser]('removeAllBodyParsers', { kind: 'removeAll' })
    return this
  }

  protected abstract override [kAddHook](name: HookName, fn: HookFn<HookName, C>): void

  /** Adds `op`, the call the method `name` made. */
  protected abstract [kAddBodyParser](name: keyof BodyParserMethods, op: BodyParserOp): void
}

/** The request points, in the order a request meets them. */
export const REQUEST_HOOK_NAMES: readonly RequestHookName[] = [
  'onRequest',
  'onBeforeValidation',
  'onBeforeHandler',
  'onBeforeSerialization',
  'onSend',
  'onResponse',
  'onError',
  'onRequestAborted',
  'onRequestEnd',
]

/**
 * Refuses a hook point not in `names`, for a caller the types did not stop.
 *
 * @throws ErrConfiguration naming `where` and the points that exist.
 */
export function assertHookName<K extends string>(name: string, names: readonly K[], where: string): asserts name is K {
  if ((names as readonly string[]).includes(name)) {
    return
  }

  throw new ErrConfiguration(
    errMessage(`Cannot add a hook at "${name}" ${where}: it is not a hook`)
      .solutions(`Use one of ${names.map(n => `"${n}"`).join(', ')}`)
      .reference('@caffeinejs/http', ErrConfiguration)
      .build(),
  )
}

/** One entry of a request hook point, which answers with nothing or a thenable, and fails by throwing. */
export type HookEntry<X> = (ctx: X) => void | PromiseLike<void>

/** One entry of `onRequest`: as a {@link HookEntry}, or answers with what the rest of the request runs in. */
export type RequestEntry<X> = (ctx: X) => void | RequestWrapper | PromiseLike<void | RequestWrapper>

/** What an entry of `onRequest` returned to run the rest in, and the entry to go on with inside it. */
export interface Wrapping {
  readonly wrap: RequestWrapper
  readonly next: number
}

/** One entry of `onSend`: `undefined` keeps the payload. */
export type SendEntry<X> = (ctx: X, payload: SendPayload) => SendPayload | void | PromiseLike<SendPayload | void>

/** One entry of a point that hands a value on, `onBeforeValidation` or `onBeforeSerialization`: `undefined` keeps it. */
export type ValueEntry<X> = (ctx: X, value: unknown) => unknown

/** One entry of `onError`. */
export type ErrorEntry<X> = (ctx: X, err: Error) => void | PromiseLike<void>

/** What a runner stops at: a request already answered, or whose first pass is over. */
export interface Answerable {
  readonly sent: boolean
  /** Whether its first pass is over, as when its timeout fired or a forced close cut it. */
  readonly expired?: boolean
}

/** Runs `entries` in order until the request is answered or its first pass is over, waiting for each thenable. */
export function runHooks<X extends Answerable>(entries: readonly HookEntry<X>[], ctx: X): void | Promise<void> {
  return runFrom(entries, ctx, 0)
}

function runFrom<X extends Answerable>(entries: readonly HookEntry<X>[], ctx: X, from: number): void | Promise<void> {
  for (let i = from; i < entries.length; i++) {
    if (ctx.sent || ctx.expired === true) {
      return
    }

    const result = entries[i](ctx)

    if (isThenable(result)) {
      return Promise.resolve(result).then(() => runFrom(entries, ctx, i + 1))
    }
  }
}

/** As {@link runHooks} from the entry at `from`, but stops at one that returns a {@link RequestWrapper}. */
export function runRequestHooks<X extends Answerable>(
  entries: readonly RequestEntry<X>[],
  ctx: X,
  from: number,
): void | Wrapping | Promise<void | Wrapping> {
  for (let i = from; i < entries.length; i++) {
    if (ctx.sent || ctx.expired === true) {
      return
    }

    const result = entries[i](ctx)

    if (isThenable(result)) {
      return Promise.resolve(result).then(wrap =>
        typeof wrap === 'function' ? { wrap, next: i + 1 } : runRequestHooks(entries, ctx, i + 1),
      )
    }
    if (typeof result === 'function') {
      return { wrap: result, next: i + 1 }
    }
  }
}

/**
 * Hands `payload` through `entries` in order, and cancels the stream an entry returned when a later one fails.
 *
 * @param after - Called once each entry has settled without failing, with whether it replaced the payload.
 */
export function runSendHooks<X>(
  entries: readonly SendEntry<X>[],
  ctx: X,
  payload: SendPayload,
  after?: (ctx: X, replaced: boolean) => void,
): SendPayload | Promise<SendPayload> {
  return sendFrom(entries, ctx, payload, 0, payload, after)
}

function sendFrom<X>(
  entries: readonly SendEntry<X>[],
  ctx: X,
  payload: SendPayload,
  from: number,
  origin: SendPayload,
  after: ((ctx: X, replaced: boolean) => void) | undefined,
): SendPayload | Promise<SendPayload> {
  let current = payload

  for (let i = from; i < entries.length; i++) {
    let result: ReturnType<SendEntry<X>>
    try {
      result = entries[i](ctx, current)
    } catch (err) {
      abandon(current, origin, err)
      throw err
    }

    if (isThenable(result)) {
      const before = current
      return Promise.resolve(result).then(
        next => {
          const kept = next === undefined ? before : next
          after?.(ctx, kept !== before)
          return sendFrom(entries, ctx, kept, i + 1, origin, after)
        },
        (err: unknown) => {
          abandon(before, origin, err)
          throw err
        },
      )
    }

    const kept = result === undefined ? current : result
    after?.(ctx, kept !== current)
    current = kept
  }

  return current
}

// A stream an entry returned in place of the caller's payload, which nothing will read now.
function abandon(current: SendPayload, origin: SendPayload, reason: unknown): void {
  if (current !== origin && current instanceof ReadableStream) {
    current.cancel(reason).catch(() => undefined)
  }
}

/**
 * Runs every `onError` entry in order, whether or not the request is answered, and hands what one throws to `failed`.
 */
export function runErrorHooks<X>(
  entries: readonly ErrorEntry<X>[],
  ctx: X,
  err: Error,
  failed: (err: Error) => void,
): void | Promise<void> {
  return runEach(entries as readonly ((ctx: X, arg: unknown) => void | PromiseLike<void>)[], ctx, err, failed)
}

/** Runs every entry in order, whether or not the request is answered, and hands what one throws to `failed`. */
export function runAll<X>(
  entries: readonly HookEntry<X>[],
  ctx: X,
  failed: (err: Error) => void,
): void | Promise<void> {
  return runEach(entries, ctx, undefined, failed)
}

// The runners that never stop at an answered request, nor at a failure.
function runEach<X>(
  entries: readonly ((ctx: X, arg: unknown) => void | PromiseLike<void>)[],
  ctx: X,
  arg: unknown,
  failed: (err: Error) => void,
  from = 0,
): void | Promise<void> {
  for (let i = from; i < entries.length; i++) {
    let result: void | PromiseLike<void>
    let pending: boolean

    try {
      result = entries[i](ctx, arg)
      pending = isThenable(result)
    } catch (failure) {
      failed(asError(failure))
      continue
    }

    if (pending) {
      return Promise.resolve(result).then(
        () => runEach(entries, ctx, arg, failed, i + 1),
        (failure: unknown) => {
          failed(asError(failure))
          return runEach(entries, ctx, arg, failed, i + 1)
        },
      )
    }
  }
}

/** A callback-style hook as an entry, settled synchronously when `done` is called before the hook returns. */
export function callbackEntry<X>(hook: (ctx: X, done: (err?: Error) => void) => void): HookEntry<X> {
  return ctx => {
    let sync = true
    let settled = false
    let failure: Error | undefined
    let resolve: (() => void) | undefined
    let reject: ((err: Error) => void) | undefined

    hook(ctx, err => {
      if (sync) {
        settled = true
        failure = err
      } else if (err === undefined) {
        resolve!()
      } else {
        reject!(err)
      }
    })

    sync = false

    if (settled) {
      if (failure !== undefined) {
        throw failure
      }

      return
    }

    return new Promise<void>((res, rej) => {
      resolve = res
      reject = rej
    })
  }
}

/** Hands `value` to `next` now, or once it settles. */
// Not named `then`: that export would make the module a thenable, which `await import(...)` would call.
export function andThen<T, U>(value: T | PromiseLike<T>, next: (value: T) => U | PromiseLike<U>): U | PromiseLike<U> {
  return isThenable(value) ? Promise.resolve(value).then(next) : next(value)
}

/** Whether `value` is a promise or another thenable, which the sync-first runners wait on. */
export function isThenable<T>(value: T | PromiseLike<T>): value is PromiseLike<T> {
  return typeof (value as PromiseLike<T> | null | undefined)?.then === 'function'
}

/** What was thrown, as an `Error`: an `Error` comes back as it is, and anything else is wrapped in one. */
export function asError(value: unknown): Error {
  try {
    if (value instanceof Error) {
      return value
    }
  } catch {
    // A value whose prototype cannot be read is not an Error.
  }

  try {
    return new Error(String(value))
  } catch {
    return new Error(`Cannot print the thrown ${typeof value}: it has no string form`)
  }
}
