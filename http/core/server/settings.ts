import type { ByteSize } from '@caffeinejs/std/bytes'
import { formatDuration, type Duration } from '@caffeinejs/std/duration'

import type { ServerContext } from '../../context.js'
import type { ConstraintStrategy } from '../constraints/constraints.js'
import { findMyWayMatcher } from '../matcher/find_my_way.js'
import type { RouteMatcherFactory } from '../matcher/matcher.js'
import { typeBoxSchemaCompiler } from '../validation/typebox.js'
import type { SchemaCompiler } from '../validation/validation.js'
import { DEFAULT_BODY_LIMIT, isBodyLimit } from './body.js'
import { configurationError, kindOf, USE_ADAPTER, USE_NODE } from './error.js'
import { compileTrustProxy, type TrustProxy } from './trust.js'

/** What `.server(...)` returns under no adapter, and what every adapter's settings start from. */
export interface ServerSettings {
  /**
   * How long a route may take before the request is answered 503: its handler, then the first chunk of a stream it
   * answered with. Nothing is cut after that chunk. Unset: no limit. A route's `@Timeout` wins.
   */
  handlerTimeout?: Duration
  /** The matcher routes are registered in. Defaults to {@link findMyWayMatcher}. */
  matcher?: RouteMatcherFactory
  /**
   * Constraint strategies routes may name besides `version` and `host`, such as one resolved out of the container.
   * One named `version` or `host` replaces the built-in.
   */
  constraints?: readonly ConstraintStrategy<unknown>[]
  /**
   * Whether `X-Forwarded-Host` and `X-Forwarded-Proto` decide `ctx.req.host` and `ctx.req.protocol`: `true` trusts
   * any peer, and the last entry of each header wins. Unset: no peer. Under no adapter the runtime gives no peer
   * address, so proxies named by address need an adapter that knows the peer: `node()` or `bun()`.
   */
  trustProxy?: boolean
  /**
   * The request header `ctx.req.id` is taken from when a request carries a non-empty one. Unset: the application's
   * correlation ID provider gives every ID.
   */
  requestIDHeader?: string
  /**
   * The largest request body a route reads, in bytes, such as `10 * MiB`; a route's own `bodyLimit` wins. A larger
   * body answers 413. Unset: `1 * MiB`.
   */
  bodyLimit?: ByteSize
  /**
   * Whether a request that arrives while the server drains is refused with a 503 through the error handlers, instead
   * of being served. Served, it is one more request the close waits for, and it has no `ctx.server.waitUntil`. Under
   * no adapter nothing stops requests from arriving, so overlapping requests can keep the close waiting until a
   * shutdown budget, if one is set, forces it. A request pipelined behind one served this way can lose its answer:
   * the connection closes after the answer before it. Unset: `true`.
   */
  return503OnClosing?: boolean
  /**
   * Turns a route's TypeBox schemas into validators and serializers. Unset: {@link typeBoxSchemaCompiler}. A Standard
   * Schema slot validates itself whatever this is.
   */
  schemaCompiler?: SchemaCompiler
  /**
   * Resolves the host's `waitUntil` binding for an adapter-free `app.fetch(request, ...runtime)` invocation.
   *
   * On first access to `ctx.server`, receives the arguments after the request in their original order. Return a
   * bound method or closure, or `undefined` when this invocation has no binding. Unset by default.
   */
  fetchWaitUntil?: (runtime: readonly unknown[]) => ServerContext['waitUntil']
}

/** Settings shared by listening adapters, which know each request's peer and own its background work. */
export interface ListeningServerSettings extends Omit<ServerSettings, 'trustProxy' | 'fetchWaitUntil'> {
  /**
   * Which peers' `X-Forwarded-Host` and `X-Forwarded-Proto` decide `ctx.req.host` and `ctx.req.protocol`.
   *
   * `true` trusts any peer. A list, or a comma-separated string, names the proxies: each entry an address, a CIDR
   * range, or `loopback`, `linklocal` or `uniquelocal`. The last entry of each header wins. Unset: no peer. A hop
   * count is refused, since it cannot tell a proxy from a client.
   */
  trustProxy?: boolean | string | readonly string[]
}

/** The settings shared by all server engines, with every default filled in. */
export interface ResolvedServerSettings {
  readonly handlerTimeout: Duration | undefined
  readonly matcher: RouteMatcherFactory
  readonly constraints: readonly ConstraintStrategy<unknown>[]
  readonly trustProxy: TrustProxy | undefined
  /** Lower-cased. */
  readonly requestIDHeader: string | undefined
  /** The application's name in messages: `fetch application`, `Node application`, `Bun application`. */
  readonly application: string
  readonly bodyLimit: ByteSize
  readonly return503OnClosing: boolean
  readonly schemaCompiler: SchemaCompiler
}

