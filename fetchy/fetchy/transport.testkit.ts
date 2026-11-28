import type { FetchyRequest } from './request.js'
import type { FetchyResponse } from './response.js'
import type { Transport, TransportFactory } from './transport.js'

const HANG = Symbol('hang')

/**
 * Fake {@link Transport} that records the last request it received and returns pre-programmed
 * responses or failures, so tests can exercise the full pipeline without a real network.
 */
export class TestTransport implements Transport {
  lastRequest: FetchyRequest | null = null
  sendCount = 0
  private readonly outcomes: (Response | Error | typeof HANG)[] = []

  willRespond(response: Response): this {
    this.outcomes.push(response)
    return this
  }

  willFail(error: Error): this {
    this.outcomes.push(error)
    return this
  }

  /**
   * The next send answers nothing, and rejects with the request's abort reason once its signal aborts.
   */
  willHang(): this {
    this.outcomes.push(HANG)
    return this
  }

  send(request: FetchyRequest): Promise<FetchyResponse> {
    this.lastRequest = request
    this.sendCount++
    const outcome = this.outcomes.shift()

    if (!outcome) {
      throw new Error('TestTransport has no more programmed responses')
    }

    if (outcome === HANG) {
      const { signal } = request

      return new Promise((_, reject) => {
        if (signal === undefined) {
          return
        }

        if (signal.aborted) {
          reject(signal.reason)
          return
        }

        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    }

    return outcome instanceof Error ? Promise.reject(outcome) : Promise.resolve(outcome)
  }
}

export class TestTransportFactory implements TransportFactory {
  readonly transports: TestTransport[] = []

  provide(_baseURL: string): Transport {
    const transport = new TestTransport()
    this.transports.push(transport)
    return transport
  }

  get lastTransport(): TestTransport | undefined {
    return this.transports[this.transports.length - 1]
  }
}

export function fakeJSONResponse(status: number, body: unknown, statusText = 'OK'): Response {
  return new Response(JSON.stringify(body), {
    status,
    statusText,
    headers: { 'content-type': 'application/json' },
  })
}

// How the same failure reaches a client: Node's fetch rejects with a `TypeError` whose cause carries the code, undici's
// own API with the coded error itself.
export function fetchFailure(code: string): TypeError {
  return new TypeError('fetch failed', { cause: Object.assign(new Error(`connect ${code}`), { code }) })
}

export function undiciFailure(code: string): Error {
  return Object.assign(new Error('other side closed'), { code })
}
