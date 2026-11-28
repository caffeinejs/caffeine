import { createHash, randomBytes } from 'node:crypto'
import { openAsBlob } from 'node:fs'
import { mkdtemp, rm, unlink, writeFile } from 'node:fs/promises'
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { gzipSync } from 'node:zlib'

import { KiB, MiB } from '@caffeinejs/std/bytes'
import { Millisecond } from '@caffeinejs/std/duration'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { OtherBlob, OtherFile, OtherFormData } from '../formdata.testkit.js'
import {
  API,
  type Authenticator,
  Body,
  ContentType,
  ErrFetchyConnectionFailed,
  ErrFetchyHTTP,
  ErrFetchyInvalidMultipartBody,
  ErrFetchyInvalidRequest,
  ErrFetchyInvalidResponse,
  ErrFetchyNetwork,
  ErrFetchyResponseTooLarge,
  ErrFetchyTransport,
  FetchyRequest,
  GET,
  HEAD,
  Header,
  Multipart,
  newClient,
  noop,
  Param,
  Params,
  Part,
  POST,
  PUT,
  RawRequestBodyConverter,
  RawResponse,
  Signal,
  TextResponseConverter,
  UseRequestBodyConverter,
  UseResponseConverter,
} from '../index.js'
import type * as Fetchy from '../index.js'
import { Retry, RetryInterceptor } from '../retry/index.js'
import { fetchFailure } from '../transport.testkit.js'
import {
  ErrFetchyInvalidTransportOptions,
  FetchTransport,
  FetchTransportFactory,
  type FetchTransportOptions,
} from './index.js'

/**
 * The default transport, `fetch`, against a server that records every request it reads. Each request is read whole
 * before it is answered, so a retry or a follow-up is sent only after the first attempt arrived complete.
 */

interface Received {
  method: string
  url: string
  headers: IncomingHttpHeaders
  body: Buffer
}

interface Reply {
  status: number
  headers?: Record<string, string>
  body?: string
  /** The server reads the request, then answers only once this settles. */
  hold?: Promise<void>
  /** Called once the server has read the whole request. */
  arrived?: () => void
  /** Called when the connection closes, with whether the response had been written whole by then. */
  closed?: (finished: boolean) => void
}

const OK: Reply = { status: 200, headers: { 'content-type': 'application/json' }, body: '{}' }

const BODY = Buffer.alloc(2 * KiB, 'a')
const GZIPPED = gzipSync(Buffer.alloc(4 * KiB, 'a'))
// Random bytes do not compress: 1 KiB decoded is a little more on the wire.
const GZIPPED_RANDOM = gzipSync(randomBytes(1 * KiB))

// The routes that answer on their own, whatever the queue of replies holds. Any other URL takes the next reply.
function answerRoute(req: IncomingMessage, res: ServerResponse): boolean {
  switch (req.url) {
    case '/redirect':
      res.writeHead(302, { location: '/' }).end()
      return true

    case '/loop':
      res.writeHead(302, { location: '/loop' }).end()
      return true

    case '/sized':
      res.writeHead(200, { 'content-type': 'text/plain', 'content-length': String(BODY.length) }).end(BODY)
      return true

    case '/odd-status':
      res.writeHead(600, { 'content-type': 'text/plain', 'content-length': String(BODY.length) }).end(BODY)
      return true

    case '/partial':
      res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '8' })
      res.write('abcd')
      return true

    case '/sized-error':
      res.writeHead(503, { 'content-type': 'text/plain', 'content-length': String(BODY.length) }).end(BODY)
      return true

    case '/chunked':
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.write(BODY.subarray(0, BODY.length / 2))
      res.end(BODY.subarray(BODY.length / 2))
      return true

    case '/head':
      res.writeHead(200, { 'content-length': String(1 * MiB) }).end()
      return true

    case '/drop':
      req.socket.destroy()
      return true

    case '/gzip-random':
      res
        .writeHead(200, {
          'content-encoding': 'gzip',
          'content-length': String(GZIPPED_RANDOM.length),
        })
        .end(GZIPPED_RANDOM)
      return true

    case '/gzip':
      res
        .writeHead(200, {
          'content-type': 'text/plain',
          'content-encoding': 'gzip',
          'content-length': String(GZIPPED.length),
        })
        .end(GZIPPED)
      return true

    default:
      return false
  }
}

