import { ErrFetchyFollowUpNotSent, ErrFetchyTooManyAuthenticationAttempts } from './errors.js'
import { discard } from './internal/discard.js'
import { isReplayable } from './internal/replayable.js'
import type { FetchyRequest } from './request.js'
import type { FetchyResponse } from './response.js'
import type { Transport } from './transport.js'

/**
 * Answers a 401 with a follow-up request that carries credentials, or `null` to keep the 401. Never refresh through a
 * client this authenticator serves, and check any URL a challenge names before sending credentials there.
 */
export interface Authenticator {
  authenticate(request: FetchyRequest, response: FetchyResponse, attempt: number): Promise<FetchyRequest | null>
}

// The most follow-ups one request gets. 2 covers the token held, then a refreshed one, and a Digest nonce gone stale;
// the third is spare. A scheme bound to one connection, such as NTLM or Negotiate, cannot complete at all: the 401 is
// cancelled, and the follow-up may leave on another connection.
const MAX_FOLLOW_UPS = 3

// What a client with an authenticator sends through. A client without one sends through its transport directly.
export class AuthenticatingTransport implements Transport {
  constructor(
    private readonly transport: Transport,
    private readonly authenticator: Authenticator,
  ) {}

  send(request: FetchyRequest): Promise<FetchyResponse> {
    // A callback, not an async method: on the path every call takes, it costs one promise and no async frame.
    return this.transport
      .send(request)
      .then(response => (response.status === 401 ? this.answer(request, response, 1, request.signal) : response))
  }

  // Answers the 401 that `request` received on its `attempt`, and in turn any 401 its follow-up receives. `signal` is the
  // call's, which every follow-up is sent under.
  private async answer(
    request: FetchyRequest,
    response: FetchyResponse,
    attempt: number,
    signal: AbortSignal | undefined,
  ): Promise<FetchyResponse> {
    let next: FetchyRequest | null | undefined

    try {
      signal?.throwIfAborted()

      if (attempt > MAX_FOLLOW_UPS) {
        throw new ErrFetchyTooManyAuthenticationAttempts(request, MAX_FOLLOW_UPS)
      }

      next = await this.authenticator.authenticate(request, response, attempt)
      signal?.throwIfAborted()

      if (next === null || next === undefined) {
        return response
      }

      if (next.origin !== request.origin) {
        throw new ErrFetchyFollowUpNotSent(request, 'origin')
      }

      if (!isReplayable(next.body)) {
        throw new ErrFetchyFollowUpNotSent(request, 'body', next.body)
      }
    } catch (error) {
      await discard(response)
      throw error
    }

    await discard(response)

    const followUp = underCallSignal(next, signal)
    const reply = await this.transport.send(followUp)

    return reply.status === 401 ? this.answer(followUp, reply, attempt + 1, signal) : reply
  }
}

// The follow-up as it is sent: under the call's signal, and its own too when it brings one, so either ends it. A copy
// whenever that changes its signal, so the request the authenticator returned is left as it was.
function underCallSignal(followUp: FetchyRequest, signal: AbortSignal | undefined): FetchyRequest {
  if (signal === undefined || followUp.signal === signal) {
    return followUp
  }

  const sent = followUp.clone()
  sent.signal = followUp.signal === undefined ? signal : AbortSignal.any([signal, followUp.signal])

  return sent
}
