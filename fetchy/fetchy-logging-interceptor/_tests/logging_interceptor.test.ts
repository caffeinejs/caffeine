import { format } from 'node:util'

import { type Chain, ErrFetchyHTTP, FetchyHeaders, FetchyRequest } from '@caffeinejs/fetchy'
import pino from 'pino'
import { describe, expect, it, vi } from 'vitest'

import { ErrFetchyLoggingInvalidRedactHeaderArgs } from '../errors.js'
import { ConsoleLogger } from '../index.js'
import { Level } from '../level.js'
import type { Logger } from '../logger.js'
import { LoggingInterceptor } from '../logging_interceptor.js'
import { PinoLogger } from '../pino/index.js'
import { fakeChain } from './fake_chain.js'

class SpyLogger implements Logger {
  readonly lines: string[] = []
  called = false

  info(message: string): void {
    this.called = true
    this.lines.push(message)
  }

  error(message: string): void {
    this.called = true
    this.lines.push(message)
  }
}

const ORIGIN = 'http://example.test'

interface LogLine {
  level: number
  msg: string
  err?: { type: string; message: string; stack: string; code?: string }
}

// A pino destination that keeps every line pino writes to it, parsed. pino writes to it synchronously.
function sink(): { lines: LogLine[]; destination: { write(line: string): void } } {
  const lines: LogLine[] = []

  return { lines, destination: { write: line => void lines.push(JSON.parse(line) as LogLine) } }
}

function jsonResponse(body: unknown, status = 200, statusText = 'OK'): Response {
  return new Response(JSON.stringify(body), { status, statusText, headers: { 'content-type': 'application/json' } })
}

// What a token endpoint answers a refresh it refuses, as the ErrFetchyHTTP a call made inside an interceptor rejects
// with: a 400 with a body and a session cookie.
function refusedRefresh(body: unknown = { error: 'invalid_grant' }): { error: ErrFetchyHTTP; chain: Chain } {
  const request = new FetchyRequest('POST', ORIGIN, '/token')
  const response = new Response(null, {
    status: 400,
    statusText: 'Bad Request',
    headers: { 'set-cookie': 'session=s3cr3t' },
  })
  const error = new ErrFetchyHTTP(request, response, body)

  return { error, chain: fakeChain(request, () => Promise.reject(error)) }
}

// Everything the console is handed, one string per call, as the console would print it.
function capturingConsole(): { lines: string[]; restore: () => void } {
  const lines: string[] = []
  const print = (...args: unknown[]): void => void lines.push(format(...args))
  const info = vi.spyOn(console, 'info').mockImplementation(print)
  const error = vi.spyOn(console, 'error').mockImplementation(print)

  return {
    lines,
    restore: () => {
      info.mockRestore()
      error.mockRestore()
    },
  }
}

