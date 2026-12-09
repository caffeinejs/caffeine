import { gzipSync } from 'node:zlib'

import { newConfiguration } from '@caffeinejs/application'
import { InlineConfigSource } from '@caffeinejs/application/config/inline'
import type { ParameterPickOptions } from '@caffeinejs/application/framework'
import { $t } from '@caffeinejs/application/schema'
import { Profile } from '@caffeinejs/di'
import { KiB } from '@caffeinejs/std/bytes'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'

import { createWebApplication, type WebApplication } from '../../application.js'
import type { IContext } from '../../context.js'
import { $p, Args, Controller, Get, Post } from '../../index.js'
import { adapter } from '../../platform/adapter.testkit.js'
import { on } from '../../platform/runtime.testkit.js'
import { decompression } from '../compress/decompression.js'
import { ErrConfiguration } from '../error/common.js'
import { Router } from '../routing/programmatic/programmatic.js'
import type { MultipartPart } from './body.js'
import { ErrMultipartNotEnabled } from './errors.js'
import { multipart, multipartBody, type MultipartBuilder, type MultipartConfig } from './multipart.js'
import { encode, field, file, type RawPart } from './multipart.testkit.js'
import { $multipart } from './pickers.js'

// Any router, as `mount` takes them: the route types each carries are not under test here.
type AnyRouter = Router<any, any, any, any, any>
type App = WebApplication<any, any, any, any>

const BOUNDARY = 'XyZ-boundary'
const TYPE = `multipart/form-data; boundary=${BOUNDARY}`

const apps: { close(): Promise<void> }[] = []

afterEach(async () => {
  await Promise.all(apps.splice(0).map(app => app.close().catch(() => undefined)))
})

/** The entries of `form` as plain data, a file as its name, type, size and text. */
async function summary(form: FormData): Promise<unknown[]> {
  const out: unknown[] = []
  for (const [name, value] of form.entries() as Iterable<[string, string | File]>) {
    out.push(
      value instanceof File
        ? [name, { filename: value.name, type: value.type, size: value.size, text: await value.text() }]
        : [name, value],
    )
  }
  return out
}

@Controller('/decorated')
class UploadController {
  @Post('/')
  @Args([$p.context()])
  async upload(ctx: IContext) {
    return summary(await multipartBody(ctx).formData())
  }
}

void [UploadController]

async function serve(app: App): Promise<App> {
  apps.push(app)
  await app.bootstrap()
  return app
}

function served(configure: ((m: MultipartBuilder) => MultipartBuilder) | undefined, ...routers: AnyRouter[]) {
  return serve(
    createWebApplication({ adapter: adapter() })
      .use(multipart(configure))
      .mount(...routers),
  )
}

function upload(parts: readonly RawPart[], headers: Record<string, string> = {}): RequestInit {
  return { method: 'POST', headers: { 'content-type': TYPE, ...headers }, body: encode(parts, BOUNDARY) }
}

/** `bytes` as a streamed request body, sent chunked: no length. */
function streamed(bytes: Uint8Array): RequestInit {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes.slice(0, 100))
      controller.enqueue(bytes.slice(100))
      controller.close()
    },
  })
  return {
    method: 'POST',
    headers: { 'content-type': TYPE, 'transfer-encoding': 'chunked' },
    body: stream,
    duplex: 'half',
  } as RequestInit
}

const formRoute = (path = '/form') =>
  new Router(path).post('/').handler(async ctx => summary(await multipartBody(ctx).formData()))

const FORM = [field('title', 'Hello'), file('doc', 'a.txt', 'file text', 'text/plain')]
const FORM_READ = [
  ['title', 'Hello'],
  ['doc', { filename: 'a.txt', type: 'text/plain', size: 9, text: 'file text' }],
]

/** A body of `length` bytes: one file, padded to that length. */
function sized(length: number, name = 'f'): Uint8Array {
  const overhead = encode([file(name, 'f.bin', '')], BOUNDARY).byteLength
  return encode([file(name, 'f.bin', 'x'.repeat(length - overhead))], BOUNDARY)
}

