import { ErrFeatureNotInstalled } from '@caffeinejs/application'
import {
  ErrConfiguration,
  RouteOptions,
  type CorrelationIDProvider,
  type HTTPPlugin,
  type HTTPPluginConfigurer,
  type HTTPSetupContext,
  type IContext,
  type IRequest,
} from '@caffeinejs/http'
import { formatDuration, Second, type Duration } from '@caffeinejs/std/duration'
import { errMessage } from '@caffeinejs/std/err'
import {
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

import { FrameContextManager, kAddAmbient, probeManager } from '../context_manager.js'
import { ServerOwners } from '../server_owners.js'
import {
  activeTraceID,
  ascendingBoundaries,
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
}

/** What `o11y()` records, and what a route's `telemetry` option overrides, member by member. */
export interface TelemetryRouteConfig {
  /** One server span per request. */
  tracing?: boolean
  /** One `http.server.request.duration` measurement per request. */
  metrics?: boolean
}

const kPolicy: unique symbol = Symbol('caffeine.o11y.http.policy')
const kBuild: unique symbol = Symbol('caffeine.o11y.http.build')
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
const MEMBERS: ReadonlySet<string> = new Set(['tracing', 'metrics'])
const PASS_TO_SDK =
  'Pass it to the SDK: new NodeSDK({ contextManager: o.contextManager }) inside O11y((o) => o.sdk(...))'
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
  /** The registration that records this route: its own state map. */
  readonly owner: object
}

interface RequestState {
  readonly start: number
  readonly method: string
  /** The route template with the base path; `undefined` for a request no route matched. */
  readonly route: string | undefined
  span: Span | undefined
  context: Context | undefined
  error: Error | undefined
  /** Recorded already: the client leaving and the end of the request report one abort. */
  finished: boolean
  /** Records the client leaving, on `ctx.signal` until the request is recorded. */
  left: (() => void) | undefined
}

/** Settings of one `o11y()`: what it records on the routes that set nothing of their own. */
export class O11yHTTPBuilder {
  #tracing = true
  #metrics = true
  #durationBuckets: readonly Duration[] = DURATION_BUCKETS

  /** One server span per request, on unless a route says otherwise. */
  tracing(enabled = true): this {
    this.#tracing = enabled
    return this
  }

