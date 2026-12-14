import * as http from 'node:http'
import * as https from 'node:https'
import { isIP } from 'node:net'
import { pipeline, Readable, type Writable } from 'node:stream'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'

import { whenAborted } from '../server/answer.js'

/** The header fields of one message, by lower-case name: a list for a field sent once per value. */
export type ProxyHeaders = Record<string, string | string[]>

/** One request to an upstream, ready to send. */
export interface ProxyRequest {
  readonly method: string
  /** Where it goes: send it to this origin, with this path and query as they are. */
  readonly url: URL
  /** By lower-case name, with no field that describes a connection. `host` is always there, and may name another host. */
  readonly headers: Readonly<ProxyHeaders>
  readonly body: ReadableStream<Uint8Array> | Uint8Array | null
  readonly signal: AbortSignal
}

/** What an upstream answered: its head, and its body still to be read. */
export interface ProxyResponse {
  readonly status: number
  /** By lower-case name. */
  readonly headers: ProxyHeaders
  readonly body: Readable | ReadableStream<Uint8Array> | null
}

/**
 * Sends a proxy's requests: {@link httpTransport} unless `transport` names another.
 *
 * `send` resolves once the head of the answer is in. It follows no redirect and decodes nothing: the body is the bytes
 * the upstream sent, under the headers it sent. A body stream sent with no `content-length` in `headers` has an unknown
 * length, which the transport frames, as `Transfer-Encoding: chunked` does.
 *
 * It rejects once `signal` aborts, and an abort after it resolved destroys the body it handed over. A body cut before
 * its end must fail, never end: it would pass for a whole one. A Node stream it hands over must not raise an unhandled
 * `error` event when it fails before anything reads it.
 *
 * What `send` rejects with is logged, and handed to the error handlers as the `cause` of the failure: it must hold nothing
 * of what the upstream sent.
 */
export interface ProxyTransport {
  send(request: ProxyRequest): Promise<ProxyResponse>
  /** Releases what the transport holds, such as pooled connections. A proxy calls it only on one it created itself. */
  close?(): Promise<void>
}

export interface HTTPTransportOptions {
  /**
   * Node's agent options: the size of the connection pool, and for an `https:` upstream its TLS settings, such as `ca`.
   * Connections are kept alive unless `keepAlive` says otherwise.
   */
  agent?: https.AgentOptions
  /** The unix socket every request is sent through. The upstream's URL still gives the `Host` and the path. */
  socketPath?: string
}

/**
 * Sends over HTTP/1.1 with `node:http` and `node:https`, through a pool of kept-alive connections of its own.
 *
 * ```ts
 * createProxy({
 *   upstream: 'https://billing.internal',
 *   transport: httpTransport({ agent: { ca, maxSockets: 64 } }),
 * })
 * ```
 */
export function httpTransport(options: HTTPTransportOptions = {}): ProxyTransport {
  const agentOptions: https.AgentOptions = { keepAlive: true, ...options.agent }
  // Neither opens a connection before its first request.
  const plain = new http.Agent(agentOptions)
  const secure = new https.Agent(agentOptions)

  return {
    send: request => {
      const tls = request.url.protocol === 'https:'

      return send(request, {
        agent: tls ? secure : plain,
        socketPath: options.socketPath,
        // Node would take the name to check the certificate against from the `Host` header, which can be the client's.
        ...(tls && { servername: options.agent?.servername ?? serverNameOf(request.url) }),
      })
    },
    close: () => {
      plain.destroy()
      secure.destroy()
      return Promise.resolve()
    },
  }
}

// The name TLS asks for and checks: none for an address, which SNI does not carry (RFC 6066 §3).
function serverNameOf(url: URL): string {
  const host = url.hostname.replace(/^\[|\]$/g, '')
  return isIP(host) === 0 ? host : ''
}

/**
 * `err`, or an error with its code alone when Node put on it what the upstream sent: the bytes it could not parse, cookies
 * included, or the certificate it refused. One caused by such an error is replaced by its cause.
 */
export function withoutReceived(err: Error): Error {
  const { code } = err as NodeJS.ErrnoException
  if ('rawPacket' in err) {
    return Object.assign(new Error('The answer of the upstream is not valid HTTP'), { code })
  }
  if ('cert' in err) {
    return Object.assign(new Error('The certificate of the upstream is for another host'), { code })
  }
  if (err.cause instanceof Error) {
    const cause = withoutReceived(err.cause)
    return cause === err.cause ? err : cause
  }
  return err
}

/** Pipes `body` into `outgoing`, and calls `fail` with why it could not. After the head, nothing is left to fail. */
export function pipeUpload(body: ReadableStream<Uint8Array>, outgoing: Writable, fail: (err: Error) => void): void {
  let upload: Readable
  try {
    upload = Readable.fromWeb(body as NodeReadableStream<Uint8Array>)
  } catch (err) {
    // One that is locked: the request is open already, and would wait for it.
    fail(err as Error)
    outgoing.destroy()
    return
  }

  pipeline(upload, outgoing, err => {
    if (err !== null && err !== undefined) {
      fail(err)
    }
  })
}

async function send(request: ProxyRequest, connection: https.RequestOptions): Promise<ProxyResponse> {
  const { url, method, body, signal } = request
  signal.throwIfAborted()

  const headers: http.OutgoingHttpHeaders = { ...request.headers }
  if (body instanceof ReadableStream && headers['content-length'] === undefined) {
    // Node adds no framing for some methods, such as DELETE: the body would then be read as the next request.
    headers['transfer-encoding'] = 'chunked'
  }

  const outgoing = (url.protocol === 'https:' ? https : http).request(url, { ...connection, method, headers })
  const { answer, fail } = answerTo(outgoing, signal)
  if (body instanceof ReadableStream) {
    pipeUpload(body, outgoing, fail)
  } else {
    outgoing.end(body ?? undefined)
  }
  return answer
}

// The answer to `outgoing`, and what fails it before its head. Apart from `send`: what listens for as long as the answer
// lasts would otherwise keep the request's body in memory.
function answerTo(
  outgoing: http.ClientRequest,
  signal: AbortSignal,
): { readonly answer: Promise<ProxyResponse>; readonly fail: (err: Error) => void } {
  const { promise, resolve, reject } = Promise.withResolvers<ProxyResponse>()
  let incoming: http.IncomingMessage | undefined

  const unlink = whenAborted(signal, reason => {
    outgoing.destroy(reason as Error)
    incoming?.destroy(reason as Error)
    reject(reason)
  })
  const fail = (err: Error): void => {
    unlink()
    reject(withoutReceived(err))
  }

  // Stays for the life of the request: after the head, the answer's body is what fails.
  outgoing.on('error', fail)
  outgoing.once('response', message => {
    incoming = message
    message.on('error', () => undefined)
    message.once('close', () => {
      unlink()
      // An answer that ended before the upload did: nothing reads the rest.
      if (!outgoing.writableFinished) {
        outgoing.destroy()
      }
    })
    resolve({ status: message.statusCode!, headers: message.headers as ProxyHeaders, body: message })
  })

  return { answer: promise, fail }
}
