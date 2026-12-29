import type { HTTPSetupContext } from './plugin.js'

/**
 * Where the server ended up listening, as reported by the bound socket — which is not what was asked for:
 * port `0` becomes an OS-assigned port, and a wildcard host stays a wildcard.
 */
export interface ServerAddress {
  /** The bound host, verbatim — a wildcard bind reports `0.0.0.0` or `::`. `''` on a unix socket or a named pipe. */
  readonly host: string
  /** The bound port. Never `0` on a TCP bind, and `0` on a unix socket or a named pipe. */
  readonly port: number
  /** The unix socket or the named pipe the server is bound to. `''` on a TCP bind. */
  readonly path: string
  /**
   * An origin that can be connected to, a wildcard {@link host} given as its loopback address. `''` on a unix socket or
   * a named pipe.
   */
  readonly origin: string
}

/**
 * What `.server(configure)` takes: a function handed the setup context, less `server`, that returns the server's
 * settings. `S` is what the application's adapter takes.
 */
export type ServerConfigurer<S extends object, C = unknown> = (
  context: Omit<HTTPSetupContext<C>, 'server'>,
) => S | Promise<S>

/** What `.serverCallback(...)` takes: the setup context, then the server the adapter built. */
export type ServerCustomizer<C = unknown, I = unknown> = (
  context: HTTPSetupContext<C>,
  instance: I,
) => void | Promise<void>

/**
 * An HTTP server the application runs: where it listens, and a way to send it a request. The {@link WebApplication} is
 * one, for its own server, and so is each of `app.listeners`.
 */
export interface IServer<I = unknown> {
  /** Where the server is listening, or `undefined` while it is not: before it runs, and once it has closed. */
  get address(): ServerAddress | undefined

  /** What serves it on its runtime: Node's server under `node()`, Bun's under `bun()`, `undefined` under none. */
  readonly instance: I

  /**
   * Sends `request` to this server without a socket, as if from `127.0.0.1`: strip the `X-Forwarded-*` headers of one a
   * client sent, which a `trustProxy` that trusts loopback believes. The answer is as the server wrote it.
   *
   * @throws ErrApplicationClosed once the application's close has torn the server down.
   */
  request(request: Request | string | URL, options?: RequestInit): Promise<Response>

  /**
   * Answers a request as a fetch runtime calls it, such as `Deno.serve` or a worker's `fetch`. What the runtime hands
   * after the request reaches `ctx.platform.runtime`.
   */
  fetch(request: Request, ...runtime: unknown[]): Response | Promise<Response>
}
