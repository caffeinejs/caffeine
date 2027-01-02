import { Buffer } from 'node:buffer'

import type { Logger } from '@caffeinejs/application/logger'
import type { ExecutionContext } from '@caffeinejs/di'
import { formatDuration } from '@caffeinejs/std/duration'

import type { TrailerValue } from '../../context.js'
import { kCookieFlush, kPendingCookies } from '../cookie/server_cookies.js'
import { ErrHTTPServiceUnavailable } from '../error/http.js'
import { newProblem } from '../error/problem.js'
import { asError, isThenable, type RequestWrapper, type SendPayload } from '../lifecycle/lifecycle.js'
import {
  answer,
  connectionFields,
  discardChunk,
  dropReporter,
  HeldStream,
  kAbandon,
  kChunkBody,
  kClientLeft,
  kOnClientLeave,
  kUnlinkClient,
  noop,
  onStreamError,
  readAhead,
} from './answer.js'
import type { Context, ServerShared } from './context.js'
import type { Drain, Drainable } from './drain.js'
import { answerError, configurationError, defaultProblem, globalStage, sendProblem } from './error.js'
import type { StoreHooks } from './hooks.js'
import { bodySteps, replaceBody, validationSteps, type RouteInput } from './input.js'
import type { ContextPlatform, ResponseHead, ResponseTrailers, SendHooks, ServerPlatform } from './platform.js'
import type { RouteStore } from './server.js'

/** One function of a request: what it returns is waited for when it is a promise. */
export type Step = (ctx: Context) => unknown

/** Every function of a route, in the order a request calls them. */
export interface RouteSteps {
  /** The route, then what answers a failure, what sends the answer, and what follows once it has left. */
  readonly list: readonly Step[]
  /** What the log says when the function at the same place fails, where its failure is logged. */
  readonly logs: readonly (string | undefined)[]
  /** Where in the list a request may go, other than to the next function. */
  readonly at: {
    /** The end of the route: what its handler returned is the answer. */
    readonly answered: number
    /** What fails a request whose wrapper neither called `next` nor answered. */
    readonly forgotten: number
    /** The `onError` hooks. */
    readonly failure: number
    /** The error handlers. */
    readonly handlers: number
    /** What sends the answer, up to `respond`, which hands it to the platform. */
    readonly answer: number
    readonly respond: number
    /** What ends a request no answer can be sent for. */
    readonly fail: number
    /** The `onRequestAborted` hooks. */
    readonly aborted: number
    /** The `onResponse` hooks. */
    readonly left: number
    /** The `onRequestEnd` hooks. */
    readonly last: number
  }
}

/** A failure being answered. */
interface Failure {
  readonly error: Error
  /** Who answers it: the error handlers of the route, then the global ones, then a plain 500. */
  by: 'scoped' | 'global' | 'server'
  /** Whether the answer goes out without trailers, whatever sets one. */
  trailerFree: boolean
  /** Whether the answer is the plain 500 with none of the application's headers. */
  readonly bare: boolean
}

/** What a request that waits fails with. */
interface Thrown {
  readonly reason: unknown
}

/** Past every list: the request waits, or is over. */
const STOP = 0x3fffffff
/** What `next` returns once the request is over. */
const OVER = Promise.resolve()

const CANNOT_SEND = 'Cannot send the answer'
const ON_SEND_FAILED = 'onSend hook failed'

// RFC 9110 §5.5 `field-value`: visible characters and obs-text, with spaces and tabs only between them.
const TRAILER_VALUE = /^(?:[\x21-\x7e\x80-\xff](?:[\t\x20-\x7e\x80-\xff]*[\x21-\x7e\x80-\xff])?)?$/

/** One request: calls the functions of its route in order, each with the request's context. */
// Nothing else calls them. What happens outside, such as the client leaving, wakes the request, which goes on by itself:
// so its functions run in its own async context.
export class Pipeline implements SendHooks, Drainable {
  /** Set right after both are built. */
  ctx!: Context
  /** What the last function returned, or settled with. */
  value: unknown

  readonly #shared: ServerShared
  readonly #drain: Drain
  readonly #platform: ServerPlatform<unknown, ContextPlatform, unknown>
  readonly #native: unknown
  readonly #store: RouteStore

