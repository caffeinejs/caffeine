import type { ByteSize } from '@caffeinejs/std/bytes'
import { formatDuration, Second, type Duration } from '@caffeinejs/std/duration'

import type { ServerContext } from '../../context.js'
import type { ConstraintStrategy } from '../constraints/constraints.js'
import { findMyWayMatcher } from '../matcher/find_my_way.js'
import type { RouteMatcherFactory } from '../matcher/matcher.js'
import { typeBoxSchemaCompiler } from '../validation/typebox.js'
import type { SchemaCompiler } from '../validation/validation.js'
import { DEFAULT_BODY_LIMIT, isBodyLimit } from './body.js'
import { configurationError, kindOf, USE_ADAPTER, USE_NODE } from './error.js'
import { compileTrustProxy, type TrustProxy } from './trust.js'

/** What the `.server(...)` callback returns under no adapter, and what every adapter's settings start from. */
export interface ServerSettings {
  /**
   * How long a route may take, up to the first chunk of a stream it answers with, before the request is answered 503.
   * No limit by default; a route's `@Timeout` wins.
   */
  handlerTimeout?: Duration
  /**
   * How long each plugin and each `onReady` hook may take before start-up fails with `ErrPluginTimeout`. Defaults to
   * 10 seconds; `0` waits indefinitely.
   */
  pluginTimeout?: Duration
  /** The matcher routes are registered in. Defaults to {@link findMyWayMatcher}. */
  matcher?: RouteMatcherFactory
  /** Constraint strategies routes may name besides `version` and `host`. One of either name replaces the built-in. */
  constraints?: readonly ConstraintStrategy<unknown>[]
  /**
   * Whether `X-Forwarded-For`, `X-Forwarded-Host` and `X-Forwarded-Proto` from any peer decide `ctx.req.ip`,
   * `ctx.req.ips`, `ctx.req.host` and `ctx.req.protocol`. Defaults to `false`: set it to `true` only when every request
   * comes through a proxy you trust.
   */
  trustProxy?: boolean
  /**
   * The request header `ctx.req.id` is taken from when a request carries a non-empty one. Unset: the application's
   * correlation ID provider gives every ID.
   */
  requestIDHeader?: string
  /**
   * The largest request body a route reads, `1 * MiB` by default. A larger one answers 413, and a route's own
   * `bodyLimit` wins.
   */
  bodyLimit?: ByteSize
  /**
   * Whether a request that arrives while the server drains is refused with a 503 instead of being served, `true` by
   * default. With `false`, the close waits for each one served.
   */
  return503OnClosing?: boolean
  /**
   * Compiles a route's TypeBox request schemas into validators, and its response schemas into serializers. Defaults to
   * {@link typeBoxSchemaCompiler}.
   */
  schemaCompiler?: SchemaCompiler
  /**
   * Returns the host's `waitUntil` for one `app.fetch(request, ...runtime)` call, handed the arguments after the
   * request. Return a bound method or a closure, or `undefined` when the call has none.
   */
  fetchWaitUntil?: (runtime: readonly unknown[]) => ServerContext['waitUntil']
}

/** Settings shared by listening adapters, which know each request's peer and own its background work. */
export interface ListeningServerSettings extends Omit<ServerSettings, 'trustProxy' | 'fetchWaitUntil'> {
  /**
   * Which peers' `X-Forwarded-For`, `X-Forwarded-Host` and `X-Forwarded-Proto` decide `ctx.req.ip`, `ctx.req.ips`,
   * `ctx.req.host` and `ctx.req.protocol`, none by default. Name the proxies, as in `['loopback', '10.0.0.0/8']`: `true`
   * trusts any peer, a client included.
   */
  trustProxy?: boolean | string | readonly string[]
}

/** The settings shared by all server engines, with every default filled in. */
export interface ResolvedServerSettings {
  readonly handlerTimeout: Duration | undefined
  /** `0` waits indefinitely. */
  readonly pluginTimeout: Duration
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

/** The longest duration a timer can wait out. */
export const MAX_TIMEOUT: Duration = 2_147_483_647

const DEFAULT_PLUGIN_TIMEOUT: Duration = 10 * Second

/** Whether `value` is a duration a timer can wait out: above 0, and at most {@link MAX_TIMEOUT}. */
export function isTimeout(value: unknown): value is Duration {
  return typeof value === 'number' && value > 0 && value <= MAX_TIMEOUT
}

const SETTINGS = [
  'handlerTimeout',
  'pluginTimeout',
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
 * Checks what the `.server(...)` callback returned and fills in the defaults. The sections only `application` takes are
 * left to the caller.
 *
 * @throws ErrConfiguration for a section `application` does not take, or a value a setting cannot have.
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
    pluginTimeout,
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

  if (pluginTimeout !== undefined && pluginTimeout !== 0 && !isTimeout(pluginTimeout)) {
    throw configurationError(
      `Cannot set pluginTimeout to "${String(pluginTimeout)}": it must be 0, or a duration above 0 and at most ${formatDuration(MAX_TIMEOUT)}`,
      'Write a positive duration, such as 30 * Second',
      'Write 0 for no limit',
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
    pluginTimeout: pluginTimeout ?? DEFAULT_PLUGIN_TIMEOUT,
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
