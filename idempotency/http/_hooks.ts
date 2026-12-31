import type { Logger } from '@caffeinejs/application/logger'
import {
  ErrHTTPUnsupportedMediaType,
  ErrInvalidPayloadType,
  mediaTypeEssence,
  Responder,
  SAFE_METHODS,
  type IContext,
  type RouteDefinition,
} from '@caffeinejs/http'
import { isThenable, withCharset } from '@caffeinejs/http/platform'
import { errMessage } from '@caffeinejs/std/err'

import {
  ErrIdempotencyConfiguration,
  ErrIdempotencyInFlight,
  ErrIdempotencyKeyInvalid,
  ErrIdempotencyKeyReused,
  ErrIdempotencyRecordUnreadable,
  ErrIdempotencyStore,
} from '../errors.js'
import type { IdempotencyService, IdempotentAttempt, IdempotentExecution } from '../idempotency.js'
import { resolveIdempotencyOptions } from '../options.js'
import { kindOfScope } from '../scope.js'
import { responseCodec, storedHeaders, type StoredResponse } from './_response.js'
import {
  ErrHTTPIdempotencyKeyInFlight,
  ErrHTTPIdempotencyKeyInvalid,
  ErrHTTPIdempotencyKeyRequired,
  ErrHTTPIdempotencyKeyReused,
  ErrHTTPIdempotencyResponseUnavailable,
  ErrHTTPIdempotencyUnavailable,
} from './errors.js'
import type { HTTPIdempotentExecution, HTTPIdempotentOptions, PluginSettings } from './http.js'

// What one request carries between its `onBeforeHandler` and its `onSend` hooks.
export interface RequestState {
  execution: IdempotentExecution<StoredResponse> | undefined
  // What the handler returned, when it is a promise, until it settles in time: a timeout leaves it running.
  handler: Promise<unknown> | undefined
  replayed: boolean
  http: HTTPIdempotentExecution | undefined
  // The response `HTTPIdempotencyContext.execution.complete` stored: what goes out, under its status, and what a retry
  // replays.
  completed: StoredResponse | undefined
  // The response as the handler answered it, before any other `onSend` hook transformed it; `'unavailable'` until then.
  captured: StoredResponse | 'unavailable'
  // What failed the request, for `storeIf`; `undefined` while nothing did.
  error: Error | undefined
  // This plugin's last `onSend` ran: it took charge of the execution, and `onRequestEnd` leaves it alone.
  sendRan: boolean
  // The execution is being settled. It stays open while its record is written, and a late `onSend` could otherwise
  // settle a request `onRequestEnd` is settling after a forced shutdown.
  settling: boolean
}

// Registered, so `HTTPIdempotencyContext` finds the state another loaded copy of the package wrote.
const kRequestState: unique symbol = Symbol.for('@caffeinejs/idempotency:request-state')

declare module '@caffeinejs/http' {
  interface ContextVariableMap {
    // Written by the idempotency plugin for each request that claims or replays a key.
    [kRequestState]?: RequestState
  }
}

export function stateOf(ctx: IContext): RequestState | undefined {
  return ctx.vars[kRequestState]
}

export function setState(ctx: IContext, state: RequestState): void {
  ctx.vars.set(kRequestState, state)
}

const encoder = new TextEncoder()
// A byte order mark is part of the text the handler sent.
const decoder = new TextDecoder('utf-8', { ignoreBOM: true })

// The response to store, or what to do instead.
type Decision = StoredResponse | 'release' | 'unavailable'

