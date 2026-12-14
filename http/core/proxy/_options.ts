import { formatDuration, Millisecond, Minute, Second, type Duration } from '@caffeinejs/std/duration'

import { SAFE_METHODS } from '../csrf/origin.js'
import type { ErrConfiguration } from '../error/common.js'
import { configurationError } from '../server/error.js'
import { HEADER_NAME, isOptions, isTimeout, MAX_TIMEOUT } from '../server/settings.js'
import { parseUpstream, type Upstream } from './_target.js'
import type { ForwardOptions, ProxyOptions, ProxyRetryOptions } from './options.js'
import { httpTransport, type ProxyTransport } from './transport.js'

/** A proxy's retry settings, checked and with their defaults. */
export interface ResolvedRetry {
  readonly maxAttempts: number
  readonly methods: ReadonlySet<string>
  readonly statuses: ReadonlySet<number>
  readonly backoff: Duration
  readonly maxDelay: Duration
}

/** A proxy's options, checked and with their defaults. */
export interface ResolvedOptions extends Pick<ProxyOptions, 'pick' | 'rewriteRequestHeaders' | 'rewriteResponse'> {
  readonly upstreams: readonly Upstream[]
  readonly transport: ProxyTransport
  /** Whether the proxy created `transport` itself, so it closes it. */
  readonly ownsTransport: boolean
  readonly timeout: Duration
  readonly idleTimeout: Duration | false
  readonly retry: ResolvedRetry | undefined
  readonly forwarded: 'replace' | 'append' | false
  readonly via: string | false
  readonly preserveHost: boolean
}

/** One `forward(...)` call over its proxy, with its settings resolved. */
export interface ResolvedCall extends Omit<ForwardOptions, 'timeout' | 'retry'> {
  readonly timeout: Duration
  readonly retry: ResolvedRetry | undefined
  /** Where the client reaches the upstream's base path, for a redirect to lead back there: `proxy()` alone sets it. */
  readonly servedAt?: string
}

// RFC 9110 §9.2.2: sent twice, one of these does no more than sent once.
const IDEMPOTENT_METHODS: ReadonlySet<string> = new Set([...SAFE_METHODS, 'PUT', 'DELETE'])

const OPTION_KEYS: ReadonlySet<string> = new Set([
  'upstream',
  'pick',
  'transport',
  'timeout',
  'idleTimeout',
  'retry',
  'forwarded',
  'via',
  'preserveHost',
  'rewriteRequestHeaders',
  'rewriteResponse',
])
const CALL_KEYS: ReadonlySet<string> = new Set([
  'path',
  'query',
  'method',
  'headers',
  'body',
  'timeout',
  'retry',
  'rewriteResponse',
])
const RETRY_KEYS: ReadonlySet<string> = new Set(['maxAttempts', 'methods', 'statuses', 'backoff', 'maxDelay'])

const CREATE = 'create the proxy'
const FORWARD = 'forward the request'

/**
 * Checks `options` and reads them into what a proxy runs on.
 *
 * @throws ErrConfiguration for an unknown option, no upstream or one named twice (the same origin and base path), an
 * upstream `parseUpstream` refuses, a duration that is not above 0 and within what a timer can wait, a `maxAttempts`
 * that is not a whole number above 0, a retry status outside 200 to 599, a retry method that is not idempotent, and a transport, hook, `forwarded`, `via` or `preserveHost` of the wrong type.
 */
