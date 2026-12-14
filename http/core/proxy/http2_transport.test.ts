import { readFileSync } from 'node:fs'
import { createSecureServer, type Http2ServerRequest, type Http2ServerResponse } from 'node:http2'
import { connect, createServer, Socket, type AddressInfo } from 'node:net'
import type { Readable } from 'node:stream'

import { MiB } from '@caffeinejs/std/bytes'
import { Millisecond, Second } from '@caffeinejs/std/duration'
import { describe, expect, it, onTestFinished } from 'vitest'

import { ErrConfiguration } from '../error/common.js'
import { ErrHTTPGatewayTimeout } from '../error/http.js'
import { http2Transport, type HTTP2TransportOptions } from './http2_transport.js'
import {
  collect,
  rejection,
  requestTo,
  startHTTP2Upstream,
  startRawHTTP2,
  streamOf,
  type RawEnding,
  type Upstream,
  type Windows,
} from './proxy.testkit.js'
import type { ProxyTransport } from './transport.js'

const ENCODER = new TextEncoder()

type Handler = (req: Http2ServerRequest, res: Http2ServerResponse) => void

/** Answers once the request has been read to its end. */
const ok: Handler = (req, res) => {
  req.on('end', () => res.end('ok'))
}

/** An upstream that is closed when the test ends. */
async function upstreamOf(handler: Handler): Promise<Upstream & { sessions(): number }> {
  const upstream = await startHTTP2Upstream(handler)
  onTestFinished(() => upstream.close())
  return upstream
}

/** A transport that is closed when the test ends, before the upstreams it talks to. */
function transportOf(options?: Parameters<typeof http2Transport>[0]): ProxyTransport {
  const transport = http2Transport(options)
  onTestFinished(() => transport.close?.())
  return transport
}