describe('multipart()', () => {
  const formHandler = async (ctx: IContext) => summary(await multipartBody(ctx).formData())
  // A multipart body whose Content-Type names no boundary.
  const unbounded = (query = '') => ({
    path: `/form${query}`,
    init: { method: 'POST', headers: { 'content-type': 'multipart/form-data' }, body: 'x' } as RequestInit,
  })

  it("refuses a bad boundary only once the route's query is valid", async () => {
    const app = await served(
      undefined,
      new Router('/form')
        .post('/')
        .schema({ querystring: $t.Object({ n: $t.Integer() }) })
        .handler(async ctx => summary(await multipartBody(ctx).formData())),
    )

    const invalid = unbounded('?n=x')
    const query = await app.request(invalid.path, invalid.init)
    expect(query.status).toBe(400)
    expect(((await query.json()) as { detail: string }).detail).toBe('Invalid query string')

    const valid = unbounded('?n=1')
    const boundary = await app.request(valid.path, valid.init)
    expect(boundary.status).toBe(400)
    expect(((await boundary.json()) as { code: string }).code).toBe('ERR_MULTIPART_MALFORMED')
  })

  it("refuses a bad boundary only after the route's other onBeforeHandler hooks", async () => {
    const app = await served(
      undefined,
      new Router('/form')
        .post('/')
        .onBeforeHandler(ctx => void ctx.status(403).body('no'))
        .handler(formHandler),
    )
    const { path, init } = unbounded()

    const res = await app.request(path, init)
    expect(res.status).toBe(403)
    expect(await res.text()).toBe('no')
  })

  it("never reads the body of a request a route's onRequest hook answered", async () => {
    const app = await served(
      undefined,
      new Router('/form')
        .post('/')
        .onRequest(ctx => void ctx.status(401).body('no'))
        .handler(formHandler),
    )
    const { path, init } = unbounded()

    const res = await app.request(path, init)
    expect(res.status).toBe(401)
    expect(await res.text()).toBe('no')
  })

  it('leaves the body of a GET on a covered route to the handler', async () => {
    const app = await served(
      undefined,
      new Router('/form').all('/').handler(ctx => ctx.req.method),
    )

    const res = await app.request('/form', { headers: { 'content-type': 'multipart/form-data' } })
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('GET')
  })

  it('reads the fields and a file of a programmatic route', { fails: on('bun') }, async () => {
    const app = await served(undefined, formRoute())
    const res = await app.request('/form', upload(FORM))

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual(FORM_READ)
  })

  it('reads the fields and a file of a decorated route handed the context', { fails: on('bun') }, async () => {
    const app = await served(undefined)
    const res = await app.request('/decorated', upload(FORM))

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual(FORM_READ)
  })

  it('hands the same body to every call, and leaves ctx.req.body() undefined', async () => {
    const app = await served(
      undefined,
      new Router('/same').post('/').handler(ctx => ({
        same: multipartBody(ctx) === multipartBody(ctx),
        body: ctx.req.body() === undefined,
      })),
    )
    const res = await app.request('/same', upload(FORM))

    expect(await res.json()).toEqual({ same: true, body: true })
  })

  it('covers the routes of its scope only', { fails: on('bun') }, async () => {
    const inside = new Router('/inside').use(multipart())
    inside.post('/').handler(async ctx => summary(await multipartBody(ctx).formData()))
    const app = await serve(createWebApplication({ adapter: adapter() }).mount(inside, formRoute('/outside')))

    expect((await app.request('/outside', upload(FORM))).status).toBe(415)
    const res = await app.request('/inside', upload(FORM))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual(FORM_READ)
  })

  it('leaves another media type to its parser, and answers multipartBody(ctx) there with a 415', async () => {
    const json = { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"a":1}' }
    const app = await served(
      undefined,
      new Router('/json').post('/').handler(ctx => ctx.req.body()),
      new Router('/read').post('/').handler(ctx => multipartBody(ctx).formData()),
    )

    const parsed = await app.request('/json', json)
    expect(await parsed.json()).toEqual({ a: 1 })

    const refused = await app.request('/read', json)
    expect(refused.status).toBe(415)
    expect(((await refused.json()) as { detail: string }).detail).toBe('The request body is not multipart/form-data')
  })

  it('refuses multipartBody(ctx) on a route nothing covers, naming the route', async () => {
    const app = await serve(
      createWebApplication({ adapter: adapter() }).mount(
        new Router('/caught').post('/').handler(ctx => {
          try {
            multipartBody(ctx)
            return { code: 'none' }
          } catch (err) {
            return { code: (err as ErrMultipartNotEnabled).code, line: (err as Error).message.split('\n')[0] }
          }
        }),
        new Router('/thrown').post('/').handler(ctx => multipartBody(ctx).formData()),
      ),
    )

    const caught = await app.request('/caught', { method: 'POST' })
    expect(await caught.json()).toEqual({
      code: 'ERR_MULTIPART_NOT_ENABLED',
      line: 'Cannot read the multipart body of "POST /caught": multipart() does not cover the route',
    })
    expect((await app.request('/thrown', { method: 'POST' })).status).toBe(500)
  })

  it('refuses multipartBody(ctx) where no route matched, naming the request', async () => {
    let line: string | undefined
    const app = await serve(
      createWebApplication({ adapter: adapter() })
        .use(multipart())
        .onRequest(ctx => {
          try {
            multipartBody(ctx)
          } catch (err) {
            line = (err as Error).message.split('\n')[0]
          }
        }),
    )

    expect((await app.request('/nowhere', upload(FORM))).status).toBe(404)
    expect(line).toBe('Cannot read the multipart body of "POST /nowhere": multipart() does not cover the route')
  })

  it("leaves a @Body('stream') route its raw stream", async () => {
    const app = await served(
      undefined,
      new Router('/raw')
        .post('/')
        .body('stream')
        .handler(async ctx => {
          const body = ctx.req.body() as ReadableStream<Uint8Array>
          return { stream: body instanceof ReadableStream, size: (await new Response(body).arrayBuffer()).byteLength }
        }),
    )
    const res = await app.request('/raw', upload(FORM))

    expect(await res.json()).toEqual({ stream: true, size: encode(FORM, BOUNDARY).byteLength })
  })

  it.each([
    ['TypeBox', $t.Object({ a: $t.String() })],
    ['Zod', z.object({ a: z.string() })],
  ])('leaves a route whose %s body schema holds no file to its validator', async (_, body) => {
    const app = await served(
      undefined,
      new Router('/typed')
        .post('/')
        .schema({ body })
        .handler(ctx => ctx.req.body()),
    )
    const json = (value: unknown) => ({
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(value),
    })

    expect((await app.request('/typed', upload([field('a', 'x')]))).status).toBe(415)
    expect((await app.request('/typed', json({ a: 'x' }))).status).toBe(200)
    expect((await app.request('/typed', json({}))).status).toBe(422)
  })

  it(
    'serves a route whose body schema holds $t.File(), its other slots still validated',
    { fails: on('bun') },
    async () => {
      const app = await served(
        undefined,
        new Router('/files')
          .post('/:id')
          .schema({ params: $t.Object({ id: $t.Integer() }), body: $t.Object({ doc: $t.File() }) })
          .handler(async ctx => summary(await multipartBody(ctx).formData())),
      )

      const res = await app.request('/files/1', upload(FORM))
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual(FORM_READ)
      expect((await app.request('/files/abc', upload(FORM))).status).toBe(400)
    },
  )

  // The engine reads the body by the client's own Content-Type, before validation runs.
  it(
    'reads the upload when a headers schema rewrites content-type to its media type',
    { fails: on('bun') },
    async () => {
      const app = await served(
        undefined,
        new Router('/typed')
          .post('/')
          .schema({
            headers: z.object({ 'content-type': z.string().transform(value => value.split(';')[0]!.trim()) }),
          })
          .handler(async ctx => ({
            type: ctx.req.header('content-type'),
            form: await summary(await multipartBody(ctx).formData()),
          })),
      )
      const res = await app.request('/typed', upload(FORM))

      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ type: 'multipart/form-data', form: FORM_READ })
    },
  )

  // Built once per request: an onRequest hook that read it hands the same body on to the handler.
  it('keeps the body an onRequest hook built for the handler', async () => {
    let early: unknown
    let title: unknown
    const app = await served(
      undefined,
      new Router('/early')
        .post('/')
        .onRequest(async ctx => {
          early = multipartBody(ctx)
          title = (await multipartBody(ctx).formData()).get('title')
        })
        .handler(ctx => ({ same: multipartBody(ctx) === early, title })),
    )
    const res = await app.request('/early', upload(FORM))

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ same: true, title: 'Hello' })
  })

  // The wire header decides, never the validated one: a schema cannot turn another body into an upload.
  it('refuses with a 415 from multipartBody(ctx) a body whose wire Content-Type is not multipart, though a headers schema rewrites it to multipart', async () => {
    const app = await served(
      undefined,
      new Router('/rewritten')
        .post('/')
        .schema({
          headers: z.object({ 'content-type': z.string().transform(() => TYPE) }),
        })
        .handler(async ctx => summary(await multipartBody(ctx).formData())),
    )
    const res = await app.request('/rewritten', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'hello',
    })

    expect(res.status).toBe(415)
    expect(((await res.json()) as { detail: string }).detail).toBe('The request body is not multipart/form-data')
  })

  it('leaves a GET route untouched', async () => {
    const app = await served(
      undefined,
      new Router('/get').get('/').handler(() => ({ ok: true })),
    )
    const res = await app.request('/get', { headers: { 'content-type': TYPE } })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
  })

  it('refuses a body with no boundary with a 400 before the handler runs', async () => {
    let ran = 0
    const app = await served(
      undefined,
      new Router('/form').post('/').handler(() => {
        ran++
        return 'ran'
      }),
    )
    const res = await app.request('/form', {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data' },
      body: encode(FORM, BOUNDARY),
    })

    expect(res.status).toBe(400)
    expect(((await res.json()) as { code: string }).code).toBe('ERR_MULTIPART_MALFORMED')
    expect(ran).toBe(0)
  })

  it('answers a handler that read only the first part of a larger body', async () => {
    const app = await served(
      undefined,
      new Router('/first')
        .post('/')
        .bodyLimit(1024 * KiB)
        .handler(async ctx => {
          const first = await multipartBody(ctx).parts().next()
          return { name: (first.value as MultipartPart).name }
        }),
    )
    const res = await app.request('/first', upload([field('a', '1'), file('big', 'big.bin', 'x'.repeat(256 * KiB))]))

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ name: 'a' })
  })
})