describe('LoggingInterceptor', () => {
  // Given no logger of its own, an interceptor writes to the console, which needs nothing installed and starts nothing.
  it('LoggingInterceptor.DEFAULT writes through the console and passes the response through', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    const request = new FetchyRequest('GET', ORIGIN, '/users/1')
    const chain = fakeChain(request, () => Promise.resolve(jsonResponse({ id: '1' })))

    try {
      const response = await LoggingInterceptor.DEFAULT.intercept(chain)

      expect(response.status).toBe(200)
      expect(info).toHaveBeenCalledWith('--> GET http://example.test/users/1')
    } finally {
      info.mockRestore()
    }
  })

  it('logs request/response headers and body at Level.BODY', async () => {
    const logger = new SpyLogger()
    const interceptor = new LoggingInterceptor({ level: Level.BODY, logger })
    const request = new FetchyRequest(
      'POST',
      ORIGIN,
      '/users',
      new FetchyHeaders({ 'content-type': 'application/json' }),
      JSON.stringify({ name: 'Ada' }),
    )
    const chain = fakeChain(request, () => Promise.resolve(jsonResponse({ id: '1', name: 'Ada' })))

    await interceptor.intercept(chain)

    expect(logger.lines).toContain('--> POST http://example.test/users')
    expect(logger.lines.some(line => line.includes('content-type: application/json'))).toBe(true)
    expect(logger.lines).toContain(JSON.stringify({ name: 'Ada' }))
    expect(logger.lines).toContain(JSON.stringify({ id: '1', name: 'Ada' }))
    expect(logger.lines.some(line => line.startsWith('Took: '))).toBe(true)
    expect(logger.lines.some(line => line.startsWith('Body Size: '))).toBe(true)
  })

  // Logging reads the body, and the response converter after it has to read it again.
  it('leaves the response body readable after logging it at Level.BODY', async () => {
    const interceptor = new LoggingInterceptor({ level: Level.BODY, logger: new SpyLogger() })
    const chain = fakeChain(new FetchyRequest('GET', ORIGIN, '/users/1'), () =>
      Promise.resolve(jsonResponse({ id: '1' }, 201, 'Created')),
    )

    const response = await interceptor.intercept(chain)

    expect(response.status).toBe(201)
    expect(response.statusText).toBe('Created')
    expect(await response.json()).toEqual({ id: '1' })
  })

  it('does not log anything at Level.NONE', async () => {
    const logger = new SpyLogger()
    const interceptor = new LoggingInterceptor({ level: Level.NONE, logger })
    const request = new FetchyRequest('GET', ORIGIN, '/users/1')
    const chain = fakeChain(request, () => Promise.resolve(jsonResponse({ id: '1' })))

    const response = await interceptor.intercept(chain)

    expect(logger.called).toBe(false)
    expect(response.status).toBe(200)
  })

  it('redacts a registered header value, case-insensitively', async () => {
    const logger = new SpyLogger()
    const interceptor = new LoggingInterceptor({ level: Level.HEADERS, logger })
    interceptor.redactHeader('Authorization')

    const request = new FetchyRequest(
      'GET',
      ORIGIN,
      '/users',
      new FetchyHeaders({ authorization: 'super-secret-value' }),
    )
    const chain = fakeChain(request, () => Promise.resolve(jsonResponse({ id: '1' })))

    await interceptor.intercept(chain)

    expect(logger.lines.some(line => line.includes('super-secret-value'))).toBe(false)
    expect(logger.lines).toContain('authorization: ***')
  })

  it('throws ErrFetchyLoggingInvalidRedactHeaderArgs when redactHeader is called with no names', () => {
    const interceptor = new LoggingInterceptor()

    expect(() => interceptor.redactHeader()).toThrow(ErrFetchyLoggingInvalidRedactHeaderArgs)
  })

  it('logs the status and redacted headers on an ErrFetchyHTTP failure, then re-throws', async () => {
    const logger = new SpyLogger()
    const interceptor = new LoggingInterceptor({ level: Level.HEADERS, logger })
    interceptor.redactHeader('x-secret')

    const request = new FetchyRequest('GET', ORIGIN, '/nowhere')
    const errorResponse = new Response(null, {
      status: 404,
      statusText: 'Not Found',
      headers: { 'x-secret': 'super-secret-value' },
    })
    const chain = fakeChain(request, () => Promise.reject(new ErrFetchyHTTP(request, errorResponse, null)))

    await expect(interceptor.intercept(chain)).rejects.toBeInstanceOf(ErrFetchyHTTP)

    expect(logger.lines.some(line => line.includes('404'))).toBe(true)
    expect(logger.lines).toContain('x-secret: ***')
    expect(logger.lines.some(line => line.startsWith('Took: '))).toBe(true)
    expect(logger.lines.some(line => line.startsWith('<-- HTTP Failed: '))).toBe(true)
  })

  it('logs a generic failure line for a non-ErrFetchyHTTP rejection, skipping the status block', async () => {
    const logger = new SpyLogger()
    const interceptor = new LoggingInterceptor({ level: Level.HEADERS, logger })
    const request = new FetchyRequest('GET', ORIGIN, '/users')
    const chain = fakeChain(request, () => Promise.reject(new TypeError('network down')))

    await expect(interceptor.intercept(chain)).rejects.toThrow('network down')

    expect(logger.lines.some(line => /^<-- \d/.test(line))).toBe(false)
    expect(logger.lines.some(line => line.includes('HTTP Failed: network down'))).toBe(true)
  })

  it('omits a request body of bytes at Level.BODY', async () => {
    const logger = new SpyLogger()
    const interceptor = new LoggingInterceptor({ level: Level.BODY, logger })
    const request = new FetchyRequest(
      'POST',
      ORIGIN,
      '/upload',
      new FetchyHeaders({ 'content-type': 'application/octet-stream' }),
      new Uint8Array([1, 2, 3]),
    )
    const chain = fakeChain(request, () => Promise.resolve(jsonResponse({ ok: true })))

    await interceptor.intercept(chain)

    expect(
      logger.lines.slice(
        0,
        logger.lines.findIndex(line => line.startsWith('<-- ')),
      ),
    ).toEqual([
      '--> POST http://example.test/upload',
      'content-type: application/octet-stream',
      '--> END POST (body omitted)',
    ])
  })

  it('a level set on the interceptor applies to the next intercept() call', async () => {
    const logger = new SpyLogger()
    const interceptor = new LoggingInterceptor({ level: Level.BASIC, logger })
    interceptor.level = Level.NONE

    const request = new FetchyRequest('GET', ORIGIN, '/users/1')
    const chain = fakeChain(request, () => Promise.resolve(jsonResponse({ id: '1' })))

    await interceptor.intercept(chain)

    expect(logger.called).toBe(false)
  })
})