let server: Server
let baseURL: string
const received: Received[] = []
const replies: Reply[] = []

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = []

    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      received.push({ method: req.method!, url: req.url!, headers: req.headers, body: Buffer.concat(chunks) })

      if (answerRoute(req, res)) {
        return
      }

      const reply = replies.shift() ?? OK
      const respond = (): void => {
        if (res.destroyed) {
          return
        }

        res.writeHead(reply.status, reply.headers)
        res.end(reply.body)
      }

      if (reply.closed) {
        res.on('close', () => reply.closed!(res.writableFinished))
      }

      reply.arrived?.()

      if (reply.hold) {
        void reply.hold.then(respond)
      } else {
        respond()
      }
    })
  })

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterAll(async () => {
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
})

beforeEach(() => {
  received.length = 0
  replies.length = 0
})

// Parses a recorded request as a server does: by the boundary its content-type names.
function partsOf(request: Received) {
  return new Response(request.body, { headers: { 'content-type': request.headers['content-type']! } }).formData()
}

function sha256(bytes: ArrayBuffer | Uint8Array): string {
  return createHash('sha256').update(new Uint8Array(bytes)).digest('hex')
}

@API('/documents')
class DocumentsAPI {
  @GET('/{id}')
  @Params([Param('id'), Signal()])
  get(_id: string, _signal?: AbortSignal): Promise<{ id: string }> {
    return noop()
  }

  @POST('/')
  @Multipart()
  @Params([Part('title'), Part('file')])
  upload(_title: string, _file: Blob): Promise<unknown> {
    return noop()
  }
}

@API('/documents')
class ReplaceDocumentsAPI {
  @PUT('/{id}')
  @Multipart()
  @Params([Param('id'), Part('title'), Part('file')])
  replace(_id: string, _title: string, _file: Blob): Promise<unknown> {
    return noop()
  }
}

@API('/documents')
class RetryDocumentsAPI {
  @PUT('/{id}')
  @Retry({ backoff: 1 * Millisecond })
  @Multipart()
  @Params([Param('id'), Part('title'), Part('file')])
  replace(_id: string, _title: string, _file: Blob): Promise<unknown> {
    return noop()
  }
}

// The body as the caller built it, converted by nothing: what reaches the transport is the caller's own FormData.
@API('/documents')
class RawDocumentsAPI {
  @PUT('/{id}')
  @UseRequestBodyConverter(RawRequestBodyConverter)
  @Params([Param('id'), Body()])
  replace!: (id: string, body: unknown) => Promise<unknown>
}

@API('/documents')
@ContentType('application/json')
class JSONByDefaultAPI {
  @POST('/')
  @Params([Body()])
  create(_body: unknown): Promise<unknown> {
    return noop()
  }
}

@API('/')
class LimitsAPI {
  @GET('/redirect')
  @UseResponseConverter(TextResponseConverter)
  redirect!: () => Promise<string>

  @GET('/loop')
  @UseResponseConverter(TextResponseConverter)
  loop!: () => Promise<string>

  @GET('/sized')
  @UseResponseConverter(TextResponseConverter)
  sized!: () => Promise<string>

  @GET('/chunked')
  @UseResponseConverter(TextResponseConverter)
  chunked!: () => Promise<string>

  @GET('/sized')
  @RawResponse()
  sizedRaw!: () => Promise<Response>

  @GET('/gzip-random')
  @RawResponse()
  gzipRandom!: () => Promise<Response>

  @GET('/odd-status')
  @RawResponse()
  oddStatus!: () => Promise<Response>

  @GET('/partial')
  @UseResponseConverter(TextResponseConverter)
  @Params([Signal()])
  partial!: (signal: AbortSignal) => Promise<string>

  @GET('/sized-error')
  @UseResponseConverter(TextResponseConverter)
  sizedError!: () => Promise<string>

  @HEAD('/head')
  @UseResponseConverter(TextResponseConverter)
  head!: () => Promise<string>

  @GET('/gzip')
  @UseResponseConverter(TextResponseConverter)
  gzip!: () => Promise<string>

  @GET('/sized')
  @UseResponseConverter(TextResponseConverter)
  @Params([Header('x-note')])
  note!: (note: string) => Promise<string>
}

function limitsClient(options: FetchTransportOptions): LimitsAPI {
  return newClient().baseURL(baseURL).transportFactory(new FetchTransportFactory(options)).build().create(LimitsAPI)
}