describe('http2Transport', () => {
  it('answers with the status, the headers and the body of the upstream, and none of its pseudo-headers', async () => {
    const upstream = await upstreamOf((req, res) => {
      req.on('end', () => {
        res.writeHead(201, { 'x-upstream': 'yes' })
        res.end('created')
      })
    })

    const response = await transportOf().send(requestTo(`${upstream.origin}/a?b=1`))

    expect(response.status).toBe(201)
    expect(response.headers['x-upstream']).toBe('yes')
    expect(Object.keys(response.headers).filter(name => name.startsWith(':'))).toEqual([])
    expect(await collect(response)).toBe('created')
    expect(upstream.requests.map(received => received.target)).toEqual(['/a?b=1'])
  })

  it.each([0, -Second, NaN])('refuses a sessionIdleTimeout of %s', timeout => {
    expect(() => http2Transport({ sessionIdleTimeout: timeout })).toThrow(ErrConfiguration)
  })

  it.each([0, 65_534, 2 ** 31, 65_535.5, NaN, '16mb'])('refuses a connectionWindow of %s', window => {
    expect(() => http2Transport({ connectionWindow: window as number })).toThrow(ErrConfiguration)
  })

  it('sends the host it is given as the authority', async () => {
    const upstream = await upstreamOf(ok)

    await collect(
      await transportOf().send(requestTo(`${upstream.origin}/`, { headers: { host: 'client.example', 'x-a': '1' } })),
    )

    expect(upstream.requests[0]!.headers[':authority']).toBe('client.example')
    expect(upstream.requests[0]!.headers['x-a']).toBe('1')
  })

  it('sends a body of bytes, and a stream, whole', async () => {
    const upstream = await upstreamOf(ok)
    const transport = transportOf()
    const headers = { host: new URL(upstream.origin).host }

    await collect(
      await transport.send(
        requestTo(`${upstream.origin}/`, { method: 'POST', headers, body: ENCODER.encode('hello') }),
      ),
    )
    await collect(
      await transport.send(requestTo(`${upstream.origin}/`, { method: 'PUT', headers, body: streamOf('wor', 'ld') })),
    )

    expect(upstream.requests.map(received => [received.method, received.body.toString()])).toEqual([
      ['POST', 'hello'],
      ['PUT', 'world'],
    ])
  })

  it('rejects a body stream that is locked, and closes the stream it opened for it', async () => {
    const closed = Promise.withResolvers<void>()
    const upstream = await upstreamOf((req, res) => {
      if (req.url === '/locked') {
        req.stream.once('close', () => closed.resolve())
        return
      }
      ok(req, res)
    })
    const transport = transportOf()
    // Once connected: before, a stream that is let go is never sent.
    await collect(await transport.send(requestTo(`${upstream.origin}/`)))
    const locked = streamOf('taken')
    locked.getReader()

    const err = await rejection(
      transport.send(requestTo(`${upstream.origin}/locked`, { method: 'POST', body: locked })),
    )

    expect(err).toBeInstanceOf(Error)
    expect(await collect(await transport.send(requestTo(`${upstream.origin}/next`)))).toBe('ok')
    await closed.promise
  })

  it('shares one session between 50 requests sent at once', async () => {
    const upstream = await upstreamOf((req, res) => {
      req.on('end', () => res.end(req.url))
    })
    const transport = transportOf()

    const answers = await Promise.all(
      Array.from({ length: 50 }, async (_unused, index) =>
        collect(await transport.send(requestTo(`${upstream.origin}/${index}`))),
      ),
    )

    expect(answers).toEqual(Array.from({ length: 50 }, (_unused, index) => `/${index}`))
    expect(upstream.sessions()).toBe(1)
  })

  it('passes an answer that holds the bytes it declared', async () => {
    const upstream = await upstreamOf((req, res) => {
      req.on('end', () => {
        res.writeHead(200, { 'content-length': '5' })
        res.end('whole')
      })
    })

    const response = await transportOf().send(requestTo(`${upstream.origin}/`))

    expect(response.headers['content-length']).toBe('5')
    expect(await collect(response)).toBe('whole')
  })

  it('passes a 304 that declares a content-length, and ends its body empty', async () => {
    const upstream = await upstreamOf((req, res) => {
      req.on('end', () => {
        res.writeHead(304, { 'content-length': '99', etag: '"a"' })
        res.end()
      })
    })

    const response = await transportOf().send(requestTo(`${upstream.origin}/`))

    expect(response.status).toBe(304)
    expect(response.headers['content-length']).toBe('99')
    expect(response.headers.etag).toBe('"a"')
    expect(await collect(response)).toBe('')
  })

  describe('an answer the upstream cuts', () => {
    it.each<RawEnding>(['reset', 'close', 'short'])('fails the read when it is ended by %s', async ending => {
      const upstream = await startRawHTTP2(ending)
      onTestFinished(() => upstream.close())

      const response = await transportOf().send(requestTo(`${upstream.origin}/`))

      expect(response.status).toBe(200)
      expect(await rejection(collect(response))).toBeInstanceOf(Error)
    })
  })

  describe('what a connection may carry', () => {
    it.each<[string, HTTP2TransportOptions, Windows]>([
      ['by default', {}, { stream: 1 * MiB, connection: 16 * MiB }],
      [
        'by default, beside a setting of the caller',
        { session: { settings: { initialWindowSize: undefined, maxHeaderListSize: 4_096 } } },
        { stream: 1 * MiB, connection: 16 * MiB },
      ],
      [
        'as it is given',
        { connectionWindow: 4 * MiB, session: { settings: { initialWindowSize: 2 * MiB } } },
        { stream: 2 * MiB, connection: 4 * MiB },
      ],
      ['at the least', { connectionWindow: 65_535 }, { stream: 1 * MiB, connection: 65_535 }],
      ['at the most', { connectionWindow: 2 ** 31 - 1 }, { stream: 1 * MiB, connection: 2 ** 31 - 1 }],
    ])('opens its windows %s', async (_name, options, windows) => {
      const upstream = await startRawHTTP2('reset')
      onTestFinished(() => upstream.close())

      await rejection(
        transportOf(options)
          .send(requestTo(`${upstream.origin}/`))
          .then(collect),
      )

      expect(await upstream.windows).toEqual(windows)
    })

    it('keeps the other settings it is given', async () => {
      const upstream = await upstreamOf((req, res) => {
        req.on('end', () => res.end(String(req.stream.session!.remoteSettings.maxHeaderListSize)))
      })
      const transport = transportOf({ session: { settings: { maxHeaderListSize: 4_096 } } })

      expect(await collect(await transport.send(requestTo(`${upstream.origin}/`)))).toBe('4096')
    })

    it.each<[string, HTTP2TransportOptions['session'], number]>([
      ['left out', {}, 256],
      ['undefined', { maxSessionMemory: undefined }, 256],
      ['32', { maxSessionMemory: 32 }, 32],
    ])('gives the session the memory of a maxSessionMemory that is %s', async (_name, session, megabytes) => {
      const upstream = await upstreamOf(ok)
      const given: unknown[] = []
      const transport = transportOf({
        session: {
          ...session,
          createConnection: (authority, options) => {
            given.push(options.maxSessionMemory)
            return connect(Number(authority.port), authority.hostname)
          },
        },
      })

      expect(await collect(await transport.send(requestTo(`${upstream.origin}/`)))).toBe('ok')
      expect(given).toEqual([megabytes])
    })
  })

  describe('a session that is retired', () => {
    it('closes a session that carries nothing for the idle timeout, and opens a new one after it', async () => {
      const closed = Promise.withResolvers<void>()
      const upstream = await upstreamOf((req, res) => {
        req.stream.session!.once('close', () => closed.resolve())
        req.on('end', () => res.end('ok'))
      })
      const transport = transportOf({ sessionIdleTimeout: 20 * Millisecond })

      await collect(await transport.send(requestTo(`${upstream.origin}/`)))
      await closed.promise

      expect(await collect(await transport.send(requestTo(`${upstream.origin}/`)))).toBe('ok')
      expect(upstream.sessions()).toBe(2)
    })

    it('opens a new one after a goaway, and the old one closing does not evict it', async () => {
      const oldClosed = Promise.withResolvers<void>()
      const held = Promise.withResolvers<void>()
      let holding: Http2ServerResponse | undefined
      const upstream = await upstreamOf((req, res) => {
        if (req.url !== '/goaway') {
          req.on('end', () => res.end('ok'))
          return
        }
        const session = req.stream.session!
        session.once('close', () => oldClosed.resolve())
        session.goaway()
        holding = res
        res.write('first')
        held.resolve()
      })
      const transport = transportOf()

      const first = await transport.send(requestTo(`${upstream.origin}/goaway`))
      await held.promise
      expect(upstream.sessions()).toBe(1)

      // The goaway came before the answer: this request cannot go out on the session that said it.
      expect(await collect(await transport.send(requestTo(`${upstream.origin}/second`)))).toBe('ok')
      expect(upstream.sessions()).toBe(2)

      holding!.end()
      expect(await collect(first)).toBe('first')
      await oldClosed.promise

      expect(await collect(await transport.send(requestTo(`${upstream.origin}/third`)))).toBe('ok')
      expect(upstream.sessions()).toBe(2)
    })

    it('opens a new session for the request after one aborted with a gateway timeout', async () => {
      const reached = Promise.withResolvers<void>()
      const upstream = await upstreamOf((req, res) => {
        if (req.url === '/silent') {
          reached.resolve()
          return
        }
        req.on('end', () => res.end('ok'))
      })
      const transport = transportOf()
      const abort = new AbortController()
      const reason = new ErrHTTPGatewayTimeout()

      const sending = rejection(transport.send(requestTo(`${upstream.origin}/silent`, { signal: abort.signal })))
      await reached.promise
      abort.abort(reason)
      expect(await sending).toBe(reason)

      expect(await collect(await transport.send(requestTo(`${upstream.origin}/next`)))).toBe('ok')
      expect(upstream.sessions()).toBe(2)
    })

    it('keeps its session for the request after one aborted for another reason', async () => {
      const reached = Promise.withResolvers<void>()
      const upstream = await upstreamOf((req, res) => {
        if (req.url === '/silent') {
          reached.resolve()
          return
        }
        req.on('end', () => res.end('ok'))
      })
      const transport = transportOf()
      const abort = new AbortController()
      const reason = new Error('the client left')

      const sending = rejection(transport.send(requestTo(`${upstream.origin}/silent`, { signal: abort.signal })))
      await reached.promise
      abort.abort(reason)
      expect(await sending).toBe(reason)

      expect(await collect(await transport.send(requestTo(`${upstream.origin}/next`)))).toBe('ok')
      expect(upstream.sessions()).toBe(1)
    })
  })

  it('answers a request while 20 answers nobody reads are open', async () => {
    const sent: PromiseWithResolvers<void>[] = []
    const streams: Http2ServerResponse['stream'][] = []
    const upstream = await upstreamOf((req, res) => {
      if (req.url === '/next') {
        res.end('ok')
        return
      }
      streams.push(res.stream)
      // As much as one answer may have on its way: it is all written once it has all gone out.
      res.write(Buffer.alloc(1 * MiB), () => sent[Number(req.url.slice(1))]!.resolve())
    })
    const transport = transportOf()
    const unread: unknown[] = []

    for (let i = 0; i < 20; i++) {
      sent.push(Promise.withResolvers<void>())
      unread.push(await transport.send(requestTo(`${upstream.origin}/${i}`)))
      await sent[i]!.promise
    }

    expect(await collect(await transport.send(requestTo(`${upstream.origin}/next`)))).toBe('ok')
    expect(upstream.sessions()).toBe(1)
    expect(streams.map(stream => stream.closed)).toEqual(Array.from(unread, () => false))
  })

  describe('close()', () => {
    it('leaves nothing unhandled when it comes as a session connects, and fails the request that opened it', async () => {
      const upstream = await upstreamOf(ok)
      const transport = http2Transport({
        session: {
          createConnection: authority => {
            const socket = connect(Number(authority.port), authority.hostname)
            // Between the socket connecting and the session saying so.
            socket.once('connect', () => process.nextTick(() => void transport.close?.()))
            return socket
          },
        },
      })

      expect(await rejection(transport.send(requestTo(`${upstream.origin}/`)))).toBeInstanceOf(Error)
    })

    it('settles for each of two calls made at once', async () => {
      const upstream = await upstreamOf(ok)
      const transport = http2Transport()
      await collect(await transport.send(requestTo(`${upstream.origin}/`)))

      await expect(Promise.all([transport.close?.(), transport.close?.()])).resolves.toEqual([undefined, undefined])
    })

    it('settles with a request in flight, and fails the body of an answer it was reading', async () => {
      const upstream = await upstreamOf((_req, res) => {
        res.writeHead(200)
        res.write('abc')
      })
      const transport = http2Transport()
      onTestFinished(() => transport.close?.())

      const response = await transport.send(requestTo(`${upstream.origin}/`))
      const received: string[] = []
      const reading = rejection(
        (async () => {
          for await (const chunk of response.body as Readable) {
            received.push(Buffer.from(chunk).toString())
            await transport.close?.()
          }
        })(),
      )

      expect(await reading).toBeInstanceOf(Error)
      expect(received).toEqual(['abc'])
    })

    it.each([
      ['nothing left on it', 0],
      ['a request still on it', 1],
    ])('closes a retired connection whose upstream never does, with %s', async (_when, left) => {
      const peers: Socket[] = []
      const mute = createServer({ allowHalfOpen: true }, socket => {
        peers.push(socket)
        socket.on('error', () => undefined)
        socket.resume()
      })
      await new Promise<void>(resolve => mute.listen(0, '127.0.0.1', resolve))
      onTestFinished(() => {
        peers.forEach(socket => socket.destroy())
        mute.close()
      })
      const origin = `http://127.0.0.1:${(mute.address() as AddressInfo).port}/`
      const connected = Promise.withResolvers<void>()
      let socket: Socket | undefined
      const transport = http2Transport({
        session: {
          createConnection: authority => {
            socket = connect(Number(authority.port), authority.hostname, () => setImmediate(connected.resolve))
            return socket
          },
        },
      })
      const abort = new AbortController()

      const late = rejection(transport.send(requestTo(origin, { signal: abort.signal })))
      const held = Array.from({ length: left }, () => rejection(transport.send(requestTo(origin))))
      await connected.promise
      abort.abort(new ErrHTTPGatewayTimeout())
      await late
      await transport.close?.()

      expect(socket!.destroyed).toBe(true)
      expect(await Promise.all(held)).toEqual(Array.from({ length: left }, () => expect.any(Error)))
    })

    it('settles while a connection is still opening, and rejects the request that opened it', async () => {
      const opening = new Socket()
      onTestFinished(() => void opening.destroy())
      const transport = http2Transport({
        session: {
          // Its name is never looked up to the end.
          createConnection: () => opening.connect({ host: 'upstream.test', port: 80, lookup: () => undefined }),
        },
      })

      const sending = rejection(transport.send(requestTo('http://upstream.test/')))
      await transport.close?.()

      expect(await sending).toBeInstanceOf(Error)
    })

    it('settles with a request that has no answer yet, and rejects it', async () => {
      const reached = Promise.withResolvers<void>()
      const upstream = await upstreamOf(() => reached.resolve())
      const transport = http2Transport()
      onTestFinished(() => transport.close?.())

      const sending = rejection(transport.send(requestTo(`${upstream.origin}/`)))
      await reached.promise
      await transport.close?.()

      expect(await sending).toBeInstanceOf(Error)
    })
  })

  describe('an upstream that answers before the upload ends', () => {
    it('delivers the whole answer while the upload is open, then cancels the upload', async () => {
      const cancelled = Promise.withResolvers<void>()
      const upstream = await upstreamOf((_req, res) => {
        res.writeHead(413)
        res.end('too large')
      })
      // Sends a first chunk and then waits for more that never come.
      const upload = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(ENCODER.encode('abc'))
        },
        pull: () => new Promise<void>(() => undefined),
        cancel: () => cancelled.resolve(),
      })

      const response = await transportOf().send(
        requestTo(`${upstream.origin}/`, {
          method: 'POST',
          headers: { host: new URL(upstream.origin).host },
          body: upload,
        }),
      )

      expect(response.status).toBe(413)
      expect(await collect(response)).toBe('too large')
      await cancelled.promise
    })
  })

  it('fails for the certificate of another host with an error that holds none of the certificate', async () => {
    const key = readFileSync(new URL('../../_tests/_testdata/tls/localhost.key', import.meta.url), 'utf8')
    const cert = readFileSync(new URL('../../_tests/_testdata/tls/localhost.crt', import.meta.url), 'utf8')
    const server = createSecureServer({ cert, key }, (_req, res) => res.end('ok'))
    server.on('sessionError', () => undefined)
    await new Promise<void>(resolve => server.listen(0, 'localhost', resolve))
    onTestFinished(() => new Promise<void>(resolve => server.close(() => resolve())))

    const failure = (await rejection(
      transportOf({ session: { ca: cert, servername: 'other.example' } }).send(
        requestTo(`https://localhost:${(server.address() as AddressInfo).port}/`),
      ),
    )) as Error & { code?: string }

    expect(failure).toBeInstanceOf(Error)
    expect(failure.code).toBe('ERR_TLS_CERT_ALTNAME_INVALID')
    expect(failure).not.toHaveProperty('cert')
    expect(failure.cause).toBe(undefined)
    expect(`${failure.message}${failure.stack}`).not.toContain('DNS:localhost')
  })
})
