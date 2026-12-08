import { execFile, spawnSync } from 'node:child_process'
import { createHash, randomBytes, randomUUID, type Hash } from 'node:crypto'
import { once } from 'node:events'
import { createReadStream, createWriteStream, openAsBlob } from 'node:fs'
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { connect as http2Connect, constants as http2Constants, type IncomingHttpHeaders } from 'node:http2'
import { connect as netConnect, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable } from 'node:stream'
import { promisify } from 'node:util'

import { Router } from '@caffeinejs/http'
import { multipart, multipartBody } from '@caffeinejs/http/multipart'
import { GiB, KiB, MiB } from '@caffeinejs/std/bytes'
import { Second } from '@caffeinejs/std/duration'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { startApp, type RunningApp } from './internal/app.js'
import { required } from './internal/strict.js'

/**
 * `multipart()` over real sockets, sent by real clients: Node's `fetch` with `FormData`, which encodes a form as a
 * browser does, a local file posted with `openAsBlob`, `curl`, an HTTP/2 client, and a raw socket that trickles its
 * body in. What arrives is compared byte for byte with what was sent. No external system, so this spec never skips,
 * but for the `curl` case where `curl` is not installed.
 */

const run = promisify(execFile)
const HAS_CURL = spawnSync('curl', ['--version']).status === 0
const BOUNDARY = 'e2e-boundary-7MA4YWxkTrZu0gW'

interface Uploaded {
  fields: Record<string, string>
  files: { name: string; filename: string; size: number; sha256: string }[]
}

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

async function fileSha256(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk as Buffer)
  }
  return hash.digest('hex')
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

/** Writes `size` random bytes to `out` in 64 KiB chunks, waiting out backpressure, and feeds each chunk to `hash`. */
async function writeRandomFile(out: Writable, size: number, hash: Hash): Promise<void> {
  for (let written = 0; written < size; written += 64 * KiB) {
    const chunk = randomBytes(64 * KiB)
    hash.update(chunk)
    if (!out.write(chunk)) {
      await drained(out)
      if (out.destroyed) {
        throw new Error('the file stream closed before the upload was written')
      }
    }
  }
  out.end()
  await once(out, 'finish')
}

function routes(dir: string): Router<any, any, any, any, any>[] {
  return [
    new Router('/profile').post('/').handler(async ctx => {
      const read: Record<string, unknown> = {}
      for (const [name, value] of (await multipartBody(ctx).formData()).entries() as Iterable<
        [string, string | File]
      >) {
        read[name] =
          value instanceof File
            ? {
                filename: value.name,
                type: value.type,
                size: value.size,
                sha256: sha256(new Uint8Array(await value.arrayBuffer())),
              }
            : value
      }
      return read
    }),
    // Each file streamed to disk, then read back: what the server keeps is what the client sent.
    new Router('/files')
      .post('/')
      .bodyLimit(1 * GiB)
      .handler(async ctx => {
        const uploaded: Uploaded = { fields: {}, files: [] }
        for await (const part of multipartBody(ctx).parts()) {
          if (part.kind === 'field') {
            uploaded.fields[part.name] = part.value
            continue
          }
          const path = join(dir, randomUUID())
          try {
            await part.stream.pipeTo(Writable.toWeb(createWriteStream(path)))
            const { size } = await stat(path)
            uploaded.files.push({ name: part.name, filename: part.filename, size, sha256: await fileSha256(path) })
          } finally {
            await rm(path, { force: true })
          }
        }
        return uploaded
      }),
    // 100 photos of 16 KiB pass the server's 1 MiB default.
    new Router('/gallery')
      .post('/')
      .bodyLimit(4 * MiB)
      .handler(async ctx => (await multipartBody(ctx).files()).map(file => file.name)),
  ]
}

type RawPart = { name: string; value: string } | { name: string; filename: string; type: string; bytes: Uint8Array }

/** A multipart body written by hand, for the clients that send bytes. */
function encode(parts: readonly RawPart[]): Buffer {
  const pieces: Buffer[] = []
  for (const part of parts) {
    if ('value' in part) {
      pieces.push(
        Buffer.from(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="${part.name}"\r\n\r\n${part.value}\r\n`),
      )
    } else {
      pieces.push(
        Buffer.from(
          `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${part.name}"; filename="${part.filename}"\r\n` +
            `Content-Type: ${part.type}\r\n\r\n`,
        ),
        Buffer.from(part.bytes),
        Buffer.from('\r\n'),
      )
    }
  }
  pieces.push(Buffer.from(`--${BOUNDARY}--\r\n`))
  return Buffer.concat(pieces)
}