  /** The function that runs, or that the request waits for. */
  #at = 0
  /** The function that follows it. */
  #next = 0
  #running = false
  /** Goes up when the request goes on without what it waits for: what that settles with in a later turn is dropped. */
  #turn = 0
  /** Wakes the request, while it waits. */
  #wake: ((thrown?: Thrown) => void) | undefined

  /** What is answered in place of the route, once it has failed. */
  #failure: Failure | undefined
  /** The streams that `onSend` hooks replaced with another, which may still read them. */
  #replaced: ReadableStream<Uint8Array>[] | undefined

  /** When the route's timeout ends, until the answer is ready. */
  #deadline: number | undefined
  #timer: ReturnType<typeof setTimeout> | undefined
  /** The turn the timeout ended. */
  #timedOut: number | undefined

  /** What serving the request returns, or fails with. */
  #result: unknown
  #failed = false
  #resolve: ((result: unknown) => void) | undefined

  /** How the answer left, once it has. */
  #left: { readonly whole: boolean; readonly failure: unknown } | undefined
  /** Why a forced close cut the request. */
  #cut: Error | undefined
  /** How the platform cuts an answer it is sending. */
  #cancel: ((reason: Error) => void) | undefined
  #unwatch: (() => void) | undefined
  /** The `onRequestAborted` hooks, once they run. */
  #aborting: Promise<void> | undefined

  #endScope: (() => void | Promise<void>) | undefined
  #frame: ExecutionContext | undefined
  /** What `next` returned: settles once the request is over. */
  #ended: Promise<void> | undefined
  #end: (() => void) | undefined

  constructor(
    shared: ServerShared,
    drain: Drain,
    platform: ServerPlatform<unknown, ContextPlatform, unknown>,
    native: unknown,
    store: RouteStore,
  ) {
    this.#shared = shared
    this.#drain = drain
    this.#platform = platform
    this.#native = native
    this.#store = store
    this.#deadline = store.timeout === undefined ? undefined : performance.now() + store.timeout
  }