describe('multipart() and bodyLimit', () => {
  function limited(handler = formRoute) {
    return served(undefined, handler().bodyLimit(1 * KiB))
  }

  it('refuses a declared length over the limit before the handler runs', async () => {
    let ran = 0
    const app = await served(
      undefined,
      new Router('/form')
        .post('/')
        .bodyLimit(1 * KiB)
        .handler(() => {
          ran++
          return 'ran'
        }),
    )
    const body = sized(1 * KiB + 1)
    const res = await app.request('/form', {
      method: 'POST',
      headers: { 'content-type': TYPE, 'content-length': String(body.byteLength) },
      body,
    })

    expect(body.byteLength).toBe(1 * KiB + 1)
    expect(res.status).toBe(413)
    expect(ran).toBe(0)
  })

  it('holds a chunked body to the limit, the epilogue counted', async () => {
    const app = await limited()
    const exact = sized(1 * KiB)
    const parts = [file('f', 'f.bin', 'x'.repeat(16))]
    const short = encode(parts, BOUNDARY).byteLength
    const over = encode(parts, BOUNDARY, { epilogue: 'e'.repeat(1 * KiB + 1 - short) })

    expect(exact.byteLength).toBe(1 * KiB)
    expect(over.byteLength).toBe(1 * KiB + 1)
    expect((await app.request('/form', streamed(exact))).status).toBe(200)
    expect((await app.request('/form', streamed(over))).status).toBe(413)
  })

  it('holds several files together to the limit, each under it', async () => {
    const app = await limited()
    const half = 'x'.repeat(600)

    expect((await app.request('/form', upload([file('a', 'a', half), file('b', 'b', half)]))).status).toBe(413)
  })

  it('holds the body to the limit across two ways of reading it', async () => {
    const app = await limited(() =>
      new Router('/form').post('/').handler(async ctx => {
        const body = multipartBody(ctx)
        await body.parts().next()
        return summary(await body.formData())
      }),
    )
    const res = await app.request('/form', upload([field('a', 'x'.repeat(600)), field('b', 'x'.repeat(600))]))

    expect(res.status).toBe(413)
  })

  it("reads a body under the route's limit above the server's", async () => {
    const app = await serve(
      createWebApplication({ adapter: adapter() })
        .server(() => ({ bodyLimit: 1 * KiB }))
        .use(multipart())
        .mount(formRoute().bodyLimit(64 * KiB)),
    )
    const res = await app.request('/form', upload([file('f', 'f.bin', 'x'.repeat(32 * KiB))]))

    expect(res.status).toBe(200)
    expect(((await res.json()) as [string, { size: number }][])[0][1].size).toBe(32 * KiB)
  })

  it('holds a body to bodyLimit when maxFileSize is no smaller', async () => {
    const app = await served(m => m.maxFileSize(1 * KiB), formRoute().bodyLimit(1 * KiB))

    const within = await app.request('/form', upload([file('f', 'f.bin', 'x'.repeat(100))]))
    expect(within.status).toBe(200)
    expect(((await within.json()) as [string, { size: number }][])[0][1].size).toBe(100)

    // Each file is within maxFileSize: only the body as a whole is over the limit.
    const over = await app.request(
      '/form',
      upload([file('a', 'a.bin', 'x'.repeat(600)), file('b', 'b.bin', 'x'.repeat(600))]),
    )
    expect(over.status).toBe(413)
    expect(((await over.json()) as { code: string }).code).toBe('ERR_HTTP_CONTENT_TOO_LARGE')
  })

  it('holds the decoded bytes of a gzip body to the limit', { fails: on('bun') }, async () => {
    const app = await serve(
      createWebApplication({ adapter: adapter() })
        .use(decompression())
        .use(multipart())
        .mount(formRoute().bodyLimit(1 * KiB)),
    )
    const gzip = (parts: RawPart[]) => ({
      method: 'POST',
      headers: { 'content-type': TYPE, 'content-encoding': 'gzip' },
      body: gzipSync(encode(parts, BOUNDARY)),
    })

    const read = await app.request('/form', gzip(FORM))
    expect(read.status).toBe(200)
    expect(await read.json()).toEqual(FORM_READ)
    expect((await app.request('/form', gzip([field('a', 'x'.repeat(2 * KiB))]))).status).toBe(413)
  })

  // The body is built after every onRequest hook, so the decoder decompression() sets is in place whatever the order.
  it('decodes a gzip upload when decompression() is registered after multipart()', { fails: on('bun') }, async () => {
    const app = await serve(
      createWebApplication({ adapter: adapter() })
        .use(multipart())
        .use(decompression())
        .mount(formRoute().bodyLimit(1 * KiB)),
    )

    const read = await app.request('/form', {
      method: 'POST',
      headers: { 'content-type': TYPE, 'content-encoding': 'gzip' },
      body: gzipSync(encode(FORM, BOUNDARY)),
    })
    expect(read.status).toBe(200)
    expect(await read.json()).toEqual(FORM_READ)
  })
})

