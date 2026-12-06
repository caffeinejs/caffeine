import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
} from 'node:http'
import type { AddressInfo } from 'node:net'
import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'

import { $t } from '@caffeinejs/application/schema'
import { CaffeineIoC, Profile } from '@caffeinejs/di'
import { Controller, ErrHTTPNotFound, Get, NDJSON, Router } from '@caffeinejs/http'
import { compression, isCompressible } from '@caffeinejs/http/compress'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { startApp } from './internal/app.js'

/**
 * Handlers that answer with a generator or an async iterable, over a real socket, read by real clients. No external
 * system, so this spec never skips.
 */

const encoder = new TextEncoder()

// An upstream model registry's pull progress, as it is on the wire.
const PULL_FEED =
  '{"status":"pulling manifest"}\n{"status":"downloading","completed":512,"total":1024}\n{"status":"success"}\n'

// Log rows whose text JSON must escape to keep one row per line.
const LOG_ROWS = [
  { level: 'error', message: 'Request failed\n    at handler (app.ts:12:5)\n    at run (server.ts:40:9)' },
  { level: 'info', message: 'Café ☕ 注文 "#42" shipped\ttoday' },
  { level: 'warn', message: 'path C:\\temp\\out and a \r carriage return' },
]

// A table read through a driver's object-mode stream: `cost` is internal, and the response schema leaves it out.
function* orderRows(count: number) {
  for (let id = 0; id < count; id++) {
    yield { id, total: id * 10, cost: id * 7 }
  }
}

// A producer waits on `wait()` before it writes what follows what the client has read, and the client calls `open()`
// once it has read the chunk before. An `open()` that comes before the producer waits is kept, so neither side depends
// on which reaches its call first.
class Gate {
  #waiting: (() => void) | undefined
  #credits = 0

