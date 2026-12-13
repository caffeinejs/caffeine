import type { ListenOptions, Server as NetServer, Socket } from 'node:net'

import { ErrApplicationClosed } from '@caffeinejs/application'
import type { Logger } from '@caffeinejs/application/logger'
import type { ServerAddress } from '@caffeinejs/http'
import { FetchServer, type HostedServer, type HTTPServer, logListening } from '@caffeinejs/http/platform'

import { destroyConnections, serverAddress, type NodeHTTPServer } from './connections.js'

/** One server the Node adapter built. */
export class NodeServer implements HostedServer<NodeHTTPServer, ListenOptions> {
  readonly #server: NodeHTTPServer
  readonly #engine: HTTPServer
  readonly #inProcess: FetchServer
  readonly #listen: ListenOptions | undefined
  readonly #open: ReadonlySet<Socket>
  readonly #logger: Logger
  // Set once the teardown is over: while it drains, a request is still answered by the engine.
  #closed = false

  constructor(
    server: NodeHTTPServer,
    engine: HTTPServer,
    listen: ListenOptions | undefined,
    open: ReadonlySet<Socket>,
    logger: Logger,
  ) {
    this.#server = server
    this.#engine = engine
    this.#inProcess = new FetchServer(engine)
    this.#listen = listen
    this.#open = open
    this.#logger = logger
  }

  get instance(): NodeHTTPServer {
    return this.#server
  }

  get address(): ServerAddress | undefined {
    return serverAddress(this.#server)
  }

  request(input: Request | string | URL, options?: RequestInit): Promise<Response> {
    if (this.#closed) {
      return Promise.reject(new ErrApplicationClosed('reach the server'))
    }

    return this.#inProcess.request(input, options)
  }

  /** As {@link request}: the server listens itself, so a request handed to it here has no connection to keep. */
  fetch(request: Request): Promise<Response> {
    return this.request(request)
  }

  /**
   * Listens on what `run(options)` was given merged over the `listen` settings, the former winning key by key. With
   * no `host` and no `path`, on `localhost`; with nothing at all, also on a port the OS assigns.
   */
  async run(options: ListenOptions | undefined): Promise<void> {
    // A fresh object every call: `listen()` writes into what it is handed.
    const merged: ListenOptions = { ...this.#listen, ...options }

    if (Object.keys(merged).length === 0) {
      merged.port = 0
    }

    if (merged.path == null && merged.host == null) {
      merged.host = 'localhost'
    }

    const server = this.#server as NetServer

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(merged, () => {
        server.off('error', reject)
        resolve()
      })
    })

    logListening(this.#logger, this.address)
  }

  async teardown(): Promise<void> {
    // The engine first: from now on it answers as `return503OnClosing` says.
    const answered = this.#engine.close()
    const stopped = stopListening(this.#server)
    try {
      await answered
    } finally {
      // A failed `onClose` is reported once every connection has ended: until then the budget can still cut them.
      await stopped
      this.#closed = true
    }
  }

  /**
   * Stops listening, and cuts every connection and every request still in flight. Called only once the shutdown budget
   * is spent.
   */
  forceTeardown(): Promise<void> {
    this.#closed = true
    // Listening ends first, for a server whose teardown has not begun: nothing cuts a connection accepted after this.
    void stopListening(this.#server)
    destroyConnections(this.#open)
    this.#engine.forceClose()
    return Promise.resolve()
  }
}

/** Stops `server` listening: resolves once it has, or at once when it was not, whatever error Node passes. */
export function stopListening(server: NetServer): Promise<void> {
  return new Promise<void>(resolve => {
    server.close(() => resolve())
  })
}
