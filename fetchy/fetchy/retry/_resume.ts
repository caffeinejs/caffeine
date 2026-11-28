import { ErrFetchyResponseTooLarge, isNetworkFailure, transportCodeOf } from '../errors.js'
import { discard } from '../internal/discard.js'
import type { FetchyRequest } from '../request.js'
import type { FetchyResponse } from '../response.js'
import { attemptRequest, backoffDelay, pastDeadline } from './_attempt.js'
import type { RetryBudget } from './_budget.js'
import { sleep } from './_sleep.js'
import type { RetryOptions } from './options.js'

export interface ResumeContext {
  // The request the call sends: its signal, deadline and headers.
  readonly base: FetchyRequest
  // The attempt that returned the response.
  readonly attempt: number
  readonly options: RetryOptions
  readonly budget: RetryBudget | undefined
  // Sends a request down the rest of the chain.
  readonly send: (request: FetchyRequest) => Promise<FetchyResponse>
}

// The strong entity tag a range request can be pinned to, when the response can be resumed at all: a body, byte ranges
// accepted, and no content coding, under which the decoded bytes read would not match the encoded offsets a range
// counts.
function resumeTag(response: FetchyResponse): { etag: string; body: ReadableStream<Uint8Array> } | undefined {
  const encoding = response.headers.get('content-encoding')
  const etag = response.headers.get('etag')

  if (
    response.body === null ||
    !/(^|[\s,])bytes($|[\s,])/i.test(response.headers.get('accept-ranges') ?? '') ||
    (encoding !== null && encoding.trim().toLowerCase() !== 'identity') ||
    etag === null ||
    etag.startsWith('W/')
  ) {
    return undefined
  }

  return { etag, body: response.body }
}

// Wraps a 200 response so that a body read that fails on the network resumes where it stopped, with a range request
// pinned to the response's strong entity tag. Each resend is an attempt: it counts against `maxAttempts` and the
// budget, waits the backoff, stops at the call's deadline and runs under `attemptTimeout`. Anything but the exact
// continuation, a 206 of the same entity from the byte reached, fails the body with the read error. A response that
// cannot be resumed is returned as it is. The transport's maxResponseSize bounds each response, the continuation
// included, not the body as a whole.
export function resumable(response: FetchyResponse, context: ResumeContext): FetchyResponse {
  const resumeFrom = resumeTag(response)

  if (resumeFrom === undefined) {
    return response
  }

  const { etag } = resumeFrom
  const { base, options, budget } = context
  const length = response.headers.get('content-length')
  let reader = resumeFrom.body.getReader()
  let received = 0
  let attempt = context.attempt
  let cancelled = false
  // Set once a resend continues the body: where it must end, and the read error it stands in for.
  let total: number | undefined
  let lastFailure: unknown
  // A cancel stops the wait and the resend on their way, so neither holds a timer or a connection for nothing.
  const stop = new AbortController()
  const stoppable = (signal: AbortSignal | undefined): AbortSignal =>
    signal === undefined ? stop.signal : AbortSignal.any([signal, stop.signal])

  // Sends the range request for what is still missing, again while a resend fails on the network, and returns
  // the reader of its body; throws `failure`, the read error, once no resend can continue the body.
  async function resume(failure: unknown): Promise<ReadableStreamDefaultReader<Uint8Array>> {
    // A body read that fails with a TypeError and no code, as fetch's does in a browser, failed on the network: only
    // its connection can cut a body short. A resend fails through the chain, where such an error is an interceptor's
    // own.
    let onNetwork =
      isNetworkFailure(failure) || (failure instanceof TypeError && transportCodeOf(failure) === undefined)

    for (;;) {
      if (base.signal?.aborted || !onNetwork) {
        throw failure
      }

      // In the retry loop's order: a retryable failure takes a token, then the limits decide.
      budget?.failure()

      if (attempt >= options.maxAttempts || budget?.allows() === false) {
        throw failure
      }

      const delay = backoffDelay(options, attempt)

      if (pastDeadline(base, delay)) {
        throw failure
      }

      await sleep(delay, stoppable(base.signal))

      attempt++

      const { request, clear } = attemptRequest(base, attempt, options)
      request.headers.set('range', `bytes=${received}-`)
      request.headers.set('if-match', etag)
      request.signal = stoppable(request.signal)

      let reply: FetchyResponse

      try {
        reply = await context.send(request)
      } catch (sendError) {
        if (cancelled) {
          throw failure
        }

        // A continuation too large for the transport ends the body with that error, as one read too large does.
        if (sendError instanceof ErrFetchyResponseTooLarge) {
          throw sendError
        }

        onNetwork = isNetworkFailure(sendError)
        continue
      } finally {
        clear()
      }

      // The exact continuation: from the byte reached to the last one of the same, uncompressed entity.
      const range = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(reply.headers.get('content-range') ?? '')
      const encoding = reply.headers.get('content-encoding')

      if (
        reply.status !== 206 ||
        reply.body === null ||
        range === null ||
        Number(range[1]) !== received ||
        (length !== null && range[3] !== length) ||
        (range[3] !== '*' && Number(range[2]) !== Number(range[3]) - 1) ||
        (encoding !== null && encoding.trim().toLowerCase() !== 'identity') ||
        reply.headers.get('etag') !== etag
      ) {
        await discard(reply)
        throw failure
      }

      budget?.success()
      // A total of `*` is accepted only when the first response gave no length either: then there is none to check.
      total = range[3] !== '*' ? Number(range[3]) : undefined
      lastFailure = failure
      return reply.body.getReader()
    }
  }

  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      for (;;) {
        let chunk: Awaited<ReturnType<typeof reader.read>>

        try {
          chunk = await reader.read()
        } catch (error) {
          reader = await resume(error)

          // The caller cancelled while the resend was on its way: free its connection, and give it nothing.
          if (cancelled) {
            await reader.cancel().catch(() => undefined)
            return
          }

          continue
        }

        if (chunk.done) {
          // A continuation that ended cleanly short of the last byte still leaves the body short.
          if (total !== undefined && received !== total) {
            throw lastFailure
          }

          controller.close()
        } else {
          received += chunk.value.byteLength
          controller.enqueue(chunk.value)
        }

        return
      }
    },
    // The reader in hand may be the one whose read failed: cancelling it then rejects, with nothing left to free.
    async cancel(reason) {
      cancelled = true
      stop.abort(reason)
      await reader.cancel(reason).catch(() => undefined)
    },
  })

  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
}
