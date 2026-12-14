import { finished, Readable } from 'node:stream'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'

import { Second, type Duration } from '@caffeinejs/std/duration'

import { MediaType } from '../../media.js'
import type { ActionResult, ResponderKit } from '../../response.js'
import { httpDate } from '../conditional/conditional.js'
import { ErrHTTP, ErrHTTPBadGateway, ErrHTTPGatewayTimeout } from '../error/http.js'
import { mediaTypeEssence } from '../error/serializer.js'
import { discardChunk, whenAborted } from '../server/answer.js'
import type { Context } from '../server/context.js'
import { configurationError } from '../server/error.js'
import { outgoingBody, relay, watchUpload, type OutgoingBody } from './_body.js'
import { finishHeaders, hopsLeft, lowerCased, requestHeaders, writeResponseHeaders } from './_headers.js'
import { isFinalStatus, type ResolvedCall, type ResolvedOptions, type ResolvedRetry } from './_options.js'
import { joinSegments, mappedLocation, requestTarget, targetURL, type Upstream } from './_target.js'
import type { ProxyHeaders, ProxyResponse } from './transport.js'

/** Where a proxy's round-robin goes next: one per proxy, shared by its requests. */
export interface Rotation {
  next: number
}

/** What one attempt came to: an answer, or why there is none. */
type Outcome = { readonly response: ProxyResponse } | { readonly failure: ErrHTTP }

// How long a body that should hold nothing may take to end.
const DRAIN_TIMEOUT = 1 * Second

const noop = (): void => undefined

/** Forwards the request `ctx` serves, as many times as `call` allows, and writes the upstream's head to the answer. */
export async function exchange(
  ctx: Context,
  kit: ResponderKit,
  options: ResolvedOptions,
  call: ResolvedCall,
  rotation: Rotation,
): Promise<ActionResult> {
  // A catch handler may forward a request whose first pass is over already.
  const expired = ctx.expired
  const signal = ctx.signal
  signal.throwIfAborted()

  // RFC 9110 §7.6.2: a request with no hops left is answered here.
  if (hopsLeft(ctx) === 0n) {
    ctx.status(204)
    return undefined
  }

  const { path, query } = destination(ctx, call)
  const method = call.method ?? ctx.req.method
  const outgoing = outgoingBody(ctx, call)
  const retry = call.retry?.methods.has(method) === true && outgoing.replayable ? call.retry : undefined
  const tried = new Set<Upstream>()

  for (let attempt = 1; ; attempt++) {
    const upstream = await chooseUpstream(ctx, options, rotation, tried)
    tried.add(upstream)

    const url = targetURL(upstream, path, query)
    const headers = await attemptHeaders(ctx, options, call, url, outgoing.length)
    signal.throwIfAborted()

    const outcome = await send(ctx, options, call, { method, url, headers, outgoing })
    if (signal.aborted) {
      release(outcome)
      throw signal.reason
    }

    const wait = retry === undefined || attempt >= retry.maxAttempts ? undefined : waitBefore(outcome, retry, attempt)
    if (wait === undefined) {
      if ('response' in outcome) {
        return answerWith(ctx, kit, options, call, redirected(outcome.response, url, upstream, call.servedAt), {
          method,
          expired,
        })
      }
      logFailure(ctx, upstream, attempt, outcome.failure)
      throw outcome.failure
    }

    release(outcome)
    logRetry(ctx, upstream, attempt, wait, outcome)
    await pause(wait, signal)
  }
}

/** The path and the query the request goes to: the call's, else those the client sent. */
function destination(ctx: Context, call: ResolvedCall): { readonly path: string; readonly query: string } {
  const target = requestTarget(ctx.req.url)
  let path = target.path
  if (call.path !== undefined) {
    path = typeof call.path === 'string' ? call.path : joinSegments(call.path)
  }
  return { path, query: call.query === undefined ? target.query : new URLSearchParams(call.query).toString() }
}

/** The headers of one attempt, as the application's hook leaves them. */
async function attemptHeaders(
  ctx: Context,
  options: ResolvedOptions,
  call: ResolvedCall,
  url: URL,
  length: number | undefined,
): Promise<ProxyHeaders> {
  const written = requestHeaders(ctx, options, call, url)
  const rewrite = options.rewriteRequestHeaders
  return finishHeaders(rewrite === undefined ? written : await rewrite(written, ctx), length, url)
}

function logRetry(ctx: Context, upstream: Upstream, attempt: number, waitMs: Duration, outcome: Outcome): void {
  ctx.logger.warn(
    {
      reqId: ctx.req.id,
      upstream: upstream.origin,
      attempt,
      waitMs,
      ...('response' in outcome ? { status: outcome.response.status } : { err: outcome.failure }),
    },
    'Cannot use the answer of the upstream: forwarding the request again',
  )
}