describe('FetchTransport options', () => {
  it('refuses a header value holding a line break before sending anything', async () => {
    const error = (await limitsClient({})
      .note('a\r\nX-Injected: 1')
      .catch((caught: unknown) => caught)) as ErrFetchyInvalidRequest

    expect(error).toBeInstanceOf(ErrFetchyInvalidRequest)
    expect(error.code).toBe('ERR_FETCHY_INVALID_REQUEST')
    expect(error.message).not.toContain('X-Injected')
    // The cause, the platform's own error, may name the header value: it stays out of JSON and of the error's keys.
    expect(JSON.stringify(error)).not.toContain('X-Injected')
    expect(Object.keys(error)).not.toContain('request')
    expect(Object.keys(error)).not.toContain('cause')
    expect(received).toEqual([])
  })

  // A wrapper that builds a Request before calling fetch throws where fetch would reject: the same check applies.
  it('refuses an invalid request a custom fetch throws on instead of rejecting', async () => {
    const api = limitsClient({
      fetch: (url, init) => {
        const built = new Request(url, init)
        return fetch(built)
      },
    })

    const error = await api.note('a\r\nX-Injected: 1').catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(ErrFetchyInvalidRequest)
    expect(received).toEqual([])
  })

  it('refuses a GET carrying a body before sending anything', async () => {
    const error = await new FetchTransport()
      .send(new FetchyRequest('GET', baseURL, '/sized', undefined, 'x'))
      .catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(ErrFetchyInvalidRequest)
    expect(received).toEqual([])
  })

  // A dropped connection fails fetch with a TypeError too. Telling it from an invalid request must not read the stream
  // body fetch has already read, or the failure would pass for one.
  it.each([
    [
      'a web ReadableStream',
      (): unknown =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('streamed'))
            controller.close()
          },
        }),
    ],
    ['a Node Readable', (): unknown => Readable.from([Buffer.from('streamed')])],
    [
      'an async generator',
      (): unknown =>
        (async function* () {
          yield new TextEncoder().encode('streamed')
        })(),
    ],
  ])(
    'leaves a connection dropped under %s body as the failure fetch gave, not an invalid request',
    async (_body, body) => {
      const error = await new FetchTransport()
        .send(new FetchyRequest('POST', baseURL, '/drop', undefined, body() as RequestInit['body']))
        .catch((caught: unknown) => caught)

      expect(error).toBeInstanceOf(TypeError)
      expect(received.map(request => request.url)).toEqual(['/drop'])
    },
  )

  it('refuses an invalid request a custom fetch cannot build, as it does through the global fetch', async () => {
    const urls: string[] = []
    const api = limitsClient({
      fetch: (url, init) => {
        urls.push(url)
        return fetch(url, init)
      },
    })

    const error = await api.note('a\r\nX-Injected: 1').catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(ErrFetchyInvalidRequest)
    expect(urls).toEqual([`${baseURL}/sized`])
    expect(received).toEqual([])
  })

  it('sends through a custom fetch with the init it was given', async () => {
    const sent: [string, RequestInit][] = []
    const api = limitsClient({
      fetch: (url, init) => {
        sent.push([url, init])
        return fetch(url, init)
      },
      init: { credentials: 'include', cache: 'no-store' },
    })

    await api.sized()

    expect(sent).toHaveLength(1)
    expect(sent[0][0]).toBe(`${baseURL}/sized`)
    expect(sent[0][1].method).toBe('GET')
    expect(sent[0][1].credentials).toBe('include')
    expect(sent[0][1].cache).toBe('no-store')
    expect(sent[0][1].signal).toBeInstanceOf(AbortSignal)
    expect(received).toHaveLength(1)
  })

  it.each([
    ['rejects with', (failure: TypeError) => (): Promise<Response> => Promise.reject(failure)],
    [
      'throws',
      (failure: TypeError) => (): Promise<Response> => {
        throw failure
      },
    ],
  ] as const)('fails a network error a custom fetch %s without a code as ErrFetchyNetwork', async (_how, fetchOf) => {
    const failure = new TypeError('Failed to fetch')
    const api = limitsClient({ fetch: fetchOf(failure) })

    const error = (await api.sized().catch((caught: unknown) => caught)) as ErrFetchyNetwork

    expect(error.constructor).toBe(ErrFetchyNetwork)
    expect(error.cause).toBe(failure)
    expect(error.transportCode).toBe(undefined)
  })

  it('leaves a network error with a code to the class its code names', async () => {
    const api = limitsClient({ fetch: () => Promise.reject(fetchFailure('ECONNREFUSED')) })

    const error = (await api.sized().catch((caught: unknown) => caught)) as ErrFetchyConnectionFailed

    expect(error.constructor).toBe(ErrFetchyConnectionFailed)
  })

  it('leaves a failure that is not a TypeError as a transport error', async () => {
    const api = limitsClient({ fetch: () => Promise.reject(new Error('proxy bug')) })

    const error = (await api.sized().catch((caught: unknown) => caught)) as ErrFetchyTransport

    expect(error.constructor).toBe(ErrFetchyTransport)
  })

  it('fails past 20 redirects with ErrFetchyNetwork', async () => {
    const error = (await limitsClient({})
      .loop()
      .catch((caught: unknown) => caught)) as ErrFetchyNetwork

    expect(error.constructor).toBe(ErrFetchyNetwork)
  })

  it("fails a redirect under init.redirect 'error' with ErrFetchyNetwork", async () => {
    const error = (await limitsClient({ init: { redirect: 'error' } })
      .redirect()
      .catch((caught: unknown) => caught)) as ErrFetchyNetwork

    expect(error.constructor).toBe(ErrFetchyNetwork)
  })

  it('looks the global fetch up on each send', async () => {
    const transport = new FetchTransport()
    const stubbed = new Response('stubbed')
    const stub = vi.fn(() => Promise.resolve(stubbed))

    vi.stubGlobal('fetch', stub)

    try {
      const response = await transport.send(new FetchyRequest('GET', baseURL, '/sized'))

      // Without maxResponseSize, the response is fetch's own, unwrapped.
      expect(response).toBe(stubbed)
      expect(await response.text()).toBe('stubbed')
      expect(stub).toHaveBeenCalledTimes(1)
    } finally {
      vi.unstubAllGlobals()
    }

    expect(received).toEqual([])
  })

  it("hands back a redirect response under init.redirect 'manual'", async () => {
    const error = (await limitsClient({ init: { redirect: 'manual' } })
      .redirect()
      .catch((caught: unknown) => caught)) as ErrFetchyHTTP

    expect(error).toBeInstanceOf(ErrFetchyHTTP)
    expect(error.status).toBe(302)
    expect(received.map(request => request.url)).toEqual(['/redirect'])
  })

  it('refuses a maxResponseSize that is not a whole number of bytes', () => {
    for (const maxResponseSize of [-1, 1.5, Number.NaN]) {
      expect(() => new FetchTransport({ maxResponseSize })).toThrow(ErrFetchyInvalidTransportOptions)
      expect(() => new FetchTransport({ maxResponseSize })).toThrow(
        expect.objectContaining({
          name: 'ErrFetchyInvalidTransportOptions',
          code: 'ERR_FETCHY_INVALID_TRANSPORT_OPTIONS',
        }),
      )
    }
  })
})

