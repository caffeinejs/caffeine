import {
  ErrFetchyHTTP,
  type Chain,
  type FetchyRequest,
  type FetchyResponse,
  type Interceptor,
  MediaTypes,
} from '@caffeinejs/fetchy'

import { ConsoleLogger } from './console_logger.js'
import { ErrFetchyLoggingInvalidRedactHeaderArgs } from './errors.js'
import { Level } from './level.js'
import type { Logger } from './logger.js'

export interface LoggingInterceptorInit {
  level?: Level
  /**
   * Logs the value of these headers as `***`, whatever the case of their names.
   *
   * The names are read once, when the interceptor is built: add one later with `redactHeader()`.
   */
  headersToRedact?: Set<string>
  /**
   * Logs the query string on the request line and the status lines. The query is left out by default, since it often
   * carries a credential, such as an API key or a signature.
   */
  queryString?: boolean
  /**
   * Where the lines go: a {@link ConsoleLogger} unless given. `PinoLogger`, from
   * `@caffeinejs/fetchy-logging-interceptor/pino`, writes them through pino.
   */
  logger?: Logger
}

// Read by the media type alone, without its parameters.
function isTextual(contentType: string | null): boolean {
  // `Headers` joins a content-type sent twice with a comma, and the body may be of either type.
  if (contentType === null || contentType.includes(',')) {
    return false
  }

  const mediaType = contentType.split(';', 1)[0].trim().toLowerCase()

  // These are text, but may never end, and logging a body reads it whole.
  if (mediaType === 'text/event-stream' || mediaType === 'application/stream+json') {
    return false
  }

  return (
    mediaType === MediaTypes.JSON ||
    mediaType === MediaTypes.FORM_URL_ENCODED ||
    mediaType.startsWith('text/') ||
    mediaType.endsWith('+json')
  )
}

// A failed call's body as the response converter read it, as text: undefined for a value JSON cannot write, such as a
// BigInt or a cycle.
function errorBodyText(body: unknown): string | undefined {
  if (typeof body === 'string') {
    return body
  }

  try {
    return JSON.stringify(body)
  } catch {
    return undefined
  }
}

/**
 * OkHttp-style request/response logging interceptor for `@caffeinejs/fetchy`.
 *
 * At `Level.BODY`, a request body is logged when it is a string, and a response body when its content-type names text,
 * other than an event stream. Any other body is left out, and never read.
 *
 * A call that fails with {@link ErrFetchyHTTP} is logged as its response would be: the status line, the headers,
 * redacted as set, and at `Level.BODY` the body. The logger is not handed that error, which it would write whole. Any
 * other error is handed over, so its type, code, stack and cause reach the log.
 */
export class LoggingInterceptor implements Interceptor {
  static readonly DEFAULT: LoggingInterceptor = new LoggingInterceptor()

  level: Level
  readonly logger: Logger
  private readonly headersToRedact: Set<string>
  private readonly queryString: boolean

  constructor(init: LoggingInterceptorInit = {}) {
    this.level = init.level ?? Level.BASIC
    this.headersToRedact = new Set(Array.from(init.headersToRedact ?? [], name => name.toLowerCase()))
    this.queryString = init.queryString ?? false
    this.logger = init.logger ?? new ConsoleLogger()
  }

  redactHeader(...names: string[]): void {
    if (names.length === 0) {
      throw new ErrFetchyLoggingInvalidRedactHeaderArgs()
    }

    for (const name of names) {
      this.headersToRedact.add(name.toLowerCase())
    }
  }