describe('multipart() settings', () => {
  const two = [file('a', 'a', 'A'), file('b', 'b', 'B')]

  it.each([
    ['maxFiles', (m: MultipartBuilder) => m.maxFiles(1), two],
    ['maxFields', (m: MultipartBuilder) => m.maxFields(1), [field('a', '1'), field('b', '2')]],
  ])('holds a body to the %s its builder set', async (_, configure, parts) => {
    const app = await served(configure, formRoute())
    const res = await app.request('/form', upload(parts))

    expect(res.status).toBe(413)
    expect(((await res.json()) as { code: string }).code).toBe('ERR_MULTIPART_LIMIT')
  })

  // A profile form: the handler keeps the avatar and skips whatever else came.
  it('answers 413 ERR_MULTIPART_LIMIT to a file over maxFileSize that the handler skips', async () => {
    const profile = new Router('/profile').post('/').handler(async ctx => {
      let avatar = 0
      for await (const part of multipartBody(ctx).parts()) {
        if (part.kind === 'file' && part.name === 'avatar') {
          avatar = (await new Response(part.stream).arrayBuffer()).byteLength
        }
      }
      return { avatar }
    })
    const app = await served(m => m.maxFileSize(1 * KiB), profile)
    const form = (attachment: number) => {
      const body = new FormData()
      body.append('avatar', new File(['a'.repeat(512)], 'me.png', { type: 'image/png' }))
      body.append('attachment', new File(['x'.repeat(attachment)], 'notes.bin'))
      return { method: 'POST', body }
    }

    const kept = await app.request('/profile', form(1 * KiB))
    expect(kept.status).toBe(200)
    expect(await kept.json()).toEqual({ avatar: 512 })

    const refused = await app.request('/profile', form(1 * KiB + 1))
    expect(refused.status).toBe(413)
    expect(((await refused.json()) as { code: string }).code).toBe('ERR_MULTIPART_LIMIT')
  })

  it('lets a setter replace what config() handed over', async () => {
    const app = await served(m => m.config({ maxFiles: 5 }).maxFiles(1), formRoute())

    expect((await app.request('/form', upload(two))).status).toBe(413)
  })

  it('applies the settings read from the configuration in its callback', async () => {
    const schema = $t.Object({
      app: $t.Object({ multipart: $t.Object({ maxFiles: $t.Optional($t.Integer({ minimum: 0 })) }) }),
    })
    const config = newConfiguration(schema)
      .source(new InlineConfigSource({ app: { multipart: { maxFiles: 1 } } }))
      .build().config
    const app = await serve(
      createWebApplication({ adapter: adapter(), config })
        .use(multipart((m, { config: c }) => m.config(c.app.multipart)))
        .mount(formRoute()),
    )

    expect((await app.request('/form', upload([file('a', 'a', 'A')]))).status).toBe(200)
    expect((await app.request('/form', upload(two))).status).toBe(413)
  })

  it('holds a route to the innermost multipart() over it', async () => {
    const inner = new Router('/form').use(multipart(m => m.maxFiles(2)))
    inner.post('/').handler(async ctx => summary(await multipartBody(ctx).formData()))
    const app = await served(m => m.maxFiles(1), inner)

    expect((await app.request('/form', upload(two))).status).toBe(200)
  })

  const formHandler = async (ctx: IContext) => summary(await multipartBody(ctx).formData())

  async function refusedLimit(res: Response): Promise<void> {
    expect(res.status).toBe(413)
    expect(((await res.json()) as { code: string }).code).toBe('ERR_MULTIPART_LIMIT')
  }

  /** What booting `router` under a default `multipart()` fails with. */
  async function startupFailure(router: AnyRouter): Promise<unknown> {
    const app = createWebApplication({ adapter: adapter() }).use(multipart()).mount(router)
    apps.push(app)

    return app.bootstrap().then(
      () => undefined,
      (err: unknown) => err,
    )
  }

  it("holds a route to the settings its config() sets, over the plugin's member by member", async () => {
    const routes = new Router('/form')
    routes
      .post('/one')
      .config({ multipart: { maxFiles: 1 } })
      .handler(formHandler)
    routes.post('/any').handler(formHandler)
    const app = await served(m => m.maxFiles(5).maxFields(1), routes)

    await refusedLimit(await app.request('/form/one', upload(two)))
    expect((await app.request('/form/any', upload(two))).status).toBe(200)
    await refusedLimit(await app.request('/form/one', upload([field('a', '1'), field('b', '2')])))
  })

  it("keeps the plugin's setting for a member a route leaves undefined", async () => {
    const routes = new Router('/form')
      .post('/')
      .config({ multipart: { maxFiles: undefined } })
      .handler(formHandler)
    const app = await served(m => m.maxFiles(1), routes)

    await refusedLimit(await app.request('/form', upload(two)))
  })

  it("holds every route of a router to the settings the router's config() sets", async () => {
    const routes = new Router('/form').config({ multipart: { maxFiles: 1 } })
    routes.post('/').handler(formHandler)
    const app = await served(undefined, routes)

    await refusedLimit(await app.request('/form', upload(two)))
  })

  it.each([
    [{ maxSize: 1 }, 'Cannot serve "POST /form": "maxSize" is not a multipart setting'],
    [{ maxFiles: -1 }, 'Cannot serve "POST /form": "maxFiles" is not a whole number of 0 or more'],
    [{ maxFileSize: 0 }, 'Cannot serve "POST /form": "maxFileSize" is not a whole number of bytes above 0'],
    [5, 'Cannot serve "POST /form": its multipart setting must be an object'],
  ])('refuses a route multipart setting %o at start-up', async (input: unknown, line: string) => {
    const failure = await startupFailure(
      new Router('/form')
        .post('/')
        .config({ multipart: input as never })
        .handler(formHandler),
    )

    expect(failure).toBeInstanceOf(ErrConfiguration)
    expect((failure as Error).message.split('\n')[0]).toBe(line)
  })

  it.each([
    [
      'reads its body as a stream',
      () =>
        new Router('/form')
          .post('/')
          .body('stream')
          .config({ multipart: { maxFiles: 1 } })
          .handler(() => 'ok'),
    ],
    [
      'declares a parsed body',
      () =>
        new Router('/form')
          .post('/')
          .schema({ body: $t.Object({ a: $t.String() }) })
          .config({ multipart: { maxFiles: 1 } })
          .handler(() => 'ok'),
    ],
  ])('refuses at start-up multipart settings on a route that %s', async (_, route: () => AnyRouter) => {
    const failure = await startupFailure(route())

    expect(failure).toBeInstanceOf(ErrConfiguration)
    expect((failure as Error).message.split('\n')[0]).toBe(
      'Cannot serve "POST /form": multipart() does not cover the route, so its multipart settings never apply',
    )
  })

  it("leaves a GET route under a router's multipart settings alone", async () => {
    const routes = new Router('/form').config({ multipart: { maxFiles: 1 } })
    routes.get('/').handler(() => 'ok')
    routes.post('/up').handler(formHandler)
    const app = await served(undefined, routes)

    const res = await app.request('/form')
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('ok')
    await refusedLimit(await app.request('/form/up', upload(two)))
  })

  it('ignores the multipart settings of a route outside every multipart()', async () => {
    const app = await serve(
      createWebApplication({ adapter: adapter() }).mount(
        new Router('/raw')
          .post('/')
          .body('stream')
          .config({ multipart: { maxFiles: -1 } })
          .handler(() => 'ok'),
      ),
    )

    const res = await app.request('/raw', upload(two))
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('ok')
  })

  it('reports a bad setting on a GET route as a bad setting', async () => {
    const failure = await startupFailure(
      new Router('/form')
        .get('/')
        .config({ multipart: { maxFiles: -1 } })
        .handler(() => 'ok'),
    )

    expect(failure).toBeInstanceOf(ErrConfiguration)
    expect((failure as Error).message.split('\n')[0]).toBe(
      'Cannot serve "GET /form": "maxFiles" is not a whole number of 0 or more',
    )
  })

  it.each([
    [{ maxSize: 1 }, 'Cannot build multipart(): "maxSize" is not a multipart setting'],
    [{ maxFileSize: 0 }, 'Cannot build multipart(): "maxFileSize" is not a whole number of bytes above 0'],
    [{ maxFieldSize: -1 }, 'Cannot build multipart(): "maxFieldSize" is not a whole number of bytes above 0'],
    [{ maxFiles: 1.5 }, 'Cannot build multipart(): "maxFiles" is not a whole number of 0 or more'],
    [{ maxFields: -1 }, 'Cannot build multipart(): "maxFields" is not a whole number of 0 or more'],
  ])('refuses %o at start-up', async (config, line) => {
    const app = createWebApplication({ adapter: adapter() })
      .use(multipart(m => m.config(config as MultipartConfig)))
      .mount(formRoute())
    apps.push(app)

    const failure = await app.bootstrap().then(
      () => undefined,
      (err: unknown) => err,
    )
    expect(failure).toBeInstanceOf(ErrConfiguration)
    expect((failure as Error).message.split('\n')[0]).toBe(line)
  })
})

