import { errMessage } from '@caffeinejs/std/err'

import { appendVary } from '../../vary.js'
import { ErrConfiguration } from '../error/common.js'
import { codeForStatus, errorStatus, hasPublicMessage } from '../error/encode.js'
import { resolveByErrorChain } from '../error/handler.js'
import { ErrHTTP } from '../error/http.js'
import { newProblem, type Problem } from '../error/problem.js'
import {
  buildValidationProblem,
  CANNOT_MAP_ISSUE,
  ErrRequestValidation,
  standardIssue,
  validationMessage,
} from '../error/validation.js'
import { andThen, asError, follow, isThenable } from '../lifecycle/lifecycle.js'
import { kErrorUnhandled, type CatchByMap } from '../routing/route.js'
import { answer } from './answer.js'
import type { Context, ServerShared } from './context.js'
import type { RouteStore } from './server.js'

/**
 * Answers `err` on `ctx` in the order the handlers resolve it: the route's `@CatchWith`, the group's
 * `@CatchWith`, the group's own handler, the global handlers, then the default problem. A throw from a scoped stage
 * goes on to the global handlers; a throw from those is logged and answered with the default problem for it.
 *
 * `true` when the route's or the group's own handling answered: the global handlers were not asked.
 */
export function answerError(
  shared: ServerShared,
  ctx: Context,
  store: RouteStore,
  err: Error,
): void | true | Promise<void | true> {
  if (ctx.sent) {
    // Answered, then failed: the answer stands, and only the log says what went wrong after it.
    shared.logger.error({ reqId: ctx.req.id, err }, 'Handler failed after its answer was sent')
    return
  }

  let handled: boolean | PromiseLike<boolean>
  try {
    handled = scoped(ctx, store, err)
  } catch (failure) {
    return scopedFailed(shared, ctx, failure)
  }

  if (isThenable(handled)) {
    return follow(
      ctx,
      handled,
      done => (done ? true : globalStage(shared, ctx, err)),
      (failure: unknown) => scopedFailed(shared, ctx, failure),
    )
  }

  return handled ? true : globalStage(shared, ctx, err)
}

/** The route's and the group's own handling; `false` when neither took the error. */
function scoped(ctx: Context, store: RouteStore, err: Error): boolean | PromiseLike<boolean> {
  const handler = catchBy(store.route?.catchBy, err) ?? catchBy(store.group?.catchBy, err)

  if (handler !== undefined) {
    return andThen(ctx, answer(ctx, handler.get().handle(ctx, err)), () => true)
  }

  const groupHandler = store.group?.handleError

  if (groupHandler === undefined) {
    return false
  }

  return andThen(ctx, groupHandler(ctx, ctx, err), result =>
    result === kErrorUnhandled ? false : andThen(ctx, answer(ctx, result), () => true),
  )
}

/** The application-wide handlers, then the default problem. */
function global(shared: ServerShared, ctx: Context, err: Error): void | Promise<void> {
  const handler = shared.errors.provide(err)

  if (handler !== undefined) {
    return answer(ctx, handler.get().handle(ctx, err))
  }

  defaultProblem(shared, ctx, err)
}

/**
 * The problem nothing else answered `err` with: an `ErrHTTP`'s own, a public message, the message of a 4xx that exposes
 * it, or a 500 that says nothing of its cause.
 */
