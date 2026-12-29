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
 * Runs `next` in a context, such as that of `AsyncLocalStorage.run`: calls it once, before it returns, and returns what it
 * returned. The server calls it each time it goes on with the request, so it only enters a context: time or count a request in
 * `onRequest` and `onResponse`. See {@link ServerHooks.wrap}.
 */
export type RequestWrapper = <T>(next: () => T) => T

/**
 * Runs once the request is routed, and answers or fails as a {@link RequestHook} does. It may return a
 * {@link RequestWrapper}, at once or from a promise: all the server runs for the request from then on is inside that function,
 * from the `onRequest` hooks after this one to the end of the request scope. It is added inside those the request has, and
 * covers what {@link ServerHooks.wrap} says. It is not called for a request answered or expired by then.
 *
 * What the function throws is answered by the error handlers, outside it, or logged once the request is answered. It is not
 * called again. What it throws in a call of yours that answers, such as `ctx.body(...)`, reaches you first.
 *
 * @example
 * ```ts
 * app.onRequest(ctx => next => tenancy.run(ctx.req.header('x-tenant'), next))
 *
 * app.onRequest(async ctx => {
 *   const tenant = await tenants.find(ctx.req.header('x-tenant'))
 *   return next => tenancy.run(tenant, next)
 * })
 * ```
 */
export type OnRequestHook<V = Record<never, never>, C = Record<never, never>> = (
  ctx: IContext<V, C>,
) => void | RequestWrapper | Promise<void | RequestWrapper>

/**
 * Runs once the request is answered, before the answer goes out: may write the status and headers, and replace the
 * body. Returning `undefined` keeps the payload; returning `null` sends no body.
 *
 * It is handed a stream once that has its first chunk, or has ended, unless the answer sends no body, such as one to a
 * `HEAD`. A stream that fails before that is answered as an error, and the hooks run over that answer alone.
 *
 * The header a route's constraint adds to `Vary`, such as `Accept-Version`, is written after these hooks: one that
 * reads `Vary` does not see it.
 *
 * A hook that replaces the body drops the `Content-Length` written so far. One that answers with a stream of a known
 * length sets it in the same call.
 *
 * When the hooks answer with a value that is not a stream, the stream the first hook was handed is cancelled, unless a
 * hook locked it by piping it or taking a reader. Any other stream a hook is handed and answers in place of, and one it
 * locked, is the hook's to cancel or read.
 * A throw over the route's own answer is answered by the error handlers, and the hooks run again over theirs. A throw
 * over the answer of a route's or a controller's error handler goes on to the global ones; over any other answer to an
 * error, it is answered with a plain 500. An answer whose headers the runtime refuses to send is answered the same way,
 * and that plain 500 carries none of them.
 */
export type OnSendHook<V = Record<never, never>, C = Record<never, never>> = (
  ctx: IContext<V, C>,
  payload: SendPayload,
) => SendPayload | void | Promise<SendPayload | void>

/**
 * Runs when the request fails, before the error handlers answer it. It observes: it cannot handle the error, and a
 * throw from it is logged while the error goes on to the handlers.
 */
export type OnErrorHook<V = Record<never, never>, C = Record<never, never>> = (
  ctx: IContext<V, C>,
  err: Error,
) => void | Promise<void>

/**
 * Runs once the body is read, before the request is validated: it is handed the body as the route read it, or as
 * the hook before it left it, and what it returns becomes the body the route's schema validates. The handler reads
 * what validation leaves of it, or that body itself on a route with no body schema. Returning `undefined` keeps the
 * body, and so does returning the context, which its chained methods return; `null` is a body.
 *
 * The body is parsed, or the bytes or the stream of a route that reads it raw, and `undefined` for a request with
 * none. A form that `multipart()` leaves unread is handed as `undefined`, and what the hook returns for it is not
 * used.
 */
export type OnBeforeValidationHook<V = Record<never, never>, C = Record<never, never>> = (
  ctx: IContext<V, C>,
  body: unknown,
) => unknown

