import { createHash, randomBytes, randomUUID, type Hash } from 'node:crypto'
import { once } from 'node:events'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import { request as httpRequest, type ClientRequest, type IncomingMessage } from 'node:http'
import {
  connect as http2Connect,
  constants as http2Constants,
  createServer as createHTTP2Server,
  type IncomingHttpHeaders,
  type ServerHttp2Session,
  type ServerHttp2Stream,
} from 'node:http2'
import { connect as netConnect, type AddressInfo, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable } from 'node:stream'
import { gzipSync } from 'node:zlib'

import { GiB, KiB, MiB, type ByteSize } from '@caffeinejs/std/bytes'
import { Second } from '@caffeinejs/std/duration'
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'

import { createWebApplication, type WebApplication } from '../../application.js'
import { decompression } from '../../core/compress/index.js'
import { multipart, multipartBody, type MultipartBuilder } from '../../core/multipart/index.js'
import { Router } from '../../index.js'
import { adapter } from '../../platform/adapter.testkit.js'

/**
 * That an upload read with `parts()` is streamed rather than held: the server's buffer memory stays under one bound
 * whatever the upload, a 1 GiB file to disk, several files, concurrent uploads, a slow sink, HTTP/2, a gzip-coded
 * body, and 5 GiB alike, and uploads refused or abandoned part-way leave nothing behind. A body still arriving after a
 * timeout has answered it is not held either.
 *
 * The client runs in the same process, so it sends the same few chunks again and again: its own buffers never count
 * as the server's. The bound is a quarter of a 1 GiB body, as for a large download, and stays that for 5 GiB.
 */

const CHUNK = 64 * KiB
const SIZE = 1 * GiB
// Constant whatever the body: a quarter of 1 GiB, a twentieth of 5 GiB. Memory must not grow with the upload.
const BOUND = 256 * MiB
const BOUNDARY = '----CaffeineMemoryBoundary9f2Kx7QpL1'
const TYPE = `multipart/form-data; boundary=${BOUNDARY}`
const ENCODER = new TextEncoder()
const CRLF = ENCODER.encode('\r\n')

// Random bytes, with the CRs, LFs and dashes a real file holds.
const RANDOM: readonly Uint8Array[] = Array.from({ length: 16 }, () => new Uint8Array(randomBytes(CHUNK)))

// CRLF-ended CSV rows: what a client codes with gzip.
const TEXT: readonly Uint8Array[] = Array.from({ length: 16 }, (_, chunk) => {
  let rows = ''
  for (let n = 0; rows.length < CHUNK; n++) {
    rows += `row,${chunk * 10_000 + n},${randomBytes(8).toString('hex')}\r\n`
  }
  return ENCODER.encode(rows.slice(0, CHUNK))
})

type UploadPart =
  | { kind: 'field'; name: string; value: string }
  | { kind: 'file'; name: string; filename: string; size: number }

interface Answer {
  fields: Record<string, string>
  files: { name: string; filename: string; size: number; sha256: string }[]
}

interface Body {
  readonly chunks: Iterator<Uint8Array>
  sent(): number
  /** The SHA-256 of the file part `name` as it was sent, once the body has been sent. */
  sha256(name: string): string
}

/** The bytes of one multipart body, chunk by chunk, made as they are pulled; each file's SHA-256 as it was sent. */
function body(parts: readonly UploadPart[]): Body {
  const hashes = new Map<string, Hash>()
  let sent = 0

  function* generate(): Generator<Uint8Array> {
    for (const part of parts) {
      if (part.kind === 'field') {
        yield ENCODER.encode(
          `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${part.name}"\r\n\r\n${part.value}\r\n`,
        )
        continue
      }

      yield ENCODER.encode(
        `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${part.name}"; filename="${part.filename}"\r\n` +
          'Content-Type: application/octet-stream\r\n\r\n',
      )
      const hash = createHash('sha256')
      hashes.set(part.name, hash)
      for (let at = 0, i = 0; at < part.size; at += CHUNK, i++) {
        const chunk = RANDOM[i % RANDOM.length]
        const piece = part.size - at < CHUNK ? chunk.subarray(0, part.size - at) : chunk
        hash.update(piece)
        yield piece
      }
      yield CRLF
    }
    yield ENCODER.encode(`--${BOUNDARY}--\r\n`)
  }

  const generated = generate()
  return {
    chunks: {
      next() {
        const result = generated.next()
        if (result.done !== true) {
          sent += result.value.byteLength
        }
        return result
      },
    },
    sent: () => sent,
    sha256: name => hashes.get(name)!.digest('hex'),
  }
}

