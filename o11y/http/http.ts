import { ErrFeatureNotInstalled } from '@caffeinejs/application'
import { contextKey, ContextStorage, type ExecutionContext } from '@caffeinejs/di'
import {
  ErrConfiguration,
  ErrHTTP,
  RouteOptions,
  type CorrelationIDFunction,
  type HookRun,
  type HTTPPlugin,
  type HTTPPluginConfigurer,
  type HTTPSetupContext,
  type IContext,
  type IRequest,
} from '@caffeinejs/http'
import { formatDuration, Second, type Duration } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'
import {
  context as otelContext,
  createContextKey,
  diag,
  isSpanContextValid,
  propagation,
  ProxyTracer,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
  type Attributes,
  type Context,
  type MetricOptions,
  type Span,
  type TextMapGetter,
} from '@opentelemetry/api'
import { getRPCMetadata, isTracingSuppressed, RPCType } from '@opentelemetry/core'

import { ServerOwners } from '../server_owners.js'
import {
  activeTraceID,
  ascendingBoundaries,
  carriesContext,
  DURATION_BUCKETS,
  errorType,
  instrument,
  SCOPE,
  Telemetry,
} from '../telemetry.js'

declare module '@caffeinejs/http' {
  interface RouteOptions {
    /** Read by `o11y()`: this route's signals over the plugin's, or `false` to record nothing for it. */
    telemetry?: TelemetryRouteConfig | boolean
    /** Written by `o11y()`: what is recorded for this route, and by which registration. */
    [kPolicy]?: RoutePolicy
  }
  interface ContextVariableMap {
    /** Written by `o11y()`: what the registration recording this request measures it with. */
    [kRequestState]?: RequestState
    /** Written by `o11y()`: the OpenTelemetry context the request runs in, recorded or not. */
    [kRequestContext]?: Context
  }
}

/** What `o11y()` records, and what a route's `telemetry` option overrides, member by member. */
export interface TelemetryRouteConfig {
  /** One server span per request; under an SDK instrumentation's valid server span, an `INTERNAL` child of it. */
  tracing?: boolean
  /** One `http.server.request.duration` measurement per request, unless an SDK instrumentation records it. */
  metrics?: boolean
  /** One span per hook and guard of a traced request, under its span. The handler has one whatever this says. */
  hooks?: boolean
}

const kPolicy: unique symbol = Symbol('caffeine.o11y.http.policy')
const kRequestState: unique symbol = Symbol('caffeine.o11y.http.request')
const kBuild: unique symbol = Symbol('caffeine.o11y.http.build')
const kRequestContext: unique symbol = Symbol('caffeine.o11y.http.context')
/** In the OpenTelemetry context of a request, and so in each one derived from it: what tells that request from others. */
const kRequestMark = createContextKey('caffeine.o11y.http.request')
/** In each frame of a request: the context it runs in. The server empties the request from its frames, not this. */
const kFrameContext = contextKey<Context>('@caffeinejs/o11y:context')
const kUnwrap: unique symbol = Symbol('caffeine.o11y.http.unwrap')
/** On each hook an `o11y()` adds to do its work, which gets no span from any of them. */
const kOwnHook: unique symbol = Symbol('caffeine.o11y.http.own_hook')
const METHODS: ReadonlySet<string> = new Set([
  'CONNECT',
  'DELETE',
  'GET',
  'HEAD',
  'OPTIONS',
  'PATCH',
  'POST',
  'PUT',
  'QUERY',
  'TRACE',
])
const MEMBERS: ReadonlySet<string> = new Set(['tracing', 'metrics', 'hooks'])
const TURN_OFF = 'Turn request tracing off with o11y(o => o.tracing(false))'

const HEADERS: TextMapGetter<IRequest> = {
  get: (req, name) => req.header(name),
  keys: req => Object.keys(req.header()),
}

type OwnSettings = Readonly<Required<TelemetryRouteConfig>>

interface HTTPSettings {
  readonly own: OwnSettings
  readonly durationBuckets: readonly Duration[]
}

interface RoutePolicy extends OwnSettings {
  /** The route template without the base path; `undefined` for a request no route matched. */
  readonly route: string | undefined
  /** The registration that records this route, compared by identity. */
  readonly owner: object
}