  wait(): Promise<void> {
    if (this.#credits > 0) {
      this.#credits--
      return Promise.resolve()
    }

    return new Promise<void>(resolve => (this.#waiting = resolve))
  }

  open(): void {
    const resolve = this.#waiting
    if (resolve === undefined) {
      this.#credits++
      return
    }

    this.#waiting = undefined
    resolve()
  }

  // A producer still waiting is let go, so closing the server does not wait on it.
  close(): void {
    const resolve = this.#waiting
    this.#waiting = undefined
    this.#credits = 0
    resolve?.()
  }
}

// A fake language model: a token exists only once the client has read the one before.
class ModelStub {
  constructor(readonly gate: Gate) {}

  async *tokens(prompt: string) {
    const tokens = ['Hello', ', ', prompt, '!']
    for (const [i, token] of tokens.entries()) {
      if (i > 0) {
        await this.gate.wait()
      }
      yield token
    }
  }
}

interface UserRow {
  id: number
  email: string
  passwordHash: string
}

interface CursorStats {
  opened: number
  reads: number
  readonly closed: PromiseWithResolvers<void>
}

// A fake database cursor: `rows === Infinity` never ends.
class UserCursor implements AsyncIterable<UserRow> {
  constructor(
    readonly rows: number,
    readonly stats: CursorStats,
  ) {}

  [Symbol.asyncIterator](): AsyncIterator<UserRow> {
    this.stats.opened++
    let i = 0

    return {
      // Each row is one turn of the event loop, as a cursor's is: the client and the server share it, and a source that
      // never lets it turn starves the client reading the answer.
      next: async () => {
        this.stats.reads++
        await new Promise(resolve => setImmediate(resolve))
        if (i >= this.rows) {
          return { done: true, value: undefined }
        }

        const id = i++
        return { done: false, value: { id, email: `user${id}@example.test`, passwordHash: `hash-${id}` } }
      },
      return: () => {
        this.stats.closed.resolve()
        return Promise.resolve({ done: true, value: undefined })
      },
    }
  }
}

interface FileServer {
  readonly origin: string
  close(): Promise<void>
}

// A file server that can cut a body mid-way, which `internal/upstream.ts`'s `startUpstream`, scripting whole replies,
// cannot.
// The file server sends the rest of `/file` only once the test has read its first part: `fileGate`.
async function startFileServer(fileGate: PromiseWithResolvers<void>): Promise<FileServer> {
  const server: Server = createServer((req, res) => {
    if (req.url === '/file') {
      res.write(encoder.encode('part-1|'))
      void fileGate.promise.then(() => {
        res.write(encoder.encode('part-2|'))
        res.end(encoder.encode('part-3'))
      })
    } else if (req.url === '/cut') {
      // Destroyed once the first part is out: the head and the part reach the client, then the body is cut.
      res.write(encoder.encode('part-1|'), () => res.socket!.destroy())
    } else if (req.url === '/pull.ndjson') {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' }).end(PULL_FEED)
    } else {
      res.writeHead(404).end()
    }
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))

  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () =>
      new Promise<void>(resolve => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}

@Controller('/reports')
@Profile('e2e-streaming')
class ReportsController {
  @Get('/daily')
  async *daily() {
    yield { day: 1, total: 10 }
    yield { day: 2, total: 12 }
  }
}
void ReportsController

function routes(
  fileOrigin: string,
  gate: Gate,
  stats: CursorStats,
  feedClosed: PromiseWithResolvers<void>,
): Router<any, any, any, any, any>[] {
  return [
    new Router('/chat').get('/').handler(ctx => new ModelStub(gate).tokens(ctx.req.query('prompt') ?? 'there')),
    new Router('/users')
      .get('/export')
      .schema({ response: { 200: $t.Object({ id: $t.Number(), email: $t.String() }) } })
      .handler(ctx => new UserCursor(ctx.req.header('x-endless') === '1' ? Infinity : 5_000, stats)),
    new Router('/tenants').get('/:tenant/export').handler(async function* (ctx) {
      if (ctx.req.param('tenant') !== 'acme') {
        throw new ErrHTTPNotFound()
      }
      yield* new UserCursor(3, stats)
    }),
    new Router('/prices')
      .get('/')
      .produces('text/event-stream')
      .handler(async function* () {
        yield 'data: {"price":100}\n\n'
        await gate.wait()
        yield 'data: {"price":101}\n\n'
      }),
    new Router('/files').get('/:name', async function* (ctx) {
      const upstream = await fetch(`${fileOrigin}/${ctx.req.param('name')}`)
      for await (const chunk of upstream.body!) {
        yield chunk
      }
    }),
    new Router('/audit').get('/tail').handler(() =>
      NDJSON(
        (async function* () {
          for (let seq = 1; seq <= 3; seq++) {
            // The next event happens only once the client parsed the one before.
            if (seq > 1) {
              await gate.wait()
            }
            yield { seq, action: `login-${seq}` }
          }
        })(),
      ),
    ),
    new Router('/orders')
      .get('/export')
      .schema({ response: { 200: $t.Object({ id: $t.Number(), total: $t.Number() }) } })
      .handler(() => NDJSON(Readable.from(orderRows(1_000)))),
    new Router('/logs').get('/recent').handler(() =>
      NDJSON(
        (function* () {
          yield* LOG_ROWS
        })(),
      ),
    ),
    new Router('/feed').get('/live').handler(() => {
      let tick = 0
      // Endless, as a change feed is: only the client leaving ends it. Each row is one turn of the event loop, as a
      // feed's is: the client shares it, and a source that never lets it turn starves the client reading the answer.
      const feed = new Readable({
        objectMode: true,
        read: () => void setImmediate(() => feed.push({ tick: tick++ })),
      })
      feed.on('close', () => feedClosed.resolve())
      return NDJSON(feed)
    }),
    new Router('/jobs').get('/:id/progress').handler(ctx => {
      const id = ctx.req.param('id')
      return NDJSON(
        (async function* () {
          if (id !== 'job-1') {
            throw new ErrHTTPNotFound()
          }
          yield { pct: 0 }
          yield { pct: 50 }
          yield { pct: 100, done: true }
        })(),
      )
    }),
    new Router('/models').get('/pull', async () => NDJSON((await fetch(`${fileOrigin}/pull.ndjson`)).body!)),
    new Router('/health').get('/', () => 'ok'),
  ]
}

interface Reply {
  readonly status: number
  readonly headers: IncomingHttpHeaders
  readonly body: string
}

// `node:http`, which shows what is on the wire and, unlike `fetch`, adds no header of its own.
function call(origin: string, path: string, headers: Record<string, string> = {}): Promise<Reply> {
  const url = new URL(path, origin)

  return new Promise((resolve, reject) => {
    httpRequest({ host: '127.0.0.1', port: url.port, path: url.pathname, headers }, res => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('end', () =>
        resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks).toString() }),
      )
    })
      .on('error', reject)
      .end()
  })
}

