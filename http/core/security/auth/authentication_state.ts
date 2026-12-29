import type { AuthenticateResult } from './ticket.js'

/** What one authentication scheme did during a request. */
export class SchemeAuthentication {
  /** The authentication of this scheme, running or settled, shared by every caller of the request. */
  pending?: Promise<AuthenticateResult>

  /** The result once it has settled, readable without awaiting. */
  result?: AuthenticateResult
}

/**
 * What each authentication scheme decided for one request. A scheme runs once for each request, and later callers get
 * the same result.
 */
export class AuthenticationState {
  #name?: string
  #first?: SchemeAuthentication
  #more?: Map<string, SchemeAuthentication>

  /** The record for `scheme`, created on first use. */
  for(scheme: string): SchemeAuthentication {
    if (this.#name === undefined) {
      this.#name = scheme
      return (this.#first = new SchemeAuthentication())
    }

    if (this.#name === scheme) {
      return this.#first!
    }

    const more = (this.#more ??= new Map())
    let entry = more.get(scheme)
    if (entry === undefined) {
      entry = new SchemeAuthentication()
      more.set(scheme, entry)
    }

    return entry
  }

  /** The record for `scheme` if it has one. Never creates one. */
  find(scheme: string): SchemeAuthentication | undefined {
    return this.#name === scheme ? this.#first : this.#more?.get(scheme)
  }
}