/**
 * Runs right before a value is written as JSON, whoever answered with it: the handler, by returning it or through
 * `ctx.body(...)` or an error helper such as `ctx.badRequest(...)`, a hook, a guard or an error handler. It is handed that
 * value, or what the hook before it left of it, and what it returns is written in its place. Returning `undefined` keeps
 * the value, and so does returning the context, which its chained methods return; `null` is a value.
 *
 * It does not run for what goes out as it is: text, bytes, a `Blob`, a stream, a `Response`, or no body at all. The rows of
 * a generator, of a stream or of `NDJSON(...)` do not go through it either. A `Responder` is not handed to it, but the
 * object its `respond()` returns is. The problem that answers an error by default, or an error helper given no value, is
 * text already.
 *
 * It may write the status and headers, and a route's response schema for that status writes what it leaves. It answers
 * with what it returns: `ctx.sent` is `true` in it, and `ctx.body(...)` changes nothing.
 *
 * A hook that throws or rejects is answered by the error handlers, and its failure is never thrown to the code that
 * answered. Over an answer given through the context, it ends the request's first pass: see {@link IContext.expired}. What
 * the hooks leave and JSON or the response schema refuses is thrown from `ctx.body(...)`, as it is with no hook; once a hook
 * is asynchronous that call has returned, and the error handlers answer it too.
 *
 * A controller's method decorated as this hook runs once the request has reached the controller, so not over the answer
 * of a hook before that.
 *
 * A route's declared output, which a typed client reads, stays its handler's or its response schema's: it does not follow
 * what the hook returns.
 */
export type OnBeforeSerializationHook<V = Record<never, never>, C = Record<never, never>> = (
  ctx: IContext<V, C>,
  value: unknown,
) => unknown