  /** One `http.server.request.duration` measurement per request, on unless a route says otherwise. */
  metrics(enabled = true): this {
    this.#metrics = enabled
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
    return { own: { tracing: this.#tracing, metrics: this.#metrics }, durationBuckets: this.#durationBuckets }
  }
}

// Instrumentation never fails a request: a throw is reported to the OpenTelemetry diagnostics logger instead.
function attempt(point: string, fn: () => void): void {
  try {
    fn()
  } catch (error) {
    try {
      diag.error(`Cannot record HTTP telemetry on "${point}"`, error)
    } catch {
      // The application's diagnostics logger may throw.
    }
  }
}

function guarded<A extends unknown[]>(point: string, fn: (...args: A) => void): (...args: A) => void {
  return (...args) => attempt(point, () => fn(...args))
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
    return { tracing: value, metrics: value }
  }
  if (typeof value === 'object' && value !== null && [Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    const unknown = Object.keys(value).find(key => !MEMBERS.has(key))
    if (unknown !== undefined) {
      throw refusal(`Cannot serve "${where}": "${unknown}" is not a telemetry setting`, 'Use tracing or metrics')
    }

    const { tracing, metrics } = value as Record<string, unknown>
    if (
      (tracing === undefined || typeof tracing === 'boolean') &&
      (metrics === undefined || typeof metrics === 'boolean')
    ) {
      return { tracing: tracing ?? own.tracing, metrics: metrics ?? own.metrics }
    }
  }

  throw refusal(
    `Cannot serve "${where}": its telemetry setting must be a boolean or an object of "tracing" and "metrics" booleans`,
    'Write .config({ telemetry: false }) or .config({ telemetry: { tracing: false } }) on a route or a router',
    'Write @RouteTelemetry(false) or @RouteTelemetry({ tracing: false }) on a controller or a method',
  )
}

function register({ own, durationBuckets }: HTTPSettings, context: HTTPSetupContext): void {
  if (!context.hasFeature('o11y')) {
    throw new ErrFeatureNotInstalled('o11y', 'Install it with .install(O11y(...)) on the application')
  }

  const telemetry = context.container.get(Telemetry)
  const manager = context.container.get(FrameContextManager)
  const owners = context.container.get(ServerOwners)
  const key = context.server.contextKey
  // Read here: a hook that captured `context` would keep the whole application reachable from the context manager.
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
  const states = new WeakMap<IContext, RequestState>()

  // The server span is the active context of every continuation its request's frame carries.
  manager[kAddAmbient](frame => {
    const ctx = frame.get(key)
    return ctx === undefined ? undefined : states.get(ctx)?.context
  })

  // A registered manager that carries the probe while the feature's does not see it is another manager. With none
  // registered the API carries nothing: that passes only while nothing records, as a `ProxyTracer` does not.
  let checked = false
  const requireManager = (): void => {
    if (checked) {
      return
    }
    checked = true

    const { carried, ours } = probeManager(manager)
    if (carried && !ours) {
      throw refusal(
        "Cannot trace HTTP requests: the OpenTelemetry context manager in use is not the O11y feature's",
        PASS_TO_SDK,
        TURN_OFF,
      )
    }
    if (!carried && !(tracer instanceof ProxyTracer)) {
      throw refusal(
        "Cannot trace HTTP requests: no OpenTelemetry context manager is registered, so a request's span is not the active one in its handler",
        PASS_TO_SDK,
        'With providers you built, register it: context.setGlobalContextManager(o.contextManager)',
        TURN_OFF,
      )
    }
  }

  if (own.tracing) {
    requireManager()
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
    route.options[kPolicy] = { ...setting, route: route.url, owner: states }
  })

  // A request no route matched has the plugin's own.
  const ownPolicy: RoutePolicy = { ...own, route: undefined, owner: states }
  const policyOf = (ctx: IContext): RoutePolicy => ctx.options[kPolicy] ?? ownPolicy

  const begin = (ctx: IContext, policy: RoutePolicy): RequestState => {
    const sent = ctx.req.method
    const method = METHODS.has(sent) ? sent : '_OTHER'
    // A request that came without the base path has `''` there, so the route agrees with `url.path`.
    const route = policy.route === undefined ? undefined : ctx.req.basePath + policy.route
    // Stored before any span work, so a failing tracer costs the span and nothing else.
    const state: RequestState = {
      start: performance.now(),
      method,
      route,
      span: undefined,
      context: undefined,
      error: undefined,
      finished: false,
      left: undefined,
    }
    states.set(ctx, state)

    if (policy.tracing) {
      const parent = propagation.extract(ROOT_CONTEXT, ctx.req, HEADERS)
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
        { kind: SpanKind.SERVER, attributes, startTime: state.start },
        parent,
      )
      state.context = trace.setSpan(parent, state.span)
    }

    // Recorded as the client leaves. A timeout and a forced close expire the request before they abort it: the first is
    // answered, and the second ends it, both recorded then.
    const signal = ctx.signal
    const left = (): void => {
      if (!ctx.expired) {
        attempt('onRequestAborted', () => finish(ctx, true))
      }
    }
    if (signal.aborted) {
      left()
    } else {
      state.left = left
      signal.addEventListener('abort', left, { once: true })
    }

    // Entries are never deleted: the map is weak, and work of the request reads its trace until the request is released.
    return state
  }

  // A request refused before its hooks ran skips `onRequest` and reaches `onError` first, which begins it.
  const stateOf = (ctx: IContext): RequestState | undefined => {
    const policy = policyOf(ctx)
    if (policy.owner !== states) {
      return undefined
    }
    // A request no route matched has no route to elect its owner: the first registration on the server owns it, as it
    // would a route, even when it records nothing.
    if (policy === ownPolicy && !owners.claim(serverName, states)) {
      return undefined
    }
    if (!policy.tracing && !policy.metrics) {
      return undefined
    }
    return states.get(ctx) ?? begin(ctx, policy)
  }

