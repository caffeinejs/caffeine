import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { gzipSync } from 'node:zlib'

import { KiB, MiB } from '@caffeinejs/std/bytes'
import type { TestProject } from 'vitest/node'

// The origins the browser tests reach, injected with `inject('fetchyOrigins')`: two listeners of the same fixture, and
// one nothing listens on.
interface FetchyOrigins {
  readonly primary: string
  readonly secondary: string
  readonly refused: string
}

declare module 'vitest' {
  export interface ProvidedContext {
    fetchyOrigins: FetchyOrigins
  }
}

// What a test holds a request open on: it has `started` once the data request arrived, `released` when the test lets it
// go, and `disposed` when the test is over.
interface Hold {
  readonly started: PromiseWithResolvers<void>
  readonly released: PromiseWithResolvers<void>
  readonly disposed: PromiseWithResolvers<void>
}

const EXPOSED_HEADERS = 'X-Fixture, Retry-After, WWW-Authenticate'
const ALLOWED_METHODS = 'GET, POST, DELETE, OPTIONS'
const ALLOWED_HEADERS = 'Content-Type, Authorization'
// The Vitest browser page: an HTTP origin on a loopback host.
const RUNNER_ORIGIN = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+$/
const REDIRECT_TARGET = '/echo/redirect'
const BEARER = 'Bearer browser-test'
const DROP_BODY_LENGTH = 8
const DROP_BODY_SENT = Uint8Array.of(0, 1, 2, 3)
const LARGE_BODY = Buffer.alloc(1 * MiB, 0x61)
// About 1 KiB on the wire, 1 MiB decoded.
const GZIP_LARGE_BODY = gzipSync(LARGE_BODY)
// Random bytes do not compress: 1 KiB decoded is a little more on the wire.
const GZIP_RANDOM_BODY = gzipSync(randomBytes(1 * KiB))

function listen(server: Server): Promise<AddressInfo> {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve(server.address() as AddressInfo)
    })
  })
}

function closeServer(server: Server): Promise<void> {
  return new Promise(resolve => {
    if (!server.listening) {
      resolve()
      return
    }

    server.close(() => resolve())
    server.closeAllConnections()
  })
}

function collect(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.once('end', () => resolve(Buffer.concat(chunks)))
    req.once('error', reject)
  })
}

function closed(res: ServerResponse): Promise<void> {
  return new Promise(resolve => res.once('close', resolve))
}

function sendJSON(res: ServerResponse, status: number, value: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers })
  res.end(JSON.stringify(value))
}

function sendEmpty(res: ServerResponse, status: number, headers: Record<string, string> = {}): void {
  res.writeHead(status, headers)
  res.end()
}

function applyCORS(req: IncomingMessage, res: ServerResponse, pathname: string): void {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Access-Control-Expose-Headers', EXPOSED_HEADERS)

  // A cross-origin redirect can serialize the request's origin as "null": the redirected request carries no
  // credentials, so a wildcard answers it.
  if (pathname === REDIRECT_TARGET) {
    res.setHeader('Access-Control-Allow-Origin', '*')
    return
  }

  const origin = req.headers.origin

  if (origin !== undefined && RUNNER_ORIGIN.test(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin)
    res.setHeader('Access-Control-Allow-Credentials', 'true')
    res.setHeader('Vary', 'Origin')
  }
}