// Claims the key before the handler runs, and stores the response as it goes out.
export function attachIdempotencyHooks(
  route: RouteDefinition,
  options: HTTPIdempotentOptions,
  plugin: PluginSettings,
  deps: {
    readonly service: IdempotencyService
    readonly logger: Logger
    // `undefined` on the application's own server. Two listeners may bind one path to different handlers.
    readonly listener: string | undefined
  },
): void {
  const protectedMethods = new Set(route.methods.filter(method => !SAFE_METHODS.has(method)))
  if (protectedMethods.size === 0) {
    return
  }

  const where = `${route.methods.join('|')} ${route.url}`

  if (route.bodyAs === 'stream' && options.fingerprint === undefined) {
    throw new ErrIdempotencyConfiguration(
      errMessage(`Cannot protect "${where}": the route reads its body as a stream, which cannot be fingerprinted`)
        .solutions(
          'Read the body as a buffer',
          'Give the route its own fingerprint with @HTTPIdempotent({ fingerprint: ctx => ... })',
          'Or leave the body out with fingerprint: false',
        )
        .reference('@caffeinejs/idempotency', ErrIdempotencyConfiguration)
        .build(),
    )
  }

  const { ttl } = resolveIdempotencyOptions({ ttl: options.ttl }, deps.service.options)
  const variant = variantOf(route, where)
  const required = options.required ?? plugin.required
  const scopeOf = options.scope ?? plugin.scope
  const storeIf = options.storeIf ?? plugin.storeIf
  let warned = false
  let warnedForm = false
  let warnedUnsent = false

  // The refusal of a multipart body the route cannot fingerprint, warned once.
  const unreadFormRefusal = (): ErrHTTPUnsupportedMediaType => {
    if (!warnedForm) {
      warnedForm = true
      try {
        deps.logger.warn(
          errMessage(`Cannot fingerprint a multipart body of "${where}": multipart() leaves it unread`)
            .solutions(
              'Give the route its own fingerprint, such as a digest header its schema requires',
              'Or leave the body out with fingerprint: false',
            )
            .build(),
        )
      } catch {
        // Logging never decides how the request is answered.
      }
    }

    return new ErrHTTPUnsupportedMediaType(
      'Cannot accept the request: this route takes no multipart body with an idempotency key',
    )
  }

  // Last, so every access check a plugin adds runs before a replay answers, and a request one refuses claims nothing.
  route.onBeforeHandler(
    async function idempotency(ctx) {
      if (!protectedMethods.has(ctx.req.method)) {
        return
      }

      const key = options.key === undefined ? headerKey(ctx.req.header(plugin.header)) : options.key(ctx)
      if (key === undefined || key === '') {
        if (required) {
          throw new ErrHTTPIdempotencyKeyRequired(plugin.header)
        }

        return
      }

      if (options.fingerprint === undefined && isUnreadForm(ctx)) {
        throw unreadFormRefusal()
      }

      const scope = scopeOf === false ? [] : [scopeValue(scopeOf(ctx), where)]
      // Awaited only when it must be: a synchronous one is hashed before anything else can change what it returned.
      const given = fingerprintBody(options, ctx)
      const body = isThenable(given) ? await given : given
      // The handler timeout, or the client, ended the request while its fingerprint was pending: a claim now would answer
      // the client's retry 409.
      if (ctx.sent || ctx.signal.aborted) {
        await abandon(ctx)
        return
      }

      let attempt: IdempotentAttempt<StoredResponse>
      try {
        attempt = await deps.service.begin<StoredResponse>(key, {
          scope,
          fingerprint: [deps.listener, ctx.req.method, route.url, variant, ctx.req.param(), ctx.req.query(), body],
          codec: responseCodec,
          ttl,
        })
      } catch (error) {
        throw mapped(error)
      }

      // The handler timeout, or the client, ended the request while the claim was pending: nothing more is written, and
      // a claim taken for nothing is handed back. The timeout aborts the request before an async `onError` hook lets
      // its 503 out, and the engine starts the handler unless the request was answered: the abort's reason stops it.
      if (ctx.sent || ctx.signal.aborted) {
        await abandon(ctx, attempt)
        return
      }

      if (attempt.state === 'completed') {
        replay(ctx, attempt.outcome)
        return
      }

      const execution = attempt.execution
      const state: RequestState = {
        execution,
        handler: undefined,
        replayed: false,
        http: undefined,
        completed: undefined,
        captured: 'unavailable',
        error: undefined,
        sendRan: false,
        settling: false,
      }
      state.http = httpExecution(execution, route, where, plugin.replayHeaders, ctx, state)
      setState(ctx, state)
    },
    { position: 'last' },
  )

  const handler = route.handler
  route.handler = ctx => {
    const result = handler(ctx)
    const state = stateOf(ctx)
    if (state === undefined || !isThenable(result)) {
      return result
    }

    // One promise for the server and for the record: a query builder runs its query each time it is awaited.
    const running = Promise.resolve(result)
    const settled = (): void => {
      // In time: only a handler the timeout overtook has a result to store later.
      if (!ctx.expired) {
        state.handler = undefined
      }
    }
    state.handler = running
    void running.then(settled, settled)
    return running
  }

  route.onError(function idempotency(ctx, error) {
    const state = stateOf(ctx)
    if (state !== undefined) {
      state.error = error
    }
  })

  // What to do with the execution once the response is known. User code (`storeIf`, the headers) runs here alone, so a
  // throw from it stores the response as unavailable instead of leaving the key locked: the handler ran.
  const settle = async (
    ctx: IContext,
    state: RequestState,
    execution: IdempotentExecution<StoredResponse>,
    response: () => StoredResponse | 'unavailable',
  ): Promise<void> => {
    state.settling = true

    let decision: Decision
    try {
      const keep = storeIf?.(ctx, state.error)
      decision = keep === false ? 'release' : response()
      // A handler its timeout, a forced close or a client that left cut off may still be running, or have had its
      // effect: the key stays reserved whatever storeIf says. An answer taken back leaves no handler running.
      if (decision === 'release' && ctx.signal.aborted) {
        decision = 'unavailable'
      }
    } catch (error) {
      decision = 'unavailable'
      try {
        deps.logger.warn(
          { err: error, keyHash: execution.keyHash },
          `Cannot decide how to store the response of "${where}"; a retry is refused`,
        )
      } catch {
        // Logging never decides how the record is settled.
      }
    }

    switch (decision) {
      case 'release':
        return execution.release()
      case 'unavailable':
        return execution.completeWithoutOutcome()
      default:
        return execution.complete(decision)
    }
  }

  // The timeout answered while the handler works: the key stays in flight, and what the handler returns is stored in
  // place of the 503.
  const settleLate = async (
    ctx: IContext,
    state: RequestState,
    execution: IdempotentExecution<StoredResponse>,
  ): Promise<void> => {
    let value: unknown
    try {
      value = await state.handler
    } catch {
      // The server logs what the handler failed with.
      return execution.state === 'open' ? settle(ctx, state, execution, () => state.captured) : undefined
    }

    // The handler completed it itself, or the lease was taken over.
    if (execution.state !== 'open') {
      return
    }

    // Neither is a body: the handler answered through the context, or returned a file or a stream to send. Nor is a value
    // stored that no response schema would filter.
    if (value === ctx || value instanceof Responder || missesSchema(route)) {
      return execution.completeWithoutOutcome()
    }

    try {
      await state.http!.complete(value)
    } catch (error) {
      // Not JSON: the work ran, so a retry is refused.
      if (execution.state === 'open') {
        await execution.completeWithoutOutcome()
      }

      throw error
    }
  }

  // First among the onSend hooks: the response as the handler answered it, before any transform, so a replay runs
  // every transform once, and compression codes it for each request.
  route.onSend(
    function idempotency(ctx, payload) {
      const state = stateOf(ctx)
      if (state === undefined || state.replayed) {
        return undefined
      }

      if (state.completed !== undefined) {
        return sendCompleted(ctx, state.completed)
      }

      const execution = unsettledOf(ctx)
      if (execution === undefined) {
        return undefined
      }

      // Expired with nothing aborted: a failed `onSend` took the handler's answer back, and this is the error answer that
      // replaces it. The response stays unavailable. A timeout or a forced close aborts as it expires.
      if (ctx.expired && !ctx.signal.aborted) {
        state.captured = 'unavailable'
        return undefined
      }

      const encoding = ctx.getHeader('content-encoding')
      if (payload instanceof ReadableStream || (encoding !== undefined && encoding.toLowerCase() !== 'identity')) {
        if (!warned) {
          warned = true
          deps.logger.warn(
            { keyHash: execution.keyHash },
            `Cannot store the response of "${where}": the handler streamed or coded it`,
          )
        }

        state.captured = 'unavailable'
        return undefined
      }

      state.captured = {
        status: ctx.statusCode,
        headers: storedHeaders(ctx.getHeaders(), plugin.replayHeaders),
        body: capturedBody(payload),
        ...(typeof payload === 'string' ? { text: true } : {}),
      }
      return undefined
    },
    { position: 'first' },
  )

  // Last among the onSend hooks: the record is written only once every other hook took the response, so one that
  // fails after it cannot leave a stored response the client never received. A handler still at work after its timeout
  // has it written later.
  route.onSend(
    async function idempotency(ctx) {
      const state = stateOf(ctx)
      if (state !== undefined) {
        state.sendRan = true
      }

      const execution = unsettledOf(ctx)
      if (execution === undefined || state === undefined) {
        return
      }

      // The response goes out as it is; the execution's state decides what a retry receives.
      const warn = (error: unknown): void => {
        deps.logger.warn({ err: error, keyHash: execution.keyHash }, `Cannot store the response of "${where}"`)
      }

      if (ctx.expired && ctx.signal.aborted && state.handler !== undefined) {
        void settleLate(ctx, state, execution).catch(warn)
        return
      }

      await settle(ctx, state, execution, () => state.completed ?? state.captured).catch(warn)
    },
    { position: 'last' },
  )

  // Runs once for every request, whatever answered it. An answered request whose execution is still unsettled is one
  // whose handler still works after its timeout, which the last `onSend` left to `settleLate`, or one whose last
  // `onSend` never ran, such as when an earlier `onSend` hook threw: the handler may have run, so a retry is
  // refused, not run again, after a handler timeout, a client that left and a forced shutdown alike, once the request
  // was answered; `storeIf` answering false releases the key only for a request nothing cut off. A request nothing
  // answered was cut by a forced shutdown: its work may still be running, so the record is left to the lease, which
  // lapses once the service is destroyed, and another instance runs it.
  route.onRequestEnd(async function idempotency(ctx) {
    const state = stateOf(ctx)
    const execution = unsettledOf(ctx)
    if (state === undefined || execution === undefined || state.sendRan || !ctx.sent) {
      return
    }

    if (!warnedUnsent) {
      warnedUnsent = true
      deps.logger.warn(
        { keyHash: execution.keyHash },
        `Cannot store the response of "${where}": the onSend hooks before this one did not finish`,
      )
    }

    try {
      await settle(ctx, state, execution, () => 'unavailable')
    } catch (error) {
      deps.logger.warn({ err: error, keyHash: execution.keyHash }, `Cannot settle the record of "${where}"`)
    }
  })
}

