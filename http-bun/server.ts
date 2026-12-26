import type { Logger } from '@caffeinejs/application/logger'
import {
  ErrHTTPBadRequest,
  ErrHTTPContentTooLarge,
  type FetchContextPlatform,
  type ServerAddress,
} from '@caffeinejs/http'
import {
  addressOf,
  type BodyDone,
  configurationError,
  fetchPlatform,
  FetchServer,
  type HostedServer,
  type HTTPServer,
  IDLE_TIMEOUT,
  logListening,
  type ServerPlatform,
} from '@caffeinejs/http/platform'
import type { ByteSize } from '@caffeinejs/std/bytes'
import { Second } from '@caffeinejs/std/duration'

import type { BunHeaders, BunServeOptions, BunServer } from './runtime.js'
import { bunListenOptions, type BunListen, type ResolvedBunSettings } from './settings.js'

/**
 * One server the Bun adapter built: what the engine answers without a socket, as under no adapter, and Bun's server
 * from `run()` on, since Bun builds and listens in one call.
 */
export class BunHostedServer implements HostedServer<BunServer | undefined, BunListen> {
  readonly #engine: HTTPServer
  /** Answers `request()`, and closes the engine. */
  readonly #inProcess: FetchServer
  readonly #serve: (options: BunServeOptions) => BunServer
  readonly #settings: ResolvedBunSettings
  readonly #customize: (instance: BunServer) => Promise<void>
  readonly #logger: Logger
  #server: BunServer | undefined
  /** The Unix socket `run()` bound, `undefined` on a TCP bind. */
  #unix: string | undefined
  #stopped = false

  constructor(
    engine: HTTPServer,
    serve: (options: BunServeOptions) => BunServer,
    settings: ResolvedBunSettings,
    customize: (instance: BunServer) => Promise<void>,
    logger: Logger,
  ) {
    this.#engine = engine
    this.#inProcess = new FetchServer(engine)
    this.#serve = serve
    this.#settings = settings
    this.#customize = customize
    this.#logger = logger
  }

  get instance(): BunServer | undefined {
    return this.#server
  }