describe('FetchTransport maxResponseSize', () => {
  // A raw response is handed back unread: only a refusal before the body is read can fail the call itself.
  it('refuses a body larger than maxResponseSize, before reading it when content-length says so', async () => {
    const error = await limitsClient({ maxResponseSize: 1 * KiB })
      .sizedRaw()
      .catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(ErrFetchyResponseTooLarge)
    expect((error as ErrFetchyResponseTooLarge).code).toBe('ERR_FETCHY_RESPONSE_TOO_LARGE')
    expect((error as ErrFetchyResponseTooLarge).message).toContain(
      "Raise the transport's maxResponseSize, such as 10 * MiB",
    )
  })

  it('refuses a body that grows past maxResponseSize while it is read', async () => {
    const error = await limitsClient({ maxResponseSize: 1 * KiB })
      .chunked()
      .catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(ErrFetchyResponseTooLarge)
  })

  // The status decides what the call does: an error status is retried or reported as one, whatever its body.
  it('reports an error status whose content-length is past maxResponseSize as ErrFetchyHTTP', async () => {
    const error = await limitsClient({ maxResponseSize: 1 * KiB })
      .sizedError()
      .catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(ErrFetchyHTTP)
    expect((error as ErrFetchyHTTP).status).toBe(503)
    // The body was counted: past the limit, its read failed, which leaves the error without one.
    expect((error as ErrFetchyHTTP).body).toBe(undefined)
  })

  // HTTP's final statuses end at 599: a server must not sidestep the limit with another one.
  it('refuses a response whose status is outside 200 to 599 as invalid when maxResponseSize is set', async () => {
    const error = await limitsClient({ maxResponseSize: 1 * KiB })
      .oddStatus()
      .catch((caught: unknown) => caught)

    expect((error as Error).constructor).toBe(ErrFetchyInvalidResponse)
    expect((error as ErrFetchyInvalidResponse).code).toBe('ERR_FETCHY_INVALID_RESPONSE')
  })

  it('rejects with the reason of a call aborted while a counted body is read', async () => {
    const arrived = Promise.withResolvers<void>()
    const api = newClient()
      .baseURL(baseURL)
      .transportFactory(new FetchTransportFactory({ maxResponseSize: 1 * KiB }))
      .addInterceptor(async chain => {
        const response = await chain.proceed(chain.request())
        arrived.resolve()
        return response
      })
      .build()
      .create(LimitsAPI)
    const controller = new AbortController()
    const reason = new Error('stop reading')

    const rejection = expect(api.partial(controller.signal)).rejects.toBe(reason)
    await arrived.promise
    controller.abort(reason)

    await rejection
  })

  it('reads a body of exactly maxResponseSize whole', async () => {
    expect(await limitsClient({ maxResponseSize: 2 * KiB }).sized()).toBe('a'.repeat(2 * KiB))
    expect(await limitsClient({ maxResponseSize: 2 * KiB }).chunked()).toBe('a'.repeat(2 * KiB))
  })

  it('does not refuse a HEAD response that announces a large content-length', async () => {
    expect(await limitsClient({ maxResponseSize: 1 * KiB }).head()).toBe('')
  })

  // content-length counts the encoded bytes: past the limit, it says nothing of a decoded body within it.
  it('reads whole an encoded body whose content-length is past maxResponseSize but whose decoded bytes are not', async () => {
    const response = await limitsClient({ maxResponseSize: 1 * KiB }).gzipRandom()

    expect(Number(response.headers.get('content-length'))).toBeGreaterThan(1 * KiB)
    expect((await response.arrayBuffer()).byteLength).toBe(1 * KiB)
  })

  it('counts the bytes after decoding', async () => {
    expect(GZIPPED.length).toBeLessThan(1 * KiB)

    const error = await limitsClient({ maxResponseSize: 1 * KiB })
      .gzip()
      .catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(ErrFetchyResponseTooLarge)
  })
})