// Whether the route has a response schema for a success its handler picks, and none for the status it declares.
function missesSchema(route: RouteDefinition): boolean {
  const statuses = Object.keys(route.schema?.response ?? {}).map(status => status.toLowerCase())
  const own = [String(route.statusCode ?? 200), '2xx', 'default']
  return statuses.some(status => status.startsWith('2')) && !statuses.some(status => own.includes(status))
}

// An execution this request claimed that nothing has settled yet; `undefined` for a replay or an unprotected request.
function unsettledOf(ctx: IContext): IdempotentExecution<StoredResponse> | undefined {
  const state = stateOf(ctx)
  const execution = state?.execution
  if (state === undefined || state.replayed || state.settling || execution === undefined) {
    return undefined
  }

  return execution.state === 'open' || execution.state === 'provisional' ? execution : undefined
}

// The constraints that select this route among others at its method and path, such as its API version: two variants
// answer different operations, so one key must not replay across them.
function variantOf(route: RouteDefinition, where: string): readonly (readonly [string, string, string])[] {
  const variant: (readonly [string, string, string])[] = []
  for (const [name, constraint] of route.options.constraints ?? []) {
    const value = constraint.value
    if (
      typeof value !== 'string' &&
      typeof value !== 'number' &&
      typeof value !== 'boolean' &&
      !(value instanceof RegExp)
    ) {
      throw new ErrIdempotencyConfiguration(
        errMessage(`Cannot protect "${where}": constraint "${name}" has a value the fingerprint cannot tell apart`)
          .solutions('Give the constraint a string value')
          .reference('@caffeinejs/idempotency', ErrIdempotencyConfiguration)
          .build(),
      )
    }

    // The type too: a strategy may tell 1 from '1'.
    variant.push([name, value instanceof RegExp ? 'regexp' : typeof value, String(value)])
  }

  // The names are the keys of one Map, so no two are equal.
  return variant.toSorted(([a], [b]) => (a < b ? -1 : 1))
}