// Starts two loopback HTTP listeners that serve the same fixture, and provides their origins. Every piece of state lives
// in this closure and ends with it.
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const holds = new Map<string, Hold>()
  const counters = new Map<string, number>()
  const origins = { primary: '', secondary: '' }

  function hold(id: string): Hold {
    let found = holds.get(id)

    if (found === undefined) {
      found = {
        started: Promise.withResolvers<void>(),
        released: Promise.withResolvers<void>(),
        disposed: Promise.withResolvers<void>(),
      }
      holds.set(id, found)
    }

    return found
  }

  function dispose(id: string): void {
    holds.get(id)?.disposed.resolve()
    holds.delete(id)
  }

  // Holds the response until the test releases or disposes it, or the client goes away.
  async function holdUntilReleased(id: string, res: ServerResponse): Promise<void> {
    const found = hold(id)

    found.started.resolve()
    await Promise.race([found.released.promise, found.disposed.promise, closed(res)])
  }

  async function echo(req: IncomingMessage, res: ServerResponse, own: string): Promise<void> {
    const bytes = await collect(req)
    const contentType = req.headers['content-type']
    let body: string | null = bytes.toString('utf8')
    const parts: unknown[] = []

    if (contentType?.toLowerCase().startsWith('multipart/form-data') === true) {
      const form = await new Response(bytes, { headers: { 'content-type': contentType } }).formData()

      body = null

      for (const [name, value] of form) {
        if (typeof value === 'string') {
          parts.push({ name, value })
          continue
        }

        parts.push({
          name,
          filename: value.name,
          type: value.type,
          bytes: Array.from(new Uint8Array(await value.arrayBuffer())),
        })
      }
    }

    sendJSON(res, 200, { method: req.method, target: req.url, origin: own, headers: req.headers, body, parts })
  }

  async function control(req: IncomingMessage, res: ServerResponse, id: string, action: string | undefined) {
    if (req.method === 'DELETE') {
      dispose(id)
      sendEmpty(res, 204)
      return
    }

    const found = hold(id)

    if (action === 'release') {
      found.released.resolve()
      sendEmpty(res, 204)
      return
    }

    const status = await Promise.race([
      found.started.promise.then(() => 204),
      found.disposed.promise.then(() => 410),
      closed(res).then(() => undefined),
    ])

    if (status !== undefined) {
      sendEmpty(res, status)
    }
  }

  async function dispatch(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const own = url.origin
    const other = own === origins.primary ? origins.secondary : origins.primary
    const [, root, second, third] = url.pathname.split('/')

    switch (root) {
      case 'echo':
        await echo(req, res, own)
        return

      case 'status':
        res.writeHead(Number(second), {
          'Content-Type': url.searchParams.get('type') === 'json' ? 'application/json' : 'text/plain',
          'X-Fixture': 'status',
        })
        res.end(url.searchParams.get('body') ?? '')
        return

      case 'hang':
        await holdUntilReleased(second, res)
        res.destroy()
        return

      case 'control':
        await control(req, res, second, third)
        return

      case 'redirect':
        await collect(req)
        sendEmpty(res, Number(second), { Location: `${third === 'same' ? own : other}${REDIRECT_TARGET}` })
        return

      case 'drop':
        if (second === 'headers') {
          req.socket.destroy()
          return
        }

        // The first attempt is dropped before any header, the second answers: the retry a network error earns.
        if (second === 'attempt') {
          const attempt = url.searchParams.get('attempt')

          if (attempt === '1') {
            req.socket.destroy()
          } else if (attempt === '2') {
            sendJSON(res, 200, { attempt: 2 })
          } else {
            sendEmpty(res, 400)
          }

          return
        }

        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(DROP_BODY_LENGTH) })
        res.write(DROP_BODY_SENT)
        await holdUntilReleased(third, res)
        res.destroy()
        return

      case 'retry': {
        const attempt = (counters.get(second) ?? 0) + 1
        counters.set(second, attempt)

        if (attempt === 1) {
          sendJSON(res, 503, {}, { 'Retry-After': '1' })
        } else {
          sendJSON(res, 200, { attempt })
        }

        return
      }

      case 'cookie': {
        const name = `fetchy_${second}`

        if (third === 'set') {
          sendEmpty(res, 204, { 'Set-Cookie': `${name}=seen; Path=/cookie/${second}/; HttpOnly; SameSite=Lax` })
          return
        }

        const sent = (req.headers.cookie ?? '').split('; ').find(cookie => cookie.startsWith(`${name}=`))

        sendJSON(res, 200, { value: sent === undefined ? null : sent.slice(name.length + 1) })
        return
      }

      case 'large':
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(LARGE_BODY.length) })
        res.end(LARGE_BODY)
        return

      case 'gzip-random':
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Encoding': 'gzip',
          'Content-Length': String(GZIP_RANDOM_BODY.length),
        })
        res.end(GZIP_RANDOM_BODY)
        return

      case 'gzip-large':
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Encoding': 'gzip',
          'Content-Length': String(GZIP_LARGE_BODY.length),
        })
        res.end(GZIP_LARGE_BODY)
        return

      case 'auth': {
        const authorization = req.headers.authorization ?? null

        if (authorization !== BEARER) {
          sendEmpty(res, 401, { 'WWW-Authenticate': 'Bearer realm="fetchy"' })
          return
        }

        sendJSON(res, 200, { authorization })
        return
      }

      default:
        sendEmpty(res, 404)
    }
  }

  // Both listeners serve the same fixture; a request's own origin is the listener it reached.
  function handler(req: IncomingMessage, res: ServerResponse): void {
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${req.socket.localPort}`)

    // A preflight is answered before anything counts it.
    applyCORS(req, res, url.pathname)

    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', ALLOWED_METHODS)
      res.setHeader('Access-Control-Allow-Headers', ALLOWED_HEADERS)
      sendEmpty(res, 204)
      return
    }

    dispatch(req, res, url).catch((error: unknown) => {
      // A broken fixture fails a browser test; this is the only trace of why.
      console.error(`browser fixture: ${req.method} ${req.url} failed`, error)

      if (res.headersSent) {
        res.destroy()
      } else {
        sendEmpty(res, 500)
      }
    })
  }

  const servers = [createServer(handler), createServer(handler)]

  async function close(): Promise<void> {
    for (const id of [...holds.keys()]) {
      dispose(id)
    }

    await Promise.all(servers.map(closeServer))
  }

  try {
    const [a, b] = await Promise.all(servers.map(listen))
    origins.primary = `http://127.0.0.1:${a.port}`
    origins.secondary = `http://127.0.0.1:${b.port}`

    // A port nothing listens on: bound for an instant, then released.
    const probe = createServer()
    const { port } = await listen(probe)
    await closeServer(probe)

    project.provide('fetchyOrigins', { ...origins, refused: `http://127.0.0.1:${port}` })
  } catch (error) {
    await close()
    throw error
  }

  return close
}