  get address(): ServerAddress | undefined {
    if (this.#server === undefined || this.#stopped) {
      return undefined
    }

    return addressOf(this.#settings.tls === undefined ? 'http' : 'https', this.#unix ?? this.#server.address!)
  }

  request(input: Request | string | URL, options?: RequestInit): Promise<Response> {
    return this.#inProcess.request(input, options)
  }

  /** As {@link request}: the server listens itself, so a request handed to it here has no connection to keep. */
  fetch(request: Request): Promise<Response> {
    return this.request(request)
  }

  /**
   * Listens on what `run(options)` was given merged over the `listen` settings, the former winning key by key. A
   * connection idle for 72 seconds is cut; one whose request is being answered never is, while a streamed answer that
   * stays silent for as long after its first chunk is.
   */
  async run(options: BunListen | undefined): Promise<void> {
    const listen = bunListenOptions(this.#settings.listen, options)
    const { http2, http1 } = this.#settings

    if (http2 === true && listen.unix !== undefined) {
      throw configurationError(
        'Cannot serve HTTP/2 on a Unix socket: Bun serves it on a TCP port only',
        'Listen on a host and port',
        'Leave http2 out',
      )
    }

    // Bun takes whole seconds.
    const idle = Math.floor(IDLE_TIMEOUT / Second)
    // Built once Bun's server exists, before it is handed a request: what `ctx.platform.runtime` holds.
    let runtime: readonly unknown[] = []
    // The requests whose body was refused: each is answered with `connection: close`.
    const refused = new WeakSet<Request>()
    const platform: ServerPlatform<Request, FetchContextPlatform, Response> = {
      ...fetchPlatform,
      requestLifetime: 'local',
      headers,
      readBody: (request, limit, declared, done) =>
        readBody(request, limit, declared, (...result) => {
          if (result[0] instanceof ErrHTTPContentTooLarge) {
            refused.add(request)
          }
          done(...result)
        }),
      refuseBody: request => {
        refused.add(request)
      },
      // The peer is the socket's, never a header's: what `trustProxy` by address decides on.
      remoteAddress: request => this.#server?.requestIP(request)?.address,
      // The idle cut comes back as the answer is handed over: Bun drops a request's own timeout once it completes.
      respond: (request, head, payload, hooks) => {
        this.#server?.timeout(request, idle)
        // A refused body closes the connection after the answer, rather than being read on; HTTP/2 drops the field.
        const sent = refused.has(request) ? { ...head, headers: { ...head.headers, connection: 'close' } } : head
        return fetchPlatform.respond(request, sent, payload, hooks)
      },
    }
    const engine = this.#engine
    // A forced close fails what is still in flight once Bun has cut its connection: nothing is left to answer, and
    // Bun gets an empty 503 rather than a failed handler. Any other failure is one the engine logged and has no
    // answer left for: an empty 500, not Bun's page, which shows the error outside production.
    const unanswered = (): Response => new Response(null, { status: this.#stopped ? 503 : 500 })

    const server = this.#serve({
      ...listen,
      ...(this.#settings.tls === undefined ? {} : { tls: this.#settings.tls }),
      idleTimeout: idle,
      ...(http2 === undefined ? {} : { http2 }),
      ...(http1 === undefined ? {} : { http1 }),
      fetch: (request, bun) => {
        // Never cut while the request is answered, however long the handler is silent.
        bun.timeout(request, 0)
        try {
          const answer = engine.serve(platform, request, runtime)
          return answer instanceof Promise ? answer.catch(unanswered) : answer
        } catch {
          return unanswered()
        }
      },
    })
    runtime = Object.freeze([server])
    this.#server = server
    this.#unix = listen.unix

    try {
      await this.#customize(server)
    } catch (err) {
      this.#server = undefined
      // The callback's failure is the one to report: a failure to stop must not replace it.
      await server.stop(true).catch(() => undefined)
      throw err
    }

    logListening(this.#logger, this.address)
  }

  async teardown(): Promise<void> {
    try {
      // The engine first: it answers as `return503OnClosing` says from now on, and resolves once what is in flight has
      // been answered.
      const outcomes = await Promise.allSettled([this.#inProcess.teardown(), this.#server?.stop(false)])
      // A failure is reported only once both are over: until then the budget can still cut what is open.
      const failed = outcomes.find(outcome => outcome.status === 'rejected')
      if (failed !== undefined) {
        throw failed.reason
      }
    } finally {
      this.#stopped = true
    }
  }

  /** Cuts every connection and every request still in flight. Called only once the shutdown budget is spent. */
  async forceTeardown(): Promise<void> {
    this.#stopped = true
    // Bun's connections go first: Bun answers a handler that fails while its connection is open with its own 500.
    // Nothing waits on a forced stop: a failure of it must not surface as an unhandled rejection.
    void this.#server?.stop(true).catch(() => undefined)
    await this.#inProcess.forceTeardown()
  }
}

// A body that declares its length is read whole: the engine has refused one declared over the limit, and Bun reads
// exactly the declared length. A chunked one is counted as it streams, cut at the limit.
function readBody(request: Request, limit: ByteSize, declared: number | undefined, done: BodyDone): void {
  if (request.headers.get('content-length') === null) {
    fetchPlatform.readBody(request, limit, declared, done)
    return
  }

  request.bytes().then(
    bytes => done(undefined, bytes),
    () => done(new ErrHTTPBadRequest('The request body was cut short'), undefined),
  )
}

// Every header by lower-case name, as `fetchPlatform.headers` reads them: a repeated Set-Cookie keeps its last value.
function headers(request: Request): Record<string, string> {
  const all = (request.headers as BunHeaders).toJSON()
  const cookies = all['set-cookie']
  if (Array.isArray(cookies)) {
    all['set-cookie'] = cookies[cookies.length - 1]
  }
  all.host ??= new URL(request.url).host
  return all as Record<string, string>
}
