import { KiB, MiB } from '@caffeinejs/std/bytes'
import { Millisecond, Second } from '@caffeinejs/std/duration'
import { describe, expect, inject, it, vi } from 'vitest'

import { FetchTransportFactory, type FetchTransportOptions } from '../fetch/index.js'
import {
  API,
  type Authenticator,
  ErrFetchyHTTP,
  ErrFetchyNetwork,
  ErrFetchyResponseTooLarge,
  GET,
  newClient,
  Param,
  Params,
  Query,
  RawResponse,
  Signal,
  TextResponseConverter,
  Timeout,
  UseResponseConverter,
} from '../index.js'
import { Retry, type RetryEvent, RetryInterceptor } from '../retry/index.js'

const { primary, refused } = inject('fetchyOrigins')

// The fixture holds a request open until the test lets it go: `started` waits for the request to arrive.
async function started(id: string): Promise<void> {
  expect((await fetch(`${primary}/control/${id}/started`)).status).toBe(204)
}

async function release(id: string): Promise<void> {
  expect((await fetch(`${primary}/control/${id}/release`, { method: 'POST' })).status).toBe(204)
}

async function dispose(id: string): Promise<void> {
  await fetch(`${primary}/control/${id}`, { method: 'DELETE' })
}

async function failureOf(call: Promise<unknown>): Promise<unknown> {
  return call.then(
    () => {
      throw new Error('The call resolved')
    },
    (error: unknown) => error,
  )
}

@API()
class FixtureAPI {
  @GET('/hang/{id}')
  @Params([Param('id'), Signal()])
  hang!: (id: string, signal: AbortSignal) => Promise<unknown>

  @GET('/status/{code}')
  @Params([Param('code'), Query('type'), Query('body')])
  status!: (code: number, type: string, body: string) => Promise<unknown>

  @GET('/status/{code}')
  @RawResponse()
  @Params([Param('code'), Query('type'), Query('body')])
  rawStatus!: (code: number, type: string, body: string) => Promise<Response>

  @GET('/drop/headers')
  dropHeaders!: () => Promise<unknown>

  @GET('/drop/body/{id}')
  @RawResponse()
  @Params([Param('id')])
  dropBody!: (id: string) => Promise<Response>

  @GET('/drop/body/{id}')
  @Params([Param('id'), Signal()])
  convertDropBody!: (id: string, signal: AbortSignal) => Promise<unknown>

  @GET('/echo')
  echo!: () => Promise<unknown>

  @GET('/large')
  @UseResponseConverter(TextResponseConverter)
  large!: () => Promise<string>

  @GET('/auth/{id}')
  @Params([Param('id')])
  auth!: (id: string) => Promise<unknown>
}

@API()
class TimeoutAPI {
  @GET('/hang/{id}')
  @Timeout(250 * Millisecond)
  @Params([Param('id')])
  hang!: (id: string) => Promise<unknown>
}

const api = newClient().baseURL(primary).build().create(FixtureAPI)

// Each way FetchTransport sends: through a custom fetch, through the global one, and through the global one with the
// body counted against maxResponseSize. A custom fetch is handed the URL and the init, as the global one is: WebKit
// loses an abort that has to pass through a Request built in between.
const SEND_PATHS: [string, FetchTransportOptions][] = [
  ['a custom fetch', { fetch: (url, init) => fetch(url, init) }],
  ['the global fetch', {}],
  ['the global fetch, its body counted', { maxResponseSize: 1 * MiB }],
]