  // Both signals cover the same interval, taken before either is recorded, and neither one's failure costs the other.
  // An aborted request may end before its `onRequest` began it. Its state comes first: the SDK discards a negative
  // duration.
  const finish = (ctx: IContext, aborted: boolean): void => {
    const state = aborted ? stateOf(ctx) : states.get(ctx)
    if (state === undefined || state.finished) {
      return
    }
    state.finished = true
    const end = performance.now()
    // Work the request started may keep its signal: the listener would keep the request.
    if (state.left !== undefined) {
      ctx.signal.removeEventListener('abort', state.left)
      state.left = undefined
    }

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

    if (policy.metrics) {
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

  context.server.onRequest(
    guarded('onRequest', (ctx: IContext) => {
      stateOf(ctx)
    }),
  )
  context.server.onError(
    guarded('onError', (ctx: IContext, err: Error) => {
      const state = stateOf(ctx)
      if (state !== undefined) {
        state.error = err
      }
    }),
  )
  context.server.onSend(
    guarded('onSend', (ctx: IContext) => {
      const span = states.get(ctx)?.span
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
    }),
  )
  context.server.onResponse(guarded('onResponse', (ctx: IContext) => finish(ctx, false)))
  // What no signal and no `onResponse` recorded: an answer that could not leave, or a forced close. One it never began
  // ended there only unanswered: a hook ahead of it answered the rest. No `onRequestAborted` hook, so a request it
  // records nothing for watches no client.
  context.server.onRequestEnd(
    guarded('onRequestEnd', (ctx: IContext) => {
      const state = states.get(ctx)
      if (state === undefined ? !ctx.sent : !state.finished) {
        finish(ctx, true)
      }
    }),
  )
}

/**
 * Records HTTP telemetry for the scope it is used in: one `SERVER` span and one `http.server.request.duration`
 * measurement, in seconds, per request, both on by default.
 *
 * The span is named `METHOD /route/template`, or the method alone for a request no route matched, and carries
 * `http.request.method`, `http.route`, `url.path`, `url.scheme` and `http.response.status_code`; a method outside the
 * known set is recorded as `_OTHER`, with `http.request.method_original`, and names the span `HTTP`. The span and the
 * measurement cover the same interval. The measurement carries the method, the
 * route, the scheme and the status. The query string, headers and bodies are never recorded.
 *
 * The span is the active one inside the handler, in everything it awaits, and in all work the request started until its
 * answer has gone and every `ctx.server.waitUntil(...)` task has settled. Work still running after that starts a new
 * trace, unless it made a span context active itself. An incoming trace context is continued through the propagator
 * the SDK registered; a context active around the server is not, so a request made inside a span continues it only
 * through its headers. A 5xx sets status `ERROR`, records `error.type`
 * and the error thrown; a 4xx does not. A traced answer carries a `traceresponse` header.
 *
 * A request aborted before its answer left whole is recorded with `error.type` `aborted`, and with the status only when
 * it had been answered; its span status stays unset.
 *
 * On a server it also covers requests no route matched. Each listener needs its own `.use(o11y())`. Of two over one
 * route, or two on one server for a request no route matched, the first registered records it. Register it first, so
 * the span covers the plugins after it. An SDK
 * instrumentation for incoming HTTP requests, enabled beside it, records each request a second time.
 *
 * @throws ErrFeatureNotInstalled at start-up without the `O11y` feature.
 * @throws ErrConfiguration at start-up when tracing is on and another context manager is registered, or none is while a
 * tracer provider records, for a route whose `telemetry` setting is not one, and for `durationBuckets(...)` it refuses.
 */
export function o11y<C = unknown>(configure?: HTTPPluginConfigurer<O11yHTTPBuilder, C>): HTTPPlugin<C> {
  return {
    register(context) {
      const builder = new O11yHTTPBuilder()
      configure?.(builder, context)
      register(builder[kBuild](), context as HTTPSetupContext)
    },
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
 * A problem's `correlation_id` from the active trace: `.errorHandling(e => e.correlationID(traceCorrelationID))`. The
 * request ID where the request is not traced.
 */
export const traceCorrelationID: CorrelationIDProvider = ctx => activeTraceID() ?? ctx.req.id