// What of the request the fingerprint reads beside its listener, method, route, variant, parameters and query: a list, so
// a request with no body, an empty one, is not one whose body is `null`. Called on `options`, so a fingerprint written as
// a method reads its own object. Awaited before the key is claimed, so one that rejects fails the request with nothing to
// hand back.
function fingerprintBody(
  options: HTTPIdempotentOptions,
  ctx: IContext,
): readonly unknown[] | Promise<readonly unknown[]> {
  if (options.fingerprint === false) {
    return []
  }

  if (options.fingerprint !== undefined) {
    const own = options.fingerprint(ctx)
    return isThenable(own) ? Promise.resolve(own).then(value => [value]) : [own]
  }

  const body: unknown = ctx.req.body()
  return body === undefined ? [] : [body]
}

// `multipart()` leaves a form unread for the handler: every form would fingerprint as a request with no body.
// Asked of the header as it was sent, as `multipart()` does: a headers schema may rewrite what `ctx.req.header` reads.
function isUnreadForm(ctx: IContext): boolean {
  if (ctx.req.body() !== undefined) {
    return false
  }

  const type = ctx.req.raw.headers.get('content-type')
  return type !== null && mediaTypeEssence(type) === 'multipart/form-data'
}

// The handler timeout, or the client, ended the request before its handler ran: a claim taken for nothing is handed back,
// and unless the request was answered, the abort's reason stops the handler.
async function abandon(ctx: IContext, attempt?: IdempotentAttempt<StoredResponse>): Promise<void> {
  if (attempt?.state === 'acquired') {
    await attempt.execution.release()
  }

  if (!ctx.sent) {
    throw ctx.signal.reason
  }
}

