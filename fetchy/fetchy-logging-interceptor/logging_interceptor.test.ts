import { ErrFetchyHTTP, FetchyHeaders, FetchyRequest } from '@caffeinejs/fetchy'
import { describe, expect, it } from 'vitest'

import { fakeChain } from './_tests/fake_chain.js'
import { Level } from './level.js'
import type { Logger } from './logger.js'
import { LoggingInterceptor } from './logging_interceptor.js'

class SpyLogger implements Logger {
  readonly lines: string[] = []

  info(message: string): void {
    this.lines.push(message)
  }

  error(message: string): void {
    this.lines.push(message)
  }
}

const STATUS_LINE = '<-- 400 Bad Request http://example.test/token'

// A call that fails with a headerless 400 whose body the response converter read into `body`. Returns what is logged
// from its status line up to its timing line: the status, the body, the end line.
async function failWith(body: unknown): Promise<string[]> {
  const logger = new SpyLogger()
  const interceptor = new LoggingInterceptor({ level: Level.BODY, logger })
  const request = new FetchyRequest('POST', 'http://example.test', '/token')
  const error = new ErrFetchyHTTP(request, new Response(null, { status: 400, statusText: 'Bad Request' }), body)

  await expect(interceptor.intercept(fakeChain(request, () => Promise.reject(error)))).rejects.toBe(error)

  const start = logger.lines.indexOf(STATUS_LINE)
  const took = logger.lines.findIndex(line => line.startsWith('Took: '))

  return logger.lines.slice(start, took)
}

// A GET of a URL whose query carries a credential, logged at Level.BASIC. Returns what was logged.
async function call(
  init: { queryString?: boolean },
  respond: (request: FetchyRequest) => Promise<Response>,
): Promise<string[]> {
  const logger = new SpyLogger()
  const interceptor = new LoggingInterceptor({ level: Level.BASIC, logger, ...init })
  const request = new FetchyRequest('GET', 'http://example.test', '/token?code=secret&state=xyz')

  await interceptor.intercept(fakeChain(request, () => respond(request))).catch(() => undefined)

  return logger.lines
}

const ok = (): Promise<Response> => Promise.resolve(new Response(null, { status: 200, statusText: 'OK' }))

const badRequest = (request: FetchyRequest): Promise<Response> =>
  Promise.reject(new ErrFetchyHTTP(request, new Response(null, { status: 400, statusText: 'Bad Request' }), null))

describe('LoggingInterceptor on a failed call at Level.BODY', () => {
  // A converter that reads text hands the body on as a string. Written as JSON, it would print in quotes and escapes.
  it('logs a string body as the server wrote it', async () => {
    const lines = await failWith('invalid_grant: the "code" expired')

    expect(lines).toEqual([STATUS_LINE, 'invalid_grant: the "code" expired', '<-- END HTTP'])
  })

  // No body is not an empty one: nothing stands between the status and the end line.
  it.each([
    ['null', null],
    ['undefined', undefined],
  ])('ends a %s body with the end line alone', async (_label, body) => {
    const lines = await failWith(body)

    expect(lines).toEqual([STATUS_LINE, '<-- END HTTP'])
  })
})

describe('LoggingInterceptor and the query string', () => {
  it('leaves the query, which may carry a credential, off the request and response lines by default', async () => {
    const lines = await call({}, ok)

    expect(lines).toContain('--> GET http://example.test/token')
    expect(lines).toContain('<-- 200 OK http://example.test/token')
    expect(lines.some(line => line.includes('code=secret'))).toBe(false)
  })

  it('leaves the query off the status line of an ErrFetchyHTTP by default', async () => {
    const lines = await call({}, badRequest)

    expect(lines).toContain(STATUS_LINE)
    expect(lines.some(line => line.includes('code=secret'))).toBe(false)
  })

  it('logs the full URL, query included, when queryString opts in', async () => {
    const lines = await call({ queryString: true }, ok)

    expect(lines).toContain('--> GET http://example.test/token?code=secret&state=xyz')
    expect(lines).toContain('<-- 200 OK http://example.test/token?code=secret&state=xyz')
  })

  it('logs the full URL, query included, on the status line of an ErrFetchyHTTP when queryString opts in', async () => {
    const lines = await call({ queryString: true }, badRequest)

    expect(lines).toContain('<-- 400 Bad Request http://example.test/token?code=secret&state=xyz')
  })
})

describe('LoggingInterceptor and request headers', () => {
  it('redacts a header named in headersToRedact in any case', async () => {
    const logger = new SpyLogger()
    const interceptor = new LoggingInterceptor({
      level: Level.HEADERS,
      logger,
      headersToRedact: new Set(['Authorization']),
    })
    const headers = new FetchyHeaders({ authorization: 'Bearer s3cr3t' })

    await interceptor.intercept(fakeChain(new FetchyRequest('GET', 'http://example.test', '/users', headers), ok))

    expect(logger.lines.filter(line => /^authorization:/i.test(line))).toEqual(['authorization: ***'])
  })

  it('redacts the content-type of a request with a body, like any header', async () => {
    const logger = new SpyLogger()
    const interceptor = new LoggingInterceptor({ level: Level.HEADERS, logger })
    interceptor.redactHeader('content-type')
    const headers = new FetchyHeaders({ 'content-type': 'application/json' })

    await interceptor.intercept(
      fakeChain(new FetchyRequest('POST', 'http://example.test', '/users', headers, '{}'), ok),
    )

    expect(logger.lines.filter(line => /^content-type:/i.test(line))).toEqual(['content-type: ***'])
  })
})