interface Fixture {
  readonly origin: string
  readonly gate: Gate
  readonly stats: CursorStats
  readonly fileGate: PromiseWithResolvers<void>
  readonly feedClosed: PromiseWithResolvers<void>
  close(): Promise<void>
}

// Everything a test holds on to is made here, per test, and reached only through what this returns.
async function startFixture(): Promise<Fixture> {
  const gate = new Gate()
  const stats: CursorStats = { opened: 0, reads: 0, closed: Promise.withResolvers() }
  const fileGate = Promise.withResolvers<void>()
  const feedClosed = Promise.withResolvers<void>()
  const files = await startFileServer(fileGate)
  const running = await startApp(
    app =>
      app
        .use(compression(c => c.compressible(t => isCompressible(t) || t.startsWith('application/x-ndjson'))))
        .mount(...routes(files.origin, gate, stats, feedClosed)),
    { container: new CaffeineIoC({ profiles: ['e2e-streaming'] }) },
  )

  return {
    origin: running.origin,
    gate,
    stats,
    fileGate,
    feedClosed,
    close: async () => {
      await running.close()
      await files.close()
    },
  }
}

describe('streaming responses over HTTP/1.1', () => {
  let fixture: Fixture

  beforeEach(async () => {
    fixture = await startFixture()
  })

  afterEach(async () => {
    fixture.gate.close()
    fixture.fileGate.resolve()
    await fixture.close()
  })

  it('streams a chat completion token by token: each token arrives before the model produces the next', async () => {
    const res = await fetch(`${fixture.origin}/chat?prompt=Ada`, { headers: { 'accept-encoding': 'gzip' } })
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader()
    let text = ''

    // Compressed, yet still streaming.
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8')
    expect(res.headers.get('content-encoding')).toBe('gzip')

    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      text += next.value
      // The model produces the next token only now: the test can only finish if every token was sent on its own.
      fixture.gate.open()
    }

    expect(text).toBe('Hello, Ada!')
  })

  it('exports a table as NDJSON through a cursor, without the column the response schema leaves out', async () => {
    const res = await call(fixture.origin, '/users/export')
    const lines = res.body.split('\n')
    lines.pop()

    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toBe('application/x-ndjson')
    expect(res.headers['transfer-encoding']).toBe('chunked')
    expect(res.headers['content-length']).toBe(undefined)
    expect(lines).toHaveLength(5_000)
    expect(JSON.parse(lines[0]!)).toEqual({ id: 0, email: 'user0@example.test' })
    expect((JSON.parse(lines.at(-1)!) as { id: number }).id).toBe(4999)
    expect(lines.some(line => line.includes('passwordHash'))).toBe(false)
  })

  it('closes the cursor when the client drops the export mid-way, and keeps serving', async () => {
    const url = new URL('/users/export', fixture.origin)

    await new Promise<void>((resolve, reject) => {
      const req = httpRequest(
        { host: '127.0.0.1', port: url.port, path: url.pathname, headers: { 'x-endless': '1' } },
        res => {
          res.once('data', () => {
            req.destroy()
            resolve()
          })
        },
      )
      req.on('error', err => ((err as NodeJS.ErrnoException).code === 'ECONNRESET' ? undefined : reject(err)))
      req.end()
    })

    // The cursor never ends: only the cancel's `return()` can resolve this.
    await fixture.stats.closed.promise
    const next = await fetch(`${fixture.origin}/health`)

    expect(next.status).toBe(200)
    expect(await next.text()).toBe('ok')
  })

  it('answers a missing tenant with a problem, not a broken stream', async () => {
    const missing = await fetch(`${fixture.origin}/tenants/missing/export`, {
      headers: { accept: 'application/problem+json' },
    })

    expect(missing.status).toBe(404)
    expect(missing.headers.get('content-type')).toBe('application/problem+json; charset=utf-8')
    await missing.body?.cancel()

    const acme = await fetch(`${fixture.origin}/tenants/acme/export`)
    const lines = (await acme.text()).split('\n')
    lines.pop()

    expect(acme.status).toBe(200)
    expect(lines).toHaveLength(3)
  })

  it('pushes server-sent events written by the handler as they happen', async () => {
    const res = await fetch(`${fixture.origin}/prices`)
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader()
    let text = ''

    async function frame(): Promise<string> {
      while (!text.includes('\n\n')) {
        const next = await reader.read()
        if (next.done) {
          break
        }
        text += next.value
      }
      const end = text.indexOf('\n\n')
      const found = text.slice(0, end)
      text = text.slice(end + 2)
      return found
    }

    expect(res.headers.get('content-type')).toMatch(/^text\/event-stream/)
    expect(await frame()).toBe('data: {"price":100}')

    // The second price exists only after the first frame was read.
    fixture.gate.open()
    expect(await frame()).toBe('data: {"price":101}')
    await reader.cancel()
  })

  it('relays an upstream download chunk by chunk', async () => {
    const res = await fetch(`${fixture.origin}/files/file`)

    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/octet-stream')

    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader()
    let text = ''
    while (!text.includes('part-1|')) {
      const next = await reader.read()
      if (next.done) {
        break
      }
      text += next.value
    }
    // The rest exists only now: a relay that waited for the whole download would not have sent the first part.
    expect(text).toBe('part-1|')

    fixture.fileGate.resolve()
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      text += next.value
    }
    expect(text).toBe('part-1|part-2|part-3')
  })

  it("fails the client's download when the upstream cuts mid-way, and keeps serving", async () => {
    const res = await fetch(`${fixture.origin}/files/cut`)

    expect(res.status).toBe(200)
    await expect(res.arrayBuffer()).rejects.toThrow()

    const next = await fetch(`${fixture.origin}/health`)
    expect(next.status).toBe(200)
    expect(await next.text()).toBe('ok')
  })

  it("answers HEAD on the export under its GET's type, closing the cursor after its first row", async () => {
    const res = await fetch(`${fixture.origin}/users/export`, { method: 'HEAD' })

    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/x-ndjson')
    expect(await res.text()).toBe('')
    expect(fixture.stats.opened).toBe(1)
    await fixture.stats.closed.promise
    expect(fixture.stats.reads).toBe(1)
  })

  it('serves a controller method written as an async generator', async () => {
    const res = await fetch(`${fixture.origin}/reports/daily`)

    expect(res.headers.get('content-type')).toBe('application/x-ndjson')
    expect(await res.text()).toBe('{"day":1,"total":10}\n{"day":2,"total":12}\n')
  })

  it('tails an audit log as NDJSON over gzip: the client parses each event before the next one exists', async () => {
    const res = await fetch(`${fixture.origin}/audit/tail`, { headers: { 'accept-encoding': 'gzip' } })
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader()
    const events: unknown[] = []
    let pending = ''

    expect(res.headers.get('content-type')).toBe('application/x-ndjson')
    expect(res.headers.get('content-encoding')).toBe('gzip')

    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      const lines = (pending + next.value).split('\n')
      pending = lines.pop()!
      for (const line of lines) {
        events.push(JSON.parse(line))
        // The audit log writes the next event only now: the test finishes only if each one was sent on its own.
        fixture.gate.open()
      }
    }

    expect(pending).toBe('')
    expect(events).toEqual([
      { seq: 1, action: 'login-1' },
      { seq: 2, action: 'login-2' },
      { seq: 3, action: 'login-3' },
    ])
  })

  it("exports orders from a driver's object-mode stream, read line by line with readline, without the column the schema leaves out", async () => {
    const url = new URL('/orders/export', fixture.origin)
    const res = await new Promise<IncomingMessage>((resolve, reject) => {
      httpRequest({ host: '127.0.0.1', port: url.port, path: url.pathname }, resolve).on('error', reject).end()
    })
    const rows: unknown[] = []
    for await (const line of createInterface({ input: res, crlfDelay: Infinity })) {
      rows.push(JSON.parse(line))
    }

    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toBe('application/x-ndjson')
    expect(res.headers['transfer-encoding']).toBe('chunked')
    // Every row, so a `cost` that leaks into any of them fails.
    expect(rows).toEqual(Array.from({ length: 1_000 }, (_, id) => ({ id, total: id * 10 })))
  })

  it('keeps one row per line when log messages hold newlines, quotes and multi-byte characters', async () => {
    const res = await fetch(`${fixture.origin}/logs/recent`)
    const lines = (await res.text()).split('\n')

    expect(lines.pop()).toBe('')
    expect(lines).toHaveLength(LOG_ROWS.length)
    expect(lines.map(line => JSON.parse(line) as unknown)).toEqual(LOG_ROWS)
  })

  it("destroys a live feed's stream when the client drops it, and keeps serving", async () => {
    const url = new URL('/feed/live', fixture.origin)
    let closed = false
    void fixture.feedClosed.promise.then(() => {
      closed = true
    })
    let openAtDrop: boolean | undefined

    await new Promise<void>((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port: url.port, path: url.pathname }, res => {
        let received = ''
        res.setEncoding('utf8')
        res.on('data', (chunk: string) => {
          received += chunk
          // Three rows in, the feed is still producing: only the drop below may close it.
          if (openAtDrop === undefined && received.split('\n').length > 3) {
            openAtDrop = !closed
            req.destroy()
            resolve()
          }
        })
      })
      req.on('error', err => ((err as NodeJS.ErrnoException).code === 'ECONNRESET' ? undefined : reject(err)))
      req.end()
    })

    // The feed never ends: only the release can close it.
    await fixture.feedClosed.promise
    const next = await fetch(`${fixture.origin}/health`)

    expect(openAtDrop).toBe(true)
    expect(next.status).toBe(200)
    expect(await next.text()).toBe('ok')
  })

  it("answers an unknown job with a problem before any row, and streams a known job's progress", async () => {
    const missing = await fetch(`${fixture.origin}/jobs/job-9/progress`, {
      headers: { accept: 'application/problem+json' },
    })

    expect(missing.status).toBe(404)
    expect(missing.headers.get('content-type')).toBe('application/problem+json; charset=utf-8')
    expect(await missing.json()).toEqual(expect.objectContaining({ status: 404 }))

    const known = await fetch(`${fixture.origin}/jobs/job-1/progress`)

    expect(known.status).toBe(200)
    expect(known.headers.get('content-type')).toBe('application/x-ndjson')
    expect(await known.text()).toBe('{"pct":0}\n{"pct":50}\n{"pct":100,"done":true}\n')
  })

  it('relays an upstream NDJSON feed byte for byte', async () => {
    const res = await fetch(`${fixture.origin}/models/pull`)

    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/x-ndjson')
    // Bytes, not text: `text()` would drop a byte order mark the relay added.
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(encoder.encode(PULL_FEED))
  })
})
