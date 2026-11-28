import { ErrFetchyHTTP, FetchyRequest } from '@caffeinejs/fetchy'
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