// Answers with the response stored for the key, leaving alone a header an earlier hook set.
function replay(ctx: IContext, outcome: Extract<IdempotentAttempt<StoredResponse>, { state: 'completed' }>['outcome']) {
  if (outcome.kind !== 'value') {
    // A response is stored as a value; an outcome of another kind is one the plugin could not store.
    throw new ErrHTTPIdempotencyResponseUnavailable()
  }

  setState(ctx, {
    execution: undefined,
    handler: undefined,
    replayed: true,
    http: undefined,
    completed: undefined,
    captured: 'unavailable',
    error: undefined,
    sendRan: false,
    settling: false,
  })
  const stored = outcome.value
  for (const [name, value] of Object.entries(stored.headers)) {
    if (!ctx.hasHeader(name)) {
      putHeader(ctx, name, value)
    }
  }

  ctx.status(stored.status).header('Idempotent-Replayed', 'true').body(sentBody(stored))
}

// Under the status it was stored for, the first response sends what a retry will replay, the stored headers over the
// handler's own; under another status it goes out as the handler answered it.
function sendCompleted(ctx: IContext, completed: StoredResponse): string | Uint8Array | undefined {
  if (ctx.statusCode !== completed.status) {
    return undefined
  }

  for (const [name, value] of Object.entries(completed.headers)) {
    putHeader(ctx, name, value)
  }

  return sentBody(completed)
}

