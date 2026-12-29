import type { Chain, FetchyRequest, FetchyResponse, MethodSpec } from '@caffeinejs/fetchy'

const DEFAULT_META: MethodSpec = {
  name: '',
  httpMethod: '',
  path: '',
  headers: new Headers(),
  params: [],
  formURLEncoded: false,
  multipart: false,
  responseConverter: undefined,
  requestBodyConverter: undefined,
  responseHandler: undefined,
  callback: false,
  retry: undefined,
  noRetry: false,
  timeout: undefined,
}

/** A {@link Chain} over one request, for testing an interceptor's `intercept()` alone. */
export function fakeChain(request: FetchyRequest, respond: () => Promise<FetchyResponse>): Chain {
  return {
    request: () => request,
    proceed: () => respond(),
    meta: () => DEFAULT_META,
  }
}