/** One kind of application: its name, the settings sections only it takes, and whether its runtime knows the peer. */
export interface ApplicationKind {
  readonly name: string
  readonly sections: ReadonlySet<string>
  readonly peerAddress: boolean
}

const FETCH_APPLICATION: ApplicationKind = {
  name: 'fetch application',
  sections: new Set(['fetchWaitUntil']),
  peerAddress: false,
}

/** The longest a timer waits: a timer set for longer fires at once. */
export const MAX_TIMEOUT: Duration = 2_147_483_647

/** Whether `value` is a duration a timer can wait out: above 0, and at most {@link MAX_TIMEOUT}. */
export function isTimeout(value: unknown): value is Duration {
  return typeof value === 'number' && value > 0 && value <= MAX_TIMEOUT
}

const SETTINGS = [
  'handlerTimeout',
  'matcher',
  'constraints',
  'trustProxy',
  'requestIDHeader',
  'bodyLimit',
  'return503OnClosing',
  'schemaCompiler',
]
/** The settings the Node adapter takes beyond the engine's. */
export const NODE_SECTIONS: ReadonlySet<string> = new Set(['listen', 'http', 'https', 'http2'])
/** The sections every adapter that listens takes: where, and the TLS it serves. */
export const SOCKET_SECTIONS: ReadonlySet<string> = new Set(['listen', 'https'])

/**
 * Refuses a section of `settings` that is not an object of options. `sections` names each one an adapter reads as
 * such: what it holds, such as `node:net options`, and an example of it.
 *
 * @throws ErrConfiguration naming the section and what it is, never its value: a key may stand in its place.
 */
export function assertObjectSections(
  settings: object,
  sections: Readonly<Record<string, readonly [kind: string, example: string]>>,
): void {
  for (const [key, [kind, example]] of Object.entries(sections)) {
    const value = (settings as Record<string, unknown>)[key]

    if (value !== undefined && !isOptions(value)) {
      throw configurationError(
        `Cannot set ${key}: it must be an object of ${kind}, not ${kindOf(value)}`,
        `Return ${key} as an object, such as ${example}`,
      )
    }
  }
}