// Sets the header over any value it had: a list goes out once per item.
function putHeader(ctx: IContext, name: string, value: string | readonly string[]): void {
  if (typeof value === 'string') {
    ctx.header(name, value)
    return
  }

  for (const [i, item] of value.entries()) {
    ctx.header(name, item, { append: i > 0 })
  }
}

// A copy: a later hook may change the bytes it is handed in place.
function capturedBody(payload: string | Uint8Array | null): Uint8Array | null {
  if (payload === null) {
    return null
  }

  return typeof payload === 'string' ? encoder.encode(payload) : payload.slice()
}

// The body as it was first sent to the onSend hooks: text when it was text.
function sentBody(stored: StoredResponse): string | Uint8Array | undefined {
  if (stored.body === null) {
    return undefined
  }

  return stored.text === true ? decoder.decode(stored.body) : stored.body
}

// Trimmed, with one pair of surrounding double quotes removed: the key may be sent as a structured field string.
function headerKey(raw: string | undefined): string | undefined {
  if (raw === undefined) {
    return undefined
  }

  const trimmed = raw.trim()
  return trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"') ? trimmed.slice(1, -1) : trimmed
}

function scopeValue(value: unknown, where: string): string {
  if (value === undefined || value === null || value === '') {
    throw new ErrIdempotencyConfiguration(
      errMessage(`Cannot scope the idempotency key for "${where}": the scope function returned nothing`)
        .solutions(
          'Return a value for every caller the route admits',
          'Or guard the route so only identified callers reach it',
        )
        .reference('@caffeinejs/idempotency', ErrIdempotencyConfiguration)
        .build(),
    )
  }

  // Checked whatever its type says: a value that reads alike for every caller would put them all in one scope, where one
  // receives another's response.
  if (typeof value === 'string' || typeof value === 'bigint' || (typeof value === 'number' && Number.isFinite(value))) {
    return String(value)
  }

  throw new ErrIdempotencyConfiguration(
    errMessage(`Cannot scope the idempotency key for "${where}": the scope function returned ${kindOfScope(value)}`)
      .solutions('Return a string, a finite number or a bigint from a synchronous scope function')
      .reference('@caffeinejs/idempotency', ErrIdempotencyConfiguration)
      .build(),
  )
}

function mapped(error: unknown): unknown {
  if (error instanceof ErrIdempotencyKeyInvalid) {
    return new ErrHTTPIdempotencyKeyInvalid(error)
  }

  if (error instanceof ErrIdempotencyKeyReused) {
    return new ErrHTTPIdempotencyKeyReused(error)
  }

  if (error instanceof ErrIdempotencyInFlight) {
    return new ErrHTTPIdempotencyKeyInFlight(error.retryAfter, error)
  }

  if (error instanceof ErrIdempotencyStore || error instanceof ErrIdempotencyRecordUnreadable) {
    return new ErrHTTPIdempotencyUnavailable(error)
  }

  return error
}

// Not what the server sends as it is: text, bytes, a Blob, a Response and streams. JSON would write bytes as an object of
// numbers, and the others as `{}`: a receipt without its content.
function isJSONBody(body: unknown): boolean {
  if (
    typeof body === 'string' ||
    body instanceof ArrayBuffer ||
    ArrayBuffer.isView(body) ||
    body instanceof Blob ||
    // Branded, as the server tells one apart: a Response from another realm is one too.
    Object.prototype.toString.call(body) === '[object Response]'
  ) {
    return false
  }

  const stream = body as { pipe?: unknown; getReader?: unknown } | null | undefined
  return typeof stream?.pipe !== 'function' && typeof stream?.getReader !== 'function'
}