/** One HTTP/1.1 answer read off `socket`: its status line and its JSON body, by its `Content-Length`. */
function readAnswer(socket: Socket): Promise<{ status: string; body: unknown }> {
  return new Promise(resolve => {
    let received = Buffer.alloc(0)
    const onData = (chunk: Buffer) => {
      received = Buffer.concat([received, chunk])
      const end = received.indexOf('\r\n\r\n')
      if (end === -1) {
        return
      }
      const head = received.subarray(0, end).toString()
      const length = Number(/\r\ncontent-length: *(\d+)/i.exec(head)?.[1])
      if (received.byteLength < end + 4 + length) {
        return
      }
      socket.off('data', onData)
      resolve({
        status: head.split('\r\n')[0],
        body: JSON.parse(received.subarray(end + 4, end + 4 + length).toString()),
      })
    }
    socket.on('data', onData)
  })
}

let dir: string

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'caffeine-multipart-e2e-'))
})

afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('multipart uploads from real clients', () => {
  let running: RunningApp

  beforeAll(async () => {
    running = await startApp(app => app.use(multipart()).mount(...routes(dir)))
  })

  afterAll(() => running?.close())

  it('reads a profile form posted with fetch and FormData: UTF-8 fields, a multi-line value and an avatar', async () => {
    const avatar = new Uint8Array(randomBytes(256 * KiB))
    const form = new FormData()
    form.append('name', 'Zoë "Z" Ødegaard')
    form.append('bio', 'line 1\nline 2')
    form.append('avatar', new File([avatar], 'me.png', { type: 'image/png' }))

    const res = await fetch(`${running.origin}/profile`, { method: 'POST', body: form })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      name: 'Zoë "Z" Ødegaard',
      // The encoder writes every line break of a value as CRLF.
      bio: 'line 1\r\nline 2',
      avatar: { filename: 'me.png', type: 'image/png', size: 256 * KiB, sha256: sha256(avatar) },
    })
  })

  it('streams a 256 MiB local file posted with openAsBlob to disk, byte for byte', async () => {
    const path = join(dir, 'backup.tar')
    const hash = createHash('sha256')
    await writeRandomFile(createWriteStream(path), 256 * MiB, hash)

    const form = new FormData()
    form.append('note', 'nightly')
    form.append('doc', await openAsBlob(path), 'backup.tar')
    const res = await fetch(`${running.origin}/files`, { method: 'POST', body: form })
    await rm(path)

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      fields: { note: 'nightly' },
      files: [{ name: 'doc', filename: 'backup.tar', size: 256 * MiB, sha256: hash.digest('hex') }],
    })
  })

  it.skipIf(!required('curl', HAS_CURL))(
    'reads a form curl sends, its file name escaped as curl writes it, past an Expect: 100-continue',
    async () => {
      const bytes = new Uint8Array(randomBytes(2 * MiB))
      const path = join(dir, 'resume.csv')
      await writeFile(path, bytes)

      const { stdout, stderr } = await run('curl', [
        '-sS',
        '-v',
        '-f',
        '-F',
        'title=Hello',
        '-F',
        `doc=@${path};type=text/csv;filename="résumé \\"final\\".csv"`,
        `${running.origin.replace('localhost', '127.0.0.1')}/files`,
      ])
      await rm(path)

      // curl asks before it sends a body over 1 MiB, and waits for the server's 100 Continue.
      expect(stderr).toContain('> Expect: 100-continue')
      expect(stderr).toContain('< HTTP/1.1 100 Continue')
      expect(JSON.parse(stdout)).toEqual({
        fields: { title: 'Hello' },
        files: [{ name: 'doc', filename: 'résumé "final".csv', size: 2 * MiB, sha256: sha256(bytes) }],
      })
    },
  )

  it('reads a 100-photo gallery with files(), and refuses a 101st file with a 413', async () => {
    const gallery = (count: number) => {
      const form = new FormData()
      for (let i = 0; i < count; i++) {
        form.append('photos', new File([randomBytes(16 * KiB)], `photo-${i}.jpg`, { type: 'image/jpeg' }))
      }
      return form
    }

    const read = await fetch(`${running.origin}/gallery`, { method: 'POST', body: gallery(100) })
    expect(read.status).toBe(200)
    expect(await read.json()).toEqual(Array.from({ length: 100 }, (_, i) => `photo-${i}.jpg`))

    const refused = await fetch(`${running.origin}/gallery`, { method: 'POST', body: gallery(101) })
    expect(refused.status).toBe(413)
    expect(((await refused.json()) as { code: string }).code).toBe('ERR_MULTIPART_LIMIT')
  })

  it('reads a form a slow client trickles in 7-byte writes, then a second on the same connection', async () => {
    const url = new URL(running.origin)
    const socket = netConnect(Number(url.port), '127.0.0.1')
    await once(socket, 'connect')
    socket.setNoDelay(true)

    try {
      for (const title of ['first', 'second']) {
        const bytes = new Uint8Array(randomBytes(8 * KiB))
        const payload = encode([
          { name: 'title', value: title },
          { name: 'doc', filename: `${title}.bin`, type: 'application/octet-stream', bytes },
        ])
        const answer = readAnswer(socket)

        await new Promise(resolve =>
          socket.write(
            `POST /files HTTP/1.1\r\nHost: x\r\nContent-Type: multipart/form-data; boundary=${BOUNDARY}\r\n` +
              `Content-Length: ${payload.byteLength}\r\n\r\n`,
            resolve,
          ),
        )
        for (let at = 0; at < payload.byteLength; at += 7) {
          await new Promise(resolve => socket.write(payload.subarray(at, at + 7), resolve))
        }

        expect(await answer).toEqual({
          status: 'HTTP/1.1 200 OK',
          body: {
            fields: { title },
            files: [{ name: 'doc', filename: `${title}.bin`, size: 8 * KiB, sha256: sha256(bytes) }],
          },
        })
        expect(socket.destroyed).toBe(false)
      }
    } finally {
      socket.destroy()
    }
  })
})

