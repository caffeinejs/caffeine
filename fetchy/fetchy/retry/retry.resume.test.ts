import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http'
import type { AddressInfo } from 'node:net'
import { gzipSync } from 'node:zlib'

import { Millisecond, Second } from '@caffeinejs/std/duration'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { newClient } from '../client_builder.js'
import { API, Body, GET, Param, Params, POST, RawResponse, Signal } from '../decorators/index.js'
import { ErrFetchyConnectionLost, ErrFetchyResponseTooLarge, ErrFetchyTimeout } from '../errors.js'
import { FetchTransportFactory, type FetchTransportOptions } from '../fetch/index.js'
import { Timeout } from '../timeout/index.js'
import { fetchFailure, undiciFailure } from '../transport.testkit.js'
import { Retry, RetryInterceptor } from './index.js'

type Handler = (req: IncomingMessage, res: ServerResponse) => void

const BODY = '{"id":"12345"}'
const ETAG = '"v1"'

let server: Server
let baseURL: string
let handlers: Handler[]
let requests: IncomingHttpHeaders[]

beforeAll(async () => {
  server = createServer((req, res) => {
    requests.push(req.headers)
    const handler = handlers.shift()

    if (handler === undefined) {
      res.writeHead(500).end()
      return
    }

    req.resume()
    req.on('end', () => handler(req, res))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(async () => {
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
})

beforeEach(() => {
  handlers = []
  requests = []
})

// Answers 200 with the whole length announced, sends the first `bytes` of the body, then drops the connection.
function cutAfter(
  bytes: number,
  headers: Record<string, string> = { etag: ETAG },
  body: Buffer | string = BODY,
): Handler {
  return (_req, res) => {
    const payload = Buffer.from(body)
    res.writeHead(200, {
      'content-type': 'application/json',
      'accept-ranges': 'bytes',
      'content-length': payload.length,
      ...headers,
    })
    res.write(payload.subarray(0, bytes), () => setImmediate(() => res.socket?.destroy()))
  }
}

// Answers a range request with the rest of the body from `from`.
function rest(from: number, headers: Record<string, string> = {}): Handler {
  return (_req, res) => {
    const payload = Buffer.from(BODY).subarray(from)
    res.writeHead(206, {
      'content-type': 'application/json',
      'content-range': `bytes ${from}-${BODY.length - 1}/${BODY.length}`,
      'content-length': payload.length,
      etag: ETAG,
      ...headers,
    })
    res.end(payload)
  }
}

function status(code: number): Handler {
  return (_req, res) => {
    res.writeHead(code, { 'content-type': 'application/json' }).end(BODY)
  }
}

@API('/items')
class ItemsAPI {
  @GET('/{id}')
  @Retry({ backoff: 0, resumeBody: true })
  @Params([Param('id')])
  get!: (id: string) => Promise<unknown>

  @GET('/{id}')
  @Retry({ backoff: 0 })
  @Params([Param('id')])
  getWithoutResume!: (id: string) => Promise<unknown>

  @GET('/{id}')
  @RawResponse()
  @Retry({ backoff: 0, resumeBody: true })
  @Params([Param('id')])
  raw!: (id: string) => Promise<Response>

  @POST('/')
  @Retry({ backoff: 0, resumeBody: true })
  @Params([Body()])
  search!: (query: unknown) => Promise<unknown>

  @GET('/{id}')
  @RawResponse()
  @Retry({ backoff: 0, resumeBody: true })
  @Params([Param('id'), Signal()])
  rawUntil!: (id: string, signal: AbortSignal) => Promise<Response>

  @GET('/{id}')
  @Retry({ backoff: 3 * Second, resumeBody: true })
  @Timeout(2 * Second)
  @Params([Param('id')])
  getShortly!: (id: string) => Promise<unknown>
}

function api(): ItemsAPI {
  return newClient().baseURL(baseURL).addInterceptor(RetryInterceptor.INSTANCE).build().create(ItemsAPI)
}

// A client over a FetchTransport built with `options`.
function itemsAPI(options: FetchTransportOptions): ItemsAPI {
  return newClient()
    .baseURL(baseURL)
    .transportFactory(new FetchTransportFactory(options))
    .addInterceptor(RetryInterceptor.INSTANCE)
    .build()
    .create(ItemsAPI)
}

// Answers 200 with no length announced, sends the first `bytes` of the body, then drops the connection: no length the
// transport could refuse the body on before it is read.
function cutUnsized(bytes: number): Handler {
  return (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'accept-ranges': 'bytes', etag: ETAG })
    res.write(Buffer.from(BODY).subarray(0, bytes), () => setImmediate(() => res.socket?.destroy()))
  }
}

// Answers a range request with the rest of the body from `from`, without announcing its length.
function restUnsized(from: number): Handler {
  return (_req, res) => {
    res.writeHead(206, {
      'content-type': 'application/json',
      'content-range': `bytes ${from}-${BODY.length - 1}/${BODY.length}`,
      etag: ETAG,
    })
    res.end(Buffer.from(BODY).subarray(from))
  }
}

describe('RetryInterceptor resuming a body', () => {
  // A large download cut near its end would otherwise fail outright, or start over from the first byte.
  it('fetches only the missing bytes of the same entity and returns the whole body', async () => {
    handlers.push(cutAfter(5), rest(5))

    await expect(api().get('1')).resolves.toEqual({ id: '12345' })
    expect(requests).toHaveLength(2)
    expect(requests[1].range).toBe('bytes=5-')
    expect(requests[1]['if-match']).toBe(ETAG)
  })

  it.each([
    ['a 412, the entity changed', status(412)],
    ['a 200, the range ignored', status(200)],
    ['a 206 from another byte', rest(3)],
    ['a 206 of another entity', rest(5, { etag: '"v2"' })],
    ['a 206 with a content coding', rest(5, { 'content-encoding': 'gzip' })],
    [
      'a 206 of the same entity whose total differs from the first answer',
      ((_req, res) => {
        const payload = Buffer.from(`${BODY.slice(5)}x`)
        res.writeHead(206, {
          'content-type': 'application/json',
          'content-range': `bytes 5-${BODY.length}/${BODY.length + 1}`,
          'content-length': payload.length,
          etag: ETAG,
        })
        res.end(payload)
      }) as Handler,
    ],
    [
      'a 206 that ends short of the body',
      ((_req, res) => {
        res.writeHead(206, {
          'content-type': 'application/json',
          'content-range': `bytes 5-9/${BODY.length}`,
          'content-length': 5,
          etag: ETAG,
        })
        res.end(Buffer.from(BODY).subarray(5, 10))
      }) as Handler,
    ],
  ])('fails the body with the read error on %s', async (_case, reply) => {
    handlers.push(cutAfter(5), reply)

    await expect(api().get('1')).rejects.toBeInstanceOf(ErrFetchyConnectionLost)
    expect(requests).toHaveLength(2)
  })

  it.each([
    ['a weak entity tag', () => api().get('1'), cutAfter(5, { etag: `W/${ETAG}` })],
    ['a response without byte ranges', () => api().get('1'), cutAfter(5, { etag: ETAG, 'accept-ranges': 'none' })],
    ['a response without an entity tag', () => api().get('1'), cutAfter(5, {})],
    [
      'a compressed body',
      () => api().get('1'),
      cutAfter(5, { etag: ETAG, 'content-encoding': 'gzip' }, gzipSync(BODY)),
    ],
    ['a POST', () => api().search({ q: 'x' }), cutAfter(5)],
    ['resumeBody unset', () => api().getWithoutResume('1'), cutAfter(5)],
  ])('does not resume %s', async (_case, call, handler) => {
    handlers.push(handler, rest(5))

    await expect(call()).rejects.toBeInstanceOf(ErrFetchyConnectionLost)
    expect(requests).toHaveLength(1)
  })

  // A continuation that ends cleanly before the last byte still leaves the body short: it must not read as whole.
  it('fails the body when the resumed part ends before the last byte', async () => {
    handlers.push(cutAfter(5), (_req, res) => {
      res.writeHead(206, {
        'content-type': 'application/json',
        'content-range': `bytes 5-${BODY.length - 1}/${BODY.length}`,
        etag: ETAG,
      })
      res.end(Buffer.from(BODY).subarray(5, 8))
    })

    await expect(api().get('1')).rejects.toBeInstanceOf(ErrFetchyConnectionLost)
    expect(requests).toHaveLength(2)
  })

  // As undici's maxResponseSize does, the transport's limit bounds each response: a body resumed in parts can be larger.
  it('bounds each response of a resumed body, not the body as a whole', async () => {
    handlers.push(cutUnsized(5), restUnsized(5))

    await expect(itemsAPI({ maxResponseSize: BODY.length - 5 }).get('1')).resolves.toEqual({ id: '12345' })
    expect(requests).toHaveLength(2)
  })

  it('fails the body with ErrFetchyResponseTooLarge when the continuation announces a length past the limit', async () => {
    handlers.push(cutUnsized(5), rest(5))

    await expect(itemsAPI({ maxResponseSize: BODY.length - 6 }).get('1')).rejects.toBeInstanceOf(
      ErrFetchyResponseTooLarge,
    )
    expect(requests).toHaveLength(2)
  })

  it('fails the body with ErrFetchyResponseTooLarge when the continuation grows past the limit', async () => {
    handlers.push(cutUnsized(5), restUnsized(5))

    await expect(itemsAPI({ maxResponseSize: BODY.length - 6 }).get('1')).rejects.toBeInstanceOf(
      ErrFetchyResponseTooLarge,
    )
    expect(requests).toHaveLength(2)
  })

  it('stops resuming after maxAttempts requests', async () => {
    // Answers the range asked for exactly, then drops the connection after one byte, so only maxAttempts can stop it.
    const cutEveryTime: Handler = (req, res) => {
      const from = Number(/^bytes=(\d+)-$/.exec(req.headers.range ?? '')?.[1])
      res.writeHead(206, {
        'content-type': 'application/json',
        'content-range': `bytes ${from}-${BODY.length - 1}/${BODY.length}`,
        'content-length': BODY.length - from,
        etag: ETAG,
      })
      res.write(Buffer.from(BODY).subarray(from, from + 1), () => setImmediate(() => res.socket?.destroy()))
    }
    handlers.push(cutAfter(5), cutEveryTime, cutEveryTime, cutEveryTime, cutEveryTime)

    await expect(api().get('1')).rejects.toBeInstanceOf(ErrFetchyConnectionLost)
    expect(requests).toHaveLength(3)
  })

  // A caller that stops reading must free the connection of a resend that answers just as it cancels, too.
  it('cancels the body of a resend that answers in the moment the body is cancelled', async () => {
    const bytes = new TextEncoder().encode(BODY)
    let cancelBody!: () => Promise<void>
    let resendCancelled!: () => void
    const cancelled = new Promise<void>(resolve => (resendCancelled = resolve))
    let sends = 0
    const send = (): Promise<Response> => {
      sends++

      if (sends === 1) {
        let pulled = false
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (pulled) {
              controller.error(Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }))
              return
            }
            pulled = true
            controller.enqueue(bytes.subarray(0, 5))
          },
        })
        return Promise.resolve(
          new Response(body, {
            status: 200,
            headers: { 'accept-ranges': 'bytes', etag: ETAG, 'content-length': String(bytes.length) },
          }),
        )
      }

      // The caller cancels while this answer is already on its way back.
      void cancelBody()
      return Promise.resolve(
        new Response(new ReadableStream<Uint8Array>({ cancel: () => resendCancelled() }), {
          status: 206,
          headers: {
            'content-range': `bytes 5-${bytes.length - 1}/${bytes.length}`,
            'content-length': String(bytes.length - 5),
            etag: ETAG,
          },
        }),
      )
    }
    const client = newClient()
      .baseURL('http://example.test')
      .transportFactory({ provide: () => ({ send }) })
      .addInterceptor(RetryInterceptor.INSTANCE)
      .build()
      .create(ItemsAPI)

    const response = await client.raw('1')
    const reader = (response.body as ReadableStream<Uint8Array>).getReader()
    cancelBody = () => reader.cancel()
    await expect(reader.read()).resolves.toMatchObject({ done: false })
    await expect(reader.read()).resolves.toEqual({ done: true, value: undefined })

    await cancelled
    expect(sends).toBe(2)
  })

  it('aborts a resend still waiting for its answer when the body is cancelled', async () => {
    let resendArrived!: () => void
    const arrived = new Promise<void>(resolve => (resendArrived = resolve))
    let resendClosed!: () => void
    const closed = new Promise<void>(resolve => (resendClosed = resolve))
    handlers.push(cutAfter(5), (_req, res) => {
      res.on('close', () => resendClosed())
      resendArrived()
    })

    const response = await api().raw('1')
    const reader = (response.body as ReadableStream<Uint8Array>).getReader()
    await expect(reader.read()).resolves.toMatchObject({ done: false })
    const pending = reader.read()

    await arrived
    await expect(reader.cancel()).resolves.toBeUndefined()
    await expect(pending).resolves.toEqual({ done: true, value: undefined })

    await closed
    expect(requests).toHaveLength(2)
  })

  // A resume is a retry: an outage spending the budget stops resumes too.
  it('sends a resend again when it fails on the network', async () => {
    handlers.push(cutAfter(5), (_req, res) => res.socket?.destroy(), rest(5))

    await expect(api().get('1')).resolves.toEqual({ id: '12345' })
    expect(requests).toHaveLength(3)
    expect(requests[2].range).toBe('bytes=5-')
  })

  describe('through a custom fetch', () => {
    // The first response announces 8 bytes, delivers `{"a"` and fails the read with `failure`.
    function cutResponse(failure: Error): Response {
      let sent = false
      // An error discards what is queued, so the failure waits for the read after the first chunk.
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent) {
            controller.error(failure)
            return
          }

          sent = true
          controller.enqueue(new TextEncoder().encode('{"a"'))
        },
      })

      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'application/json', 'accept-ranges': 'bytes', etag: '"v1"', 'content-length': '8' },
      })
    }

    // A resend fails through the chain, where a TypeError without a code is an interceptor's own bug: sending the range
    // request again would hide it behind the read error.
    it('does not send a range request again after one fails with a TypeError and no code', async () => {
      const stub = vi.fn<(url: string, init: RequestInit) => Promise<Response>>()
      stub.mockResolvedValueOnce(cutResponse(undiciFailure('ECONNRESET')))
      let ranges = 0
      const api = newClient()
        .baseURL('http://example.test')
        .transportFactory(new FetchTransportFactory({ fetch: stub }))
        .addInterceptor(RetryInterceptor.INSTANCE)
        .addInterceptor(chain => {
          if (chain.request().headers.has('range')) {
            ranges++
            throw new TypeError('Cannot read properties of undefined')
          }

          return chain.proceed(chain.request())
        })
        .build()
        .create(ItemsAPI)

      await expect(api.get('1')).rejects.toBeInstanceOf(ErrFetchyConnectionLost)
      expect(ranges).toBe(1)
      expect(stub).toHaveBeenCalledTimes(1)
    })

    it.each([
      ['undici', () => undiciFailure('UND_ERR_BODY_TIMEOUT')],
      ['fetch', () => fetchFailure('UND_ERR_BODY_TIMEOUT')],
    ])('does not resume a body whose read times out, as %s reports it', async (_shape, failure) => {
      const stub = vi.fn<(url: string, init: RequestInit) => Promise<Response>>()
      stub.mockResolvedValueOnce(cutResponse(failure()))

      const error = await itemsAPI({ fetch: stub })
        .get('1')
        .catch((caught: unknown) => caught)

      expect((error as ErrFetchyTimeout).constructor).toBe(ErrFetchyTimeout)
      expect(stub).toHaveBeenCalledTimes(1)
    })

    it.each([
      ['fails on ENETUNREACH', () => undiciFailure('ENETUNREACH')],
      [
        "fails without a code, as fetch's does when the connection drops in a browser",
        () => new TypeError('network error'),
      ],
    ])('resumes a body whose read %s', async (_name, failure) => {
      const stub = vi.fn<(url: string, init: RequestInit) => Promise<Response>>()
      stub.mockResolvedValueOnce(cutResponse(failure())).mockResolvedValueOnce(
        new Response(':12}', {
          status: 206,
          headers: { 'content-type': 'application/json', 'content-range': 'bytes 4-7/8', etag: '"v1"' },
        }),
      )

      await expect(itemsAPI({ fetch: stub }).get('1')).resolves.toEqual({ a: 12 })
      expect(stub).toHaveBeenCalledTimes(2)
      const headers = new Headers(stub.mock.calls[1][1].headers)
      expect(headers.get('range')).toBe('bytes=4-')
      expect(headers.get('if-match')).toBe('"v1"')
    })
  })

  // A caller that aborts mid-body asked for no more bytes: a range request would fetch what nobody reads.
  it('does not resume the body of a call aborted while it is read', async () => {
    const reason = new Error('navigated away')
    handlers.push((_req, res) => {
      res.writeHead(200, {
        'content-type': 'application/json',
        'accept-ranges': 'bytes',
        'content-length': BODY.length,
        etag: ETAG,
      })
      res.write(BODY.slice(0, 5))
    }, rest(5))
    const controller = new AbortController()

    const response = await api().rawUntil('1', controller.signal)
    const reader = (response.body as ReadableStream<Uint8Array>).getReader()
    await expect(reader.read()).resolves.toMatchObject({ done: false })
    controller.abort(reason)

    await expect(reader.read()).rejects.toBe(reason)
    expect(requests).toHaveLength(1)
  })

  // The cancelled reader ends cleanly and nothing is sent once the wait would have run out.
  it('ends a pending read and sends no range request when the body is cancelled during the resume wait', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

    try {
      let waiting!: () => void
      const backoffAsked = new Promise<void>(resolve => (waiting = resolve))
      let sends = 0
      const send = (): Promise<Response> => {
        sends++
        let pulled = false
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (pulled) {
              controller.error(Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }))
              return
            }
            pulled = true
            controller.enqueue(new TextEncoder().encode(BODY.slice(0, 5)))
          },
        })
        return Promise.resolve(
          new Response(body, {
            status: 200,
            headers: { 'accept-ranges': 'bytes', etag: ETAG, 'content-length': String(BODY.length) },
          }),
        )
      }

      @API('/items')
      class PatientAPI {
        @GET('/{id}')
        @RawResponse()
        @Retry({
          resumeBody: true,
          backoff: () => {
            waiting()
            return 5 * Second
          },
        })
        @Params([Param('id')])
        raw!: (id: string) => Promise<Response>
      }

      const response = await newClient()
        .baseURL('http://example.test')
        .transportFactory({ provide: () => ({ send }) })
        .addInterceptor(RetryInterceptor.INSTANCE)
        .build()
        .create(PatientAPI)
        .raw('1')
      const reader = (response.body as ReadableStream<Uint8Array>).getReader()
      await expect(reader.read()).resolves.toMatchObject({ done: false })
      const pending = reader.read()

      await backoffAsked
      await expect(reader.cancel()).resolves.toBeUndefined()
      await expect(pending).resolves.toEqual({ done: true, value: undefined })

      await vi.advanceTimersByTimeAsync(5 * Second + Millisecond)
      expect(sends).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('takes a token from the interceptor budget for each resume', async () => {
    handlers.push(cutAfter(5), rest(5))
    const client = newClient()
      .baseURL(baseURL)
      .addInterceptor(new RetryInterceptor({ budget: { maxTokens: 2, tokenRatio: 1 } }))
      .build()
      .create(ItemsAPI)

    // Tokens 2 → 1 on the cut: no more than half remain, so the body is not resumed.
    await expect(client.get('1')).rejects.toBeInstanceOf(ErrFetchyConnectionLost)
    expect(requests).toHaveLength(1)
  })

  // A resume that the call has no time left for would only end it with a TimeoutError hiding the cut.
  it('does not start a resume wait past the call deadline', async () => {
    handlers.push(cutAfter(5), rest(5))

    await expect(api().getShortly('1')).rejects.toBeInstanceOf(ErrFetchyConnectionLost)
    expect(requests).toHaveLength(1)
  })
})
