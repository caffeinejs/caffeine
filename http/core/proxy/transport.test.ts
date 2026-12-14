import { readFileSync, rmSync, mkdtempSync } from 'node:fs'
import { createServer, type RequestListener } from 'node:http'
import { createServer as createHTTPSServer } from 'node:https'
import { createServer as createTCPServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Readable } from 'node:stream'
import { finished } from 'node:stream/promises'

import { describe, expect, it, onTestFinished } from 'vitest'

import { ErrHTTPGatewayTimeout } from '../error/http.js'
import { collect, rejection, requestTo, startUpstream, streamOf, type Upstream } from './proxy.testkit.js'
import { httpTransport, withoutReceived, type ProxyTransport } from './transport.js'

const key = readFileSync(new URL('../../_tests/_testdata/tls/localhost.key', import.meta.url), 'utf8')
const cert = readFileSync(new URL('../../_tests/_testdata/tls/localhost.crt', import.meta.url), 'utf8')

const ENCODER = new TextEncoder()

/** Answers once the request has been read to its end. */
const ok: RequestListener = (req, res) => {
  req.on('end', () => res.end('ok'))
}

/** An upstream that is closed when the test ends. */
async function upstreamOf(handler: RequestListener, tls?: { cert: string; key: string }): Promise<Upstream> {
  const upstream = await startUpstream(handler, tls)
  onTestFinished(() => upstream.close())
  return upstream
}

/** A transport that is closed when the test ends, before the upstreams it talks to. */
function transportOf(options?: Parameters<typeof httpTransport>[0]): ProxyTransport {
  const transport = httpTransport(options)
  onTestFinished(() => transport.close?.())
  return transport
}

/** Every field of an error as text, those of its causes included: what a logger may write of it. */
function contentsOf(err: unknown): string {
  return err instanceof Error
    ? Object.getOwnPropertyNames(err)
        .map(name => contentsOf((err as unknown as Record<string, unknown>)[name]))
        .join('\n')
    : String(err)
}