describe('LoggingInterceptor lines', () => {
  // A retried call logs each attempt; numbering them tells a retry apart from a second call to the same URL.
  it('numbers a retried attempt on its request line, and leaves the first one as it was', async () => {
    const first = new FetchyRequest('GET', ORIGIN, '/users/1')
    const second = new FetchyRequest('GET', ORIGIN, '/users/1')
    second.attempt = 2
    const logger = new SpyLogger()
    const interceptor = new LoggingInterceptor({ level: Level.BASIC, logger })

    await interceptor.intercept(fakeChain(first, () => Promise.resolve(jsonResponse({}))))
    await interceptor.intercept(fakeChain(second, () => Promise.resolve(jsonResponse({}))))

    expect(logger.lines.filter(line => line.startsWith('--> GET'))).toEqual([
      '--> GET http://example.test/users/1',
      '--> GET http://example.test/users/1 (attempt 2)',
    ])
  })

  function intercepting(level: Level) {
    const logger = new SpyLogger()

    return { logger, interceptor: new LoggingInterceptor({ level, logger }) }
  }

  // A string is text, whatever its content-type says.
  it('logs a string body that names no content-type', async () => {
    const { logger, interceptor } = intercepting(Level.BODY)
    const request = new FetchyRequest('POST', ORIGIN, '/tokens', new FetchyHeaders(), 'grant_type=secret')

    await interceptor.intercept(fakeChain(request, () => Promise.resolve(jsonResponse({}))))

    expect(logger.lines).toContain('grant_type=secret')
    expect(logger.lines).toContain('--> END POST (17-byte body)')
  })

  it.each([
    ['text/csv', 'id,name\n1,Ada'],
    ['application/problem+json', '{"title":"Not Found"}'],
  ])('logs a %s body as text', async (contentType, text) => {
    const { logger, interceptor } = intercepting(Level.BODY)
    const response = new Response(text, { status: 200, headers: { 'content-type': contentType } })

    await interceptor.intercept(fakeChain(new FetchyRequest('GET', ORIGIN, '/report'), () => Promise.resolve(response)))

    expect(logger.lines).toContain(text)
  })

  // HTTP/2 has no reason phrase, so a status text is often empty: the line still reads as one status and one URL.
  it('writes the status line of an empty status text without a gap', async () => {
    const { logger, interceptor } = intercepting(Level.BASIC)
    const request = new FetchyRequest('GET', ORIGIN, '/users/1')
    const failed = new Response(null, { status: 500, statusText: '' })

    await interceptor.intercept(fakeChain(request, () => Promise.resolve(jsonResponse({}, 200, ''))))
    await expect(
      interceptor.intercept(fakeChain(request, () => Promise.reject(new ErrFetchyHTTP(request, failed, null)))),
    ).rejects.toBeInstanceOf(ErrFetchyHTTP)

    expect(logger.lines).toContain('<-- 200 http://example.test/users/1')
    expect(logger.lines).toContain('<-- 500 http://example.test/users/1')
  })

  it('logs no header of a failure at Level.BASIC', async () => {
    const { logger, interceptor } = intercepting(Level.BASIC)
    const request = new FetchyRequest('GET', ORIGIN, '/users/1')
    const failed = new Response(null, { status: 503, statusText: 'Service Unavailable', headers: { 'x-trace': 'abc' } })

    await expect(
      interceptor.intercept(fakeChain(request, () => Promise.reject(new ErrFetchyHTTP(request, failed, null)))),
    ).rejects.toBeInstanceOf(ErrFetchyHTTP)

    expect(logger.lines).toContain('<-- 503 Service Unavailable http://example.test/users/1')
    expect(logger.lines.some(line => line.includes('x-trace'))).toBe(false)
  })

  it("logs the content-type and content-length of a request's body once at Level.HEADERS, when it has them", async () => {
    const { logger, interceptor } = intercepting(Level.HEADERS)
    const labelled = new FetchyRequest(
      'POST',
      ORIGIN,
      '/users',
      new FetchyHeaders({ 'content-type': 'application/json', 'content-length': '14' }),
      '{"name":"Ada"}',
    )
    const unlabelled = new FetchyRequest('POST', ORIGIN, '/users', new FetchyHeaders(), new Uint8Array([1]))

    await interceptor.intercept(fakeChain(labelled, () => Promise.resolve(new Response(null, { status: 204 }))))
    await interceptor.intercept(fakeChain(unlabelled, () => Promise.resolve(new Response(null, { status: 204 }))))

    expect(logger.lines.filter(line => /^content-(type|length):/i.test(line))).toEqual([
      'content-type: application/json',
      'content-length: 14',
    ])
  })

  it.each([
    ['a 204, which has no body', new Response(null, { status: 204 }), '<-- END HTTP'],
    [
      'an image, which is not text',
      new Response(new Uint8Array([137, 80, 78, 71]), { status: 200, headers: { 'content-type': 'image/png' } }),
      '<-- END HTTP (body omitted)',
    ],
  ])('ends the response of %s at Level.BODY without printing a body', async (_kind, response, end) => {
    const { logger, interceptor } = intercepting(Level.BODY)

    await interceptor.intercept(fakeChain(new FetchyRequest('GET', ORIGIN, '/x'), () => Promise.resolve(response)))

    expect(logger.lines).toContain(end)
  })

  // A converter may read an error's body into a value JSON cannot write. The line says so, and the call still fails with
  // the error the server's answer raised.
  it("omits an ErrFetchyHTTP's body that JSON cannot write at Level.BODY, and rethrows the error", async () => {
    const { logger, interceptor } = intercepting(Level.BODY)
    const { error, chain } = refusedRefresh({ balance: 10n })

    await expect(interceptor.intercept(chain)).rejects.toBe(error)

    expect(logger.lines).toContain('<-- END HTTP (body omitted)')
  })
})

