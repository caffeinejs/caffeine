import { discard } from './_discard.js'
import { ErrBrewFollowUpNotSent, ErrBrewTooManyFollowUps } from './errors.js'
import { intercept, type Interceptor } from './interceptor.js'

/**
 * Answers a 401 with the request to send in its place, or `null` to keep the 401. Carry the credential in
 * `Authorization`: on a redirect, `fetch` forwards a header of your own, such as an API key, to another origin.
 */
export type Authenticator = (
  request: Request,
  response: Response,
  attempt: number,
) => Request | null | undefined | Promise<Request | null | undefined>

// Two rounds cover the credential held, then a refreshed one, and a Digest nonce gone stale; the third is spare.
export const MAX_FOLLOW_UPS = 3

/** What the authenticator step needs of the call it answers for. */
export interface Answering {
  readonly authenticator: Authenticator
  readonly limit: number
  readonly signal: AbortSignal | null | undefined
  /** Whether the call's body was read as it was sent, so that no follow-up can carry it. */
  readonly oneShot: boolean
  /** A copy of `sent` under `headers`, carrying the call's body anew. */
  copy(sent: Request, headers: Headers): Request
}

// Sends `first` through the interceptors, and answers each 401 it meets with the authenticator's follow-up.
export async function authenticate(
  first: Request,
  interceptors: readonly Interceptor[],
  transport: (request: Request) => Promise<Response>,
  answering: Answering,
): Promise<Response> {
  const chain = intercept(interceptors, transport)
  const origin = new URL(first.url).origin
  let sent = first

  for (let attempt = 1; ; attempt++) {
    // Taken before the chain runs: an interceptor may set headers of its own on the request, and those are not the
    // call's.
    const headers = new Headers(sent.headers)
    const response = await chain(sent)

    if (response.status !== 401 || elsewhere(response, origin)) {
      return response
    }

    const challenge = unread(response) ? response.clone() : response
    let followUp: Request | null | undefined

    try {
      answering.signal?.throwIfAborted()
      if (!Number.isFinite(answering.limit) || attempt > answering.limit) {
        throw new ErrBrewTooManyFollowUps(first, attempt - 1, answering.limit)
      }

      followUp = await answering.authenticator(answering.copy(sent, headers), challenge, attempt)
      answering.signal?.throwIfAborted()

      if (followUp === null || followUp === undefined) {
        // The 401 itself is the caller's, unread; the copy would hold back the caller's own cancel. Not awaited: the
        // copy's cancel settles only once the caller's body is done with too.
        if (challenge !== response) {
          void discard(challenge)
        }
        return response
      }

      if (new URL(followUp.url).origin !== origin) {
        throw new ErrBrewFollowUpNotSent(first, 'origin')
      }

      if (answering.oneShot) {
        throw new ErrBrewFollowUpNotSent(first, 'stream')
      }
    } catch (error) {
      await discard(response, challenge, followUp)
      throw error
    }

    await discard(response, challenge)
    sent = followUp
  }
}

// Whether `fetch` reached `response` by following a redirect to another origin, whose challenge it is and not the
// call's. Read off what `clone()` keeps, so a copy an interceptor hands on is still another origin's.
function elsewhere(response: Response, origin: string): boolean {
  return response.redirected && response.url !== '' && new URL(response.url).origin !== origin
}

// A 401 whose body nobody has started to read: a copy of it keeps the body whole for the caller.
function unread(response: Response): boolean {
  return response.body !== null && !response.bodyUsed && !response.body.locked
}