/**
 * A body of one file of `size` bytes of `TEXT`, coded with gzip as several members (RFC 1952 §2.2): one for the part's
 * head, one for 1 MiB of rows sent again and again, one for the end. The client sends the same buffer each time, so
 * coding allocates nothing as it is sent. The file's SHA-256 is of the decoded rows.
 */
function gzipBody(name: string, filename: string, size: number): { chunks: Iterator<Uint8Array>; sha256: string } {
  const head = gzipSync(
    `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${name}"; filename="${filename}"\r\n` +
      'Content-Type: text/csv\r\n\r\n',
  )
  const rows = Buffer.concat(TEXT)
  const member = gzipSync(rows)
  const tail = gzipSync(`\r\n--${BOUNDARY}--\r\n`)

  const hash = createHash('sha256')
  const repeats = size / rows.byteLength
  for (let i = 0; i < repeats; i++) {
    hash.update(rows)
  }

  function* generate(): Generator<Uint8Array> {
    yield head
    for (let i = 0; i < repeats; i++) {
      yield member
    }
    yield tail
  }
  return { chunks: generate(), sha256: hash.digest('hex') }
}

/** `chunks` as a request body stream that makes nothing before it is pulled; `onPull` runs before each chunk. */
function asStream(chunks: Iterator<Uint8Array>, onPull?: () => void): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        onPull?.()
        const result = chunks.next()
        if (result.done === true) {
          controller.close()
        } else {
          controller.enqueue(result.value)
        }
      },
    },
    { highWaterMark: 0 },
  )
}

async function collect(): Promise<void> {
  globalThis.gc!()
  await new Promise(resolve => setImmediate(resolve))
  globalThis.gc!()
}

/** The process's buffer memory from a collected start: its peak, sampled by whoever reads an upload. */
class Meter {
  readonly #before: number
  #peak: number

  private constructor(before: number) {
    this.#before = before
    this.#peak = before
  }

  static async start(): Promise<Meter> {
    await collect()
    return new Meter(process.memoryUsage().arrayBuffers)
  }

  sample(): void {
    this.#peak = Math.max(this.#peak, process.memoryUsage().arrayBuffers)
  }

  /** The most buffer memory held above the start. */
  get growth(): number {
    return this.#peak - this.#before
  }

  /** The buffer memory still held above the start, once collected. */
  async retained(): Promise<number> {
    await collect()
    return process.memoryUsage().arrayBuffers - this.#before
  }
}

// A sink slower than any client on the loopback: it pauses 2 ms each MiB.
function slowSink(): WritableStream<Uint8Array> {
  let written = 0
  let pauseAt = 1 * MiB
  return new WritableStream<Uint8Array>(
    {
      async write(chunk) {
        written += chunk.byteLength
        if (written >= pauseAt) {
          pauseAt += 1 * MiB
          await new Promise(resolve => setTimeout(resolve, 2))
        }
      },
    },
    { highWaterMark: 1 },
  )
}

/**
 * Hashes and counts `stream`, sampling `meter` once a MiB. To `path` when given: the hash and the size are then of the
 * file read back from disk, which is removed, as is a partial file when the read fails. Into a sink paced to 2 ms per
 * MiB when `slow`, otherwise into nothing.
 */