describe('FetchTransport on a call in flight', () => {
  // The signal aborts after the server has the request and before it answers: the call ends with the signal's reason, and
  // the connection does not stay open for a response nobody reads.
  it('rejects with the reason of a call aborted in flight, and closes the connection', async () => {
    const { promise: held, resolve: release } = Promise.withResolvers<void>()
    const arrived = Promise.withResolvers<void>()
    const closed = Promise.withResolvers<boolean>()
    replies.push({ ...OK, hold: held, arrived: arrived.resolve, closed: closed.resolve })
    const api = newClient().baseURL(baseURL).build().create(DocumentsAPI)
    const controller = new AbortController()
    const reason = new Error('navigated away')
    const outcome = api.get('1', controller.signal).then(
      () => undefined,
      (caught: unknown) => caught,
    )

    try {
      await arrived.promise
      controller.abort(reason)

      expect(await outcome).toBe(reason)
      expect(await closed.promise).toBe(false)
    } finally {
      release()
    }

    expect(received).toHaveLength(1)
  })
})

describe('FetchTransport on a redirected multipart upload', () => {
  // fetch follows a 307 or a 308 by sending the same request again, body included, at the Location. The transport
  // encodes the parts once, so both requests carry the same bytes under the same boundary.
  it.each([307, 308])(
    'replays a multipart PUT at the Location of a %i with the same parts under the same boundary',
    async status => {
      const bytes = randomBytes(256 * 1024)
      replies.push({ status, headers: { location: '/moved/1' } }, OK)
      const api = newClient().baseURL(baseURL).build().create(ReplaceDocumentsAPI)

      await api.replace('1', 'Q3 report', new File([bytes], 'report.bin', { type: 'application/octet-stream' }))

      expect(received.map(request => [request.method, request.url])).toEqual([
        ['PUT', '/documents/1'],
        ['PUT', '/moved/1'],
      ])

      for (const request of received) {
        expect(request.headers['content-type']).toMatch(/^multipart\/form-data; boundary=/)
        expect(Number(request.headers['content-length'])).toBe(request.body.length)

        const parts = await partsOf(request)
        const file = parts.get('file') as File

        expect([...parts.keys()]).toEqual(['title', 'file'])
        expect(parts.get('title')).toBe('Q3 report')
        expect(file.name).toBe('report.bin')
        expect(sha256(await file.arrayBuffer())).toBe(sha256(bytes))
      }

      expect(received[1].headers['content-type']).toBe(received[0].headers['content-type'])
      expect(received[1].body.equals(received[0].body)).toBe(true)
    },
  )
})