function httpExecution(
  execution: IdempotentExecution<StoredResponse>,
  route: RouteDefinition,
  where: string,
  replayHeaders: readonly string[],
  ctx: IContext,
  state: RequestState,
): HTTPIdempotentExecution {
  return {
    key: execution.key,
    keyHash: execution.keyHash,
    signal: execution.signal,
    // Async, so every refusal, a body JSON cannot write included, comes back as a rejection.
    async complete(body, options = {}) {
      const status = options.status ?? route.statusCode ?? 200
      // Replayed, another would be refused: the work would be committed with a receipt no retry can receive.
      if (!Number.isInteger(status) || status < 200 || status > 599) {
        throw new ErrIdempotencyConfiguration(
          errMessage(`Cannot complete "${where}" with status ${status}: a response has a status from 200 to 599`)
            .solutions('Pass an HTTP status such as 200 or 201')
            .reference('@caffeinejs/idempotency', ErrIdempotencyConfiguration)
            .build(),
        )
      }

      if (isThenable(body)) {
        throw new ErrIdempotencyConfiguration(
          errMessage(`Cannot complete "${where}" with a Promise or another thenable: complete stores a JSON body`)
            .solutions('Await the body before the call')
            .reference('@caffeinejs/idempotency', ErrIdempotencyConfiguration)
            .build(),
        )
      }

      if (!isJSONBody(body)) {
        throw new ErrIdempotencyConfiguration(
          errMessage(
            `Cannot complete "${where}" with a string, bytes, a stream or a Response: complete stores a JSON body`,
          )
            .solutions('Pass the object the handler returns')
            .reference('@caffeinejs/idempotency', ErrIdempotencyConfiguration)
            .build(),
        )
      }

      // After a timeout the context holds the headers of the 503.
      const headers = ctx.expired ? {} : storedHeaders(ctx.getHeaders(), replayHeaders)
      const type = ctx.expired ? route.contentType || undefined : ctx.getHeader('content-type')
      // The server refuses to send an object under such a type: a retry would replay what the first response never was.
      if (type !== undefined && !mediaTypeEssence(type).includes('json')) {
        throw new ErrIdempotencyConfiguration(
          errMessage(`Cannot complete "${where}" as "${type}": complete stores a JSON body`)
            .solutions('Set a JSON content type, or return the response without calling complete')
            .reference('@caffeinejs/idempotency', ErrIdempotencyConfiguration)
            .build(),
        )
      }

      // As the server writes it when it sends: the first response and a retry carry the same one.
      headers['content-type'] = withCharset(type ?? 'application/json')
      // As the route's serializer writes it for the status, so a field its schema leaves out is never stored.
      // `undefined`, and a value JSON writes nothing for, would replay an empty body.
      const answeredAs = type ?? 'application/json'
      let write: ReturnType<typeof ctx.serializerFor>
      try {
        write = ctx.serializerFor(status, answeredAs)
      } catch (err) {
        if (!(err instanceof ErrInvalidPayloadType)) {
          throw err
        }

        const failure = new ErrIdempotencyConfiguration(
          errMessage(
            `Cannot complete "${where}" as "${answeredAs}": the route's response content for ${status} does not list it`,
          )
            .solutions("Answer with a media type the route's response lists")
            .reference('@caffeinejs/idempotency', ErrIdempotencyConfiguration)
            .build(),
        )
        failure.cause = err
        throw failure
      }

      const json = (body === undefined || write === undefined ? JSON.stringify(body) : write(body)) as
        | string
        | undefined
      if (json === undefined) {
        throw new ErrIdempotencyConfiguration(
          errMessage(
            `Cannot complete "${where}": JSON writes nothing for the body, so a retry would replay an empty body`,
          )
            .solutions('Pass the body the response sends, or null')
            .reference('@caffeinejs/idempotency', ErrIdempotencyConfiguration)
            .build(),
        )
      }

      const response: StoredResponse = { status, headers, body: encoder.encode(json), text: true }
      await execution.complete(response, { transaction: options.transaction })
      state.completed = response
    },
  }
}
