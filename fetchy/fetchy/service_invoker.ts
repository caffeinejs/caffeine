import type { CallAdapterFactory } from './call_adapter.js'
import { ChainExecutor } from './chain.js'
import type { MethodSpec } from './decorators/registrar/index.js'
import { ErrFetchy, ErrFetchyConversion, ErrFetchyInvalidRoute, toBodyReadError } from './errors.js'
import type { Interceptor } from './interceptor.js'
import type { FetchyRequest } from './request.js'
import { RequestBuilder } from './request_builder.js'
import type { FetchyResponse } from './response.js'
import type { ResponseConverter } from './response_converter.js'
import { DefaultResponseHandler } from './response_handler.js'
import { DEFAULT_TIMEOUT, startTimeout } from './timeout/timeout.js'
import type { Transport } from './transport.js'

export interface InvokerContext {
  baseURL: string
  transport: Transport
  interceptors: readonly Interceptor[]
  responseConverter: ResponseConverter
  callAdapterFactories: readonly CallAdapterFactory[]
}

function terminalInterceptor(transport: Transport): Interceptor {
  return {
    intercept(chain) {
      return transport.send(chain.request())
    },
  }
}

// What a converter failure rejects with: an ErrFetchy, or any failure of an aborted call, as it is; a body-read failure
// whose code names a transport class as that class; anything else as an ErrFetchyConversion around it.
function conversionError(error: unknown, request: FetchyRequest, response: FetchyResponse): unknown {
  if (error instanceof ErrFetchy || request.signal?.aborted) {
    return error
  }

  const mapped = toBodyReadError(error, request)

  return mapped === error ? new ErrFetchyConversion(request, response, error) : mapped
}

/**
 * Performs one operation for one client: it takes the call's arguments as a single array.
 */
export type Invoker = (args: readonly unknown[]) => unknown

/**
 * Wires one operation's request builder, interceptor chain, response handler and response
 * converter, and the call adapter that applies to it, into one {@link Invoker}.
 *
 * @param label - Names the operation in an error, e.g. `UsersAPI.getUser`
 * @throws {@link ErrFetchyInvalidRoute} when the operation's call adapter does not return a function.
 */
export function buildInvoker(context: InvokerContext, meta: MethodSpec, label = meta.name): Invoker {
  const requestBuilder = new RequestBuilder(context.baseURL, meta)
  const responseHandler = meta.responseHandler ?? new DefaultResponseHandler(context.responseConverter)
  const handlesOk = meta.responseHandler !== undefined
  const timeout = meta.timeout ?? DEFAULT_TIMEOUT
  const interceptors = [...context.interceptors, terminalInterceptor(context.transport)]
  const send: (request: FetchyRequest) => Promise<FetchyResponse> =
    context.interceptors.length === 0
      ? request => context.transport.send(request)
      : request => ChainExecutor.first(interceptors, request, meta).proceed(request)

  const invoke = async (args: readonly unknown[]): Promise<unknown> => {
    const request = requestBuilder.toRequest(args)
    const timer = startTimeout(timeout, request.signal, label)
    request.signal = timer.signal
    request.deadline = performance.now() + timeout

    try {
      const response = await send(request)
      const handled = handlesOk || !response.ok ? await responseHandler.handle(request, response) : response
      let value: unknown

      try {
        value = await context.responseConverter.convert(handled)
      } catch (error) {
        throw conversionError(error, request, handled)
      }

      return value
    } catch (error) {
      throw toBodyReadError(error, request)
    } finally {
      timer.clear()
    }
  }

  for (const factory of context.callAdapterFactories) {
    const adapter = factory.provide(meta)

    if (adapter) {
      const adapted: unknown = adapter.adapt((...args: unknown[]) => invoke(args))

      if (typeof adapted !== 'function') {
        throw new ErrFetchyInvalidRoute(label, 'its call adapter did not return a function')
      }

      return args => (adapted as (...args: unknown[]) => unknown)(...args)
    }
  }

  return invoke
}