describe('FetchTransport on a FormData', () => {
  // As fetch does, a File named '' gets no filename, and a server reads the part as a field holding the file's text.
  it("sends a File named '' as a text part", async () => {
    const form = new OtherFormData()
    form.append('note', new File(['hello'], '', { type: 'text/plain' }))
    const api = newClient().baseURL(baseURL).build().create(RawDocumentsAPI)

    await api.replace('1', form)

    expect((await partsOf(received[0])).get('note')).toBe('hello')
  })

  // A copy would hold a Blob of another implementation as the text "[object Blob]", which a server stores without
  // complaint. The message tells the caller how to copy it into a global Blob.
  it('rejects a Blob of another implementation, telling the caller to copy it into a global Blob, and sends nothing', async () => {
    const form = new OtherFormData()
    form.append('file', new OtherBlob())
    const api = newClient().baseURL(baseURL).build().create(RawDocumentsAPI)

    const error = await api.replace('1', form).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(ErrFetchyInvalidMultipartBody)
    const lines = (error as Error).message.split('\n')

    expect(lines[0]).toBe(
      'Cannot add part "file" to the multipart body: it is a Blob of another implementation, which would be sent as the text "[object Blob]"',
    )
    expect(lines.slice(1, 3)).toEqual([
      'Possible Solutions:',
      '  - Copy it into a global Blob: new Blob([await part.arrayBuffer()], { type: part.type })',
    ])
    expect(received).toEqual([])
  })
})

// Bun and the browsers have a fetch that is not undici's, and it encodes a FormData itself. The transport detects the
// runtime when it loads, so this suite loads a copy of fetchy that finds no undici.
describe("FetchTransport where fetch is not undici's", () => {
  const undici = Object.getOwnPropertyDescriptor(process.versions, 'undici')!
  let fresh: typeof Fetchy
  let api: { replace(id: string, body: unknown): Promise<unknown> }

  beforeAll(async () => {
    delete (process.versions as Record<string, string | undefined>).undici
    vi.resetModules()
    fresh = await import('../index.js')

    @fresh.API('/documents')
    class FreshDocumentsAPI {
      @fresh.PUT('/{id}')
      @fresh.UseRequestBodyConverter(fresh.RawRequestBodyConverter)
      @fresh.Params([fresh.Param('id'), fresh.Body()])
      replace!: (id: string, body: unknown) => Promise<unknown>
    }

    api = fresh.newClient().baseURL(baseURL).build().create(FreshDocumentsAPI)
  })

  afterAll(() => {
    Object.defineProperty(process.versions, 'undici', undici)
    vi.resetModules()
  })

  // fetch encodes a FormData of its own class only, and sends one of any other as the text "[object FormData]".
  it('sends every part of a FormData of another implementation', async () => {
    const form = new OtherFormData()
    form.append('title', 'Q3 report')
    form.append('file', new File(['%PDF-1.7'], 'report.pdf', { type: 'application/pdf' }))

    await api.replace('1', form)

    const parts = await partsOf(received[0])
    const file = parts.get('file') as File

    expect(parts.get('title')).toBe('Q3 report')
    expect(file.name).toBe('report.pdf')
    expect(await file.text()).toBe('%PDF-1.7')
  })

  it('sends every part of a global FormData', async () => {
    const form = new FormData()
    form.append('title', 'Q3 report')
    form.append('file', new File(['%PDF-1.7'], 'report.pdf', { type: 'application/pdf' }))

    await api.replace('1', form)

    const parts = await partsOf(received[0])

    expect(parts.get('title')).toBe('Q3 report')
    expect(await (parts.get('file') as File).text()).toBe('%PDF-1.7')
  })

  // A copy would hold the number as the text "42" and a Blob of another implementation as "[object Blob]".
  it.each([
    [
      'a number',
      42,
      'Cannot add part "file" to the multipart body: expected a string, number, boolean, bigint, Blob or File, got number',
    ],
    [
      'a Blob of another implementation',
      new OtherBlob(),
      'Cannot add part "file" to the multipart body: it is a Blob of another implementation, which would be sent as the text "[object Blob]"',
    ],
  ])('rejects a part that is %s, and sends nothing', async (_label, part, firstLine) => {
    const form = new OtherFormData()
    form.append('file', part)

    const error = await api.replace('1', form).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(fresh.ErrFetchyInvalidMultipartBody)
    expect((error as Error).message.split('\n')[0]).toBe(firstLine)
    expect(received).toEqual([])
  })
})