describe('multipart() and the stream picks', () => {
  async function boot(profile: string): Promise<unknown> {
    const app = createWebApplication({ adapter: adapter(), profiles: [profile] }).use(multipart())
    apps.push(app)
    return app.bootstrap().then(
      () => undefined,
      (err: unknown) => err,
    )
  }

  // A controller of its own profile, so a refused one stays out of every other start-up.
  async function bootWith(profile: string, picks: ParameterPickOptions<unknown>[]): Promise<unknown> {
    @Controller(`/${profile}`)
    @Profile(profile)
    class Uploads {
      @Post('/')
      @Args(picks)
      post(..._args: unknown[]): string {
        return 'ok'
      }
    }
    void Uploads

    return boot(profile)
  }

  it.each<[string, string, () => ParameterPickOptions<unknown>[]]>([
    ['stream() beside file()', 'mp-stream-file', () => [$multipart.stream('doc'), $multipart.file('other')]],
    ['two stream() picks', 'mp-stream-two', () => [$multipart.stream('a'), $multipart.stream('b')]],
    ['streams() beside formData()', 'mp-streams-form', () => [$multipart.streams(), $multipart.formData()]],
    ['streams() beside files()', 'mp-streams-files', () => [$multipart.streams(), $multipart.files()]],
  ])('refuses at start-up a handler that takes %s', async (_, profile, picks) => {
    expect(await bootWith(profile, picks())).toBeInstanceOf(ErrConfiguration)
  })

  it('starts a handler that takes stream() beside parts() and a query pick', async () => {
    expect(await bootWith('mp-stream-parts', [$multipart.stream('doc'), $multipart.parts(), $p.query('q')])).toBe(
      undefined,
    )
  })

  it('starts a handler that takes parts() beside streams()', async () => {
    expect(await bootWith('mp-parts-streams', [$multipart.parts(), $multipart.streams()])).toBe(undefined)
  })

  it('leaves the picks of a route it does not cover alone', async () => {
    @Controller('/mp-stream-get')
    @Profile('mp-stream-get')
    class Uncovered {
      @Get('/')
      @Args([$multipart.stream('doc'), $multipart.file('other')])
      get(..._args: unknown[]): string {
        return 'ok'
      }
    }
    void Uncovered

    expect(await boot('mp-stream-get')).toBe(undefined)
  })
})