describe('httpTransport', () => {
  it('answers with the status, the headers and the body of the upstream', async () => {
    const upstream = await upstreamOf((req, res) => {
      req.on('end', () => {
        res.writeHead(201, { 'x-upstream': 'yes' })
        res.end('created')
      })
    })

    const response = await transportOf().send(requestTo(`${upstream.origin}/a?b=1`))

    expect(response.status).toBe(201)
    expect(response.headers['x-upstream']).toBe('yes')
    expect(await collect(response)).toBe('created')
    expect(upstream.requests.map(received => received.target)).toEqual(['/a?b=1'])
  })

  it('sends the headers it is given, and the host among them as it is', async () => {
    const upstream = await upstreamOf(ok)

    const response = await transportOf().send(
      requestTo(`${upstream.origin}/`, { headers: { host: 'client.example', 'x-a': '1' } }),
    )
    await collect(response)

    expect(upstream.requests[0]!.headers.host).toBe('client.example')
    expect(upstream.requests[0]!.headers['x-a']).toBe('1')
  })

  it('sends a body of bytes whole', async () => {
    const upstream = await upstreamOf(ok)

    const response = await transportOf().send(
      requestTo(`${upstream.origin}/`, {
        method: 'POST',
        headers: { host: new URL(upstream.origin).host, 'content-length': '5' },
        body: ENCODER.encode('hello'),
      }),
    )
    await collect(response)

    expect(upstream.requests[0]!.body.toString()).toBe('hello')
  })

  it('reuses its connection for the next request', async () => {
    const ports: (number | undefined)[] = []
    const upstream = await upstreamOf((req, res) => {
      ports.push(req.socket.remotePort)
      req.on('end', () => res.end('ok'))
    })
    const transport = transportOf()

    await collect(await transport.send(requestTo(`${upstream.origin}/one`)))
    await collect(await transport.send(requestTo(`${upstream.origin}/two`)))

    expect(ports).toHaveLength(2)
    expect(ports[0]).toBeTypeOf('number')
    expect(ports[1]).toBe(ports[0])
  })

  it('closes the connections it holds on close()', async () => {
    const closed = Promise.withResolvers<void>()
    const upstream = await upstreamOf((req, res) => {
      req.socket.once('close', () => closed.resolve())
      req.on('end', () => res.end('ok'))
    })
    const transport = httpTransport()
    onTestFinished(() => transport.close?.())

    await collect(await transport.send(requestTo(`${upstream.origin}/`)))
    await transport.close?.()

    await closed.promise
  })

  it.each([
    ['head', 'HTTP/1.1 200 OK\r\nSet-Cookie: session=abc\r\nBad\x01Name: x\r\n\r\n'],
    ['status line', 'SSH-2.0-OpenSSH_9.6 session=abc\r\n\r\n'],
  ])('fails for a malformed %s with an error that holds none of the bytes received', async (_part, written) => {
    const server = createTCPServer(socket => {
      socket.on('error', () => undefined)
      socket.once('data', () => socket.end(written))
    })
    await new Promise<void>(resolve => server.listen(0, 'localhost', resolve))
    onTestFinished(() => new Promise<void>(resolve => server.close(() => resolve())))

    const failure = await rejection(
      transportOf().send(requestTo(`http://localhost:${(server.address() as AddressInfo).port}/`)),
    )

    expect(failure).toBeInstanceOf(Error)
    expect((failure as { code?: string }).code).toMatch(/^HPE_/)
    expect(contentsOf(failure)).not.toContain('session=abc')
  })

  it('sends through a unix socket, with the host and the path of the URL', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'cf-'))
    onTestFinished(() => rmSync(directory, { recursive: true, force: true }))
    const socketPath = join(directory, 's')
    const seen: { host?: string | undefined; url?: string | undefined }[] = []
    const server = createServer((req, res) => {
      seen.push({ host: req.headers.host, url: req.url })
      res.end('over a socket')
    })
    await new Promise<void>(resolve => server.listen(socketPath, resolve))
    onTestFinished(
      () =>
        new Promise<void>(resolve => {
          server.close(() => resolve())
          server.closeAllConnections()
        }),
    )

    const response = await transportOf({ socketPath }).send(requestTo('http://billing.internal/v2/a?b=1'))

    expect(response.status).toBe(200)
    expect(await collect(response)).toBe('over a socket')
    expect(seen).toEqual([{ host: 'billing.internal', url: '/v2/a?b=1' }])
  })

  describe('over TLS', () => {
    it('answers a request whose host is another name than the upstream is reached by', async () => {
      const upstream = await upstreamOf(ok, { cert, key })

      const response = await transportOf({ agent: { ca: cert } }).send(
        requestTo(`${upstream.origin}/`, { headers: { host: 'client.example' } }),
      )

      expect(response.status).toBe(200)
      expect(await collect(response)).toBe('ok')
      expect(upstream.requests[0]!.headers.host).toBe('client.example')
    })
  })

  it('checks the certificate of an upstream reached by its address against that address', async () => {
    const server = createHTTPSServer({ cert, key }, (_req, res) => res.end('ok'))
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    onTestFinished(() => new Promise<void>(resolve => void server.close(() => resolve())))

    const response = await transportOf({ agent: { ca: cert } }).send(
      requestTo(`https://127.0.0.1:${(server.address() as AddressInfo).port}/`),
    )

    expect(response.status).toBe(200)
    expect(await collect(response)).toBe('ok')
  })

  it('hands over an error that holds nothing of the upstream as it is, whatever caused it', () => {
    const err = new Error('socket hang up', { cause: new Error('read ECONNRESET') })

    expect(withoutReceived(err)).toBe(err)
  })

  it('fails for the certificate of another host with an error that holds none of the certificate', async () => {
    const upstream = await upstreamOf(ok, { cert, key })

    const failure = await rejection(
      transportOf({ agent: { ca: cert, servername: 'other.example' } }).send(requestTo(`${upstream.origin}/`)),
    )

    expect(failure).toBeInstanceOf(Error)
    expect((failure as { code?: string }).code).toBe('ERR_TLS_CERT_ALTNAME_INVALID')
    expect(contentsOf(failure)).not.toContain('DNS:localhost')
    expect(failure).not.toHaveProperty('cert')
  })

  describe('framing a stream', () => {
    // Node adds no framing to a DELETE: bytes written after the head would be read as the next request.
    it('sends a chunked stream on DELETE as one request with that body', async () => {
      const smuggled = 'GET /smuggled HTTP/1.1\r\nhost: x\r\n\r\n'
      const upstream = await upstreamOf(ok)
      const transport = transportOf()

      await collect(
        await transport.send(
          requestTo(`${upstream.origin}/a`, {
            method: 'DELETE',
            headers: { host: new URL(upstream.origin).host },
            body: streamOf(smuggled.slice(0, 10), smuggled.slice(10)),
          }),
        ),
      )
      // A second request on the same connection shows what the upstream made of the bytes before it.
      await collect(await transport.send(requestTo(`${upstream.origin}/after`)))

      expect(upstream.requests.map(received => [received.method, received.target])).toEqual([
        ['DELETE', '/a'],
        ['GET', '/after'],
      ])
      expect(upstream.requests[0]!.body.toString()).toBe(smuggled)
      expect(upstream.requests[0]!.headers['transfer-encoding']).toBe('chunked')
    })

    it('sends a stream with a content-length as it declares, not chunked', async () => {
      const upstream = await upstreamOf(ok)

      await collect(
        await transportOf().send(
          requestTo(`${upstream.origin}/`, {
            method: 'POST',
            headers: { host: new URL(upstream.origin).host, 'content-length': '5' },
            body: streamOf('he', 'llo'),
          }),
        ),
      )

      expect(upstream.requests[0]!.headers['content-length']).toBe('5')
      expect(upstream.requests[0]!.headers['transfer-encoding']).toBe(undefined)
      expect(upstream.requests[0]!.body.toString()).toBe('hello')
    })
  })

  describe('failing', () => {
    it('rejects with the error its upload stream failed with, before the head', async () => {
      const upstream = await upstreamOf(() => undefined)
      const boom = new Error('upload failed')
      const upload = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(ENCODER.encode('abc'))
          controller.error(boom)
        },
      })

      const err = await rejection(
        transportOf().send(
          requestTo(`${upstream.origin}/`, {
            method: 'POST',
            headers: { host: new URL(upstream.origin).host },
            body: upload,
          }),
        ),
      )

      expect(err).toBe(boom)
    })

    it('rejects with the reason of a signal that aborts before the head', async () => {
      const reached = Promise.withResolvers<void>()
      const upstream = await upstreamOf(() => reached.resolve())
      const abort = new AbortController()
      const reason = new ErrHTTPGatewayTimeout()

      const sending = rejection(transportOf().send(requestTo(`${upstream.origin}/`, { signal: abort.signal })))
      await reached.promise
      abort.abort(reason)

      expect(await sending).toBe(reason)
    })

    it('rejects with the reason of a signal that had aborted already, and reaches no upstream', async () => {
      const upstream = await upstreamOf(ok)
      const reason = new ErrHTTPGatewayTimeout()

      const err = await rejection(
        transportOf().send(requestTo(`${upstream.origin}/`, { signal: AbortSignal.abort(reason) })),
      )

      expect(err).toBe(reason)
      expect(upstream.requests).toHaveLength(0)
    })

    it('fails the body, with the reason, when the signal aborts after the head', async () => {
      const upstream = await upstreamOf((_req, res) => {
        res.writeHead(200, { 'content-length': '10' })
        res.write('abc')
      })
      const abort = new AbortController()
      const reason = new ErrHTTPGatewayTimeout()

      const response = await transportOf().send(requestTo(`${upstream.origin}/`, { signal: abort.signal }))
      const received: string[] = []
      const reading = (async () => {
        for await (const chunk of response.body as Readable) {
          received.push(Buffer.from(chunk).toString())
          abort.abort(reason)
        }
      })()

      expect(await rejection(reading)).toBe(reason)
      expect(received).toEqual(['abc'])
    })
  })

  describe('an upstream that answers before the upload ends', () => {
    it('delivers the answer while the upload is open, then cancels the upload', async () => {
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

  it('rejects a body stream that is locked, and gives its connection up to the next request', async () => {
    const upstream = await upstreamOf(ok)
    const transport = transportOf({ agent: { maxSockets: 1 } })
    const locked = streamOf('taken')
    locked.getReader()

    const err = await rejection(transport.send(requestTo(`${upstream.origin}/`, { method: 'POST', body: locked })))

    expect(err).toBeInstanceOf(Error)
    expect(await collect(await transport.send(requestTo(`${upstream.origin}/next`)))).toBe('ok')
  })

  it('does not raise an unhandled error when its answer fails before anything reads it', async () => {
    const upstream = await upstreamOf((_req, res) => {
      res.writeHead(200, { 'content-length': '10' })
      res.write('abc', () => res.socket!.destroy())
    })

    const response = await transportOf().send(requestTo(`${upstream.origin}/`))
    await finished(response.body as Readable).catch(() => undefined)

    expect((response.body as Readable).destroyed).toBe(true)
  })
})