export function resolveOptions(options: ProxyOptions): ResolvedOptions {
  if (!isOptions(options)) {
    throw refusal(
      CREATE,
      'its options must be an object',
      'Write "createProxy({ upstream: \'https://billing.internal\' })"',
    )
  }
  unknownKey(CREATE, options, OPTION_KEYS)

  const { pick, transport, rewriteRequestHeaders, rewriteResponse } = options
  const timeout = options.timeout ?? 30 * Second
  const idleTimeout = options.idleTimeout ?? 5 * Minute
  const forwarded = options.forwarded ?? 'replace'
  const via = options.via ?? 'caffeine'
  const preserveHost = options.preserveHost ?? false

  const upstreams = resolveUpstreams(options.upstream)

  checkHook(CREATE, 'pick', pick, 'pick: (ctx, upstreams) => upstreams[0]!')

  if (transport !== undefined && !(isOptions(transport) && typeof (transport as ProxyTransport).send === 'function')) {
    throw refusal(
      CREATE,
      '"transport" must be an object with a "send" function',
      'Pass httpTransport() or http2Transport(), or leave transport out',
    )
  }

  checkTimeout(CREATE, 'timeout', timeout)
  if (idleTimeout !== false) {
    checkTimeout(CREATE, 'idleTimeout', idleTimeout, 'Write "idleTimeout: false" for no limit')
  }

  checkForwarding(forwarded, via, preserveHost)
  checkHook(CREATE, 'rewriteRequestHeaders', rewriteRequestHeaders, 'rewriteRequestHeaders: (headers, ctx) => headers')
  checkHook(CREATE, 'rewriteResponse', rewriteResponse, 'rewriteResponse: (response, ctx) => response')

  return {
    upstreams,
    transport: transport ?? httpTransport(),
    ownsTransport: transport === undefined,
    timeout,
    idleTimeout,
    retry: options.retry === undefined ? undefined : resolveRetry(CREATE, options.retry),
    forwarded,
    via,
    preserveHost,
    pick,
    rewriteRequestHeaders,
    rewriteResponse,
  }
}

/**
 * Checks one `forward(...)` call and puts it over the proxy's settings: a `timeout` of the call replaces the proxy's,
 * and so does a `retry`, as a whole, where `false` turns retries off.
 *
 * @throws ErrConfiguration for an unknown option, a `timeout` or retry setting `resolveOptions` refuses, a `method`
 * that is not a method name or is `CONNECT`, and a `rewriteResponse` that is not a function.
 */
export function resolveCall(options: ResolvedOptions, call: ForwardOptions): ResolvedCall {
  if (!isOptions(call)) {
    throw refusal(FORWARD, 'its options must be an object', "Write \"forward({ path: ['v2', 'invoices'] })\"")
  }
  unknownKey(FORWARD, call, CALL_KEYS)

  if (call.timeout !== undefined) {
    checkTimeout(FORWARD, 'timeout', call.timeout)
  }

  const method = call.method === undefined ? undefined : methodOf(FORWARD, '"method"', call.method)

  checkHook(FORWARD, 'rewriteResponse', call.rewriteResponse, 'rewriteResponse: (response, ctx) => response')

  let retry = options.retry
  if (call.retry === false) {
    retry = undefined
  } else if (call.retry !== undefined) {
    retry = resolveRetry(FORWARD, call.retry)
  }

  return { ...call, method, timeout: call.timeout ?? options.timeout, retry }
}

/** Whether `status` is a whole number from 200 to 599. */
export function isFinalStatus(status: unknown): status is number {
  return Number.isInteger(status) && (status as number) >= 200 && (status as number) <= 599
}

function checkForwarding(forwarded: unknown, via: unknown, preserveHost: unknown): void {
  if (forwarded !== 'replace' && forwarded !== 'append' && forwarded !== false) {
    throw refusal(
      CREATE,
      `"forwarded" must be "replace", "append" or false, not "${String(forwarded)}"`,
      'Write "forwarded: \'replace\'"',
      'Write "forwarded: false" to leave the forwarding headers as the client sent them',
    )
  }

  if (via !== false && !(typeof via === 'string' && HEADER_NAME.test(via))) {
    throw refusal(
      CREATE,
      `"via" must be a pseudonym with no spaces or separators, or false, not "${String(via)}"`,
      'Write "via: \'caffeine\'"',
      'Write "via: false" to add no Via header',
    )
  }

  if (typeof preserveHost !== 'boolean') {
    throw refusal(CREATE, '"preserveHost" must be true or false', 'Write "preserveHost: true", or leave it out')
  }
}

function checkHook(where: string, name: string, hook: unknown, example: string): void {
  if (hook !== undefined && typeof hook !== 'function') {
    throw refusal(where, `"${name}" must be a function`, `Write "${example}"`)
  }
}