async function consume(
  stream: ReadableStream<Uint8Array>,
  meter: Meter,
  options: { path?: string; slow?: boolean } = {},
): Promise<{ size: number; sha256: string }> {
  const hash = createHash('sha256')
  let size = 0
  let sampleAt = 0
  const counted = stream.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        size += chunk.byteLength
        if (size >= sampleAt) {
          meter.sample()
          sampleAt = size + 1 * MiB
        }
        hash.update(chunk)
        controller.enqueue(chunk)
      },
    }),
  )

  const path = options.path
  if (path === undefined) {
    await counted.pipeTo(options.slow === true ? slowSink() : new WritableStream<Uint8Array>())
    return { size, sha256: hash.digest('hex') }
  }

  try {
    await counted.pipeTo(Writable.toWeb(createWriteStream(path)))
    const read = createHash('sha256')
    for await (const chunk of createReadStream(path)) {
      read.update(chunk as Buffer)
    }
    return { size: (await stat(path)).size, sha256: read.digest('hex') }
  } finally {
    await rm(path, { force: true })
  }
}

/** A route that drains `parts()`, `consume`s each file, or skips it when `skip`, and answers what it read. */
function uploads(
  meter: Meter,
  options: { dir?: string; slow?: boolean; skip?: boolean; limit?: ByteSize; onFailure?: (err: unknown) => void } = {},
): Router<any, any, any, any, any> {
  return new Router('/upload')
    .post('/')
    .bodyLimit(options.limit ?? 2 * GiB)
    .handler(async ctx => {
      const answer: Answer = { fields: {}, files: [] }
      try {
        for await (const part of multipartBody(ctx).parts()) {
          if (part.kind === 'field') {
            answer.fields[part.name] = part.value
            continue
          }
          if (options.skip === true) {
            continue
          }
          const path = options.dir === undefined ? undefined : join(options.dir, randomUUID())
          const read = await consume(part.stream, meter, { path, slow: options.slow })
          answer.files.push({ name: part.name, filename: part.filename, ...read })
        }
      } catch (err) {
        options.onFailure?.(err)
        throw err
      }
      return answer
    })
}

const apps: WebApplication<any, any, any, any>[] = []

afterEach(async () => {
  await Promise.all(apps.splice(0).map(app => app.close()))
})

/** Serves `router` with `adapter()` on a free port, `multipart()` over it: its origin. */
async function serve(
  router: Router<any, any, any, any, any>,
  options: { http2?: boolean; gzip?: boolean; configure?: (m: MultipartBuilder) => MultipartBuilder } = {},
): Promise<string> {
  // A client that stops part-way can leave the server a connection with no request on it, which its graceful close
  // would otherwise wait out (caffeinejs/caffeine#131).
  const app = createWebApplication({ adapter: adapter() })
    .server(() => ({ http2: options.http2 === true, listen: { host: '127.0.0.1', port: 0 } }))
    .shutdown(s => s.shutdownTimeout(1 * Second))
  if (options.gzip === true) {
    app.use(decompression())
  }
  app.use(multipart(options.configure)).mount(router)
  apps.push(app)
  await app.run()
  return app.address!.origin
}

/** Posts `stream` with `fetch`. */
async function post(
  origin: string,
  stream: ReadableStream<Uint8Array>,
  options: { headers?: Record<string, string>; signal?: AbortSignal } = {},
): Promise<{ status: number; answer: Answer }> {
  const res = await fetch(`${origin}/upload`, {
    method: 'POST',
    headers: { 'content-type': TYPE, ...options.headers },
    body: stream,
    duplex: 'half',
    signal: options.signal,
  } as RequestInit)
  return { status: res.status, answer: (await res.json()) as Answer }
}