// The engine does not log what it answers with a status of its own. An upload the client got wrong is no failure here.
function logFailure(ctx: Context, upstream: Upstream, attempt: number, failure: ErrHTTP): void {
  if (failure.statusCode >= 500) {
    ctx.logger.error(
      { reqId: ctx.req.id, upstream: upstream.origin, attempt, err: failure },
      'Cannot forward the request',
    )
  }
}

/** The upstream of the next attempt: one not tried for this request yet, or any once all were. */
async function chooseUpstream(
  ctx: Context,
  options: ResolvedOptions,
  rotation: Rotation,
  tried: ReadonlySet<Upstream>,
): Promise<Upstream> {
  const { upstreams, pick } = options
  const fresh = upstreams.filter(upstream => !tried.has(upstream))
  const candidates = fresh.length === 0 ? upstreams : fresh

  if (pick !== undefined) {
    const picked = await pick(
      ctx,
      candidates.map(upstream => upstream.text),
    )
    const chosen = candidates.find(upstream => upstream.text === picked)
    if (chosen === undefined) {
      throw configurationError(
        'Cannot forward the request: pick returned something other than one of the upstreams it was given',
        'Return one of the strings pick is called with, unchanged',
      )
    }
    return chosen
  }

  for (let step = 0; ; step++) {
    const at = (rotation.next + step) % upstreams.length
    const upstream = upstreams[at]!
    if (candidates.includes(upstream)) {
      rotation.next = (at + 1) % upstreams.length
      return upstream
    }
  }
}

/** Sends one attempt. Only what the transport does is caught: the rest is not the upstream's failure. */
async function send(
  ctx: Context,
  options: ResolvedOptions,
  call: ResolvedCall,
  request: { method: string; url: URL; headers: ProxyHeaders; outgoing: OutgoingBody },
): Promise<Outcome> {
  const { timeout } = call
  const controller = new AbortController()
  const unlink = whenAborted(ctx.signal, reason => controller.abort(reason))

  let late: ErrHTTPGatewayTimeout | undefined
  let timer: NodeJS.Timeout | undefined
  let waiting = true
  const arm = (): void => {
    clearTimeout(timer)
    if (waiting) {
      timer = setTimeout(() => {
        late = new ErrHTTPGatewayTimeout('The upstream did not answer in time')
        controller.abort(late)
      }, timeout)
    }
  }
  const settled = (): void => {
    waiting = false
    clearTimeout(timer)
  }

  const { method, url, headers, outgoing } = request
  // Kept apart from what the transport fails with, which may be the connection it cut over the upload.
  let refused: unknown
  const body =
    outgoing.body instanceof ReadableStream
      ? watchUpload(outgoing.body, outgoing.length, arm, err => {
          refused = err
        })
      : outgoing.body

  arm()
  let response: ProxyResponse
  try {
    response = await options.transport.send({ method, url, headers, body, signal: controller.signal })
  } catch (err) {
    settled()
    unlink()
    if (late !== undefined) {
      return { failure: late }
    }
    // The upload's own failure is the client's: too long, or not what it declared.
    if (refused instanceof ErrHTTP) {
      return { failure: refused }
    }
    return {
      failure: err instanceof ErrHTTP ? err : new ErrHTTPBadGateway('The upstream did not answer', { cause: err }),
    }
  }
  settled()

  const answer = response.body
  if (answer instanceof ReadableStream || answer === null) {
    // A web stream says nothing of its end: the request's own signal goes with the request.
    return { response }
  }
  // It may fail before anything reads it.
  answer.on('error', noop)
  finished(answer, { writable: false }, unlink)
  return { response }
}

/** How long to wait before the next attempt; `undefined` when `outcome` is the one to keep. */
function waitBefore(outcome: Outcome, retry: ResolvedRetry, attempt: number): Duration | undefined {
  if ('response' in outcome) {
    const { status, headers } = outcome.response
    if (!retry.statuses.has(status)) {
      return undefined
    }
    const asked = retryAfter(headers['retry-after'])
    if (asked !== undefined) {
      return asked > retry.maxDelay ? undefined : asked
    }
  }

  return Math.min(retry.maxDelay, retry.backoff * 2 ** (attempt - 1)) * (0.5 + Math.random() / 2)
}

function retryAfter(value: string | string[] | undefined): Duration | undefined {
  if (typeof value !== 'string') {
    return undefined
  }
  if (/^\d+$/.test(value)) {
    return Number(value) * Second
  }
  const date = httpDate(value)
  return date === undefined ? undefined : Math.max(0, date - Date.now())
}

function pause(wait: Duration, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      unlink()
      resolve()
    }, wait)
    const unlink = whenAborted(signal, reason => {
      clearTimeout(timer)
      reject(reason)
    })
  })
}