function resolveUpstreams(upstream: unknown): readonly Upstream[] {
  const listed: unknown[] = Array.isArray(upstream) ? upstream : [upstream]
  if (listed.length === 0 || (listed.length === 1 && listed[0] === undefined)) {
    throw refusal(
      CREATE,
      'it names no upstream',
      'Write "upstream: \'https://billing.internal\'"',
      "Write several as a list, such as \"upstream: ['https://a.internal', 'https://b.internal']\"",
    )
  }

  const seen = new Set<string>()
  return listed.map(text => {
    const upstream = parseUpstream(text as string)
    const identity = `${upstream.origin}${upstream.basePath}`
    if (seen.has(identity)) {
      throw refusal(CREATE, `the upstream "${identity}" is named twice`, 'List each upstream once')
    }
    seen.add(identity)
    return upstream
  })
}

function resolveRetry(where: string, retry: unknown): ResolvedRetry {
  if (!isOptions(retry)) {
    throw refusal(
      where,
      '"retry" must be an object',
      'Write "retry: { maxAttempts: 3 }"',
      where === FORWARD
        ? 'Write "retry: false" to turn the proxy\'s retries off for this call'
        : 'Leave retry out for one attempt',
    )
  }
  unknownKey(where, retry, RETRY_KEYS, 'retry ')

  const {
    maxAttempts = 3,
    methods = [...SAFE_METHODS],
    statuses = [502, 503, 504],
    backoff = 100 * Millisecond,
    maxDelay = 5 * Second,
  } = retry as ProxyRetryOptions

  if (!(Number.isInteger(maxAttempts) && maxAttempts > 0)) {
    throw refusal(
      where,
      `retry "maxAttempts" must be a whole number above 0, not "${String(maxAttempts)}"`,
      'Write the total number of attempts, the first included, such as 3',
    )
  }

  if (!Array.isArray(methods)) {
    throw refusal(where, 'retry "methods" must be a list of method names', "Write \"methods: ['GET', 'HEAD']\"")
  }
  const retried = (methods as unknown[]).map(method => methodOf(where, 'a retry method', method))
  for (const method of retried) {
    if (!IDEMPOTENT_METHODS.has(method)) {
      throw refusal(
        where,
        `the retry method "${method}" is not idempotent: an upstream that failed after it acted would act twice`,
        `List only methods among ${[...IDEMPOTENT_METHODS].join(', ')}`,
      )
    }
  }

  if (!Array.isArray(statuses)) {
    throw refusal(where, 'retry "statuses" must be a list of statuses', 'Write "statuses: [502, 503, 504]"')
  }
  for (const status of statuses as unknown[]) {
    if (!isFinalStatus(status)) {
      throw refusal(
        where,
        `retry status "${String(status)}" is not a status from 200 to 599`,
        'Write the statuses to retry, such as 503',
      )
    }
  }

  // A first wait of 0 retries at once; a longest wait must be one a timer can wait out.
  if (backoff !== 0) {
    checkTimeout(where, 'retry backoff', backoff, 'Write "backoff: 0" to retry at once')
  }
  checkTimeout(where, 'retry maxDelay', maxDelay)

  return {
    maxAttempts,
    methods: new Set(retried),
    statuses: new Set(statuses),
    backoff,
    maxDelay,
  }
}

// Upper-cased, as a route's method is: a transport may send it so, and `connect` would open a tunnel.
function methodOf(where: string, what: string, method: unknown): string {
  if (typeof method !== 'string' || !HEADER_NAME.test(method)) {
    throw refusal(where, `${what} "${String(method)}" is not a method name`, 'Write a method, such as "GET"')
  }

  const upper = method.toUpperCase()
  if (upper === 'CONNECT') {
    throw refusal(where, `${what} "CONNECT" cannot be forwarded: it opens a tunnel, not a request`, 'Leave CONNECT out')
  }
  return upper
}

function checkTimeout(where: string, name: string, value: unknown, ...solutions: string[]): void {
  if (!isTimeout(value)) {
    throw refusal(
      where,
      `"${name}" must be a duration above 0 and at most ${formatDuration(MAX_TIMEOUT)}, not "${String(value)}"`,
      'Write a duration, such as 30 * Second',
      ...solutions,
    )
  }
}

function unknownKey(where: string, value: object, known: ReadonlySet<string>, kind = ''): void {
  for (const key of Object.keys(value)) {
    if (!known.has(key)) {
      throw refusal(where, `"${key}" is not a ${kind}setting`, `Use ${[...known].join(', ')}`)
    }
  }
}

function refusal(where: string, reason: string, ...solutions: string[]): ErrConfiguration {
  return configurationError(`Cannot ${where}: ${reason}`, ...solutions)
}