describe('PinoLogger', () => {
  it('writes info lines at the info level and error lines at the error level', () => {
    const calls: [number, unknown][] = []
    // The hook records each call instead of writing it, which keeps the test's output clean.
    const logger = new PinoLogger({
      hooks: {
        logMethod(args, _method, level) {
          calls.push([level, args[0]])
        },
      },
    })

    logger.info('--> GET http://example.test/users')
    logger.error('<-- HTTP Failed: network down')

    expect(calls).toEqual([
      [30, '--> GET http://example.test/users'],
      [50, '<-- HTTP Failed: network down'],
    ])
  })

  // pino-pretty is an install of its own, which an application with pino alone does not have. The default options name
  // no transport, so pino builds them as they are, writing where it is told to.
  it('builds from its default options with pino alone', () => {
    const { lines, destination } = sink()
    const logger = new PinoLogger(pino(PinoLogger.DEFAULT_OPTIONS, destination))

    logger.info('--> GET http://example.test/users')

    expect(lines).toEqual([expect.objectContaining({ level: 30, msg: '--> GET http://example.test/users' })])
  })

  // An application with a pino logger of its own, writing where its logs go, hands it over rather than build another.
  it('writes through a pino instance it is given', () => {
    const { lines, destination } = sink()
    const logger = new PinoLogger(pino({ level: 'info' }, destination))

    logger.info('--> GET http://example.test/users')

    expect(lines).toEqual([expect.objectContaining({ level: 30, msg: '--> GET http://example.test/users' })])
  })

  // A failure's type, code, stack and cause are what a reader of the log acts on. The error used to be dropped, so
  // none of them reached the log; under `err`, pino's standard serializer writes them all.
  it('writes the error it is given, with its type, code, stack and cause', () => {
    const { lines, destination } = sink()
    const logger = new PinoLogger(pino({ level: 'info' }, destination))
    const error = Object.assign(new Error('other side closed', { cause: new Error('socket hang up') }), {
      code: 'UND_ERR_SOCKET',
    })

    logger.error('<-- HTTP Failed: other side closed', error)

    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({
      level: 50,
      msg: '<-- HTTP Failed: other side closed',
      err: { type: 'Error', code: 'UND_ERR_SOCKET' },
    })
    expect(lines[0].err?.message).toContain('other side closed')
    expect(lines[0].err?.message).toContain('socket hang up')
    expect(lines[0].err?.stack).toContain('other side closed')
    expect(lines[0].err?.stack).toContain('socket hang up')
  })

  it('writes no error for a line logged without one', () => {
    const { lines, destination } = sink()

    new PinoLogger(pino({ level: 'info' }, destination)).error('Took: 3ms')

    expect(lines).toEqual([expect.objectContaining({ level: 50, msg: 'Took: 3ms' })])
    expect(lines[0]).not.toHaveProperty('err')
  })

  // What the issue saw: a call that failed was logged by its message alone.
  it('logs the error that failed a call through LoggingInterceptor', async () => {
    const { lines, destination } = sink()
    const interceptor = new LoggingInterceptor({ logger: new PinoLogger(pino({ level: 'info' }, destination)) })
    const failure = Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' })
    const chain = fakeChain(new FetchyRequest('GET', ORIGIN, '/users'), () => Promise.reject(failure))

    await expect(interceptor.intercept(chain)).rejects.toBe(failure)

    const failed = lines.find(line => line.msg === '<-- HTTP Failed: other side closed')
    expect(failed).toMatchObject({
      level: 50,
      err: { type: 'Error', message: 'other side closed', code: 'UND_ERR_SOCKET' },
    })
    expect(failed?.err?.stack).toContain('other side closed')
  })

  // An ErrFetchyHTTP carries the response's body, which only Level.BODY logs. Written under `err`, it reached the log at
  // every level.
  it("keeps an ErrFetchyHTTP's body out of what it writes below Level.BODY", async () => {
    const { lines, destination } = sink()
    const interceptor = new LoggingInterceptor({
      level: Level.HEADERS,
      logger: new PinoLogger(pino({ level: 'info' }, destination)),
    })
    interceptor.redactHeader('set-cookie')
    const { error, chain } = refusedRefresh()

    await expect(interceptor.intercept(chain)).rejects.toBe(error)

    expect(lines.map(line => line.msg)).toContain('<-- 400 Bad Request http://example.test/token')
    expect(lines.map(line => line.msg)).toContain('set-cookie: ***')
    expect(lines.some(line => /invalid_grant|s3cr3t/.test(JSON.stringify(line)))).toBe(false)
  })
})