  async intercept(chain: Chain): Promise<FetchyResponse> {
    const request = chain.request()

    if (this.level === Level.NONE) {
      return chain.proceed(request)
    }

    const logHeaders = this.level === Level.HEADERS || this.level === Level.BODY
    const logBody = this.level === Level.BODY

    // A retried attempt carries its number, so it reads apart from a second call to the same URL.
    this.logger.info(
      `--> ${request.method} ${this.loggedURL(request)}${request.attempt > 1 ? ` (attempt ${request.attempt})` : ''}`,
    )

    if (logHeaders) {
      for (const [name, value] of request.headers) {
        this.logger.info(this.headerLine(name, value))
      }
    }

    if (logBody) {
      this.logRequestBody(request, `--> END ${request.method}`)
    } else {
      this.logger.info(`--> END ${request.method}`)
    }

    const start = performance.now()

    try {
      const response = await chain.proceed(request)
      const took = performance.now() - start

      this.logHead(response, request, logHeaders, line => this.logger.info(line))
      this.logger.info(`Took: ${took}ms`)
      this.logger.info(`Body Size: ${response.headers.get('content-length') ?? 'unknown-length'}`)

      let logged = response

      if (logBody) {
        logged = await this.logResponseBody(response, '<-- END HTTP')
      } else {
        this.logger.info('<-- END HTTP')
      }

      this.logger.info('')

      return logged
    } catch (err) {
      const took = performance.now() - start

      if (err instanceof ErrFetchyHTTP) {
        this.logHead(err, request, logHeaders, line => this.logger.error(line))

        if (logBody) {
          this.logErrorBody(err.body)
        }
      }

      this.logger.error(`Took: ${took}ms`)
      // An ErrFetchyHTTP carries the response's headers and body, logged above as far as the level and the redactions
      // allow. Handed to the logger, it would be written whole.
      this.logger.error(
        `<-- HTTP Failed: ${(err as Error).message}`,
        err instanceof ErrFetchyHTTP ? undefined : (err as Error),
      )
      this.logger.error('')

      throw err
    }
  }

  private logRequestBody(request: FetchyRequest, endLine: string): void {
    const { body } = request

    if (body === null || body === undefined) {
      this.logger.info(endLine)
      return
    }

    if (typeof body === 'string') {
      this.logBodyText(body, new TextEncoder().encode(body).length, endLine)
    } else {
      this.logger.info(`${endLine} (body omitted)`)
    }
  }

  // Reading the body consumes it, so the caller gets a fresh response carrying the bytes that were read.
  private async logResponseBody(response: FetchyResponse, endLine: string): Promise<FetchyResponse> {
    if (response.body === null) {
      this.logger.info(endLine)
      return response
    }

    // A Response takes no status outside 200 to 599, so a body read here could not be handed on.
    if (response.status < 200 || response.status > 599 || !isTextual(response.headers.get('content-type'))) {
      this.logger.info(`${endLine} (body omitted)`)
      return response
    }

    const bytes = await response.arrayBuffer()
    this.logBodyText(new TextDecoder().decode(bytes), bytes.byteLength, endLine)

    return new Response(bytes, { status: response.status, statusText: response.statusText, headers: response.headers })
  }

  // The response converter has read the bytes the server sent into a value by now, so the end line counts none.
  private logErrorBody(body: unknown): void {
    if (body === undefined || body === null) {
      this.logger.error('<-- END HTTP')
      return
    }

    const text = errorBodyText(body)

    if (text === undefined) {
      this.logger.error('<-- END HTTP (body omitted)')
      return
    }

    this.logger.error(text)
    this.logger.error('<-- END HTTP')
  }

  private logBodyText(text: string, size: number, endLine: string): void {
    this.logger.info(text)
    this.logger.info(`${endLine} (${size}-byte body)`)
  }

  // The status line, and the headers when the level logs them, of a response or of the error it became.
  private logHead(
    head: Pick<FetchyResponse, 'status' | 'statusText' | 'headers'>,
    request: FetchyRequest,
    logHeaders: boolean,
    log: (line: string) => void,
  ): void {
    log(`<-- ${head.status}${head.statusText ? ` ${head.statusText}` : ''} ${this.loggedURL(request)}`)

    if (logHeaders) {
      for (const [name, value] of head.headers) {
        log(this.headerLine(name, value))
      }
    }
  }

  private headerLine(name: string, value: string): string {
    return this.headersToRedact.has(name.toLowerCase()) ? `${name}: ***` : `${name}: ${value}`
  }

  // Drops the query the way requestLabel in @caffeinejs/fetchy does, so a log line and an error name a request alike.
  private loggedURL(request: FetchyRequest): string {
    if (this.queryString) {
      return request.url
    }

    const query = request.path.indexOf('?')

    return request.origin + (query === -1 ? request.path : request.path.slice(0, query))
  }
}