  /** The functions of a route: a hook point nothing was added to takes no place among them. */
  static stepsOf(wraps: readonly Step[], hooks: StoreHooks, input: RouteInput | undefined, handler: Step): RouteSteps {
    const list: Step[] = []
    const logs: (string | undefined)[] = []
    // Returns where the first of `steps` is.
    const add = (steps: readonly Step[], log?: string): number => {
      logs.push(...steps.map(() => log))
      return list.push(...steps) - steps.length
    }
    const enter: Step = ctx => ctx.pipeline.#enter()

    // The route.
    for (const wrap of wraps) {
      add([wrap, enter])
    }
    if (hooks.onRequestAborted.length > 0) {
      add([ctx => ctx.pipeline.#abortIfGone()])
    }
    for (const hook of hooks.onRequest) {
      add([hook, enter])
    }
    if (input !== undefined) {
      add(bodySteps(input))
    }
    for (const hook of hooks.onBeforeValidation) {
      add([ctx => hook(ctx, ctx.req.body()), replaceBody])
    }
    if (input !== undefined) {
      add(validationSteps(input))
    }
    add(hooks.onBeforeHandler)
    add([handler])
    const answered = add([ctx => ctx.pipeline.#answer()])
    const forgotten = add([forgetsNext])

    // What answers a failure.
    const failure = list.length
    for (const hook of hooks.onError) {
      add([ctx => hook(ctx, ctx.pipeline.#failure!.error)], 'onError hook failed')
    }
    const handlers = add([ctx => ctx.pipeline.#handleError()])

    // What sends the answer.
    const answer = list.length
    for (const hook of hooks.onBeforeSerialization) {
      add([ctx => ctx.unwritten && hook(ctx, ctx.unwritten.value), replaceValue], CANNOT_SEND)
    }
    if (hooks.onBeforeSerialization.length > 0) {
      add([write], CANNOT_SEND)
    }
    add([ctx => ctx.pipeline.#firstChunk()], CANNOT_SEND)
    add([ctx => ctx.pipeline.#writeCookies()], 'Cannot write the response cookies')
    for (const hook of hooks.onSend) {
      add([ctx => hook(ctx.openSending(), ctx.payload ?? null), ctx => ctx.pipeline.#replacePayload()], ON_SEND_FAILED)
    }
    const respond = add([ctx => ctx.pipeline.#respond()], CANNOT_SEND)
    const fail = add([ctx => ctx.pipeline.#fail()])

    // What follows once it has left.
    const aborted = add([ctx => ctx.pipeline.#runAborted()])
    const left = add(hooks.onResponse, 'onResponse hook failed')
    const last = add(hooks.onRequestEnd, 'onRequestEnd hook failed')
    add([ctx => ctx.pipeline.#close()])

    return { list, logs, at: { answered, forgotten, failure, handlers, answer, respond, fail, aborted, left, last } }
  }

  /** Runs the request until it has to wait, or is over: in the request scope that `endScope` ends, and in `frame`, if any. */
  run(endScope?: () => void | Promise<void>, frame?: ExecutionContext): void {
    this.#endScope = endScope
    this.#frame = frame
    this.#go(0)
  }

  /** What the platform made of the answer, or a promise of it: throws, or rejects, when none could be sent. */
  outcome(): unknown {
    if (this.#failed) {
      throw this.#result
    }
    if (this.ctx.responded) {
      return this.#result
    }
    return new Promise<unknown>(resolve => {
      this.#resolve = resolve
    })
  }

  // Calls the functions of the request, from the one at `i` on, until one has to be waited for.
  #go(i: number): void {
    const { list } = this.#store
    this.#running = true
    while (i < list.length) {
      const step = list[i]
      const turn = this.#turn
      this.#at = i
      this.#next = i + 1
      try {
        const value = step(this.ctx)
        if (isThenable(value)) {
          i = this.#wait(value, turn)
        } else {
          this.value = value
          i = this.#next
        }
      } catch (err) {
        if (turn === this.#turn) {
          i = this.#afterFailure(err)
        } else {
          this.#late(turn, undefined, { err })
          i = this.#running ? this.#next : STOP
        }
      }
    }
    this.#running = false
  }

  // Goes on with the next function once `work`, which a function returned, has settled: at once when something ended the
  // turn as that function ran.
  #wait(work: PromiseLike<unknown>, turn: number): number {
    const next = this.#next
    // Another thenable may call back at once, or twice.
    const settled = work instanceof Promise ? work : Promise.resolve(work)
    settled.then(
      value => {
        if (turn === this.#turn) {
          this.value = value
          this.#go(next)
        } else {
          this.#late(turn, value)
        }
      },
      (err: unknown) => {
        if (turn === this.#turn) {
          this.#go(this.#afterFailure(err))
        } else {
          this.#late(turn, undefined, { err })
        }
      },
    )

    if (turn === this.#turn) {
      this.#listen()
      this.#startTimer()
      return STOP
    }
    return next
  }

  // Where the request goes once the function it is at has failed.
  #afterFailure(err: unknown): number {
    const { logs, at } = this.#store
    const i = this.#at
    const log = logs[i]
    // A hook that only observes: the next one runs.
    if (i >= at.aborted || (i >= at.failure && i < at.handlers)) {
      this.#log({ err: asError(err) }, log!)
      return i + 1
    }
    // A request refused before it is routed is answered as it was refused, whatever fails around it.
    const { refusal } = this.ctx
    if (refusal !== undefined && err !== refusal && i < at.failure) {
      this.#log({ err: asError(err) }, 'wrap hook failed on a refused request')
      return this.#takeBack(refusal)
    }

    // The error handlers tell of the first failure. Of one over their own answer only the log does, as of an `onSend` hook.
    if (log !== undefined && (this.#failure !== undefined || log === ON_SEND_FAILED)) {
      this.#log({ err: asError(err) }, log)
    }
    return this.#takeBack(err)
  }

  // Forgets the answer so far, and has whoever is next answer `err`.
  #takeBack(err: unknown): number {
    const { at } = this.#store
    const ctx = this.ctx
    const before = this.#failure
    // The platform refused the head of the answer: nothing has gone out.
    const refused = ctx.responded
    this.#stopTimer()
    if (before?.by === 'server' && (!refused || before.bare)) {
      this.#result = err
      return at.fail
    }

    ctx.takeBack()
    this.#dropBody()
    // The route may still work: what it does from here on is dropped. One whose value could not be written is through.
    if (ctx.sent && !(before === undefined && ctx.returned && ctx.unwritten !== undefined)) {
      ctx.expire()
    }
    const error = asError(err)
    ctx.startError(error)
    if (before === undefined || before.by === 'scoped') {
      this.#failure = { error, by: before === undefined ? 'scoped' : 'global', trailerFree: false, bare: false }
      // Cookies already written stay on the head; those the error handlers set go out in a pass of their own.
      ctx[kCookieFlush] = 'open'
    } else {
      this.#failure = { error, by: 'server', trailerFree: true, bare: refused }
      if (refused) {
        ctx.dropHeaders()
      }
    }
    return before === undefined ? at.failure : at.handlers
  }

  // From here on, what happens to the request wakes it. The promise is waited for here, inside the request, so the request
  // goes on in its own async context whoever wakes it.
  #listen(): void {
    if (this.#wake !== undefined) {
      return
    }
    void new Promise<Thrown | undefined>(resolve => {
      this.#wake = resolve
    }).then(thrown => {
      this.#wake = undefined
      this.#go(this.#afterWake(thrown))
    })

    if (this.#store.hooks.onRequestAborted.length > 0 && this.#left === undefined && this.#aborting === undefined) {
      this.#unwatch?.()
      this.#unwatch = this.ctx[kOnClientLeave](reason => void this.#abort(reason))
    }
  }

  // Lets go of what the request waits for, and wakes it. One that runs goes to `next` from there.
  #interrupt(next: number, thrown?: Thrown): void {
    this.#turn++
    if (this.#running) {
      this.#next = next
    } else {
      this.#wake?.(thrown)
    }
  }

  // Fails the request, whatever it waits for.
  #throw(reason: unknown): void {
    this.ctx.expire()
    this.#interrupt(STOP, { reason })
  }

  // Where the request goes once awake: its state tells what happened.
  #afterWake(thrown: Thrown | undefined): number {
    const { at } = this.#store
    if (this.#at === at.respond) {
      if (this.#cut !== undefined) {
        this.ctx.abort(this.#cut)
      }
      return this.#afterRespond()
    }
    if (this.#cut !== undefined) {
      return at.fail
    }
    // Other code answers.
    if (this.ctx.responded) {
      return at.respond
    }
    // A listener of the signal may have answered since the timeout, in place of the error handlers.
    const answered = this.#at < at.failure && this.ctx.sent
    return thrown === undefined || answered ? at.answer : this.#afterFailure(thrown.reason)
  }

  // Where the request goes once the platform has its answer: nowhere until that has left.
  #afterRespond(): number {
    const { at } = this.#store
    if (this.#left === undefined) {
      this.#listen()
      return STOP
    }
    return this.#left.whole && this.#aborting === undefined && this.#cut === undefined ? at.left : at.aborted
  }

  /** The context was answered: the rest of the route is skipped. */
  answered(): void {
    const { at } = this.#store
    if (this.#at < at.failure) {
      this.#interrupt(at.answered)
    }
  }

  /** Other code answers the request: what is left before that answer has gone is skipped. */
  hijack(): void {
    this.#stopTimer()
    this.#interrupt(this.#store.at.respond)
    this.ctx.hijack(this.#platform.hijack!(this.#native, this))
  }

  // The timeout covers the functions of the route, and the first chunk of a streamed answer.
  #startTimer(): void {
    const deadline = this.#deadline
    const { timeout } = this.#store
    if (deadline === undefined || timeout === undefined || this.#timer !== undefined) {
      return
    }
    this.#timer = setTimeout(
      () => {
        const err = new ErrHTTPServiceUnavailable(`The request was not answered within ${formatDuration(timeout)}`)
        this.#timedOut = this.#turn
        this.#throw(err)
        this.ctx.abort(err)
      },
      Math.ceil(Math.max(deadline - performance.now(), 0)),
    )
  }

  #stopTimer(): void {
    this.#deadline = undefined
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer)
    }
  }

  // What a function settled with once the request had gone on without it.
  #late(turn: number, value: unknown, failed?: { readonly err: unknown }): void {
    if (this.ctx.expired) {
      discardChunk(value, dropReporter(this.ctx))
    } else {
      // Not closed: it may be the stream being sent.
      onStreamError(value, noop)
    }
    if (turn === this.#timedOut) {
      this.#log({ status: this.ctx.statusCode, ...failed }, 'Handler settled after its timeout')
    } else if (failed === undefined) {
      return
    } else if (this.ctx.sent || this.#at >= this.#store.at.failure) {
      this.#log(failed, 'Handler failed after its answer was sent')
    } else {
      // What wraps the request, which nothing has answered: as a throw of the handler.
      this.#throw(failed.err)
    }
  }

  // After a `wrap` or an `onRequest` hook: the rest of the request runs inside the function it returned, if any.
  #enter(): unknown {
    const wrap = this.value
    if (typeof wrap !== 'function') {
      return
    }
    const turn = this.#turn
    const at = this.#at
    this.#next = this.#store.at.forgotten
    const wrapped: unknown = (wrap as RequestWrapper)(() => {
      // Once, and only while the request waits for it: a timeout may have answered by now.
      if (turn === this.#turn && at === this.#at) {
        this.#turn++
        // The rest waits, is timed, and hears of its client, from in here.
        this.#wake = undefined
        if (this.#timer !== undefined) {
          clearTimeout(this.#timer)
          this.#timer = undefined
        }
        this.ctx.linkSignal()
        this.#go(at + 1)
      }
      return (this.#ended ??= new Promise<void>(resolve => {
        this.#end = resolve
      }))
    })
    if (!this.#running) {
      // The rest has run in there, up to its first wait.
      this.#next = STOP
      if (wrapped === this.#ended) {
        // It only tells of the end.
        return
      }
    }
    return wrapped
  }

  // What the handler returned is the answer, unless the request has one.
  #answer(): void | Promise<void> {
    const answering = answer(this.ctx, this.value, false, true)
    const { at } = this.#store
    // Set last: an answer given in there points here. One other code gives needs nothing sent.
    this.#next = this.ctx.responded ? at.respond : at.answer
    return answering
  }

  // Has whoever is next answer what the request failed with.
  #handleError(): void | Promise<void> {
    const ctx = this.ctx
    const failure = this.#failure!
    if (failure.by === 'server') {
      // As it is: no cookie, nor any hook.
      this.#next = this.#store.at.respond
      sendProblem(this.#shared, ctx, newProblem({ status: 500, code: 'ERR_INTERNAL' }))
      return
    }

    const { error } = failure
    try {
      const handled =
        failure.by === 'scoped'
          ? answerError(this.#shared, ctx, this.#store, error)
          : globalStage(this.#shared, ctx, error)
      if (isThenable(handled)) {
        return handled.then(
          own => {
            failure.by = own === true ? 'scoped' : 'global'
          },
          (err: unknown) => this.#lastResort(failure, asError(err)),
        )
      }
      failure.by = handled === true ? 'scoped' : 'global'
    } catch (err) {
      this.#lastResort(failure, asError(err))
    }
  }

  // The error handlers and the default problem failed.
  #lastResort(failure: Failure, err: Error): void {
    const ctx = this.ctx
    failure.by = 'global'
    failure.trailerFree = true
    this.#log({ err }, 'Cannot answer an error: answering with the default problem')
    try {
      defaultProblem(this.#shared, ctx, err)
    } catch (again) {
      this.#log({ err: again }, 'Cannot answer with the default problem')
      ctx.status(500)
      ctx.body()
    }
  }

  // A streamed body goes out once it has its first chunk: until then its failure is answered as an error.
  #firstChunk(): void | Promise<void> {
    const ctx = this.ctx
    const status = ctx.statusCode
    if (ctx.isHead || status === 204 || status === 205 || status === 304) {
      // None of it is sent.
      return
    }

    const held = ctx.heldStream
    if (held !== undefined) {
      return held.source instanceof Blob ? undefined : bodyStarted(ctx, held)
    }
    const payload = ctx.payload
    if (payload instanceof ReadableStream && ctx[kChunkBody]?.begun(payload) !== true) {
      return bodyStarted(ctx, payload)
    }
  }

  // The answer is ready: its cookies are written ahead of every `onSend` hook.
  #writeCookies(): void | Promise<void> {
    this.#stopTimer()
    const ctx = this.ctx
    if (ctx[kPendingCookies] === null) {
      ctx[kCookieFlush] = 'done'
      return
    }
    // A queued cookie means the server's cookies are on.
    return this.#shared.cookies!.flush(ctx)
  }

  // What an `onSend` hook returned goes out in place of the payload. A stream it answers with may read the one before it:
  // that one is let go once nothing can.
  #replacePayload(): void {
    const ctx = this.ctx
    const before = ctx.payload ?? null
    const value = this.value as SendPayload | undefined
    const replaced = value !== undefined && value !== before
    if (replaced) {
      if (!(value instanceof ReadableStream)) {
        this.#dropBody()
      } else if (before instanceof ReadableStream) {
        ;(this.#replaced ??= []).push(before)
      }
      ctx.replacePayload(value)
    }
    ctx.afterSendHook(replaced)
  }

  // The body will not go out: a stream it holds, or that a hook replaced, would stay open.
  #dropBody(): void {
    dropped(this.ctx.payload)
    this.#replaced?.splice(0).forEach(dropped)
  }

  // What goes out: a `Blob` nothing has read goes to the platform as it is, and so does a Node stream, to a platform
  // that pipes it. Anything else goes out as the payload the hooks left.
  #outgoing(): Outgoing {
    const ctx = this.ctx
    const held = ctx.heldStream
    if (held?.source instanceof Blob) {
      return held.source
    }
    if (held !== undefined && this.#platform.respondStream !== undefined) {
      return held
    }
    return ctx.payload ?? null
  }

  // Sends what the context holds, under the `content-length` rules of a send and of a HEAD route.
  #respond(): void {
    const ctx = this.ctx
    // Other code answers: there is only its end to wait for.
    if (ctx.responded) {
      this.#resolve?.(undefined)
      this.#next = this.#afterRespond()
      return
    }
    const vary = this.#shared.constraints.vary
    if (vary !== undefined) {
      // After the hooks, so that one reading `Vary`, such as a cache's, reads what the application and its plugins wrote.
      ctx.openSending()
      vary(ctx)
    }
    ctx.closeSending()

    const headers = ctx.responseHeaders

    // `Connection` is itself a field of the fixed list, so nothing to drop means no header to look at.
    let isConnectionField: ((name: string) => boolean) | undefined
    if (ctx.hasConnectionFields) {
      isConnectionField = connectionFields({ get: name => ctx.getHeader(name) ?? null })
      for (const name of Object.keys(headers)) {
        if (isConnectionField(name)) {
          delete headers[name]
        }
      }
    }

    const status = ctx.statusCode
    const head = ctx.isHead
    let payload = this.#outgoing()

    if (status === 204) {
      payload = dropped(payload)
      delete headers['content-length']
      delete headers['content-type']
    } else if (payload !== null && status === 304) {
      const length = lengthOf(payload)
      payload = dropped(payload)
      if (length === undefined) {
        delete headers['content-length']
      } else {
        headers['content-length'] = String(length)
      }
    } else if (status === 205) {
      // A `Response` refuses a body here.
      payload = dropped(payload)
      headers['content-length'] = '0'
    } else if (payload === null) {
      if (status !== 304 && (!head || this.#store.twin)) {
        headers['content-length'] = '0'
      }
    } else {
      const length = lengthOf(payload)

      if (length !== undefined && (!head || this.#store.twin || headers['content-length'] === undefined)) {
        headers['content-length'] = String(length)
      }

      if (head) {
        // The answer says 200 where the GET fails: only the log tells.
        const held = ctx.heldStream
        held?.onFailure(err => this.#log({ err }, 'The body of a HEAD answer failed'))
        // The source itself: cancelled as web bytes, one that works fails with an `AbortError`.
        payload = dropped(held ?? payload)
      }
    }

    // A Node stream that failed while it was held, or while a chunked body was, is answered as an error: nothing has gone
    // out yet.
    const heldFailure = payload === null ? undefined : ctx.heldStream?.failure
    const failure = heldFailure ?? ctx[kChunkBody]?.failureOf(payload)
    if (failure !== undefined) {
      if (heldFailure !== undefined) {
        // Its failure ended it: nothing is left to drop. A chunked body may hold other sources open.
        ctx.replacePayload(null)
      }
      throw failure
    }

    // No trailer follows an answer that cannot carry one (RFC 9110 §15.3.5, §15.4.5; RFC 9112 §6.3).
    let trailers: ResponseTrailers | undefined
    const set = this.#failure?.trailerFree === true ? undefined : ctx.trailers
    if (set !== undefined && !head && status !== 204 && status !== 304) {
      const names = [...set.keys()].filter(name => isConnectionField?.(name) !== true)
      if (names.length > 0) {
        // Checked by internal slot: bytes an onSend hook made in another realm are bytes too.
        const body =
          typeof payload === 'string' || ArrayBuffer.isView(payload) ? (payload as string | Uint8Array) : null
        // Waited for here, so that each is computed inside the request, wherever the platform asks for it from.
        const asked = Promise.withResolvers<void>()
        const values = asked.promise.then(() => trailerValues(names, set, body, this.#shared.logger, ctx.req.id))
        trailers = {
          names,
          values: () => {
            asked.resolve()
            return values
          },
        }
      }
    }

    ctx.markResponded()
    this.#platform.holdBodyTo?.(this.#native, ctx.bodyLimit)

    const answerHead: ResponseHead = trailers === undefined ? { status, headers } : { status, headers, trailers }
    // It throws when it refuses the head, such as a header value holding a CR or LF, and nothing goes out. The headers of
    // the application stay for its error handlers, which may remove the one refused.
    this.#result =
      payload instanceof HeldStream
        ? this.#platform.respondStream!(this.#native, answerHead, payload.take(), this)
        : this.#platform.respond(this.#native, answerHead, payload, this)
    if (this.#result instanceof Promise) {
      // A platform that fails to send it only later has sent none of it.
      void this.#result.then(undefined, () => this.sent(false))
    }
    this.#resolve?.(this.#result)
    this.#next = this.#afterRespond()
  }

  // No answer can be sent: what serving the request returned fails.
  #fail(): void {
    const reason = this.#cut ?? this.#result
    this.#stopTimer()
    if (this.#cut !== undefined) {
      this.ctx[kAbandon](reason)
    }
    this.#dropBody()
    this.#failed = true
    this.#result = reason
    this.#resolve?.(Promise.reject(reason))
    this.#leave(false, undefined)
  }

  // An arrow: a platform may call it detached.
  readonly sent = (whole: boolean, failure?: unknown): void => {
    if (this.#left === undefined) {
      this.#leave(whole, failure)
      if (!this.#running) {
        this.#interrupt(STOP)
      }
    }
  }

  #leave(whole: boolean, failure: unknown): void {
    this.#left ??= { whole, failure }
    this.#unwatch?.()
    this.ctx[kUnlinkClient]()
    this.ctx.markResponded()
  }

  // For a client gone before its request was served.
  #abortIfGone(): void {
    const gone = this.ctx[kClientLeft]()
    if (gone !== undefined) {
      void this.#abort(gone.reason)
    }
  }

  #runAborted(): Promise<void> {
    this.#next = this.#store.at.last
    return this.#abort(this.#cut ?? this.#left!.failure)
  }

  // Runs `onRequestAborted`, once: the client leaving, and its answer finding it gone, are one abort. Not from the list, as
  // the route may still work.
  #abort(reason: unknown): Promise<void> {
    return (this.#aborting ??= (async () => {
      const gone = reason === undefined ? this.ctx[kClientLeft]() : { reason }
      this.ctx.abort(gone === undefined ? new DOMException('This operation was aborted', 'AbortError') : gone.reason)
      for (const hook of this.#store.hooks.onRequestAborted) {
        try {
          await hook(this.ctx)
        } catch (err) {
          this.#log({ err: asError(err) }, 'onRequestAborted hook failed')
        }
      }
    })())
  }

  // The request is over: its scope ends, and then the server's close no longer waits for it.
  #close(): void | Promise<void> {
    // Whatever keeps the frame from here on, such as a timer, keeps no request with it.
    this.#frame?.remove(this.#shared.contextKey)
    let ended: void | Promise<void>
    try {
      ended = this.#endScope?.()
    } catch (err) {
      // The context storage is the application's own.
      ended = Promise.reject(err)
    }
    if (ended === undefined) {
      this.#release()
      return
    }
    return ended
      .catch((err: unknown) => this.#log({ err: asError(err) }, 'Cannot tear down the request scope'))
      .then(() => this.#release())
  }

  #release(): void {
    this.#drain.release(this)
    this.#end?.()
    this.#ended ??= OVER
  }

  cancelWith(cancel: (reason: Error) => void): void {
    // Of a request that is cut, only the first is called.
    if (this.#left !== undefined || (this.#cut !== undefined && this.#cancel !== undefined)) {
      return
    }
    this.#cancel = cancel
    if (this.#cut !== undefined) {
      cancel(this.#cut)
    }
  }

  handedOver(): void {
    this.#drain.release(this)
  }

  // A forced close: an answer being sent is cut, and a request still to be answered fails.
  cut(reason: Error): void {
    if (this.#cut !== undefined || this.#left !== undefined) {
      return
    }
    this.#cut = reason
    // First, so that the signal aborts with the reason of the close, not with the client leaving.
    this.#interrupt(this.#store.at.fail)
    if (this.ctx.responded) {
      this.#cancel?.(reason)
    } else {
      this.ctx.expire()
    }
  }

  #log(fields: object, message: string): void {
    try {
      this.#shared.logger.error({ reqId: this.ctx.req.id, ...fields }, message)
    } catch {
      // A logger that throws loses the line, never the rest of the request.
    }
  }
}

function forgetsNext(): never {
  throw configurationError(
    'Cannot run the request: what wraps it neither called next nor answered',
    'Call next once and return its promise: next => storage.run(value, next)',
  )
}

// What an `onBeforeSerialization` hook returned takes the place of the value. The context is what its chained methods
// return, never a value to write.
function replaceValue(ctx: Context): void {
  const { value } = ctx.pipeline
  if (value !== undefined && value !== ctx) {
    ctx.unwritten!.value = value
  }
}

function write(ctx: Context): void {
  if (ctx.unwritten !== undefined) {
    ctx.write(ctx.unwritten.value)
  }
}

/** Computes each trailer: one whose function fails or gives no field value is dropped and logged. */
async function trailerValues(
  names: readonly string[],
  set: ReadonlyMap<string, TrailerValue>,
  payload: string | Uint8Array | null,
  logger: Logger,
  reqId: string,
): Promise<Record<string, string>> {
  const values: Record<string, string> = Object.create(null)
  await Promise.all(
    names.map(async name => {
      try {
        const value: unknown = await set.get(name)!(payload)
        if (typeof value === 'string' && TRAILER_VALUE.test(value)) {
          values[name] = value
        } else {
          dropping(
            logger,
            { reqId, trailer: name },
            'Cannot send a trailer: its value is not a field value: dropping it',
          )
        }
      } catch (err) {
        dropping(logger, { reqId, err, trailer: name }, 'Cannot send a trailer: its function failed: dropping it')
      }
    }),
  )
  return values
}

function dropping(logger: Logger, fields: object, message: string): void {
  try {
    logger.debug(fields, message)
  } catch {
    // A logger that throws loses the line, never the other trailers.
  }
}

/** What the engine hands the platform as the body. */
type Outgoing = SendPayload | Blob | HeldStream

function lengthOf(payload: Outgoing): number | undefined {
  if (typeof payload === 'string') {
    return Buffer.byteLength(payload)
  }

  if (payload instanceof Blob) {
    return payload.size
  }

  return payload instanceof Uint8Array ? payload.byteLength : undefined
}

// Waits until `body`, the streamed answer of `ctx`, has its first chunk or has ended, and fails with what it failed with
// before that. Over as well once its client leaves, which is the platform's to find, or a server close cuts the request.
async function bodyStarted(ctx: Context, body: HeldStream | ReadableStream<Uint8Array>): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>()
  let unwatch: (() => void) | undefined
  if (body instanceof HeldStream) {
    unwatch = body.onStarted(resolve, reject)
  } else {
    const { ahead, first } = readAhead(body)
    ctx.replacePayload(ahead)
    first.then(() => resolve(), reject)
  }
  const stop = ctx[kOnClientLeave](() => resolve())

  try {
    await promise
  } finally {
    unwatch?.()
    stop()
  }
}

// A body that will not go out: a stream is cancelled, so its source stops.
function dropped(payload: Outgoing | undefined): null {
  if (payload instanceof ReadableStream) {
    void payload.cancel().catch(() => undefined)
  } else if (payload instanceof HeldStream) {
    ;(payload.source as { destroy?: () => void }).destroy?.()
  }

  return null
}