/** `response`, its `Location` leading back to where `upstream` is served, when that is known. */
function redirected(
  response: ProxyResponse,
  url: URL,
  upstream: Upstream,
  servedAt: string | undefined,
): ProxyResponse {
  // A transport may list the one value of a field.
  const [location, ...others] = [response.headers.location].flat()
  if (servedAt === undefined || location === undefined || others.length > 0) {
    return response
  }
  return { ...response, headers: { ...response.headers, location: mappedLocation(location, url, upstream, servedAt) } }
}

/** Writes the head of `received` to the answer and returns its body, after the application's own changes to both. */
async function answerWith(
  ctx: Context,
  kit: ResponderKit,
  options: ResolvedOptions,
  call: ResolvedCall,
  received: ProxyResponse,
  request: { readonly method: string; readonly expired: boolean },
): Promise<ActionResult> {
  const response = await rewritten(ctx, options, call, received)
  const { status, body } = response
  const headers = lowerCased(response.headers)
  // The upstream's own body, where a hook put another in its place: let go of with the one that replaced it, which may
  // still be reading it.
  const original = body === received.body ? null : received.body
  if (body !== received.body) {
    delete headers['content-length']
  }

  // Another answer is on its way: the request timed out, or the client left, while the hook ran.
  if (ctx.sent || (ctx.expired && !request.expired)) {
    discardChunk(body)
    discardChunk(original)
    return undefined
  }

  if (!isFinalStatus(status)) {
    discardChunk(body)
    discardChunk(original)
    const failure = new ErrHTTPBadGateway('The upstream answered with a status that cannot be sent on')
    ctx.logger.error({ reqId: ctx.req.id, status, err: failure }, 'Cannot forward the answer')
    throw failure
  }

  const events = isEventStream(headers)
  const upstreamHead = request.method === 'HEAD'
  const clientHead = ctx.req.method === 'HEAD'
  // A close may end a stream of events early, and the length of what a HEAD asked about is not that of no body.
  if (!clientHead && (events || upstreamHead)) {
    delete headers['content-length']
  }

  ctx.status(status)
  writeResponseHeaders(ctx, headers)

  const empty = status === 204 || status === 205 || status === 304
  if (empty || clientHead || upstreamHead || body === null) {
    // One a hook is reading refuses: the hook cancels it.
    discardChunk(original)
    if (empty || upstreamHead) {
      drain(body)
    } else {
      discardChunk(body)
    }
    // `undefined` is no body, where `null` would go out as JSON. The client's HEAD gets a stream, which is not sent, so
    // that the length the upstream gave stands.
    return clientHead && !empty ? Readable.from([]) : undefined
  }
  return sentBody(body, original, options, events ? kit.closing : undefined)
}

/** `body` as the client reads it, letting go of `original` at its end. `closing` ends it whole: for a stream of events. */
function sentBody(
  body: Readable | ReadableStream<Uint8Array>,
  original: ProxyResponse['body'],
  options: ResolvedOptions,
  closing: AbortSignal | undefined,
): Readable {
  const source = body instanceof ReadableStream ? Readable.fromWeb(body as NodeReadableStream<Uint8Array>) : body
  source.on('error', noop)
  if (original !== null) {
    finished(source, { writable: false }, () => discardChunk(original))
  }
  if (closing === undefined && options.idleTimeout === false) {
    return source
  }
  return relay(source, { idleTimeout: options.idleTimeout, closing })
}

/** The answer as the application's hook leaves it. */
async function rewritten(
  ctx: Context,
  options: ResolvedOptions,
  call: ResolvedCall,
  received: ProxyResponse,
): Promise<ProxyResponse> {
  const rewrite = call.rewriteResponse ?? options.rewriteResponse
  if (rewrite === undefined) {
    return received
  }
  try {
    const response = await rewrite(received, ctx)
    // It may fail before anything reads it.
    if (response.body instanceof Readable) {
      response.body.on('error', noop)
    }
    return response
  } catch (err) {
    discardChunk(received.body)
    throw err
  }
}

function isEventStream(headers: ProxyHeaders): boolean {
  const type = headers['content-type']
  return typeof type === 'string' && mediaTypeEssence(type) === MediaType.TEXT_EVENT_STREAM
}

/**
 * Reads a body that should hold nothing to its end, so its connection can carry the next request, and destroys one that
 * does not end in time.
 */
function drain(body: ProxyResponse['body']): void {
  if (body instanceof Readable) {
    const timer = setTimeout(() => body.destroy(), DRAIN_TIMEOUT)
    finished(body, { writable: false }, () => clearTimeout(timer))
    body.resume()
  } else {
    discardChunk(body)
  }
}

function release(outcome: Outcome): void {
  if ('response' in outcome) {
    discardChunk(outcome.response.body)
  }
}
