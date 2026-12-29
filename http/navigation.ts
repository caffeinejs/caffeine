import Negotiator from 'negotiator'

/** The request headers {@link isNavigation} reads, each `undefined` when the request did not send it. */
export interface NavigationHeaders {
  secFetchMode?: string
  secFetchDest?: string
  accept?: string
}

/**
 * Whether a request is a browser navigating to a document rather than a `fetch`, a script or an image. `undefined` when
 * it carries none of the headers that tell.
 */
export function isNavigation(headers: NavigationHeaders): boolean | undefined {
  if (headers.secFetchMode !== undefined || headers.secFetchDest !== undefined) {
    return headers.secFetchMode === 'navigate' || headers.secFetchDest === 'document'
  }

  if (headers.accept !== undefined) {
    return acceptsHTML(headers.accept)
  }

  return undefined
}

/** Whether an `Accept` header names `text/html` itself at a `q` above zero: a wildcard does not ask for a document. */
function acceptsHTML(accept: string): boolean {
  return new Negotiator({ headers: { accept } }).mediaTypes().some(type => type.toLowerCase() === 'text/html')
}