/** Posts `chunks` over HTTP/2, each write waiting out the stream's flow control. */
async function postHTTP2(origin: string, chunks: Iterator<Uint8Array>): Promise<{ status: number; answer: Answer }> {
  const session = http2Connect(origin)
  session.on('error', () => undefined)
  try {
    const stream = session.request({ ':method': 'POST', ':path': '/upload', 'content-type': TYPE })
    // Each settles on `close` too: a reset before the response headers closes the stream with neither event.
    const response = new Promise<IncomingHttpHeaders>((resolve, reject) => {
      const leave = () => {
        stream.off('response', onResponse)
        stream.off('error', onError)
        stream.off('close', onClose)
      }
      const onResponse = (headers: IncomingHttpHeaders) => {
        leave()
        resolve(headers)
      }
      const onError = (err: Error) => {
        leave()
        reject(err)
      }
      const onClose = () => {
        leave()
        reject(new Error('the stream closed before the response headers'))
      }
      stream.on('response', onResponse)
      stream.on('error', onError)
      stream.on('close', onClose)
    })
    const text: Buffer[] = []
    stream.on('data', (chunk: Buffer) => text.push(chunk))
    const ended = new Promise<void>((resolve, reject) => {
      const leave = () => {
        stream.off('end', onEnd)
        stream.off('error', onError)
        stream.off('close', onEnd)
      }
      const onEnd = () => {
        leave()
        resolve()
      }
      const onError = (err: Error) => {
        leave()
        reject(err)
      }
      stream.on('end', onEnd)
      stream.on('error', onError)
      stream.on('close', onEnd)
    })
    // Both are awaited once the body is written: a rejection before then is no unhandled one.
    response.catch(() => undefined)
    ended.catch(() => undefined)

    for (let result = chunks.next(); result.done !== true; result = chunks.next()) {
      if (!stream.write(result.value)) {
        await drained(stream)
        if (stream.destroyed) {
          throw new Error('the stream closed before the upload was written')
        }
      }
    }
    stream.end()

    const headers = await response
    await ended
    return { status: Number(headers[':status']), answer: JSON.parse(Buffer.concat(text).toString()) as Answer }
  } finally {
    session.close()
  }
}

/** Resolves once `stream` can take more or has closed; rejects with its error; leaves no listener behind. */
function drained(stream: Writable): Promise<void> {
  return new Promise((resolve, reject) => {
    const leave = () => {
      stream.off('drain', onDone)
      stream.off('error', onError)
      stream.off('close', onDone)
    }
    const onDone = () => {
      leave()
      resolve()
    }
    const onError = (err: Error) => {
      leave()
      reject(err)
    }
    stream.on('drain', onDone)
    stream.on('error', onError)
    stream.on('close', onDone)
  })
}

/** Resolves once `req` can take more, has closed, or `answered` has settled; leaves no listener behind. */
function writable(req: ClientRequest, answered: Promise<unknown>): Promise<void> {
  return new Promise(resolve => {
    const done = () => {
      req.off('drain', done)
      req.off('close', done)
      resolve()
    }
    req.on('drain', done)
    req.on('close', done)
    void answered.then(done, done)
  })
}

/**
 * Posts `chunks` chunked with `node:http`, each write waiting for the socket to drain, until the server answers; then
 * ends the body, as a client that read the answer does. The answer, the bytes written when it came, the socket's
 * close, and what failed on the client after the answer: a reset shows there.
 */
