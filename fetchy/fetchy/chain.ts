import type { MethodSpec } from './decorators/registrar/index.js'
import type { Interceptor } from './interceptor.js'
import type { FetchyRequest } from './request.js'
import type { FetchyResponse } from './response.js'

/**
 * What an interceptor is given: the request, and `proceed()`, which sends a request on and resolves with its response.
 */
export interface Chain {
  request(): FetchyRequest

  proceed(request: FetchyRequest): Promise<FetchyResponse>

  /** The configuration of the operation being called. Its other calls share it, so never change it. */
  meta(): MethodSpec
}

export class ChainExecutor implements Chain {
  private constructor(
    private readonly interceptors: readonly Interceptor[],
    private readonly index: number,
    private readonly currentRequest: FetchyRequest,
    private readonly requestMeta: MethodSpec,
  ) {}

  static first(interceptors: readonly Interceptor[], request: FetchyRequest, meta: MethodSpec): ChainExecutor {
    return new ChainExecutor(interceptors, 0, request, meta)
  }

  request(): FetchyRequest {
    return this.currentRequest
  }

  meta(): MethodSpec {
    return this.requestMeta
  }

  proceed(request: FetchyRequest): Promise<FetchyResponse> {
    const next = new ChainExecutor(this.interceptors, this.index + 1, request, this.requestMeta)
    return this.interceptors[this.index].intercept(next)
  }
}