/**
 * The request lifecycle, in the order a request meets it: `onRequest` once the request is routed,
 * `onBeforeValidation` once its body is read, `onBeforeHandler` right before the handler, `onBeforeSerialization` before
 * the answer is written as JSON, when it is, `onSend` before the answer goes out, and `onResponse` once it has left. `onError` runs when the
 * request fails at any point up to `onSend`, or when an answer that is not an error's cannot go out: an `onSend` hook
 * fails over it, the runtime refuses its headers, or it is a stream that fails before its first chunk.
 *
 * The `.vars(...)` functions, then the guards, run at `onBeforeValidation`: after the hooks the server and its plugins
 * added there, and before those of the router, the controller and the route. Every `onRequest` hook runs before them, so
 * one that answers a request answers it for a caller no guard has checked.
 *
 * Exactly one of `onResponse` and `onRequestAborted` runs, the second when the request ends before its answer has left
 * whole: `ctx.signal.reason` tells a streamed answer that failed from a client that left. `onRequestEnd` runs last, after
 * either.
 *
 * `V` is what `ctx.vars` holds once the route's `.vars(...)` functions have run. `H` is what it holds at the points that
 * also run for a request they did not run for: `onRequest`, `onBeforeSerialization`, `onSend`, `onResponse`, `onError`, `onRequestAborted` and
 * `onRequestEnd`.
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
   * Runs once for every request to the scope's routes, and on the server for requests no route matched too, as soon as its
   * context exists, and returns the function the whole request runs in: a call to `AsyncLocalStorage.run`, say. It runs
   * before guards, and before the request's frame and request scope open, in the continuation that handed the server the
   * request. That is where to read what was active when the request arrived, such as an instrumentation's span. Inject
   * nothing request-scoped here: use `ctx`.
   *
   * All the server runs for the request is inside the function it returned: guards, hooks, parsers, schemas, the handler,
   * the error handlers, what writes the answer and what follows it, wherever the answer comes from, such as the listener of an
   * event another request emits. The server calls that function each time it goes on with the request, after a promise or a
   * timer for instance, and often from inside itself. So it only enters a context: time or count a request in `onRequest` and
   * `onResponse`.
   *
   * What the server does not call is beyond it: the rest of a function of yours, or of a plugin, once it has awaited
   * something, and the reads of a stream the handler returned. A function that enters an `AsyncLocalStorage` covers these
   * too, as the storage is carried along. One that sets a variable does not.
   *
   * The first one added is the outermost, a server's around a router's, and what an `onRequest` hook returns is inside them
   * all.
   *
   * Synchronous and cheap. A throw or an answer such as `ctx.body(...)` fails the request (`ErrConfiguration` for the
   * second); the other `wrap` hooks still run, the handler and the request hooks before it do not, and the error handler
   * answers. So it does when the function returned throws, outside that function, which is not called again. Once the request
   * is answered, that is logged. What it throws in a call of yours that answers, such as `ctx.body(...)`, reaches you first.
   * A server that has closed answers 503 before any context exists, and runs none.
   *
   * @example
   * ```ts
   * app.wrap(ctx => {
   *   const tenant = ctx.req.header('x-tenant')
   *   return next => tenancy.run(tenant, next)
   * })
   * ```
   */
  wrap: (ctx: IContext<Record<never, never>, C>, kit: HTTPSetupContext<C>) => RequestWrapper
  /**
   * Runs once for each route, after every plugin has registered and before the server reads the route. It reads the
   * route, writes the fields of {@link RouteDefinition} the server reads afterwards, and may add hooks to it with its
   * `on…` methods, such as `route.onRequest(...)`. Synchronous; what it returns is ignored.
   *
   * `kit.server` is the route's own scope: `kit.server.mount(...)` registers routers at once, under the route's place.
   * A hook sees what the `onRoute` hooks that ran before it wrote, so a hook that rewrites routes is registered before
   * the plugins that read them.
   */
  onRoute: (
    route: RouteDefinition,
    kit: Omit<HTTPSetupContext<C>, 'server'> & { readonly server: RouteScopeServer },
  ) => void | undefined | RouteDefinition
  /** Runs once the server is built, before it serves a request. */
  onReady: (kit: HTTPSetupContext<C>) => void | Promise<void>
  /**
   * Runs once every server of the application listens, so `server.address` is set, one hook after another. It runs in
   * the background: `run()` does not wait for it, requests may be served meanwhile, and a failure is logged. `close()`
   * does not wait for one still running: a hook that opens something awaits it in `onClose`.
   *
   * It does not run on a server that never listens: after `bootstrap()` alone, under no adapter, or when a host does the
   * listening.
   */
  onListen: (kit: HTTPSetupContext<C>) => void | Promise<void>
  /**
   * Runs once when the server begins to close, one hook after another, while the requests in flight still run. Until
   * the last one ends, a new request is answered as `return503OnClosing` says. That is where a plugin ends the
   * answers it holds open, such as a stream or a long poll, so the close does not wait for them until the shutdown
   * budget cuts them. `onClose` runs once every `onBeforeClose` has ended and every request in flight has been
   * answered.
   *
   * A failure is logged, the next hook still runs, and `close()` reports it as it does a failing `onClose`.
   */
  onBeforeClose: (kit: HTTPSetupContext<C>) => void | Promise<void>
  /**
   * Runs once every `onBeforeClose` has ended, the server has stopped serving and every request in flight has been
   * answered.
   */
  onClose: (kit: HTTPSetupContext<C>) => void | Promise<void>
}

export type RequestHookName = keyof RequestHooks

export type HookName = RequestHookName | keyof ServerHooks

/** The function a hook at `K` takes. */
export type HookFn<K extends HookName, C = unknown> = (RequestHooks<Record<never, never>, C> & ServerHooks<C>)[K]

/** One method per request hook point: each adds `fn` at the point it is named after, after the hooks already there. */
export interface RequestHookMethods<V = Record<never, never>, C = Record<never, never>, H = V> {
  /**
   * Adds a hook that runs once the request is routed. A hook added to a server runs for a request no route matched too,
   * with `ctx.route` undefined. It may return a function the rest of the request runs in: see {@link OnRequestHook}.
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
   * Adds a hook that runs when a request ends before its answer has left whole, in place of `onResponse`. It runs at
   * once, while the handler or an `onRequest` hook may still run: release what a request holds in `onRequestEnd`.
   */
  onRequestAborted(fn: RequestHook<H, C>): this
  /**
   * Adds a hook that runs last for every request, after `onResponse` or `onRequestAborted`. A handler that timed out,
   * answered early or was cut may still be running.
   */
  onRequestEnd(fn: RequestHook<H, C>): this
}

