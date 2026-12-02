// Run by `bun` from http/core/multipart/multipart.bun.test.ts: serves the built package with the Bun adapter and
// `multipart()`, then prints one line with where it listens. It sits here because only http/platform/ may import the
// Bun adapter.

import { KiB, MiB } from '@caffeinejs/std/bytes'

import { multipart, multipartBody } from '../../../dist/core/multipart/index.js'
import { bodyAsStream, createWebApplication, Router } from '../../../dist/index.js'
import { bun } from '../../../dist/platform/bun/index.js'

/** The fields among a form's `entries`, by name, in the order sent. */
function fieldsOf(entries: Iterable<[string, unknown]>): [string, string][] {
  return [...entries].filter((entry): entry is [string, string] => typeof entry[1] === 'string')
}

const app = createWebApplication({ adapter: bun() })
  .use(multipart())
  .mount(
    new Router('/form').post('/').handler(async ctx => {
      const fields: Record<string, string> = {}
      const files: { name: string; filename: string; type: string; size: number }[] = []
      for (const [name, value] of (await multipartBody(ctx).formData()).entries() as Iterable<
        [string, string | File]
      >) {
        if (value instanceof File) {
          files.push({ name, filename: value.name, type: value.type, size: value.size })
        } else {
          fields[name] = value
        }
      }
      return { fields, files }
    }),
    new Router('/stream')
      .post('/')
      .bodyLimit(64 * MiB)
      .handler(async ctx => {
        for await (const part of multipartBody(ctx).parts()) {
          if (part.kind !== 'file') {
            continue
          }
          let size = 0
          let sum = 0
          for await (const chunk of part.stream) {
            size += chunk.byteLength
            for (const byte of chunk) {
              sum = (sum + byte) % 2 ** 32
            }
          }
          return { size, sum }
        }
        return { size: 0, sum: 0 }
      }),
    new Router('/fields').post('/').handler(async ctx => fieldsOf((await multipartBody(ctx).formData()).entries())),
    // The same body read by Bun's own `Request.formData()`: `multipart()` leaves a raw-stream route alone.
    new Router('/native')
      .post('/')
      .extend(bodyAsStream())
      .handler(async ctx => {
        const request = new Request('http://localhost/', {
          method: 'POST',
          headers: { 'content-type': ctx.req.header('content-type')! },
          body: ctx.req.body() as ReadableStream<Uint8Array>,
        })
        return fieldsOf((await request.formData()).entries())
      }),
    new Router('/small')
      .post('/')
      .bodyLimit(1 * KiB)
      .handler(async ctx => ({ entries: [...(await multipartBody(ctx).formData()).keys()].length })),
  )

await app.run({ host: '127.0.0.1', port: 0 })

console.log(JSON.stringify({ origin: app.address!.origin }))
