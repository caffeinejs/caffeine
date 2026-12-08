import {
  createServer as createHTTPServer,
  type RequestListener,
  type ServerOptions as HTTPServerOptions,
} from 'node:http'
import {
  createSecureServer as createHTTP2SecureServer,
  createServer as createHTTP2Server,
  type Http2ServerRequest,
  type Http2ServerResponse,
  type ServerHttp2Session,
  type ServerOptions as HTTP2ServerOptions,
} from 'node:http2'
import { createServer as createHTTPSServer, type ServerOptions as HTTPSServerOptions } from 'node:https'
import type { ListenOptions } from 'node:net'

import {
  type ApplicationKind,
  assertObjectSections,
  configurationError,
  IDLE_TIMEOUT,
  isOptions,
  isTimeout,
  kindOf,
  type ListeningServerSettings,
  MAX_TIMEOUT,
  NODE_SECTIONS,
  type ResolvedServerSettings,
  resolveServerSettings,
} from '@caffeinejs/http/platform'
import { formatDuration, Second, type Duration } from '@caffeinejs/std/duration'

import type { NodeHTTPServer } from './connections.js'
import type { NodeResponse } from './platform.js'

/** What `.server(...)` returns under `node()`. */
export interface NodeServerSettings extends ListeningServerSettings {
  /**
   * Where to listen: node:net's options. `run(options)` merges over them, key by key. With no `host` and no `path`,
   * `localhost`; with nothing at all, also a port the OS assigns.
   */
  listen?: ListenOptions
  /** node:http's server options, for an HTTP/1.1 or HTTPS server. `keepAliveTimeout` defaults to 72 seconds. Refused beside `http2`. */
  http?: HTTPServerOptions
  /** Serves TLS: node:https's options, or the TLS options of an HTTP/2 server. */
  https?: HTTPSServerOptions
  /**
   * Serves HTTP/2: over TLS with `https`, in cleartext without. An object is node:http2's options; `allowHTTP1` needs
   * `https`. A session idle for 72 seconds is closed.
   */
  http2?: boolean | HTTP2Section
  /**
   * How long a write of a streamed answer may wait on its client. Once a write is the oldest of the answer's writes
   * still waiting, it has this long to go out; otherwise the answer is cut as if the client had left: its connection,
   * or its stream alone over HTTP/2, is destroyed and its source released. The answer goes out in writes of at most
   * 64 KiB, with no more than 64 KiB waiting at once. An answer with nothing to write, its source slow or quiet, is
   * never cut. Defaults to 20 seconds.
   */
  sendTimeout?: Duration
}

const NODE_APPLICATION: ApplicationKind = {
  name: 'Node application',
  sections: NODE_SECTIONS,
  peerAddress: true,
}

/** How long a write of a streamed answer may wait on its client, unless `sendTimeout` says otherwise. */
const DEFAULT_SEND_TIMEOUT: Duration = 20 * Second

export interface ResolvedNodeSettings {
  readonly engine: ResolvedServerSettings
  readonly listen: ListenOptions | undefined
  /** How long a write of a streamed answer may wait on its client. */
  readonly sendTimeout: Duration
  /** Creates the server the sections describe, serving each request with `listener`. */
  readonly createServer: (listener: (req: unknown, res: NodeResponse) => void) => NodeHTTPServer
}

const OBJECT_SECTIONS = {
  listen: ['node:net options', '{ port: 3000 }'],
  http: ['node:http options', '{ requestTimeout: 30 * Second }'],
  https: ['node:https options', '{ key, cert }'],
} as const

/**
 * @throws ErrConfiguration for what `resolveServerSettings` refuses, a `sendTimeout` not above 0, and a Node section it
 *   cannot use.
 */
export function resolveNodeServerSettings(settings: object): ResolvedNodeSettings {
  const engine = resolveServerSettings(settings, NODE_APPLICATION)
  const { listen, http, https, http2, sendTimeout } = settings as Record<string, unknown>

  assertObjectSections(settings, OBJECT_SECTIONS)

  let timeout = DEFAULT_SEND_TIMEOUT
  if (sendTimeout !== undefined) {
    if (!isTimeout(sendTimeout)) {
      throw configurationError(
        `Cannot set sendTimeout to "${String(sendTimeout)}": it must be a duration above 0 and at most ${formatDuration(MAX_TIMEOUT)}`,
        'Write a positive duration, such as 20 * Second',
        'Leave sendTimeout out for the default, 20 * Second',
      )
    }
    timeout = sendTimeout
  }

  if (http2 !== undefined && typeof http2 !== 'boolean' && !isOptions(http2)) {
    throw configurationError(
      `Cannot set http2: it must be true, false or an object of node:http2 options, not ${kindOf(http2)}`,
      'Write http2: true, or an object such as { allowHTTP1: true }',
    )
  }

  const h2 = http2 === true ? {} : http2 === false || http2 === undefined ? undefined : (http2 as HTTP2Section)

  if (h2 !== undefined && http !== undefined) {
    throw configurationError(
      'Cannot use the http section with http2: an HTTP/2 server takes no node:http options',
      'Move the options to http2',
      'Leave http2 out to serve HTTP/1.1',
    )
  }

  if (h2?.allowHTTP1 === true && https === undefined) {
    throw configurationError(
      'Cannot set http2.allowHTTP1 without https: only an HTTP/2 server over TLS falls back to HTTP/1.1',
      'Add the https section with the key and certificate',
      'Leave allowHTTP1 out',
    )
  }

  const tls = https as HTTPSServerOptions | undefined
  const h1: HTTPServerOptions = { keepAliveTimeout: IDLE_TIMEOUT, ...(http as HTTPServerOptions | undefined) }

  return {
    engine,
    listen: listen as ListenOptions | undefined,
    sendTimeout: timeout,
    createServer: listener => {
      // Each factory types its listener on its own classes; `listener` reads only `res` and `res.req`.
      if (h2 !== undefined) {
        const handler = listener as unknown as HTTP2Listener
        const server =
          tls === undefined ? createHTTP2Server(h2, handler) : createHTTP2SecureServer({ ...tls, ...h2 }, handler)
        server.on('session', (session: ServerHttp2Session) => session.setTimeout(IDLE_TIMEOUT, () => session.close()))
        return server
      }

      const handler = listener as unknown as RequestListener
      return tls === undefined ? createHTTPServer(h1, handler) : createHTTPSServer({ ...h1, ...tls }, handler)
    },
  }
}

type HTTP2Section = HTTP2ServerOptions & { allowHTTP1?: boolean }

type HTTP2Listener = (request: Http2ServerRequest, response: Http2ServerResponse) => void