interface RequestState {
  /** The registration that began it. */
  readonly owner: object
  readonly start: number
  readonly method: string
  /** The route template with the base path; `undefined` for a request no route matched. */
  readonly route: string | undefined
  span: Span | undefined
  error: Error | undefined
  /** The SDK's instrumentation started this request's server span and records its duration. */
  readonly sdkServer: boolean
}

/** Settings of one `o11y()`: what it records on the routes that set nothing of their own. */
export class O11yHTTPBuilder {
  #tracing = true
  #metrics = true
  #hooks = true
  #durationBuckets: readonly Duration[] = DURATION_BUCKETS

  /**
   * One server span per request; under an SDK instrumentation's valid server span, an `INTERNAL` child of it. On
   * unless a route says otherwise.
   */
  tracing(enabled = true): this {
    this.#tracing = enabled
    return this
  }

  /**
   * One `http.server.request.duration` measurement per request, unless an SDK instrumentation records it. On unless a
   * route says otherwise.
   */
  metrics(enabled = true): this {
    this.#metrics = enabled
    return this
  }

  /**
   * One span per hook and guard of a traced request, under its span: `onRequest cors`, `guard TenantGuard`. On unless a
   * route says otherwise. The handler has a span whatever this says.
   */
  hooks(enabled = true): this {
    this.#hooks = enabled
    return this
  }

  /**
   * Sets the bucket boundaries of `http.server.request.duration`, in ascending order, such as
   * `[10 * Millisecond, 1 * Second]`; unset, those of the HTTP semantic conventions, 5 ms to 10 s.
   *
   * Give every `o11y()` on one meter provider the same boundaries: they share one histogram, and only one set is used. A
   * View that sets an aggregation, or a metric reader's own when no View matches, wins over them.
   *
   * @throws ErrConfiguration at start-up when a boundary is negative or not finite, or the boundaries are not in ascending
   * order.
   */
  durationBuckets(boundaries: readonly Duration[]): this {
    if (!ascendingBoundaries(boundaries)) {
      throw refusal(
        `Cannot record HTTP request durations: durationBuckets(...) takes finite, non-negative boundaries in ascending order, got [${boundaries.map(boundary => formatDuration(boundary)).join(', ')}]`,
        'Pass finite, non-negative durations in ascending order, such as durationBuckets([10 * Millisecond, 100 * Millisecond, 1 * Second])',
      )
    }
    this.#durationBuckets = [...boundaries]
    return this
  }