async function postUntilAnswered(
  origin: string,
  chunks: Iterator<Uint8Array>,
): Promise<{ status: number; code: unknown; written: number; closed: Promise<unknown>; failures: unknown[] }> {
  const url = new URL(origin)
  const req = httpRequest({
    host: url.hostname,
    port: url.port,
    path: '/upload',
    method: 'POST',
    headers: { 'content-type': TYPE, 'transfer-encoding': 'chunked' },
  })
  const [socket] = (await once(req, 'socket')) as [Socket]
  const closed = new Promise(resolve => socket.once('close', resolve))
  // A client that fails before it reads the answer fails the request.
  const response = new Promise<IncomingMessage>((resolve, reject) => {
    req.once('response', resolve)
    req.once('error', reject)
  })

  let written = 0
  let answered = false
  void (async () => {
    for (let result = chunks.next(); result.done !== true; result = chunks.next()) {
      if (answered || req.destroyed) {
        return
      }
      written += result.value.byteLength
      if (!req.write(result.value)) {
        await writable(req, response)
      }
    }
    // No answer before the end of the body: the server read it all, which a test sees as a wrong status.
    req.end()
  })()

  const res = await response
  answered = true
  const writtenAtAnswer = written
  const failures: unknown[] = []
  req.on('error', (err: NodeJS.ErrnoException) => failures.push(err.code))
  req.end()
  const text: Buffer[] = []
  res.on('data', (chunk: Buffer) => text.push(chunk))
  await new Promise(resolve => {
    res.once('end', resolve)
    res.once('close', resolve)
  })

  const code = (JSON.parse(Buffer.concat(text).toString()) as { code?: unknown }).code
  return { status: res.statusCode!, code, written: writtenAtAnswer, closed, failures }
}

let dir: string

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'caffeine-uploads-'))

  // No random body may hold the delimiter, the CRLF that ends a part's headers included, at any join of its chunks.
  const delimiter = `\r\n--${BOUNDARY}`
  expect(Buffer.concat([CRLF, ...RANDOM, ...RANDOM]).indexOf(delimiter)).toBe(-1)
  expect(Buffer.concat([CRLF, ...TEXT, ...TEXT]).indexOf(delimiter)).toBe(-1)
})

afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('a large upload', () => {
  it('streams a 1 GiB file to disk with parts(), the file on disk equal to what was sent', async () => {
    const meter = await Meter.start()
    const origin = await serve(uploads(meter, { dir }))
    const sent = body([{ kind: 'file', name: 'f', filename: 'disk.img', size: SIZE }])

    const { status, answer } = await post(origin, asStream(sent.chunks))

    expect(status).toBe(200)
    expect(answer.files).toEqual([{ name: 'f', filename: 'disk.img', size: SIZE, sha256: sent.sha256('f') }])
    expect(await readdir(dir)).toEqual([])
    expect(meter.growth).toBeLessThan(BOUND)
  })

  it('streams four 256 MiB files of one form to disk, a field before each', async () => {
    const meter = await Meter.start()
    const origin = await serve(uploads(meter, { dir }))
    const files = [0, 1, 2, 3].map(i => `f${i}`)
    const sent = body(
      files.flatMap((name, i): UploadPart[] => [
        { kind: 'field', name: `meta-${i}`, value: `{"index":${i}}` },
        { kind: 'file', name, filename: `${name}.bin`, size: 256 * MiB },
      ]),
    )

    const { status, answer } = await post(origin, asStream(sent.chunks))

    expect(status).toBe(200)
    expect(answer.fields).toEqual({
      'meta-0': '{"index":0}',
      'meta-1': '{"index":1}',
      'meta-2': '{"index":2}',
      'meta-3': '{"index":3}',
    })
    expect(answer.files).toEqual(
      files.map(name => ({ name, filename: `${name}.bin`, size: 256 * MiB, sha256: sent.sha256(name) })),
    )
    expect(meter.growth).toBeLessThan(BOUND)
  })

  it('streams eight concurrent 128 MiB uploads', async () => {
    const meter = await Meter.start()
    const origin = await serve(uploads(meter))
    const sent = Array.from({ length: 8 }, () =>
      body([{ kind: 'file', name: 'f', filename: 'part.bin', size: 128 * MiB }]),
    )

    const answers = await Promise.all(sent.map(one => post(origin, asStream(one.chunks))))

    expect(answers.map(({ status, answer }) => [status, answer.files])).toEqual(
      sent.map(one => [200, [{ name: 'f', filename: 'part.bin', size: 128 * MiB, sha256: one.sha256('f') }]]),
    )
    expect(meter.growth).toBeLessThan(BOUND)
  })

  it('holds a fast client to a slow sink without buffering what it has not read', async () => {
    const meter = await Meter.start()
    const origin = await serve(uploads(meter, { slow: true }))
    const sent = body([{ kind: 'file', name: 'f', filename: 'slow.bin', size: SIZE }])

    const { status, answer } = await post(origin, asStream(sent.chunks))

    expect(status).toBe(200)
    expect(answer.files).toEqual([{ name: 'f', filename: 'slow.bin', size: SIZE, sha256: sent.sha256('f') }])
    expect(meter.growth).toBeLessThan(BOUND)
  })

  it('streams a 1 GiB file over HTTP/2', async () => {
    const meter = await Meter.start()
    const origin = await serve(uploads(meter), { http2: true })
    const sent = body([{ kind: 'file', name: 'f', filename: 'h2.bin', size: SIZE }])

    const { status, answer } = await postHTTP2(origin, sent.chunks)

    expect(status).toBe(200)
    expect(answer.files).toEqual([{ name: 'f', filename: 'h2.bin', size: SIZE, sha256: sent.sha256('f') }])
    expect(meter.growth).toBeLessThan(BOUND)
  })

  it('decodes a 1 GiB gzip-coded upload as it streams', async () => {
    const sent = gzipBody('f', 'rows.csv', SIZE)
    const meter = await Meter.start()
    const origin = await serve(uploads(meter), { gzip: true })

    const { status, answer } = await post(origin, asStream(sent.chunks), { headers: { 'content-encoding': 'gzip' } })

    expect(status).toBe(200)
    expect(answer.files).toEqual([{ name: 'f', filename: 'rows.csv', size: SIZE, sha256: sent.sha256 }])
    expect(meter.growth).toBeLessThan(BOUND)
  })

  it('streams a 5 GiB upload past the 4 GiB mark to a hash', async () => {
    const meter = await Meter.start()
    const origin = await serve(uploads(meter, { limit: 6 * GiB }))
    const sent = body([{ kind: 'file', name: 'f', filename: 'huge.bin', size: 5 * GiB }])

    const { status, answer } = await post(origin, asStream(sent.chunks))

    expect(status).toBe(200)
    expect(answer.files).toEqual([{ name: 'f', filename: 'huge.bin', size: 5 * GiB, sha256: sent.sha256('f') }])
    expect(meter.growth).toBeLessThan(BOUND)
  })

  it('leaves nothing held after 20 uploads their clients abandon part-way', async () => {
    const meter = await Meter.start()
    const outcomes: unknown[] = []
    const origin = await serve(
      uploads(meter, {
        dir,
        onFailure: err => outcomes.push((err as { code?: unknown }).code),
      }),
    )

    await Promise.all(
      Array.from({ length: 20 }, async () => {
        const abort = new AbortController()
        const sent = body([{ kind: 'file', name: 'f', filename: 'gone.bin', size: SIZE }])
        const stream = asStream(sent.chunks, () => {
          if (sent.sent() >= 64 * MiB) {
            abort.abort()
          }
        })
        await post(origin, stream, { signal: abort.signal }).catch(() => undefined)
      }),
    )
    // An abort that never reaches its handler fails here, naming how many did.
    await expect.poll(() => outcomes.length, { timeout: 30_000 }).toBe(20)

    expect(outcomes).toEqual(Array.from({ length: 20 }, () => 'ERR_HTTP_BAD_REQUEST'))
    expect(await readdir(dir)).toEqual([])
    const small = body([{ kind: 'file', name: 'f', filename: 'after.bin', size: 1 * MiB }])
    expect((await post(origin, asStream(small.chunks))).status).toBe(200)
    expect(await meter.retained()).toBeLessThan(32 * MiB)
  })

  it('stops reading a 1 GiB upload refused for maxFileSize, its client cut off early', async () => {
    const meter = await Meter.start()
    const origin = await serve(uploads(meter), { configure: m => m.maxFileSize(10 * MiB) })
    const sent = body([{ kind: 'file', name: 'f', filename: 'big.bin', size: SIZE }])

    const { status, code, written, closed, failures } = await postUntilAnswered(origin, sent.chunks)

    expect(status).toBe(413)
    expect(code).toBe('ERR_MULTIPART_LIMIT')
    expect(written).toBeLessThan(64 * MiB)
    await closed
    expect(failures).toEqual([])
  })

  // A handler that ignores files it does not want, reading the parts after them.
  it('stops reading a 1 GiB upload whose oversized file the handler skips, its client cut off early', async () => {
    const meter = await Meter.start()
    const origin = await serve(uploads(meter, { skip: true }), { configure: m => m.maxFileSize(10 * MiB) })
    const sent = body([
      { kind: 'file', name: 'f', filename: 'big.bin', size: SIZE },
      { kind: 'field', name: 'after', value: 'ok' },
    ])

    const { status, code, written, closed, failures } = await postUntilAnswered(origin, sent.chunks)

    expect(status).toBe(413)
    expect(code).toBe('ERR_MULTIPART_LIMIT')
    expect(written).toBeLessThan(64 * MiB)
    await closed
    expect(failures).toEqual([])
  })

  it('holds none of a body read whole that keeps arriving after its handler timed out', async () => {
    const started = Promise.withResolvers<void>()
    const app = createWebApplication({ adapter: adapter() })
      .server(() => ({ listen: { host: '127.0.0.1', port: 0 }, handlerTimeout: 1 * Second }))
      .shutdown(s => s.shutdownTimeout(1 * Second))
      .mount(
        new Router('/timed')
          .post('/')
          .bodyLimit(2 * GiB)
          .onRequest(() => started.resolve())
          .handler(ctx => ctx.req.body()),
      )
    apps.push(app)
    await app.run()
    const url = new URL(app.address!.origin)
    const meter = await Meter.start()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    // Half-open, as a client still sending is: it keeps writing once the server has closed its end.
    const socket = netConnect({ host: url.hostname, port: Number(url.port), allowHalfOpen: true })
    // The server cuts the connection at its cap: the writes still going fail.
    socket.on('error', () => undefined)
    try {
      await once(socket, 'connect')
      let received = ''
      const answered = new Promise<string>(resolve => {
        socket.on('data', (chunk: Buffer) => {
          received += chunk.toString('latin1')
          if (received.includes('\r\n\r\n')) {
            resolve(received)
          }
        })
      })
      const head = ENCODER.encode(`${CHUNK.toString(16)}\r\n`)
      const send = (chunk: Uint8Array): boolean => {
        socket.write(head)
        socket.write(chunk)
        return socket.write(CRLF)
      }

      socket.write('POST /timed HTTP/1.1\r\nHost: x\r\nContent-Type: text/plain\r\nTransfer-Encoding: chunked\r\n\r\n')
      send(RANDOM[0])
      await started.promise
      await vi.advanceTimersByTimeAsync(1 * Second)
      expect((await answered).startsWith('HTTP/1.1 503')).toBe(true)

      // What arrives from here on is dropped as the connection closes: none of it may be held. 48 MiB stays under the
      // cap, so the connection is still open when the memory is measured.
      for (let sent = 0; sent < 48 * MiB && !socket.destroyed; sent += CHUNK) {
        if (!send(RANDOM[(sent / CHUNK) % RANDOM.length])) {
          await new Promise<void>(resolve => {
            const done = () => {
              socket.off('drain', done)
              socket.off('close', done)
              resolve()
            }
            socket.on('drain', done)
            socket.on('close', done)
          })
        }
      }

      expect(socket.destroyed).toBe(false)
      expect(await meter.retained()).toBeLessThan(16 * MiB)
    } finally {
      socket.destroy()
      vi.useRealTimers()
    }
  })

  // An HTTP/2 response reports `finish` only as its stream closes, which a client still sending holds open.
  it('holds none of a body read whole that keeps arriving over HTTP/2 after its handler timed out', async () => {
    const started = Promise.withResolvers<void>()
    const app = createWebApplication({ adapter: adapter() })
      .server(() => ({ http2: true, listen: { host: '127.0.0.1', port: 0 }, handlerTimeout: 1 * Second }))
      .shutdown(s => s.shutdownTimeout(1 * Second))
      .mount(
        new Router('/timed')
          .post('/')
          .bodyLimit(2 * GiB)
          .onRequest(() => started.resolve())
          .handler(ctx => ctx.req.body()),
      )
    apps.push(app)
    await app.run()
    const meter = await Meter.start()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const session = http2Connect(app.address!.origin)
    session.on('error', () => undefined)
    try {
      const stream = session.request({ ':method': 'POST', ':path': '/timed', 'content-type': 'text/plain' })
      stream.on('error', () => undefined)
      const status = new Promise(resolve => stream.once('response', headers => resolve(headers[':status'])))
      let closed = false
      stream.once('close', () => (closed = true))
      stream.resume()

      stream.write(RANDOM[0])
      await started.promise
      await vi.advanceTimersByTimeAsync(1 * Second)
      expect(await status).toBe(503)

      // What the client still sends must not be held. 48 MiB stays under what is read on: the client's end closes the
      // stream.
      for (let sent = 0; sent < 48 * MiB && !closed; sent += CHUNK) {
        if (!stream.write(RANDOM[(sent / CHUNK) % RANDOM.length])) {
          await new Promise<void>(resolve => {
            const done = () => {
              stream.off('drain', done)
              stream.off('close', done)
              resolve()
            }
            stream.on('drain', done)
            stream.on('close', done)
          })
        }
      }

      expect(await meter.retained()).toBeLessThan(16 * MiB)
      if (!closed) {
        stream.end()
        await once(stream, 'close')
      }
      expect(stream.rstCode).toBe(http2Constants.NGHTTP2_NO_ERROR)
    } finally {
      session.destroy()
      vi.useRealTimers()
    }
  })
})

