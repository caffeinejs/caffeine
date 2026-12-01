import { randomBytes } from 'node:crypto'

import { bodyAsStream, createWebApplication, Router } from '@caffeinejs/http'
import { multipart, multipartBody } from '@caffeinejs/http/multipart'
import { KiB, MiB } from '@caffeinejs/std/bytes'
import { bench, do_not_optimize, group, run, summary } from 'mitata'

// What reading a multipart upload costs, against the runtime's own `Response.formData()` over the same bytes.
//
// One 64 MiB file is read twice: random bytes, where a CR is rare, and CRLF-ended text lines, where every line starts a
// delimiter match that fails. `multipartBody(ctx).parts()` drains the file's stream; the baseline buffers the body and
// parses it whole, as it must. 1000 small fields measure the cost per part: `formData()` against the same baseline.
//
// Programmatic routes only: this package compiles with legacy decorators. Each request goes to `app.fetch`, its body a
// stream of 64 KiB chunks, so every route reads the body as a server would.

const BOUNDARY = '----CaffeineBenchBoundary7MA4YWxkTrZu0gW'
const TYPE = `multipart/form-data; boundary=${BOUNDARY}`
const CHUNK = 64 * KiB
const ENCODER = new TextEncoder()

function encode(parts: readonly { headers: string; body: Uint8Array }[]): Uint8Array {
  const pieces: Uint8Array[] = []
  for (const part of parts) {
    pieces.push(ENCODER.encode(`--${BOUNDARY}\r\n${part.headers}\r\n\r\n`), part.body, ENCODER.encode('\r\n'))
  }
  pieces.push(ENCODER.encode(`--${BOUNDARY}--\r\n`))

  const bytes = new Uint8Array(pieces.reduce((total, piece) => total + piece.byteLength, 0))
  let offset = 0
  for (const piece of pieces) {
    bytes.set(piece, offset)
    offset += piece.byteLength
  }
  return bytes
}

const fileHeaders =
  'Content-Disposition: form-data; name="file"; filename="data.bin"\r\nContent-Type: application/octet-stream'

const random = encode([{ headers: fileHeaders, body: randomBytes(64 * MiB) }])

const line = ENCODER.encode(`${'x'.repeat(62)}\r\n`)
const text = new Uint8Array(64 * MiB)
for (let at = 0; at < text.byteLength; at += line.byteLength) {
  text.set(line.subarray(0, Math.min(line.byteLength, text.byteLength - at)), at)
}
const lines = encode([{ headers: fileHeaders, body: text }])

const fields = encode(
  Array.from({ length: 1000 }, (_, i) => ({
    headers: `Content-Disposition: form-data; name="field${i}"`,
    body: ENCODER.encode('v'.repeat(32)),
  })),
)

const app = createWebApplication()
  .use(multipart(m => m.maxFields(1000)))
  .mount(
    new Router('/parts')
      .post('/')
      .bodyLimit(128 * MiB)
      .handler(async ctx => {
        let size = 0
        for await (const part of multipartBody(ctx).parts()) {
          if (part.kind === 'file') {
            for await (const chunk of part.stream) {
              size += chunk.byteLength
            }
          }
        }
        return { size }
      }),
    new Router('/form')
      .post('/')
      .bodyLimit(128 * MiB)
      .handler(async ctx => ({ entries: [...(await multipartBody(ctx).formData()).keys()].length })),
    new Router('/baseline')
      .post('/')
      .bodyLimit(128 * MiB)
      .extend(bodyAsStream())
      .handler(async ctx => {
        const body = ctx.req.body() as ReadableStream<Uint8Array>
        const form = await new Response(body, { headers: { 'content-type': TYPE } }).formData()
        return { entries: [...form.keys()].length }
      }),
  )

await app.bootstrap()

/** `bytes` as a request body of 64 KiB chunks. */
function post(path: string, bytes: Uint8Array): Request {
  let offset = 0
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.byteLength) {
        controller.close()
        return
      }
      controller.enqueue(bytes.subarray(offset, offset + CHUNK))
      offset += CHUNK
    },
  })
  return new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: { 'content-type': TYPE },
    body,
    duplex: 'half',
  } as RequestInit)
}

async function send(path: string, bytes: Uint8Array): Promise<unknown> {
  const res = await app.fetch(post(path, bytes))
  if (res.status !== 200) {
    throw new Error(`${path} answered ${res.status}: ${await res.text()}`)
  }
  return res.json()
}

group('one 64 MiB file of random bytes', () => {
  summary(() => {
    bench('multipartBody(ctx).parts()', async () => do_not_optimize(await send('/parts', random)))
    bench('baseline: Response.formData()', async () => do_not_optimize(await send('/baseline', random)))
  })
})

group('one 64 MiB file of CRLF-ended text lines', () => {
  summary(() => {
    bench('multipartBody(ctx).parts()', async () => do_not_optimize(await send('/parts', lines)))
    bench('baseline: Response.formData()', async () => do_not_optimize(await send('/baseline', lines)))
  })
})

group('1000 fields of 32 bytes', () => {
  summary(() => {
    bench('multipartBody(ctx).formData()', async () => do_not_optimize(await send('/form', fields)))
    bench('baseline: Response.formData()', async () => do_not_optimize(await send('/baseline', fields)))
  })
})

await run({ colors: process.stdout.isTTY === true })
await app.close()