export function defaultProblem(shared: ServerShared, ctx: Context, err: Error): void {
  const log = shared.logger

  // A request that failed its schema: the body's failures answer 422, the request's parameters' 400. The log line is
  // bounded like the response: the slot, the count and the entries sent.
  if (err instanceof ErrRequestValidation) {
    const validation = shared.options.validation
    const { slot, issues } = err
    const reqId = ctx.req.id
    const problem = buildValidationProblem(
      ctx,
      slot,
      issues.slice(0, validation.maxErrors).map(issue => standardIssue(slot, issue)),
      issues.length,
      validation,
      failure => log.error({ reqId, err: failure }, CANNOT_MAP_ISSUE),
    )

    log.info(
      { reqId, validation: { slot, total: issues.length, errors: problem.errors } },
      validationMessage(slot, issues.length),
    )
    sendProblem(shared, ctx, problem, err)
    return
  }

  if (err instanceof ErrHTTP) {
    if (err.headers) {
      ctx.headers(err.headers)
    }

    if (err.body === undefined) {
      sendProblem(shared, ctx, err.toProblem(), err)
      return
    }

    // A body the error carried is the author's own and is sent as it stands; the error's status stands over a
    // Response given as that body.
    ctx.answerWithStatus(err.body, err.statusCode)
    return
  }

  // Its message is detail for the log: an issuer, the address a provider could not be reached at.
  if (hasPublicMessage(err)) {
    log[err.statusCode >= 500 ? 'error' : 'info']({ reqId: ctx.req.id, err }, err.message)
    sendProblem(shared, ctx, newProblem({ status: err.statusCode, code: err.code, detail: err.publicMessage }), err)
    return
  }

  // `expose: true` is how `http-errors` marks a message written for the caller. A status on any other error may be an
  // upstream's, as on what an HTTP client rejects with, and answers nothing here.
  const status = (err as { expose?: unknown }).expose === true ? errorStatus(err) : 500

  // A 4xx describes what the caller got wrong: the message answers as the detail.
  if (status < 500) {
    log.info({ reqId: ctx.req.id, err }, err.message)

    const headers = (err as { headers?: Record<string, string> }).headers
    if (headers !== undefined) {
      ctx.headers(headers)
    }

    const code = (err as { code?: unknown }).code
    sendProblem(
      shared,
      ctx,
      newProblem({ status, code: typeof code === 'string' ? code : codeForStatus(status), detail: err.message }),
      err,
    )
    return
  }

  // Nothing here was written for a client. It stays in the log, and the response says only that the server failed.
  log.error({ reqId: ctx.req.id, err }, err.message)
  sendProblem(shared, ctx, newProblem({ status: 500, code: 'ERR_INTERNAL' }), err)
}

/** Answers with `problem`, in the format the request asks for, so the response varies on Accept. */
export function sendProblem(shared: ServerShared, ctx: Context, problem: Problem, err?: Error): void {
  const { contentType, body } = shared.encodeProblem(ctx.req.header('accept'), ctx, problem, shared.logger, err)

  appendVary(ctx, ['Accept'])
  ctx.header('content-type', contentType)
  ctx.status(problem.status)
  ctx.body(body)
}

// A scoped handler that threw hands its own error to the global handlers, and nothing of the answer it began.
function scopedFailed(shared: ServerShared, ctx: Context, failure: unknown): void | Promise<void> {
  const err = asError(failure)
  if (!ctx.sent) {
    ctx.startError(err)
  }
  return globalStage(shared, ctx, err)
}

/** Answers `err` with the global handlers, and with the default problem for whatever they throw. */
export function globalStage(shared: ServerShared, ctx: Context, err: Error): void | Promise<void> {
  const fallBack = (failure: unknown): void => {
    const thrown = asError(failure)
    shared.logger.error(
      { reqId: ctx.req.id, err: thrown },
      'Cannot handle an error: answering with the default problem',
    )

    if (!ctx.sent) {
      ctx.startError(thrown)
      defaultProblem(shared, ctx, thrown)
    }
  }

  try {
    const result = global(shared, ctx, err)
    return isThenable(result) ? follow(ctx, result, () => undefined, fallBack) : result
  } catch (failure) {
    fallBack(failure)
  }
}

function catchBy(map: CatchByMap | undefined, err: Error): ReturnType<CatchByMap['get']> {
  return map === undefined || map.size === 0 ? undefined : resolveByErrorChain(map, err)
}

/** The solution that sends a reader to the Node adapter. */
export const USE_NODE = 'Pass adapter: node() from "@caffeinejs/http-node" to createWebApplication()'

/** The solution that sends a reader to an adapter that listens. */
export const USE_ADAPTER =
  'Pass adapter: node() from "@caffeinejs/http-node" or adapter: bun() from "@caffeinejs/http-bun" to createWebApplication()'

/**
 * What `value` is, for a message that refuses it: `a string`, `an array`, `null`. Never the value itself, which may be a
 * key or a secret handed over in place of the section.
 */
export function kindOf(value: unknown): string {
  if (value === null) {
    return 'null'
  }

  if (Array.isArray(value)) {
    return 'an array'
  }
  if (typeof value === 'object') {
    return value instanceof Promise ? 'a promise' : 'an object'
  }
  return `a ${typeof value}`
}

/** An `ErrConfiguration` with its solutions and reference, as the engine writes every start-up refusal. */
export function configurationError(message: string, ...solutions: string[]): ErrConfiguration {
  return new ErrConfiguration(
    errMessage(message)
      .solutions(...solutions)
      .reference('@caffeinejs/http', ErrConfiguration)
      .build(),
  )
}