describe('ConsoleLogger', () => {
  // Logged with the error that caused it, a failure shows its stack in the console.
  it('hands console.error the error along with the message', () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined)
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const cause = new TypeError('network down')

    try {
      const logger = new ConsoleLogger()

      logger.info('--> GET http://example.test/users')
      logger.error('<-- HTTP Failed: network down', cause)
      logger.error('Took: 3ms')

      expect(info).toHaveBeenCalledWith('--> GET http://example.test/users')
      expect(error).toHaveBeenNthCalledWith(1, '<-- HTTP Failed: network down', cause)
      expect(error).toHaveBeenNthCalledWith(2, 'Took: 3ms')
    } finally {
      info.mockRestore()
      error.mockRestore()
    }
  })

  // The console prints an error with its properties: an ErrFetchyHTTP's body, and its headers with none redacted.
  it("keeps an ErrFetchyHTTP's body and redacted headers out of the console below Level.BODY", async () => {
    const printed = capturingConsole()

    try {
      const interceptor = new LoggingInterceptor({ level: Level.HEADERS })
      interceptor.redactHeader('set-cookie')
      const { error, chain } = refusedRefresh()

      await expect(interceptor.intercept(chain)).rejects.toBe(error)

      expect(printed.lines).toContain('set-cookie: ***')
      expect(printed.lines.some(line => /invalid_grant|s3cr3t/.test(line))).toBe(false)
    } finally {
      printed.restore()
    }
  })

  // At Level.BODY a failed call's body is logged as a successful one's is. A redacted header stays redacted.
  it("logs an ErrFetchyHTTP's body at Level.BODY, with its headers still redacted", async () => {
    const printed = capturingConsole()

    try {
      const interceptor = new LoggingInterceptor({ level: Level.BODY })
      interceptor.redactHeader('set-cookie')
      const { error, chain } = refusedRefresh()

      await expect(interceptor.intercept(chain)).rejects.toBe(error)

      const end = printed.lines.indexOf('<-- END HTTP')

      expect(printed.lines[end - 1]).toBe('{"error":"invalid_grant"}')
      expect(printed.lines).toContain('set-cookie: ***')
      expect(printed.lines.some(line => line.includes('s3cr3t'))).toBe(false)
    } finally {
      printed.restore()
    }
  })
})