describe('FetchTransport', () => {
  it('sends through fetch when the builder names no transport', async () => {
    replies.push({ status: 200, headers: { 'content-type': 'application/json' }, body: '{"id":"1"}' })
    const api = newClient().baseURL(baseURL).build().create(DocumentsAPI)

    await expect(api.get('1')).resolves.toEqual({ id: '1' })
    expect(received[0].url).toBe('/documents/1')
  })

  it('rejects with the reason of an aborted call', async () => {
    const api = newClient().baseURL(baseURL).build().create(DocumentsAPI)
    const reason = new Error('navigated away')

    await expect(api.get('1', AbortSignal.abort(reason))).rejects.toBe(reason)
  })
})

describe('FetchTransport on a multipart upload', () => {
  let dir: string

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'fetchy-upload-'))
  })

  afterAll(() => rm(dir, { recursive: true, force: true }))

  // A file from disk is the usual upload, and fetchy hands it on untouched: every byte arrives, under its name.
  it('delivers a file-backed Blob byte for byte', async () => {
    const bytes = randomBytes(3 * 1024 * 1024)
    const path = join(dir, 'report.bin')
    await writeFile(path, bytes)
    const file = new File([await openAsBlob(path)], 'report.bin', { type: 'application/octet-stream' })
    const api = newClient().baseURL(baseURL).build().create(DocumentsAPI)

    await api.upload('Q3 report', file)

    const parts = await partsOf(received[0])
    const sent = parts.get('file') as File

    expect(Number(received[0].headers['content-length'])).toBe(received[0].body.length)
    expect(parts.get('title')).toBe('Q3 report')
    expect(sent.name).toBe('report.bin')
    expect(sha256(await sent.arrayBuffer())).toBe(sha256(bytes))
  })

  // An interceptor that labels every request JSON is common, and fetch would keep its label over the boundary. No length
  // set before the parts are encoded is theirs either, and fetch sends the one it is given: too short, the call never
  // ends.
  it('replaces the content-type and content-length an interceptor set on a FormData', async () => {
    const api = newClient()
      .baseURL(baseURL)
      .addInterceptor(chain => {
        const request = chain.request()
        request.headers.set('content-type', 'application/json')
        request.headers.set('content-length', '2')
        return chain.proceed(request)
      })
      .build()
      .create(DocumentsAPI)

    await api.upload('Q3 report', new File(['%PDF-1.7'], 'report.pdf', { type: 'application/pdf' }))

    expect(received[0].headers['content-type']).toMatch(/^multipart\/form-data; boundary=/)
    expect(Number(received[0].headers['content-length'])).toBe(received[0].body.length)
    expect((await partsOf(received[0])).get('title')).toBe('Q3 report')
  })

  // Node's fetch encodes a FormData of its own class only, and sent undici's as the text "[object FormData]". Copied
  // part by part into one fetch encodes, every part arrives.
  it('sends every part of a FormData of another implementation', async () => {
    const form = new OtherFormData()
    form.append('title', 'Q3 report')
    form.append('file', new File(['%PDF-1.7'], 'report.pdf', { type: 'application/pdf' }))
    const api = newClient().baseURL(baseURL).build().create(RawDocumentsAPI)

    await api.replace('1', form)

    const parts = await partsOf(received[0])
    const file = parts.get('file') as File

    expect(parts.get('title')).toBe('Q3 report')
    expect(file.name).toBe('report.pdf')
    expect(file.type).toBe('application/pdf')
    expect(await file.text()).toBe('%PDF-1.7')
  })

  // A copy holds a File of another implementation as the text "[object File]", which a server stores without complaint.
  it('rejects a FormData of another implementation holding a File of another, and sends nothing', async () => {
    const form = new OtherFormData()
    form.append('file', new OtherFile('report.pdf'))
    const api = newClient().baseURL(baseURL).build().create(RawDocumentsAPI)

    const error = await api.replace('1', form).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(ErrFetchyInvalidMultipartBody)
    expect((error as Error).message.split('\n')[0]).toBe(
      'Cannot add part "file" to the multipart body: it is a File of another implementation, which would be sent as the text "[object File]"',
    )
    expect(received).toEqual([])
  })

  // FormData names a Blob that is not a File "blob", and a server reads the part as a file by that name. Without one, the
  // part would read as a field.
  it('names a bare Blob of a FormData of another implementation "blob"', async () => {
    const form = new OtherFormData()
    form.append('file', new Blob(['%PDF-1.7'], { type: 'application/pdf' }))
    const api = newClient().baseURL(baseURL).build().create(RawDocumentsAPI)

    await api.replace('1', form)

    const file = (await partsOf(received[0])).get('file') as File

    expect(file.name).toBe('blob')
    expect(await file.text()).toBe('%PDF-1.7')
  })

  // A file may make its bytes as it is read, as a generated upload does: what goes out is what its own stream gives,
  // not the bytes it was built with.
  it('sends a file that makes its own bytes by its own stream', async () => {
    const file = Object.defineProperties(new File([], 'generated.txt', { type: 'text/plain' }), {
      size: { value: 'generated'.length },
      stream: { value: () => new Blob(['generated']).stream() },
    }) as File
    const api = newClient().baseURL(baseURL).build().create(DocumentsAPI)

    await api.upload('Q3 report', file)

    expect(await ((await partsOf(received[0])).get('file') as File).text()).toBe('generated')
  })

  // A file deleted or changed after it was opened cannot be read. Node's fetch left such a call pending forever and the
  // error unhandled, which ends a Node process.
  it('rejects when a file part cannot be read, and leaves no rejection unhandled', async () => {
    const path = join(dir, 'removed.bin')
    await writeFile(path, randomBytes(1024))
    const blob = await openAsBlob(path)
    await unlink(path)
    const api = newClient().baseURL(baseURL).build().create(DocumentsAPI)
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)

    try {
      await expect(api.upload('Q3 report', new File([blob], 'removed.bin'))).rejects.toMatchObject({
        name: 'ErrFetchyNetwork',
        cause: { name: 'TypeError', cause: { name: 'NotReadableError' } },
      })
      await new Promise(resolve => setImmediate(resolve))

      expect(unhandled).not.toHaveBeenCalled()
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })

  it('sends a FormData a server can parse though the class declares JSON', async () => {
    const api = newClient().baseURL(baseURL).build().create(JSONByDefaultAPI)
    const form = new FormData()
    form.append('title', 'Q3 report')

    await api.create(form)

    expect((await partsOf(received[0])).get('title')).toBe('Q3 report')
  })

  // The parts are read again for each attempt: the retry sends the whole file, not what is left of it.
  it('resends every part on a retried PUT', async () => {
    const bytes = randomBytes(256 * 1024)
    replies.push({ status: 503 }, OK)
    const api = newClient().baseURL(baseURL).addInterceptor(RetryInterceptor.INSTANCE).build().create(RetryDocumentsAPI)

    await api.replace('1', 'Q3 report', new File([bytes], 'report.bin'))

    expect(received).toHaveLength(2)

    for (const attempt of received) {
      const parts = await partsOf(attempt)

      expect(parts.get('title')).toBe('Q3 report')
      expect(sha256(await (parts.get('file') as File).arrayBuffer())).toBe(sha256(bytes))
    }
  })

  it('resends every part on an authentication follow-up', async () => {
    const bytes = randomBytes(256 * 1024)
    replies.push({ status: 401, headers: { 'www-authenticate': 'Bearer' } }, OK)
    const authenticator: Authenticator = {
      authenticate(request) {
        const next = request.clone()
        next.headers.set('authorization', 'Bearer token')
        return Promise.resolve(next)
      },
    }
    const api = newClient().baseURL(baseURL).authenticator(authenticator).build().create(DocumentsAPI)

    await api.upload('Q3 report', new File([bytes], 'report.bin'))

    expect(received).toHaveLength(2)
    expect(received[1].headers.authorization).toBe('Bearer token')

    for (const attempt of received) {
      expect(sha256(await ((await partsOf(attempt)).get('file') as File).arrayBuffer())).toBe(sha256(bytes))
    }
  })
})