/** One method per server hook point. */
export interface ServerHookMethods<C = unknown> {
  /**
   * Adds a function that runs for every request to the scope's routes as soon as its context exists, and returns what the
   * whole request runs in. It is synchronous: see {@link ServerHooks.wrap}.
   */
  wrap(fn: ServerHooks<C>['wrap']): this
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
  wrap(fn: ServerHooks<C>['wrap']): this {
    this[kAddHook]('wrap', fn)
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

/** One entry of a request hook point: answers with nothing, or a thenable the runner waits on. Fails by throwing. */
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
  /**
   * Whether its first pass is over: its timeout fired, a forced close cut it, its answer was taken back, or what wraps it
   * failed.
   */
  readonly expired?: boolean
}

/**
 * Runs `entries` in order, staying synchronous until an entry returns a thenable, and running none once the request
 * is answered, or its first pass is over. A throw or a rejection is left to the caller.
 */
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
      return follow(ctx, result, () => runFrom(entries, ctx, i + 1))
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
      return follow(ctx, result, wrap =>
        typeof wrap === 'function' ? { wrap, next: i + 1 } : runRequestHooks(entries, ctx, i + 1),
      )
    }
    if (typeof result === 'function') {
      return { wrap: result, next: i + 1 }
    }
  }
}

/**
 * Hands `payload` through `entries` in order, sync-first: an entry returning `undefined` keeps it. A throw or a
 * rejection is left to the caller, which holds `payload` alone: a stream an earlier entry returned in its place, often
 * piped from it, is cancelled first, so its source is released.
 *
 * `after` is called once each entry has settled, before the next one runs, with whether it replaced the payload; not for
 * an entry that failed.
 */
export function runSendHooks<X extends object>(
  entries: readonly SendEntry<X>[],
  ctx: X,
  payload: SendPayload,
  after?: (ctx: X, replaced: boolean) => void,
): SendPayload | Promise<SendPayload> {
  return sendFrom(entries, ctx, payload, 0, payload, after)
}

