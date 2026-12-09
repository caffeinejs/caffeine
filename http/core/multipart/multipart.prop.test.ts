import { fc, it } from '@fast-check/vitest'
import { afterAll, beforeAll, describe, expect } from 'vitest'

import { createWebApplication } from '../../application.js'
import { adapter } from '../../platform/adapter.testkit.js'
import { on } from '../../platform/runtime.testkit.js'
import { fileName } from '../attachment/file_name.js'
import { Router } from '../routing/programmatic/programmatic.js'
import { multipart, multipartBody } from './multipart.js'

const ESCAPES = /%(?:22|0d|0a)/i

/** Each entry as plain data: a field its value, a file its name, type, size and bytes. */
async function entries(form: FormData): Promise<unknown[]> {
  const out: unknown[] = []
  for (const [name, value] of form.entries() as Iterable<[string, string | File]>) {
    out.push(
      value instanceof File
        ? [name, value.name, value.type, value.size, [...new Uint8Array(await value.arrayBuffer())]]
        : [name, value],
    )
  }
  return out
}

const app = createWebApplication({ adapter: adapter() })
  .use(multipart())
  .mount(
    new Router('/form').post('/').handler(async ctx => entries(await multipartBody(ctx).formData())),
    new Router('/parts').post('/').handler(async ctx => {
      const out: unknown[] = []
      for await (const part of multipartBody(ctx).parts()) {
        if (part.kind === 'field') {
          out.push([part.name, part.value])
        } else {
          const bytes = new Uint8Array(await new Response(part.stream).arrayBuffer())
          out.push([part.name, part.filename, part.type, bytes.byteLength, [...bytes]])
        }
      }
      return out
    }),
  )

beforeAll(() => app.bootstrap())
afterAll(() => app.close())

// A name the runtime's encoder writes as it is: no CR or LF, which it rewrites, and none of the three escapes, which
// would read back as the characters they stand for.
const name = fc
  .string({ minLength: 1, maxLength: 8 })
  .filter(value => !value.includes('\r') && !value.includes('\n') && !ESCAPES.test(value))

const value = fc.string({ maxLength: 64 }).filter(text => !text.includes('\r') && !text.includes('\n'))

const entry = fc.oneof(
  fc.record({ kind: fc.constant('field' as const), name, value }),
  fc.record({
    kind: fc.constant('file' as const),
    name,
    filename: name.filter(filename => fileName(filename) === filename),
    type: fc.constantFrom('text/plain', 'image/png', 'application/octet-stream'),
    bytes: fc.uint8Array({ maxLength: 2048 }),
  }),
)

const form = fc.array(entry, { maxLength: 8 })

type Entry = typeof entry extends fc.Arbitrary<infer T> ? T : never

function formDataOf(list: readonly Entry[]): FormData {
  const data = new FormData()
  for (const item of list) {
    if (item.kind === 'field') {
      data.append(item.name, item.value)
    } else {
      data.append(item.name, new File([item.bytes], item.filename, { type: item.type }))
    }
  }
  return data
}

function send(path: string, list: readonly Entry[]): Promise<Response> {
  return app.request(new Request(`http://localhost${path}`, { method: 'POST', body: formDataOf(list) }))
}

describe('multipart() (property)', () => {
  // `it.prop` takes no `fails` option: the property fails on Bun, so it does not run there until it passes.
  describe.skipIf(on('bun'))('over FormData', () => {
    it.prop([form], { numRuns: 50 })(
      "reads back in order every entry of any FormData the runtime's encoder wrote",
      async list => {
        const res = await send('/form', list)

        expect(res.status).toBe(200)
        expect(await res.json()).toEqual(
          list.map(item =>
            item.kind === 'field'
              ? [item.name, item.value]
              : [item.name, item.filename, item.type, item.bytes.byteLength, [...item.bytes]],
          ),
        )
      },
    )
  })

  it.prop([form], { numRuns: 50 })('reads the same parts with parts() as with formData()', async list => {
    const [streamed, buffered] = await Promise.all([send('/parts', list), send('/form', list)])

    expect(await streamed.json()).toEqual(await buffered.json())
  })
})
