import {
  API,
  Body,
  Header,
  type InterceptorFunction,
  noop,
  Param,
  Params,
  POST,
  Query,
  Signal,
} from '@caffeinejs/fetchy'

import { authorization } from './config.js'

// The benchmark call's route and parameters, shared by every operation that sends it, so none can drift from the rest.
export const benchRoute = '/accounts/{accountId}/items/{id}'
export const benchParams = Params([
  Param('accountId'),
  Param('id'),
  Query('filter'),
  Query('limit'),
  Header('x-request-id'),
  Body(),
  Signal(),
])

@API()
export class BenchAPI {
  @POST(benchRoute)
  @benchParams
  post!: (
    accountID: string,
    id: string,
    filter: string,
    limit: number,
    requestID: string,
    body: unknown,
    signal: AbortSignal,
  ) => Promise<unknown>

  // The same request declared as a method: a method and a field operation reach their invoker differently.
  @POST(benchRoute)
  @benchParams
  postMethod(
    _accountID: string,
    _id: string,
    _filter: string,
    _limit: number,
    _requestID: string,
    _body: unknown,
    _signal: AbortSignal,
  ): Promise<unknown> {
    return noop()
  }
}

// The interceptor every fetchy client runs: it sets the header the server expects from it.
export const authorize: InterceptorFunction = chain => {
  const request = chain.request()
  request.headers.set('authorization', authorization)
  return chain.proceed(request)
}