/** Whether `value` is an object of options: not `null`, not an array. */
export function isOptions(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A header name, as RFC 9110 writes a token. */
export const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/

/**
 * What `.server(...)` resolved to, checked and with its defaults. The sections only `application` takes are left to
 * its caller.
 *
 * @throws ErrConfiguration for a section that is not a setting, a `handlerTimeout` not above 0, a `matcher` that is
 *   not a function, a `constraints` setting that is not an array of strategies or names one twice, a `trustProxy` the
 *   application cannot apply, a `requestIDHeader` that is not a header name, a `return503OnClosing` that is not a
 *   boolean, or a `fetchWaitUntil` that is not a function.
 */
export function resolveServerSettings(
  settings: object,
  application: ApplicationKind = FETCH_APPLICATION,
): ResolvedServerSettings {
  for (const key of Object.keys(settings)) {
    if (!SETTINGS.includes(key) && !application.sections.has(key)) {
      throw configurationError(
        `Cannot build the server: "${key}" is not a setting of the ${application.name}`,
        ...(key === 'http2'
          ? [`${USE_ADAPTER} to serve HTTP/2`]
          : SOCKET_SECTIONS.has(key)
            ? [`${USE_ADAPTER} to serve on a socket`]
            : NODE_SECTIONS.has(key)
              ? [`${USE_NODE} to serve on a Node server`]
              : []),
        `Return only ${[...SETTINGS, ...application.sections].join(', ')} from ".server(...)"`,
      )
    }
  }

  // `trustProxy` and `requestIDHeader` are read as given: an adapter that listens takes a wider `trustProxy`.
  const {
    handlerTimeout,
    matcher,
    constraints,
    trustProxy,
    requestIDHeader,
    bodyLimit,
    return503OnClosing,
    schemaCompiler,
    fetchWaitUntil,
  } = settings as Omit<
    ServerSettings,
    'constraints' | 'trustProxy' | 'requestIDHeader' | 'bodyLimit' | 'return503OnClosing' | 'schemaCompiler'
  > & {
    constraints?: unknown
    trustProxy?: unknown
    requestIDHeader?: unknown
    bodyLimit?: unknown
    return503OnClosing?: unknown
    schemaCompiler?: unknown
  }

  if (handlerTimeout !== undefined && !isTimeout(handlerTimeout)) {
    throw configurationError(
      `Cannot set handlerTimeout to "${String(handlerTimeout)}": it must be a duration above 0 and at most ${formatDuration(MAX_TIMEOUT)}`,
      'Write a positive duration, such as 30 * Second',
      'Leave handlerTimeout out for no limit',
    )
  }

  if (matcher !== undefined && typeof matcher !== 'function') {
    throw configurationError(
      `Cannot use the matcher setting: it must be a function, got ${typeof matcher}`,
      'Pass a RouteMatcherFactory, such as findMyWayMatcher, or leave matcher out',
    )
  }

  if (constraints !== undefined && !(Array.isArray(constraints) && constraints.every(isConstraintStrategy))) {
    throw configurationError(
      'Cannot use the constraints setting: it must be an array of constraint strategies',
      'Pass ConstraintStrategy objects, such as one resolved with container.get(...)',
      'Leave constraints out',
    )
  }

  const strategies = (constraints ?? []) as readonly ConstraintStrategy<unknown>[]
  const named = new Set<string>()
  for (const strategy of strategies) {
    if (named.has(strategy.name)) {
      throw configurationError(
        `Cannot use the constraints setting: two strategies are named "${strategy.name}"`,
        'Keep one strategy per name',
      )
    }
    named.add(strategy.name)
  }

  if (requestIDHeader !== undefined && (typeof requestIDHeader !== 'string' || !HEADER_NAME.test(requestIDHeader))) {
    throw configurationError(
      `Cannot set requestIDHeader to "${String(requestIDHeader)}": it is not a header name`,
      'Write a header name, such as "x-request-id"',
      'Leave requestIDHeader out to take every ID from the correlation ID provider',
    )
  }

  if (bodyLimit !== undefined && !isBodyLimit(bodyLimit)) {
    throw configurationError(
      `Cannot set bodyLimit to "${String(bodyLimit)}": it must be a whole number of bytes above 0`,
      'Write a size in bytes, such as 1 * MiB',
      'Leave bodyLimit out for the default, 1 * MiB',
    )
  }

  if (return503OnClosing !== undefined && typeof return503OnClosing !== 'boolean') {
    throw configurationError(
      `Cannot set return503OnClosing: expected a boolean, received ${kindOf(return503OnClosing)}`,
      'Write true or false',
      'Leave return503OnClosing out to answer 503 while closing',
    )
  }

  if (schemaCompiler !== undefined && !isSchemaCompiler(schemaCompiler)) {
    throw configurationError(
      'Cannot use the schemaCompiler setting: it must have validator and serializer functions',
      'Pass a SchemaCompiler, such as typeBoxSchemaCompiler, or leave schemaCompiler out',
    )
  }

  if (fetchWaitUntil !== undefined && typeof fetchWaitUntil !== 'function') {
    void Promise.resolve(fetchWaitUntil).catch(() => undefined)
    throw configurationError(
      `Cannot set fetchWaitUntil: expected a function, received ${kindOf(fetchWaitUntil)}`,
      'Pass a function that returns the host binding or undefined',
    )
  }

  return {
    handlerTimeout,
    matcher: matcher ?? findMyWayMatcher,
    constraints: strategies,
    trustProxy: compileTrustProxy(trustProxy, application),
    requestIDHeader: typeof requestIDHeader === 'string' ? requestIDHeader.toLowerCase() : undefined,
    application: application.name,
    bodyLimit: bodyLimit ?? DEFAULT_BODY_LIMIT,
    return503OnClosing: return503OnClosing ?? true,
    schemaCompiler: schemaCompiler ?? typeBoxSchemaCompiler,
  }
}

function isConstraintStrategy(value: unknown): value is ConstraintStrategy<unknown> {
  if (typeof value !== 'object' || value === null) {
    return false
  }

  const { name, storage, deriveConstraint } = value as Partial<Record<keyof ConstraintStrategy, unknown>>
  return (
    typeof name === 'string' && name !== '' && typeof storage === 'function' && typeof deriveConstraint === 'function'
  )
}

function isSchemaCompiler(value: unknown): value is SchemaCompiler {
  if (typeof value !== 'object' || value === null) {
    return false
  }

  const { validator, serializer } = value as Partial<Record<keyof SchemaCompiler, unknown>>
  return typeof validator === 'function' && typeof serializer === 'function'
}