describe('multipart limits and decoding from real clients', () => {
  let running: RunningApp

  beforeAll(async () => {
    running = await startApp(app =>
      app.use(multipart(m => m.maxFileSize(1 * MiB))).mount(
        // A profile form: the handler keeps the avatar, and passes over whatever other file came with it.
        new Router('/avatar')
          .post('/')
          .bodyLimit(64 * MiB)
          .handler(async ctx => {
            const read: { fields: Record<string, string>; avatar?: string } = { fields: {} }
            for await (const part of multipartBody(ctx).parts()) {
              if (part.kind === 'field') {
                read.fields[part.name] = part.value
              } else if (part.name === 'avatar') {
                read.avatar = sha256(new Uint8Array(await new Response(part.stream).arrayBuffer()))
              }
            }
            return read
          }),
      ),
    )
  })

  afterAll(() => running?.close())

  const profile = (attachment: number) => {
    const avatar = new Uint8Array(randomBytes(256 * KiB))
    const form = new FormData()
    form.append('name', 'Zoë')
    form.append('avatar', new File([avatar], 'me.png', { type: 'image/png' }))
    form.append('attachment', new File([randomBytes(attachment)], 'notes.pdf', { type: 'application/pdf' }))
    return { form, avatar }
  }

  it('refuses an 8 MiB attachment the handler ignores with a 413, and keeps an avatar beside one under the limit', async () => {
    const refused = await fetch(`${running.origin}/avatar`, { method: 'POST', body: profile(8 * MiB).form })
    expect(refused.status).toBe(413)
    expect(((await refused.json()) as { code: string }).code).toBe('ERR_MULTIPART_LIMIT')

    const { form, avatar } = profile(512 * KiB)
    const kept = await fetch(`${running.origin}/avatar`, { method: 'POST', body: form })
    expect(kept.status).toBe(200)
    expect(await kept.json()).toEqual({ fields: { name: 'Zoë' }, avatar: sha256(avatar) })
  })

  // A form with a hidden `_charset_` field, its text sent as UTF-8 as fetch and browsers send it.
  it('reads the text of a form with a _charset_ field as UTF-8', async () => {
    const form = new FormData()
    form.append('_charset_', 'windows-1252')
    form.append('caption', 'café')

    const res = await fetch(`${running.origin}/avatar`, { method: 'POST', body: form })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ fields: { _charset_: 'windows-1252', caption: 'café' } })
  })

  it('refuses a body whose closing boundary line carries text with a 400, from a raw socket', async () => {
    const payload = Buffer.concat([encode([{ name: 'name', value: 'Zoë' }]).subarray(0, -2), Buffer.from('junk\r\n')])
    const url = new URL(running.origin)
    const socket = netConnect(Number(url.port), '127.0.0.1')
    await once(socket, 'connect')
    try {
      const answer = readAnswer(socket)
      socket.write(
        `POST /avatar HTTP/1.1\r\nHost: x\r\nContent-Type: multipart/form-data; boundary=${BOUNDARY}\r\n` +
          `Content-Length: ${payload.byteLength}\r\n\r\n`,
      )
      socket.write(payload)

      const { status, body } = await answer
      expect(status).toBe('HTTP/1.1 400 Bad Request')
      expect((body as { code: string }).code).toBe('ERR_MULTIPART_MALFORMED')
    } finally {
      socket.destroy()
    }
  })
})