  [kBuild](): HTTPSettings {
    return {
      own: { tracing: this.#tracing, metrics: this.#metrics, hooks: this.#hooks },
      durationBuckets: this.#durationBuckets,
    }
  }
}

// Instrumentation never fails a request: a throw is reported to the OpenTelemetry diagnostics logger instead.
function attempt(point: string, fn: () => void): void {
  try {
    fn()
  } catch (error) {
    report(point, error)
  }
}

function report(point: string, error: unknown): void {
  try {
    diag.error(`Cannot record HTTP telemetry on "${point}"`, error)
  } catch {
    // The application's diagnostics logger may throw.
  }
}

// Optional, so it fits a point that hands no second argument: `onError` and `onSend` always hand theirs.
function guarded<T>(point: string, fn: (ctx: IContext, arg: T) => void): (ctx: IContext, arg?: T) => void {
  const run = (ctx: IContext, arg?: T): void => {
    try {
      fn(ctx, arg as T)
    } catch (error) {
      report(point, error)
    }
  }
  return Object.assign(run, { [kOwnHook]: true })
}

// Entering a frame of a request also makes that request's OpenTelemetry context the active one, through whichever context
// manager is registered. A context that derives from it, such as a nested span's, stays active. The frame alone does not
// tell: an SDK instrumentation runs the events of the response in its own context, whatever the frame. Returns what stops
// it: the storage may outlive the application.
function traceFrames(storage: ContextStorage, contextOf: (frame: ExecutionContext) => Context | undefined): () => void {
  const before = Object.getOwnPropertyDescriptor(storage, 'run')
  const enter = storage.run.bind(storage) as <A extends unknown[], R>(
    frame: ExecutionContext | undefined,
    fn: (...args: A) => R,
    ...args: A
  ) => R
  let contextIn: typeof contextOf | undefined = contextOf

  // An `AsyncLocalStorage` hands its callback the arguments after it, and its `exit()` enters no frame.
  const traced = <A extends unknown[], R>(
    frame: ExecutionContext | undefined,
    fn: (...args: A) => R,
    ...args: A
  ): R => {
    const held = frame?.get(kFrameContext)
    const own = held ?? (frame === undefined ? undefined : contextIn?.(frame))
    const entering = own === undefined || held !== undefined ? frame : frame?.with(kFrameContext, own)
    const run = (): R => enter(entering, fn, ...args)
    return own === undefined || derivesFrom(own) ? run() : runWithin(own, run)
  }
  // Removes this wrapper, once it is stopped and the outermost one. Whether it did.
  const unwrap = (): boolean => {
    if (contextIn !== undefined) {
      return false
    }
    if (before === undefined) {
      Reflect.deleteProperty(storage, 'run')
    } else {
      Object.defineProperty(storage, 'run', before)
    }
    return true
  }
  storage.run = Object.assign(traced, { [kUnwrap]: unwrap })

  return () => {
    contextIn = undefined
    // Registrations stop in any order: the last one also removes those it wraps.
    const wrapped = storage as { readonly run: { readonly [kUnwrap]?: () => boolean } }
    while (wrapped.run[kUnwrap]?.() === true) {
      // Each turn removes one.
    }
  }
}

// Runs `run` with `active` as the active context. A context manager that fails before it runs the work costs the context,
// never the work.
function runWithin<R>(active: Context, run: () => R): R {
  let entered = false
  try {
    return otelContext.with(active, () => {
      entered = true
      return run()
    })
  } catch (error) {
    if (entered) {
      throw error
    }
    report('context', error)
    return run()
  }
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return typeof (value as { then?: unknown } | null | undefined)?.then === 'function'
}

// Whether the active context is `own` or derives from it. One that cannot be read is replaced.
function derivesFrom(own: Context): boolean {
  try {
    return otelContext.active().getValue(kRequestMark) === own.getValue(kRequestMark)
  } catch {
    return false
  }
}

// Makes `active` the context `ctx` runs in, told from every other request's.
function runsIn(ctx: IContext, active: Context): Context {
  const own = active.setValue(kRequestMark, {})
  ctx.vars.set(kRequestContext, own)
  return own
}

// A context manager that fails to give the active context costs the context, never the request.
function activeContext(point: string): Context {
  try {
    return otelContext.active()
  } catch (error) {
    report(point, error)
    return ROOT_CONTEXT
  }
}

/** What a request arrived with, as an SDK instrumentation of the runtime's server left it. */
interface Arrival {
  /** The OpenTelemetry context active where the server was called. */
  readonly context: Context
  /** The instrumentation started this request's server span and records its duration. */
  readonly sdkServer: boolean
  /** The request continues {@link context}: under the instrumentation's server span, or its suppression. */
  readonly continued: boolean
  /** This plugin's span: a child under the instrumentation's own valid server span, else the server span. */
  readonly kind: SpanKind
}

// Only a native request went through an instrumentation of the runtime's server, and only the HTTP metadata of the span
// active on arrival is that instrumentation's for this request. Its suppression wins. The instrumentation takes the
// route, when there is one.
function arrivalOf(ctx: IContext, route: string | undefined): Arrival {
  const context = activeContext('onContext')
  if (ctx.platform.name !== 'node') {
    return { context, sdkServer: false, continued: false, kind: SpanKind.SERVER }
  }
  if (isTracingSuppressed(context)) {
    return { context, sdkServer: false, continued: true, kind: SpanKind.SERVER }
  }
  const rpc = getRPCMetadata(context)
  if (rpc?.type !== RPCType.HTTP || rpc.span !== trace.getSpan(context)) {
    return { context, sdkServer: false, continued: false, kind: SpanKind.SERVER }
  }
  if (route !== undefined) {
    rpc.route = route
  }
  // Under an invalid span, or the remote caller's the instrumentation reused, this plugin's span is the server span.
  const sc = rpc.span.spanContext()
  const owned = isSpanContextValid(sc) && sc.isRemote !== true
  return { context, sdkServer: true, continued: true, kind: owned ? SpanKind.INTERNAL : SpanKind.SERVER }
}

function refusal(problem: string, ...solutions: string[]): ErrConfiguration {
  return new ErrConfiguration(
    errMessage(problem)
      .solutions(...solutions)
      .reference('@caffeinejs/http', ErrConfiguration)
      .build(),
  )
}

// A route's `telemetry` setting over the plugin's own, member by member.
function resolveSetting(where: string, value: unknown, own: OwnSettings): OwnSettings {
  if (value === undefined) {
    return own
  }
  if (typeof value === 'boolean') {
    return { tracing: value, metrics: value, hooks: value }
  }
  if (typeof value === 'object' && value !== null && [Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    const unknown = Object.keys(value).find(key => !MEMBERS.has(key))
    if (unknown !== undefined) {
      throw refusal(`Cannot serve "${where}": "${unknown}" is not a telemetry setting`, 'Use tracing, metrics or hooks')
    }

    const { tracing, metrics, hooks } = value as Record<string, unknown>
    if (
      (tracing === undefined || typeof tracing === 'boolean') &&
      (metrics === undefined || typeof metrics === 'boolean') &&
      (hooks === undefined || typeof hooks === 'boolean')
    ) {
      return { tracing: tracing ?? own.tracing, metrics: metrics ?? own.metrics, hooks: hooks ?? own.hooks }
    }
  }

  throw refusal(
    `Cannot serve "${where}": its telemetry setting must be a boolean or an object of "tracing", "metrics" and "hooks" booleans`,
    'Write .config({ telemetry: false }) or .config({ telemetry: { tracing: false } }) on a route or a router',
    'Write @RouteTelemetry(false) or @RouteTelemetry({ tracing: false }) on a controller or a method',
  )
}

function register({ own, durationBuckets }: HTTPSettings, context: HTTPSetupContext): void {
  if (!context.hasFeature('o11y')) {
    throw new ErrFeatureNotInstalled('o11y', 'Install it with .install(O11y(...)) on the application')
  }

  const telemetry = context.container.get(Telemetry)
  const owners = context.container.get(ServerOwners)
  const key = context.server.contextKey
  const serverName = context.server.name
  const tracer = telemetry.tracer(SCOPE)
  const options: MetricOptions = {
    unit: 's',
    description: 'Duration of HTTP server requests',
    advice: { explicitBucketBoundaries: durationBuckets.map(boundary => boundary / Second) },
  }
  const duration = instrument(telemetry, meter => meter.createHistogram('http.server.request.duration', options))
  // With metrics off, made only once a route that turned them on is measured: the first made on a meter provider fixes
  // the boundaries for every other `o11y()` there.
  if (own.metrics) {
    duration()
  }
  // This registration: what route policies, the server's owners and request states name it by.
  const owner = {}
  // This registration's state of a request; another registration's is not its own.
  const stateIn = (ctx: IContext): RequestState | undefined => {
    const state = ctx.vars[kRequestState]
    return state?.owner === owner ? state : undefined
  }
  const recordsOwn = own.tracing || own.metrics

  // With no context manager registered the API carries nothing: that passes only while nothing records, as a
  // `ProxyTracer` does not.
  let checked = false
  const requireManager = (): void => {
    if (checked) {
      return
    }
    checked = true

    if (!carriesContext() && !(tracer instanceof ProxyTracer)) {
      throw refusal(
        "Cannot trace HTTP requests: no OpenTelemetry context manager is registered, so a request's span is not the active one in its handler",
        'Register one before the application starts: context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable()), from @opentelemetry/context-async-hooks',
        TURN_OFF,
      )
    }
  }

  if (own.tracing) {
    requireManager()
  }

  // `run` in a span of its own, named `name`, that is the active one while it runs. Its parent is the request's span,
  // whatever is active: a handler that answers through the context sends the answer inside its own call.
  const spanned =
    (name: string, run: HookRun): HookRun =>
    (ctx, arg) => {
      const parent = stateIn(ctx)?.span === undefined ? undefined : ctx.vars[kRequestContext]
      if (parent === undefined) {
        return run(ctx, arg)
      }

      let span: Span
      try {
        span = tracer.startSpan(name, { startTime: performance.now() }, parent)
      } catch (error) {
        report(name, error)
        return run(ctx, arg)
      }

      const end = (): void => attempt(name, () => span.end(performance.now()))
      // A refusal, such as a 403, is no error, as it is none on the request's span, which also has the exception.
      const fail = (error: unknown): never => {
        attempt(name, () => {
          span.setAttribute('error.type', errorType(error))
          if (!(error instanceof ErrHTTP && error.statusCode < 500)) {
            span.setStatus({ code: SpanStatusCode.ERROR })
          }
        })
        end()
        throw error
      }

      let result: unknown
      try {
        // Over the active context, not the parent's: a plugin may have set baggage around the handler.
        result = runWithin(trace.setSpan(activeContext(name), span), () => {
          const returned = run(ctx, arg)
          // Subscribed to here, once: lazy work the handler returns, such as a query, starts under its span.
          return isThenable(returned) ? Promise.resolve(returned) : returned
        })
      } catch (error) {
        return fail(error)
      }

      if (result instanceof Promise) {
        return result.then(value => {
          end()
          return value
        }, fail)
      }
      end()
      return result
    }

  // Of two registrations over one route, the first registered records it.
  context.server.onRoute(route => {
    if (route.options[kPolicy] !== undefined) {
      return
    }

    const setting = resolveSetting(`${route.methods.join('|')} ${route.url}`, route.options.telemetry, own)
    if (setting.tracing) {
      requireManager()
    }
    route.options[kPolicy] = { ...setting, route: route.url, owner }
    if (setting.tracing) {
      route.handler = spanned('handler', route.handler)
      if (setting.hooks) {
        route.trace = (point, name, run) => (kOwnHook in run ? run : spanned(`${point} ${name}`, run))
      }
    }

    // With its own settings recording nothing, only a route that records needs the hooks that end a request: other
    // routes, and requests no route matched, run none, and the server watches no client for them.
    if (!recordsOwn && (setting.tracing || setting.metrics)) {
      if (setting.tracing) {
        route.onSend(sent)
      }
      route.onResponse(done)
      route.onRequestAborted(gone)
    }
  })

  // A request no route matched has the plugin's own.
  const ownPolicy: RoutePolicy = { ...own, route: undefined, owner }
  const policyOf = (ctx: IContext): RoutePolicy => ctx.options[kPolicy] ?? ownPolicy

  const begin = (ctx: IContext, policy: RoutePolicy): void => {
    const sent = ctx.req.method
    const method = METHODS.has(sent) ? sent : '_OTHER'
    // A request that came without the base path has `''` there, so the route agrees with `url.path`.
    const route = policy.route === undefined ? undefined : ctx.req.basePath + policy.route
    const arrival = arrivalOf(ctx, route)
    // Stored before any span work, so a failing tracer costs the span and nothing else.
    const state: RequestState = {
      owner,
      start: performance.now(),
      method,
      route,
      span: undefined,
      error: undefined,
      sdkServer: arrival.sdkServer,
    }
    ctx.vars.set(kRequestState, state)

    if (policy.tracing) {
      const parent = arrival.continued ? arrival.context : propagation.extract(ROOT_CONTEXT, ctx.req, HEADERS)
      const attributes: Attributes = {
        'http.request.method': method,
        'url.path': ctx.req.basePath + ctx.req.path,
      }
      if (method === '_OTHER') {
        attributes['http.request.method_original'] = sent
      }
      attributes['url.scheme'] = ctx.req.protocol
      if (route !== undefined) {
        attributes['http.route'] = route
      }
      // A method outside the known set names the span `HTTP`, as the HTTP semantic conventions ask.
      const token = method === '_OTHER' ? 'HTTP' : method
      state.span = tracer.startSpan(
        route === undefined ? token : `${token} ${route}`,
        {
          kind: arrival.kind,
          attributes,
          startTime: state.start,
        },
        parent,
      )
      runsIn(ctx, trace.setSpan(parent, state.span))
    } else {
      runsIn(ctx, arrival.context)
    }
  }

  // A request this registration does not record has no state.
  const beginOwned = (ctx: IContext): void => {
    const policy = policyOf(ctx)
    if (policy.owner !== owner) {
      return
    }
    // A request no route matched has no route to elect its owner: the first registration on the server owns it, as it
    // would a route, even when it records nothing.
    if (policy === ownPolicy && !owners.claim(serverName, owner)) {
      return
    }
    if (policy.tracing || policy.metrics) {
      begin(ctx, policy)
    }
  }

  // Both signals cover the same interval, taken before either is recorded, and neither one's failure costs the other.
  const finish = (ctx: IContext, aborted: boolean): void => {
    const state = stateIn(ctx)
    if (state === undefined) {
      return
    }
    const end = performance.now()

    const policy = policyOf(ctx)
    const status = ctx.statusCode
    // An aborted request nobody answered has no status: the context's is only the default.
    const answered = !aborted || ctx.sent
    const point = aborted ? 'onRequestAborted' : 'onResponse'
    let type: string | undefined
    if (aborted) {
      type = 'aborted'
    } else if (status >= 500) {
      type = state.error === undefined ? String(status) : errorType(state.error)
    }

    if (policy.metrics && !state.sdkServer) {
      attempt(point, () => {
        const attributes: Attributes = { 'http.request.method': state.method }
        if (answered) {
          attributes['http.response.status_code'] = status
        }
        if (state.route !== undefined) {
          attributes['http.route'] = state.route
        }
        attributes['url.scheme'] = ctx.req.protocol
        if (type !== undefined) {
          attributes['error.type'] = type
        }
        duration().record((end - state.start) / Second, attributes)
      })
    }

    const span = state.span
    if (span !== undefined) {
      attempt(point, () => {
        if (answered) {
          span.setAttribute('http.response.status_code', status)
        }
        if (type !== undefined) {
          span.setAttribute('error.type', type)
        }
        if (type !== undefined && !aborted) {
          if (state.error !== undefined) {
            span.recordException(state.error)
          }
          span.setStatus({ code: SpanStatusCode.ERROR })
        }
        span.end(end)
      })
    }
  }

  const sent = guarded('onSend', (ctx: IContext) => {
    const span = stateIn(ctx)?.span
    if (span === undefined) {
      return
    }
    // A remote context is the caller's own span, wrapped by a tracer that made none: its ids are not the server's.
    const sc = span.spanContext()
    if (isSpanContextValid(sc) && sc.isRemote !== true) {
      ctx.header(
        'traceresponse',
        `00-${sc.traceId}-${sc.spanId}-${(sc.traceFlags & 0xff).toString(16).padStart(2, '0')}`,
      )
    }
  })
  const done = guarded('onResponse', (ctx: IContext) => finish(ctx, false))
  const gone = guarded('onRequestAborted', (ctx: IContext) => finish(ctx, true))

  // The server span is the active context of everything that runs in its request's frame. A request nothing traces keeps
  // the context it arrived in: the one active as its frame is first entered.
  const stopTracing = traceFrames(context.container.get(ContextStorage), frame => {
    const ctx = frame.get(key)
    return ctx === undefined ? undefined : (ctx.vars[kRequestContext] ?? runsIn(ctx, activeContext('context')))
  })
  context.server.onClose(stopTracing)

  // Before the request's frame opens, so all of the request runs under its span: guards, other plugins' hooks, and the
  // error handlers of a request refused before its hooks ran. Server-wide whatever the settings.
  context.server.onContext(guarded('onContext', beginOwned))
  context.server.onError(
    guarded('onError', (ctx: IContext, err: Error) => {
      const state = stateIn(ctx)
      if (state !== undefined) {
        state.error = err
      }
    }),
  )
  if (recordsOwn) {
    context.server.onSend(sent)
    context.server.onResponse(done)
    context.server.onRequestAborted(gone)
  }
}

/**
 * Records HTTP telemetry for the scope it is used in: one `SERVER` span and one `http.server.request.duration`
 * measurement, in seconds, per request, both on by default. Under the span of the request, the handler has a span, and
 * so have each hook and guard unless `hooks(false)` leaves them out.
 *
 * Beside an SDK instrumentation of incoming HTTP requests (`@opentelemetry/instrumentation-http`), the SDK's span takes
 * the route. Under it, this span is an `INTERNAL` child, or a `SERVER` span when the SDK hands an invalid or remote one
 * (`requireParentforIncomingSpans`). The SDK records the duration through the meter provider its instrumentation is
 * given, so `durationBuckets(...)` and the `aborted` error type do not apply there. A request the SDK ignores is traced
 * by neither, and measured here when the route's metrics are on. Cooperation assumes the HTTP RPC metadata active on a
 * native request is that request's: a native server started inside an instrumented request is not supported.
 *
 * The span is named `METHOD /route/template`, or the method alone for a request no route matched, and carries
 * `http.request.method`, `http.route`, `url.path`, `url.scheme` and `http.response.status_code`; a method outside the
 * known set is recorded as `_OTHER`, with `http.request.method_original`, and names the span `HTTP`. The span and the
 * measurement cover the same interval when both are this plugin's. The measurement carries the method, the
 * route, the scheme and the status. The query string, headers and bodies are never recorded.
 *
 * The spans under it are named `handler`, and `onRequest cors` or `guard TenantGuard` after the function, the
 * controller method, or the class or token of the guard, `anonymous` for a function with no name. Each is the active
 * one while its hook, guard or handler runs: an attribute set on the active span there goes on it, and a span started
 * there is its child, in work left running after the answer has gone too. The span of the request is the active one
 * everywhere else, from `onRequest` on, such as in a generator the handler returned; which one is active in the `pull`
 * of a `ReadableStream` is not fixed. What a hook, a guard or the handler throws puts `error.type` on its span and
 * sets status `ERROR`, but for an `ErrHTTP` below 500.
 *
 * An incoming trace context is continued through the propagator the SDK registered. A context active where the server
 * was called, such as around `app.request()` or where it started listening, is not: only an SDK instrumentation's
 * server span is. A route that is not traced runs in whatever context was active there. A 5xx sets status `ERROR`,
 * records `error.type` and the error thrown; a 4xx does not.
 * A traced answer carries a `traceresponse` header.
 *
 * A request aborted before its answer left whole is recorded with `error.type` `aborted`, and with the status only when
 * it had been answered; its span status stays unset.
 *
 * On a server it also covers requests no route matched. Each listener needs its own `.use(o11y())`. Of two over one
 * route, or two on one server for a request no route matched, the first registered records it.
 *
 * @throws ErrFeatureNotInstalled at start-up without the `O11y` feature.
 * @throws ErrConfiguration at start-up when tracing is on and a tracer provider records while no OpenTelemetry context
 * manager is registered, for a route whose `telemetry` setting is not one, and for `durationBuckets(...)` it refuses.
 */
export function o11y<C = unknown>(configure?: HTTPPluginConfigurer<O11yHTTPBuilder, C>): HTTPPlugin<C> {
  return context => {
    const builder = new O11yHTTPBuilder()
    configure?.(builder, context)
    register(builder[kBuild](), context as HTTPSetupContext)
  }
}

/**
 * Sets what `o11y()` records for a route, or for every route of a controller, over the plugin's settings, member by
 * member; `false` records nothing, `true` everything.
 *
 * On a controller it sets every method; a method's own replaces the controller's whole. Outside every `o11y()` it does
 * nothing. It is the decorator form of `.config({ telemetry: ... })`.
 */
export function RouteTelemetry(options: TelemetryRouteConfig | boolean) {
  return RouteOptions({ telemetry: options })
}

/**
 * The trace id of a traced request as its correlation ID: `.correlationID(traceCorrelationID)`. Its problems and the
 * framework's log lines about it then carry the trace id. A server's `requestIDHeader` wins when the request carries a
 * non-empty one. A request with no trace when its ID is first read gets a random UUID.
 *
 * The ID is kept from the first read of `ctx.req.id`: a hook that reads it before `o11y()` has seen the request,
 * such as an `onContext` hook added ahead of `.use(o11y())`, gets it before the trace exists.
 */
export const traceCorrelationID: CorrelationIDFunction = ctx =>
  activeTraceID(ctx.vars[kRequestContext]) ?? activeTraceID() ?? crypto.randomUUID()