describe('postHTTP2', () => {
  /** An HTTP/2 server on `127.0.0.1` that hands each stream to `onStream`; closed with its sessions after the test. */
  async function serveHTTP2(onStream: (stream: ServerHttp2Stream) => void): Promise<string> {
    const server = createHTTP2Server()
    const sessions = new Set<ServerHttp2Session>()
    server.on('session', session => sessions.add(session))
    server.on('stream', onStream)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    onTestFinished(
      () =>
        new Promise<void>(resolve => {
          server.close(() => resolve())
          for (const session of sessions) {
            session.destroy()
          }
        }),
    )
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  }

  /** `count` chunks of 64 KiB, each counted as it is pulled. */
  function chunksOf(count: number): { chunks: Iterator<Uint8Array>; pulled(): number } {
    let pulled = 0
    function* generate(): Generator<Uint8Array> {
      for (let i = 0; i < count; i++) {
        pulled++
        yield RANDOM[i % RANDOM.length]!
      }
    }
    return { chunks: generate(), pulled: () => pulled }
  }

  it('rejects when the peer answers 200 and then resets the stream before the body is written', async () => {
    const origin = await serveHTTP2(stream => {
      stream.respond({ ':status': 200, 'content-type': 'application/json' })
      stream.end(JSON.stringify({ fields: {}, files: [] }), () => stream.close(http2Constants.NGHTTP2_CANCEL))
    })
    const sent = chunksOf(32)

    await expect(postHTTP2(origin, sent.chunks)).rejects.toThrow('the stream closed before the upload was written')
    expect(sent.pulled()).toBeLessThan(32)
  })

  it('rejects when the peer resets the stream before it sends the response headers', async () => {
    const origin = await serveHTTP2(stream => stream.close(http2Constants.NGHTTP2_CANCEL))

    await expect(postHTTP2(origin, chunksOf(0).chunks)).rejects.toThrow('the stream closed before the response headers')
  })
})