describe('multipart uploads over HTTP/2', () => {
  let running: RunningApp

  beforeAll(async () => {
    running = await startApp(app =>
      app
        .server(() => ({ http2: true }))
        .use(multipart())
        .mount(...routes(dir)),
    )
  })

  afterAll(() => running?.close())

  it('reads two files posted over HTTP/2', async () => {
    const first = new Uint8Array(randomBytes(3 * MiB))
    const second = new Uint8Array(randomBytes(1 * MiB))
    const payload = encode([
      { name: 'a', filename: 'a.bin', type: 'application/octet-stream', bytes: first },
      { name: 'b', filename: 'b.bin', type: 'application/octet-stream', bytes: second },
    ])

    const session = http2Connect(running.origin.replace('localhost', '127.0.0.1'))
    try {
      const stream = session.request({
        ':method': 'POST',
        ':path': '/files',
        'content-type': `multipart/form-data; boundary=${BOUNDARY}`,
      })
      const response = once(stream, 'response') as Promise<[IncomingHttpHeaders]>
      const text: Buffer[] = []
      stream.on('data', (chunk: Buffer) => text.push(chunk))
      const ended = once(stream, 'end')
      stream.end(payload)

      const [headers] = await response
      await ended

      expect(headers[':status']).toBe(200)
      expect(JSON.parse(Buffer.concat(text).toString())).toEqual({
        fields: {},
        files: [
          { name: 'a', filename: 'a.bin', size: 3 * MiB, sha256: sha256(first) },
          { name: 'b', filename: 'b.bin', size: 1 * MiB, sha256: sha256(second) },
        ],
      })
    } finally {
      session.close()
    }
  })

  // A slow upload whose handler gives up: the server answers, reads on what the client still sends, and resets the
  // stream once 5 s have passed so the client stops sending.
  it('answers 503 to a slow HTTP/2 upload, reads on, and resets its stream with NO_ERROR after 5 s while the client is still sending', async () => {
    const started = Promise.withResolvers<void>()
    const timed = await startApp(app =>
      app
        .server(() => ({ http2: true, handlerTimeout: 30 * Second }))
        .use(multipart())
        .mount(
          new Router('/slow')
            .post('/')
            .bodyLimit(1 * GiB)
            .onRequest(() => started.resolve())
            .handler(async ctx => [...(await multipartBody(ctx).formData()).keys()]),
        ),
    )
    // After the app runs and after this file's first fetch: the handler's timeout is driven, not waited out.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const session = http2Connect(timed.origin.replace('localhost', '127.0.0.1'))
    session.on('error', () => undefined)
    try {
      const stream = session.request({
        ':method': 'POST',
        ':path': '/slow',
        'content-type': `multipart/form-data; boundary=${BOUNDARY}`,
      })
      stream.on('error', () => undefined)
      const response = once(stream, 'response') as Promise<[IncomingHttpHeaders]>
      const closed = once(stream, 'close')
      stream.resume()
      // The first 64 KiB of a file, and then nothing: the client holds its side open.
      stream.write(
        Buffer.concat([
          Buffer.from(
            `--${BOUNDARY}\r\nContent-Disposition: form-data; name="doc"; filename="big.bin"\r\n` +
              'Content-Type: application/octet-stream\r\n\r\n',
          ),
          randomBytes(64 * KiB),
        ]),
      )
      await started.promise
      await vi.advanceTimersByTimeAsync(30 * Second)

      const [headers] = await response
      expect(headers[':status']).toBe(503)
      await vi.advanceTimersByTimeAsync(5 * Second - 1)
      expect(stream.closed).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      await closed
      expect(stream.rstCode).toBe(http2Constants.NGHTTP2_NO_ERROR)
    } finally {
      session.destroy()
      vi.useRealTimers()
      await timed.close()
    }
  })
})

describe('writeRandomFile', () => {
  it('rejects when the file stream is destroyed while it waits out backpressure', async () => {
    const out = createWriteStream(join(dir, 'destroyed.bin'))
    const write = out.write.bind(out) as (chunk: Buffer) => boolean
    // The first write that reports backpressure is the one that ends the stream.
    out.write = ((chunk: Buffer) => {
      const accepted = write(chunk)
      if (!accepted) {
        out.destroy()
      }
      return accepted
    }) as typeof out.write

    await expect(writeRandomFile(out, 256 * MiB, createHash('sha256'))).rejects.toThrow(
      'the file stream closed before the upload was written',
    )
  })
})