describe('responses and failures', () => {
  it("rejects an in-flight call with the caller's exact abort reason", async () => {
    const id = crypto.randomUUID()
    const controller = new AbortController()
    const reason = new Error('stop upload')

    try {
      const rejection = expect(api.hang(id, controller.signal)).rejects.toBe(reason)

      await started(id)
      controller.abort(reason)

      await rejection
    } finally {
      await dispose(id)
    }
  })

  it.each(SEND_PATHS)(
    "rejects a call aborted while its body is read with the caller's exact abort reason, through %s",
    async (_path, options) => {
      const id = crypto.randomUUID()
      const controller = new AbortController()
      const reason = new Error('stop reading')
      // Resolves once the response is in the client's hands, so the abort lands on the body read, not on the send.
      const received = Promise.withResolvers<void>()
      const reading = newClient()
        .baseURL(primary)
        .transportFactory(new FetchTransportFactory(options))
        .addInterceptor(async chain => {
          const response = await chain.proceed(chain.request())
          received.resolve()
          return response
        })
        .build()
        .create(FixtureAPI)

      try {
        const rejection = expect(reading.convertDropBody(id, controller.signal)).rejects.toBe(reason)

        await received.promise
        controller.abort(reason)

        await rejection
      } finally {
        await dispose(id)
      }
    },
  )

  it.each(SEND_PATHS)('rejects a held request at the decorated timeout, through %s', async (_path, options) => {
    const id = crypto.randomUUID()
    const hanging = newClient()
      .baseURL(primary)
      .transportFactory(new FetchTransportFactory(options))
      .build()
      .create(TimeoutAPI)

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    try {
      let settled = false
      const failure = failureOf(hanging.hang(id))
      void failure.then(
        () => {
          settled = true
        },
        () => {
          settled = true
        },
      )

      await started(id)

      await vi.advanceTimersByTimeAsync(249 * Millisecond)
      expect(settled).toBe(false)

      await vi.advanceTimersByTimeAsync(1 * Millisecond)
      const error = await failure

      expect(error).toBeInstanceOf(DOMException)
      expect((error as DOMException).name).toBe('TimeoutError')
      expect((error as DOMException).message).toBe('Cannot complete "TimeoutAPI.hang": it did not finish within 250ms')
    } finally {
      vi.useRealTimers()
      await dispose(id)
    }
  })

  it('exposes the status, readable headers and converted error body of a non-2xx response', async () => {
    const error = (await failureOf(api.status(422, 'json', '{"field":"email"}'))) as ErrFetchyHTTP

    expect(error).toBeInstanceOf(ErrFetchyHTTP)
    expect(error.code).toBe('ERR_FETCHY_HTTP')
    expect(error.status).toBe(422)
    expect(error.headers.get('x-fixture')).toBe('status')
    expect(error.headers.get('content-type')).toBe('application/json')
    expect(error.body).toEqual({ field: 'email' })
  })

  it('maps a connection dropped before headers to a network error without a code', async () => {
    const error = (await failureOf(api.dropHeaders())) as ErrFetchyNetwork

    expect(error.constructor).toBe(ErrFetchyNetwork)
    expect(error.code).toBe('ERR_FETCHY_NETWORK')
    expect(error.transportCode).toBeUndefined()
    expect(error.request.url).toBe(`${primary}/drop/headers`)
  })

  it('maps a refused connection to a network error without a code', async () => {
    const offline = newClient().baseURL(refused).build().create(FixtureAPI)

    const error = (await failureOf(offline.echo())) as ErrFetchyNetwork

    expect(error.constructor).toBe(ErrFetchyNetwork)
    expect(error.code).toBe('ERR_FETCHY_NETWORK')
    expect(error.transportCode).toBeUndefined()
    expect(error.request.url).toBe(`${refused}/echo`)
  })

  it('returns a native unread response for a non-2xx raw operation', async () => {
    const response = await api.rawStatus(418, 'text', 'brew')

    expect(response).toBeInstanceOf(Response)
    expect(response.status).toBe(418)
    expect(response.ok).toBe(false)
    expect(response.headers.get('x-fixture')).toBe('status')
    expect(response.bodyUsed).toBe(false)
    expect(await response.text()).toBe('brew')
    expect(response.bodyUsed).toBe(true)
  })

  it('reports a truncated raw body when the caller reads it', async () => {
    const id = crypto.randomUUID()

    try {
      const response = await api.dropBody(id)

      expect(response.status).toBe(200)
      expect(response.headers.get('content-length')).toBe('8')

      const rejection = expect(response.arrayBuffer()).rejects.toBeInstanceOf(TypeError)

      await release(id)
      await rejection
    } finally {
      await dispose(id)
    }
  })

  it('uses Retry-After on a 503 and returns the second response', async () => {
    const events: unknown[] = []

    @API()
    class RetryAPI {
      @GET('/retry/{id}')
      @Retry({
        maxAttempts: 2,
        backoff: 0,
        onRetry: event => {
          events.push([
            event.request.attempt,
            event.response?.status,
            event.response?.headers.get('retry-after'),
            event.delay,
          ])
        },
      })
      @Params([Param('id')])
      get!: (id: string) => Promise<unknown>
    }

    const retrying = newClient().baseURL(primary).addInterceptor(RetryInterceptor.INSTANCE).build().create(RetryAPI)

    expect(await retrying.get(crypto.randomUUID())).toEqual({ attempt: 2 })
    expect(events).toEqual([[1, 503, '1', 1 * Second]])
  })

  it('answers a bearer challenge with one authenticated follow-up', async () => {
    const calls: unknown[] = []
    const authenticator: Authenticator = {
      authenticate(request, response, attempt) {
        calls.push([attempt, response.status, response.headers.get('www-authenticate')])

        const next = request.clone()
        next.headers.set('authorization', 'Bearer browser-test')

        return Promise.resolve(next)
      },
    }
    const authenticated = newClient().baseURL(primary).authenticator(authenticator).build().create(FixtureAPI)

    expect(await authenticated.auth(crypto.randomUUID())).toEqual({ authorization: 'Bearer browser-test' })
    expect(calls).toEqual([[1, 401, 'Bearer realm="fetchy"']])
  })

  it('retries an eligible network failure that has no transport code', async () => {
    const events: RetryEvent[] = []

    @API()
    class DropAPI {
      @GET('/drop/attempt')
      @Retry({
        backoff: 0,
        maxAttempts: 2,
        onRetry: event => {
          events.push(event)
        },
      })
      get!: () => Promise<unknown>
    }

    const retrying = newClient()
      .baseURL(primary)
      .addInterceptor(RetryInterceptor.INSTANCE)
      .addInterceptor(chain => {
        const next = chain.request().clone()
        next.path += `?attempt=${next.attempt}`

        return chain.proceed(next)
      })
      .build()
      .create(DropAPI)

    expect(await retrying.get()).toEqual({ attempt: 2 })
    expect(events).toHaveLength(1)
    expect(events[0].error).toBeInstanceOf(ErrFetchyNetwork)
  })

  // Chromium reads a Response built from a stream with its own TypeError when the stream fails: the converter reads the
  // stream itself, so the size error still reaches the caller.
  it('keeps the size error of a counted body an interceptor rebuilds', async () => {
    const rebuilding = newClient()
      .baseURL(primary)
      .transportFactory(new FetchTransportFactory({ maxResponseSize: 1 * KiB }))
      .addInterceptor(async chain => {
        const response = await chain.proceed(chain.request())

        return new Response(response.body, { status: response.status, headers: response.headers })
      })
      .build()
      .create(FixtureAPI)

    const error = (await failureOf(rebuilding.large())) as Error

    expect(error.constructor).toBe(ErrFetchyResponseTooLarge)
  })
})