describe('LoggingInterceptor and a request body at Level.BODY', () => {
  async function* chunks(): AsyncGenerator<Uint8Array> {
    yield new Uint8Array([1])
  }

  it.each<[string, RequestInit['body']]>([
    ['a ReadableStream', new ReadableStream()],
    ['an async iterable', chunks() as unknown as RequestInit['body']],
    ['an ArrayBuffer', new ArrayBuffer(4)],
    ['a Blob', new Blob(['a'])],
    ['a FormData', new FormData()],
  ])('ends a request with %s without printing it', async (_label, body) => {
    const logger = new SpyLogger()
    const interceptor = new LoggingInterceptor({ level: Level.BODY, logger })
    const headers = new FetchyHeaders({ 'content-type': 'text/plain' })

    await interceptor.intercept(
      fakeChain(new FetchyRequest('POST', 'http://example.test', '/upload', headers, body), ok),
    )

    const response = logger.lines.findIndex(line => line.startsWith('<-- '))

    expect(logger.lines.slice(0, response)).toEqual([
      '--> POST http://example.test/upload',
      'content-type: text/plain',
      '--> END POST (body omitted)',
    ])
  })
})

describe('LoggingInterceptor and what a content-type says at Level.BODY', () => {
  it.each([
    ['one content-type', 'text/event-stream; charset=utf-8'],
    ['a content-type sent twice, which Headers joins', 'text/event-stream, text/event-stream'],
    ['another content-type sent ahead of its own', 'text/plain, text/event-stream'],
    ['an escaped quote in a parameter ahead of its own', 'text/plain; note="a\\"b", text/event-stream; note="c"'],
    ['a comma in a quoted parameter', 'text/plain; note="a,b"'],
    ['a JSON text sequence', 'application/json-seq'],
    ['JSON lines', 'application/jsonl'],
    ['a stream of JSON values', 'application/stream+json'],
  ])('hands a stream with %s on unread, since it may never end', async (_label, contentType) => {
    const logger = new SpyLogger()
    const interceptor = new LoggingInterceptor({ level: Level.BODY, logger })
    const events = new ReadableStream<Uint8Array>({
      start: controller => controller.enqueue(new TextEncoder().encode('data: 1\n\n')),
    })
    const response = new Response(events, { headers: { 'content-type': contentType } })

    const handed = await interceptor.intercept(
      fakeChain(new FetchyRequest('GET', 'http://example.test', '/events'), () => Promise.resolve(response)),
    )

    expect(handed).toBe(response)
    expect(response.bodyUsed).toBe(false)
    expect(logger.lines).toContain('<-- END HTTP (body omitted)')
    await response.body!.cancel()
  })

  it('omits a body whose content-type was sent twice, since it may be of either type', async () => {
    const logger = new SpyLogger()
    const interceptor = new LoggingInterceptor({ level: Level.BODY, logger })
    const response = new Response('{"id":"1"}', { headers: { 'content-type': 'text/plain, application/json' } })

    const handed = await interceptor.intercept(
      fakeChain(new FetchyRequest('GET', 'http://example.test', '/users/1'), () => Promise.resolve(response)),
    )

    expect(handed).toBe(response)
    expect(logger.lines).toContain('<-- END HTTP (body omitted)')
  })

  it('logs a JSON body whose content-type only names an event stream in a parameter', async () => {
    const logger = new SpyLogger()
    const interceptor = new LoggingInterceptor({ level: Level.BODY, logger })
    const contentType = 'application/ld+json; profile="https://example.test/text/event-stream"'
    const response = new Response('{"id":"1"}', { headers: { 'content-type': contentType } })

    await interceptor.intercept(
      fakeChain(new FetchyRequest('GET', 'http://example.test', '/users/1'), () => Promise.resolve(response)),
    )

    expect(logger.lines).toContain('{"id":"1"}')
  })
})

describe('LoggingInterceptor and the response it hands on at Level.BODY', () => {
  it.each([
    ['Latin-1 text', 'text/plain; charset=iso-8859-1', [0xe9, 0x61]],
    ['text led by a byte order mark', 'text/plain; charset=utf-8', [0xef, 0xbb, 0xbf, 0x61]],
  ])('hands on the bytes of %s as the server sent them', async (_label, contentType, bytes) => {
    const logger = new SpyLogger()
    const interceptor = new LoggingInterceptor({ level: Level.BODY, logger })
    const response = new Response(new Uint8Array(bytes), { headers: { 'content-type': contentType } })

    const handed = await interceptor.intercept(
      fakeChain(new FetchyRequest('GET', 'http://example.test', '/report'), () => Promise.resolve(response)),
    )

    expect([...new Uint8Array(await handed.arrayBuffer())]).toEqual(bytes)
    expect(logger.lines).toContain(`<-- END HTTP (${bytes.length}-byte body)`)
  })

  it.each([199, 600])('hands a response with status %i on unread, since no new one can carry it', async status => {
    const logger = new SpyLogger()
    const interceptor = new LoggingInterceptor({ level: Level.BODY, logger })
    const response = Object.defineProperty(
      new Response('denied', { headers: { 'content-type': 'text/plain' } }),
      'status',
      { value: status },
    )

    const handed = await interceptor.intercept(
      fakeChain(new FetchyRequest('GET', 'http://example.test', '/users'), () => Promise.resolve(response)),
    )

    expect(handed).toBe(response)
    expect(response.bodyUsed).toBe(false)
    expect(logger.lines).toContain('<-- END HTTP (body omitted)')
  })
})