function sendFrom<X extends object>(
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
      return follow(
        ctx,
        result,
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
 * Runs `entries` in order, sync-first, whether or not the request is answered. A throw or rejection goes to `failed`,
 * and the next entry still runs: one observer that fails does not silence the others.
 */
export function runErrorHooks<X extends object>(
  entries: readonly ErrorEntry<X>[],
  ctx: X,
  err: Error,
  failed: (err: Error) => void,
): void | Promise<void> {
  return runEach(entries as readonly ((ctx: X, arg: unknown) => void | PromiseLike<void>)[], ctx, err, failed, ctx)
}

/**
 * Runs every entry in order, sync-first, whether or not the request is answered. A throw or rejection goes to
 * `failed`, and the next entry still runs. `by` runs what follows an entry that is asynchronous.
 */
export function runAll<X extends object>(
  entries: readonly HookEntry<X>[],
  ctx: X,
  failed: (err: Error) => void,
  by: object = ctx,
): void | Promise<void> {
  return runEach(entries, ctx, undefined, failed, by)
}

// The runners that never stop at an answered request, nor at a failure.
function runEach<X extends object>(
  entries: readonly ((ctx: X, arg: unknown) => void | PromiseLike<void>)[],
  ctx: X,
  arg: unknown,
  failed: (err: Error) => void,
  by: object,
  from = 0,
): void | Promise<void> {
  for (let i = from; i < entries.length; i++) {
    let result: void | PromiseLike<void>

    try {
      result = entries[i](ctx, arg)
      if (!isThenable(result)) {
        continue
      }
    } catch (failure) {
      failed(asError(failure))
      continue
    }

    return follow(
      by,
      result,
      () => runEach(entries, ctx, arg, failed, by, i + 1),
      failure => {
        failed(asError(failure))
        return runEach(entries, ctx, arg, failed, by, i + 1)
      },
    )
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

/** What runs a function inside a request. */
export interface Runs {
  run<R>(fn: () => R): R
}

/** Runs `fn` inside the request of `ctx`: in what its `wrap` hooks returned. As it is for a `ctx` that is no request's. */
export function inside<R>(ctx: object, fn: () => R): R {
  const runs = ctx as Partial<Runs>
  return typeof runs.run === 'function' ? runs.run(fn) : fn()
}

/**
 * `value` as a promise, subscribed to at once: one that starts its work when it is subscribed to, as a query builder does,
 * starts here and not on a later tick.
 */
export function adopt<T>(value: T | PromiseLike<T>): Promise<Awaited<T>> {
  // One of a class that extends `Promise` may start its work in its own `then`.
  if (!isThenable(value) || (value instanceof Promise && value.constructor === Promise)) {
    return Promise.resolve(value) as Promise<Awaited<T>>
  }
  return new Promise((resolve, reject) => void value.then(resolve as (value: T) => void, reject))
}

/**
 * Goes on with `next` once `pending` settles, or with `failed` when it rejects, inside the request of `ctx`: a promise calls
 * back outside of it. What they return is subscribed to there too, as {@link adopt} does. The one way this package goes on
 * with a request after a promise.
 */
export function follow<T, U>(
  ctx: object,
  pending: PromiseLike<T>,
  next: (value: Awaited<T>) => U | PromiseLike<U>,
  failed?: (err: unknown) => U | PromiseLike<U>,
): Promise<U> {
  return adopt(pending).then(
    value => inside(ctx, () => adopted(next(value))),
    failed && ((err: unknown) => inside(ctx, () => adopted(failed(err)))),
  )
}

function adopted<T>(value: T | PromiseLike<T>): T | PromiseLike<T> {
  return isThenable(value) ? (adopt(value) as Promise<T>) : value
}

/**
 * Calls `fn`, which is the application's, inside the request of `ctx`: for code of this package that has awaited something
 * before, and so runs outside of it.
 */
export function callInside<T>(ctx: object, fn: () => T | PromiseLike<T>): Promise<Awaited<T>> {
  return inside(ctx, () => adopt(fn()))
}

/**
 * {@link callInside}, settling with what `fn` failed with as well: for a caller to which that failure is an answer, such as a
 * refused credential. It rejects only when the request could not be entered, and `fn` was not called.
 */
export function tryInside<T>(
  ctx: object,
  fn: () => T | PromiseLike<T>,
): Promise<{ readonly value: Awaited<T> } | { readonly failure: Error }> {
  return inside(ctx, async () => {
    try {
      return { value: await adopt(fn()) }
    } catch (failure) {
      return { failure: failure as Error }
    }
  })
}

/**
 * What `get` gives, a service of the application's, with each of its methods called inside the request of `ctx`, as
 * {@link callInside} does, and `get` too, which may build it.
 */
export function insideOf<S extends object>(ctx: object, get: () => S): S {
  const service = inside(ctx, get)
  // Over an empty object: a proxy of a frozen service could not give another function in place of one of its own.
  return new Proxy({} as S, {
    get(_target, key) {
      const value: unknown = Reflect.get(service, key, service)
      if (typeof value !== 'function') {
        return value
      }
      return (...args: unknown[]): unknown =>
        inside(ctx, () => {
          const result: unknown = Reflect.apply(value, service, args)
          return isThenable(result) ? adopt(result) : result
        })
    },
  })
}

/**
 * Hands `value` to `next` now, or once it settles, inside the request of `ctx`: the sync-first step every runner chains
 * with. Named so that this module is not itself a thenable, which a `then` export would make it to `await import(...)`.
 */
export function andThen<T, U>(
  ctx: object,
  value: T | PromiseLike<T>,
  next: (value: T) => U | PromiseLike<U>,
): U | PromiseLike<U> {
  return isThenable(value) ? follow(ctx, value, next as (value: Awaited<T>) => U | PromiseLike<U>) : next(value)
}

/** Whether `value` is a promise or another thenable, which the sync-first runners wait on. */
export function isThenable<T>(value: T | PromiseLike<T>): value is PromiseLike<T> {
  return typeof (value as PromiseLike<T> | null | undefined)?.then === 'function'
}

/**
 * What was thrown, as an `Error`: an `Error` comes back as it is, anything else is wrapped in one. Never throws: a value
 * with no string form is named by its type.
 */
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
