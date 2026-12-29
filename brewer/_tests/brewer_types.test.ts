import { $t } from '@caffeinejs/application/schema'
import { Responder, Router, SSE, blend, type RouteDef, type RoutesOf, createWebApplication } from '@caffeinejs/http'
import { node } from '@caffeinejs/http-node'
import { describe, expectTypeOf, it } from 'vitest'

import type { Authenticator } from '../authenticator.js'
import { brewer, type Requestable } from '../brewer.js'
import type { RouteContract } from '../contract.js'
import type { FormDataOf } from '../form.js'
import type { BrewEvent, Helpers } from '../index.js'
import type { Interceptor } from '../interceptor.js'
import type { BrewResponse } from '../response.js'

const petSchema = $t.Object({ id: $t.Integer(), name: $t.String() })
const problemSchema = $t.Object({ detail: $t.String() })

const pets = new Router('/pets')
  .get('/')
  .handler(() => [] as Array<{ id: number; name: string }>)
  .post('/')
  .schema({ body: petSchema })
  .handler(() => ({ created: true }))
  .get('/:id')
  .schema({ params: $t.Object({ id: $t.Integer() }), response: { 200: petSchema } })
  .handler(ctx => ctx.body())
  .get('/:petID/orders/:orderID')
  .schema({ params: $t.Object({ petID: $t.Integer(), orderID: $t.String() }) })
  .handler(() => ({ order: 1 }))
  .get('/search')
  .schema({ querystring: $t.Object({ q: $t.String() }), headers: $t.Object({ 'x-tenant': $t.String() }) })
  .handler(() => [] as string[])
  .get('/:id/owner')
  .schema({
    params: $t.Object({ id: $t.Integer() }),
    response: { 200: petSchema, 404: problemSchema, '4xx': problemSchema },
  })
  .handler(ctx => ctx.body())

const app = createWebApplication({ adapter: node() }).mount(pets)

type App = typeof app
type Pet = { id: number; name: string }
type Problem = { detail: string }

const client = brewer<App>('http://localhost')

/** Holds an assertion that `npm run test:typecheck` checks and nothing runs. */
function typeOnly(_assertions: () => unknown): void {}

describe('the route contract', () => {
  it('is the shape the server describes a route with', () => {
    // The guard that makes the structural copy safe: a field added to, or removed from, either side stops this
    // compiling.
    expectTypeOf<RouteDef>().toEqualTypeOf<RouteContract>()
  })
})

describe('the tree', () => {
  // A path ending in "/" would need a member for an empty segment: the route is left to `$request`.
  it('gives no member to a route whose path ends in a slash', () => {
    const slashed = createWebApplication({ adapter: node() }).mount(new Router().get('/x/', () => 'slash'))
    const tree = brewer<typeof slashed>('http://localhost')

    expectTypeOf<'x' extends keyof typeof tree ? true : false>().toEqualTypeOf<false>()
  })

  it('types the response body from the response schema', () => {
    typeOnly(async () => {
      const res = await client.pets({ id: 1 }).get()

      expectTypeOf(await res.json()).toEqualTypeOf<Pet>()
    })
  })

  it('types the response body from the handler where no schema declares one', () => {
    typeOnly(async () => {
      const res = await client.pets.get()

      expectTypeOf(res).toEqualTypeOf<BrewResponse<Pet[]>>()
      expectTypeOf(await res.json()).toEqualTypeOf<Pet[]>()
    })
  })

  it('keeps the status wide, so an undeclared code can still be compared against', () => {
    typeOnly(async () => {
      const res = await client.pets({ id: 1 }).owner.get()

      // A route may always answer something it never declared — a framework 500, say. Narrowing the status to the
      // declared codes would make this a non-overlapping comparison and stop it compiling.
      expectTypeOf(res.status).toEqualTypeOf<number>()
    })
  })

  it('types the body from the status the caller checked', () => {
    typeOnly(async () => {
      const res = await client.pets({ id: 1 }).owner.get()

      if (res.status === 200) {
        expectTypeOf(await res.json()).toEqualTypeOf<Pet>()
      } else if (res.status === 404) {
        expectTypeOf(await res.json()).toEqualTypeOf<Problem>()
      }
    })
  })

  it('says nothing about a status the route did not declare', () => {
    typeOnly(async () => {
      const res = await client.pets({ id: 1 }).owner.get()

      // The wildcard `4xx` the route declares is deliberately not read: it would have to be typed against `number`,
      // which overlaps every literal code, and that would widen the narrowed members back into a union.
      if (res.status === 500) {
        expectTypeOf(await res.json()).toEqualTypeOf<never>()
      }
    })
  })

  // A route that answers with a `Response`, a stream or bytes sends them as they are, and a string goes out as text:
  // `json()` would reject, or parse something else, so it is not typed as what the handler returned.
  it('types json() only for a body that is JSON, and leaves it unknown for text, bytes, streams and Responses', () => {
    typeOnly(async () => {
      const files = new Router('/files')
        .get('/response')
        .handler(() => new Response(new Uint8Array([1]), { headers: { 'content-type': 'application/pdf' } }))
        .get('/stream')
        .handler(() => new ReadableStream<Uint8Array>())
        .get('/bytes')
        .handler(() => new Uint8Array([1, 2]))
        .get('/text')
        .handler(() => 'plain text')
      const client = brewer<typeof files>('http://localhost')

      expectTypeOf(await (await client.files.response.get()).json()).toEqualTypeOf<unknown>()
      expectTypeOf(await (await client.files.stream.get()).json()).toEqualTypeOf<unknown>()
      expectTypeOf(await (await client.files.bytes.get()).json()).toEqualTypeOf<unknown>()
      expectTypeOf(await (await client.files.text.get()).json()).toEqualTypeOf<unknown>()
      expectTypeOf(await (await client.files.response.get()).blob()).toEqualTypeOf<Blob>()
      expectTypeOf(await (await client.files.text.get()).text()).toEqualTypeOf<string>()
    })
  })

  // The server encodes any other value as JSON, a class instance with methods included: only its data is sent.
  it('keeps json() typed for an object the server encodes, methods or not, and unknown for a responder', () => {
    typeOnly(async () => {
      class Kennel {
        constructor(readonly id: number) {}

        label(): string {
          return `kennel ${this.id}`
        }
      }
      class Page extends Responder {
        respond(): string {
          return '<p>Rex</p>'
        }
      }
      const kennels = new Router('/kennels')
        .get('/entity')
        .handler(() => new Kennel(1))
        .get('/page')
        .handler(() => new Page())
        .get('/loose')
        .handler(() => JSON.parse('{}'))
      const client = brewer<typeof kennels>('http://localhost')

      expectTypeOf(await (await client.kennels.entity.get()).json()).toEqualTypeOf<Kennel>()
      expectTypeOf(await (await client.kennels.page.get()).json()).toEqualTypeOf<unknown>()
      expectTypeOf(await (await client.kennels.loose.get()).json()).toBeAny()
    })
  })

  it('leaves json() unknown for a file the route declares, and types the error body beside it', () => {
    typeOnly(async () => {
      const reports = new Router('/reports')
        .get('/:id')
        .schema({ params: $t.Object({ id: $t.Integer() }), response: { 200: $t.File(), 404: problemSchema } })
        .handler(ctx => ctx.notFound({ detail: 'no such report' }))
      const client = brewer<typeof reports>('http://localhost')

      const res = await client.reports({ id: 1 }).get()

      if (res.status === 200) {
        expectTypeOf(await res.json()).toEqualTypeOf<unknown>()
        expectTypeOf(await res.bytes()).toEqualTypeOf<Uint8Array<ArrayBuffer>>()
      } else if (res.status === 404) {
        expectTypeOf(await res.json()).toEqualTypeOf<Problem>()
      }
    })
  })

  it('types a path parameter from the params schema', () => {
    typeOnly(() => {
      expectTypeOf(client.pets).toBeCallableWith({ id: 1 })
      // @ts-expect-error -- the schema says the id is an integer
      client.pets({ id: 'one' })
    })
  })

  it('lets an optional path parameter be left out, and takes a wildcard as one string', () => {
    typeOnly(async () => {
      const tags = new Router('/tags').get('/:name?').handler(() => ({ tagged: true }))
      const files = new Router('/files').get('/*').handler(() => ({ file: true }))
      const client = brewer<typeof tags | typeof files>('http://localhost')

      expectTypeOf(client.tags).toBeCallableWith({})
      expectTypeOf(client.tags).toBeCallableWith({ name: 'cute' })
      expectTypeOf(await (await client.files({ '*': 'docs/a.pdf' }).get()).json()).toEqualTypeOf<{ file: boolean }>()
      // @ts-expect-error -- a wildcard is one string, slashes and all
      void client.files({ '*': ['docs', 'a.pdf'] })
    })
  })

  it('chains nested parameters, each typed on its own', () => {
    typeOnly(async () => {
      const res = await client.pets({ petID: 1 }).orders({ orderID: 'a' }).get()

      expectTypeOf(await res.json()).toEqualTypeOf<{ order: number }>()
    })
  })

  it('keeps a static segment reachable beside a parameterised one', () => {
    typeOnly(async () => {
      const res = await client.pets.search.get({ query: { q: 'rex' }, headers: { 'x-tenant': 't1' } })

      expectTypeOf(await res.json()).toEqualTypeOf<string[]>()
    })
  })

  it('rejects a segment the application does not declare', () => {
    typeOnly(() => {
      // @ts-expect-error -- no such path
      client.dogs.get()
    })
  })

  it('hides a segment named then, which the proxy never answers', () => {
    typeOnly(async () => {
      const flows = new Router('/flows').get('/then').handler(() => ({ next: true }))
      const client = brewer<typeof flows>('http://localhost')

      // @ts-expect-error -- a node answering `then` would be taken for a promise; `$request` reaches the segment
      void client.flows.then.get()
      expectTypeOf(await (await client.$request('GET', '/flows/then')).json()).toEqualTypeOf<{ next: boolean }>()
    })
  })

  it('offers QUERY as a verb, and hides a segment named query', () => {
    typeOnly(async () => {
      const logs = new Router('/logs')
        .query('/')
        .schema({ body: $t.Object({ term: $t.String() }) })
        .handler(() => [] as string[])
        .get('/query')
        .handler(() => ({ saved: true }))
      const client = brewer<typeof logs>('http://localhost')

      expectTypeOf(await (await client.logs.query({ body: { term: 'error' } })).json()).toEqualTypeOf<string[]>()
      expectTypeOf(await (await client.$request('QUERY', '/logs', { body: { term: 'error' } })).json()).toEqualTypeOf<
        string[]
      >()
      // @ts-expect-error -- `query` is a verb, so the segment named after it is reached through `$request`
      void client.logs.query.get()
      expectTypeOf(await (await client.$request('GET', '/logs/query')).json()).toEqualTypeOf<{ saved: boolean }>()
    })
  })

  it('offers only the methods the proxy has a verb for', () => {
    typeOnly(async () => {
      const dav = new Router('/dav').route('PROPFIND', '/').handler(() => ({ props: true }))
      const client = brewer<typeof dav>('http://localhost')

      // @ts-expect-error -- the proxy would read `propfind` as a segment; `$request` sends the method
      void client.dav.propfind()
      expectTypeOf(await (await client.$request('PROPFIND', '/dav')).json()).toEqualTypeOf<{ props: boolean }>()
    })
  })

  it('keeps the name $request at the root for the escape hatch, and offers it as a segment further down', () => {
    typeOnly(async () => {
      const hatch = new Router('/$request').get('/').handler(() => ({ top: true }))
      const api = new Router('/api').get('/$request').handler(() => ({ nested: true }))
      const surface = blend(hatch, api)
      const client = brewer<typeof surface>('http://localhost')

      // @ts-expect-error -- at the root, `$request` is the escape hatch, which reaches the segment by its path
      void client.$request.get()
      expectTypeOf(await (await client.$request('GET', '/$request')).json()).toEqualTypeOf<{ top: boolean }>()
      expectTypeOf(await (await client.api.$request.get()).json()).toEqualTypeOf<{ nested: boolean }>()
    })
  })

  it('keeps the names of the helpers at the root too, and offers them as segments further down', () => {
    typeOnly(async () => {
      const forms = new Router('/$formData').get('/').handler(() => ({ top: true }))
      const api = new Router('/api').get('/$file').handler(() => ({ nested: true }))
      const surface = blend(forms, api)
      const client = brewer<typeof surface>('http://localhost')
      const res = new Response('x')

      // @ts-expect-error -- at the root, `$formData` builds a form; `$request` reaches the segment by its path
      void client.$formData.get()
      expectTypeOf(client).toExtend<Helpers>()
      expectTypeOf(client.$formData({ caption: 'Rex' })).toEqualTypeOf<FormDataOf<{ caption: string }>>()
      expectTypeOf(await client.$file(res)).toEqualTypeOf<File>()
      expectTypeOf(client.$filename(res)).toEqualTypeOf<string | undefined>()
      expectTypeOf(client.$progress(() => undefined)).toEqualTypeOf<TransformStream<Uint8Array, Uint8Array>>()
      expectTypeOf(await (await client.$request('GET', '/$formData')).json()).toEqualTypeOf<{ top: boolean }>()
      expectTypeOf(await (await client.api.$file.get()).json()).toEqualTypeOf<{ nested: boolean }>()
    })
  })

  it('rejects a verb the path does not answer', () => {
    typeOnly(() => {
      // @ts-expect-error -- /pets/:id answers GET only
      client.pets({ id: 1 }).delete()
    })
  })
})

describe('the init argument', () => {
  it('disappears when the route needs nothing from it', () => {
    typeOnly(() => {
      expectTypeOf(client.pets.get).toBeCallableWith()
    })
  })

  it('requires a declared body', () => {
    typeOnly(() => {
      expectTypeOf(client.pets.post).toBeCallableWith({ body: { id: 1, name: 'Rex' } })
      // @ts-expect-error -- the body is declared, so it is required
      void client.pets.post()
    })
  })

  it('requires a declared query and headers', () => {
    typeOnly(() => {
      // @ts-expect-error -- both are declared by the route
      void client.pets.search.get()
      // @ts-expect-error -- the querystring schema says q is a string
      void client.pets.search.get({ query: { q: 1 }, headers: { 'x-tenant': 't1' } })
    })
  })

  it('may be left out when nothing the query or the headers declare is required', () => {
    typeOnly(() => {
      const list = new Router('/list')
        .get('/')
        .schema({ querystring: $t.Object({ limit: $t.Optional($t.Integer()), cursor: $t.Optional($t.String()) }) })
        .handler(() => [] as string[])
        .get('/fresh')
        .schema({ headers: $t.Object({ 'if-none-match': $t.Optional($t.String()) }) })
        .handler(() => ({ fresh: true }))
      const client = brewer<typeof list>('http://localhost')

      expectTypeOf(client.list.get).toBeCallableWith()
      expectTypeOf(client.list.get).toBeCallableWith({ query: { limit: 10 } })
      expectTypeOf(client.list.fresh.get).toBeCallableWith()
      // @ts-expect-error -- the querystring schema says limit is an integer
      void client.list.get({ query: { limit: 'ten' } })
    })
  })

  // The route decodes the text itself, so the client sends the text: a span written `'5s'`, not milliseconds.
  it('takes the text a codec in the query reads', () => {
    typeOnly(() => {
      const jobs = new Router('/jobs')
        .get('/')
        .schema({ querystring: $t.Object({ timeout: $t.Duration() }) })
        .handler(() => ({ ok: true }))
      const client = brewer<typeof jobs>('http://localhost')

      expectTypeOf(client.jobs.get).toBeCallableWith({ query: { timeout: '5s' } })
      // @ts-expect-error -- the route reads duration text and refuses a number
      void client.jobs.get({ query: { timeout: 5000 } })
    })
  })

  it('takes headers the route did not declare beside the ones it did', () => {
    typeOnly(() => {
      const counted = new Router('/counted')
        .get('/')
        .schema({ headers: $t.Object({ 'x-count': $t.Integer() }) })
        .handler(() => ({ counted: true }))
      const countedClient = brewer<typeof counted>('http://localhost')

      // Called directly rather than through `toBeCallableWith`, which infers its argument and so never checks a
      // literal for properties the parameter does not have.
      void client.pets.search.get({ query: { q: 'rex' }, headers: { 'x-tenant': 't1', authorization: 'Bearer abc' } })
      void countedClient.counted.get({ headers: { 'x-count': 5, authorization: 'Bearer abc' } })
      // @ts-expect-error -- the declared x-tenant is still required
      void client.pets.search.get({ query: { q: 'rex' }, headers: { authorization: 'Bearer abc' } })
    })
  })

  it('takes RequestInit fields alongside', () => {
    typeOnly(() => {
      expectTypeOf(client.pets.get).toBeCallableWith({ signal: new AbortController().signal })
    })
  })
})

describe('the body', () => {
  const uploads = new Router('/uploads')
    .post('/profile')
    .schema({ body: $t.Object({ caption: $t.String(), avatar: $t.File(), photos: $t.Optional($t.Files()) }) })
    .handler(() => ({ saved: true }))
    .post('/album')
    .schema({ body: $t.Object({ photos: $t.Files() }) })
    .handler(() => ({ saved: true }))
    .post('/single')
    .schema({ body: $t.File() })
    .handler(() => ({ saved: true }))
    .post('/batch')
    .schema({ body: $t.Files() })
    .handler(() => ({ saved: true }))
  const forms = new Router('/forms')
    .post('/adoptions')
    .schema({ body: $t.Object({ name: $t.String(), age: $t.Integer() }) })
    .handler(() => ({ adopted: true }))
    .post('/litter')
    .schema({ body: $t.Array(petSchema) })
    .handler(() => ({ adopted: true }))
    .post('/notes')
    .schema({ body: $t.Object({ meta: $t.Any() }) })
    .handler(() => ({ noted: true }))
    .post('/attachments')
    .schema({
      body: $t.Object({ link: $t.Union([$t.File(), $t.String()]), cover: $t.Union([$t.File(), $t.Null()]) }),
    })
    .handler(() => ({ attached: true }))
    .post('/changes')
    .schema({ body: $t.Union([$t.Object({ name: $t.String() }), $t.Object({ avatar: $t.File() })]) })
    .handler(() => ({ changed: true }))
    .post('/swaps')
    .schema({
      body: $t.Union([
        $t.Object({ kind: $t.Literal('a'), avatar: $t.File() }),
        $t.Object({ kind: $t.Literal('b'), avatar: $t.File() }),
      ]),
    })
    .handler(() => ({ swapped: true }))
    .post('/scans')
    .schema({ body: $t.Object({ pages: $t.Union([$t.File(), $t.Files()]) }) })
    .handler(() => ({ scanned: true }))
    .post('/scan')
    .schema({ body: $t.Union([$t.File(), $t.Files()]) })
    .handler(() => ({ scanned: true }))
    .post('/owners')
    .schema({ body: $t.Object({ name: $t.String(), owner: $t.Object({ id: $t.Integer() }) }) })
    .handler(() => ({ owned: true }))
    .post('/rows')
    .schema({ body: $t.Object({ rows: $t.Array($t.Object({ id: $t.Integer() })) }) })
    .handler(() => ({ stored: true }))
    .post('/shirts')
    .schema({ body: $t.Object({ size: $t.String(), tags: $t.Optional($t.Array($t.String())) }) })
    .handler(() => ({ ordered: true }))
    .post('/settings')
    .schema({ body: $t.Record($t.String(), $t.String()) })
    .handler(() => ({ saved: true }))
    .post('/anything')
    .handler(() => ({ taken: true }))
  const bodies = blend(uploads, forms)
  const client = brewer<typeof bodies>('http://localhost')

  // A FormData carries no types, so one built by `formData` remembers its fields for the call to check.
  it('checks the fields of a form built with formData against the upload the route declares', () => {
    typeOnly(() => {
      const avatar = new File(['jpeg'], 'rex.jpg', { type: 'image/jpeg' })

      void client.uploads.profile.post({ body: client.$formData({ caption: 'Rex', avatar }) })
      void client.uploads.profile.post({ body: client.$formData({ caption: 'Rex', avatar, photos: [avatar, avatar] }) })
      void client.$request('POST', '/uploads/profile', { body: client.$formData({ caption: 'Rex', avatar }) })
      const built = client.$formData({ caption: 'Rex', avatar })
      void client.uploads.profile.post({ body: built })
      // @ts-expect-error -- the avatar is required
      void client.uploads.profile.post({ body: client.$formData({ caption: 'Rex' }) })
      // @ts-expect-error -- a field the route does not declare, which the server would take, unvalidated
      void client.uploads.profile.post({ body: client.$formData({ caption: 'Rex', avatar, phtos: [avatar] }) })
      // @ts-expect-error -- the caption is text
      void client.uploads.profile.post({ body: client.$formData({ caption: 7, avatar }) })
      // @ts-expect-error -- a Blob carries no name, where the route declares a file
      void client.uploads.profile.post({ body: client.$formData({ caption: 'Rex', avatar: new Blob(['jpeg']) }) })
      // @ts-expect-error -- checked through the escape hatch too
      void client.$request('POST', '/uploads/profile', { body: client.$formData({ caption: 'Rex' }) })
      // @ts-expect-error -- a form has no way to carry a nested object
      void client.$formData({ owner: { id: 1 } })
    })
  })

  it('takes a FormData for a body that is a file or holds one, and nothing else', () => {
    typeOnly(() => {
      const avatar = new File(['jpeg'], 'rex.jpg', { type: 'image/jpeg' })

      void client.uploads.profile.post({ body: new FormData() })
      void client.uploads.album.post({ body: new FormData() })
      void client.uploads.single.post({ body: new FormData() })
      void client.uploads.batch.post({ body: new FormData() })
      // @ts-expect-error -- an object goes as JSON, where a file arrives as {}
      void client.uploads.profile.post({ body: { caption: 'Rex', avatar } })
      // @ts-expect-error -- the server reads a file body as a multipart form, so a bare file is not one
      void client.uploads.single.post({ body: avatar })
    })
  })

  it('takes the declared object, or a URLSearchParams sent as a form, for a plain-object body', () => {
    typeOnly(() => {
      void client.forms.adoptions.post({ body: { name: 'Rex', age: 3 } })
      void client.forms.adoptions.post({ body: new URLSearchParams({ name: 'Rex', age: '3' }) })
      // @ts-expect-error -- the server reads no multipart form into a declared body
      void client.forms.adoptions.post({ body: new FormData() })
      // @ts-expect-error -- the schema says age is an integer
      void client.forms.adoptions.post({ body: { name: 'Rex', age: 'three' } })
    })
  })

  it('keeps an array body as declared, since a form cannot carry one', () => {
    typeOnly(() => {
      void client.forms.litter.post({ body: [{ id: 1, name: 'Rex' }] })
      // @ts-expect-error -- a form has no way to carry a list of objects
      void client.forms.litter.post({ body: new URLSearchParams() })
    })
  })

  // A form carries text, which the server coerces to the declared numbers and booleans, and a list as a repeated key.
  it('takes a URLSearchParams only for an object a form can carry', () => {
    typeOnly(() => {
      void client.forms.shirts.post({
        body: new URLSearchParams([
          ['size', 'L'],
          ['tags', 'red'],
          ['tags', 'cotton'],
        ]),
      })
      void client.forms.settings.post({ body: new URLSearchParams({ theme: 'dark' }) })
      void client.forms.owners.post({ body: { name: 'Rex', owner: { id: 1 } } })
      // @ts-expect-error -- a form has no way to carry a nested object
      void client.forms.owners.post({ body: new URLSearchParams() })
      // @ts-expect-error -- nor a list of objects
      void client.forms.rows.post({ body: new URLSearchParams() })
      // @ts-expect-error -- nor a union body, which the server reads as JSON
      void client.forms.changes.post({ body: new URLSearchParams() })
    })
  })

  it('still refuses a key the object does not declare, one URLSearchParams has included', () => {
    typeOnly(() => {
      void client.forms.shirts.post({ body: { size: 'L' } })
      // @ts-expect-error -- size is a member of URLSearchParams, and no field of this body
      void client.forms.adoptions.post({ body: { name: 'Rex', age: 3, size: 1 } })
      // @ts-expect-error -- sort, likewise, through the escape hatch too
      void client.$request('POST', '/forms/adoptions', { body: { name: 'Rex', age: 3, sort: () => undefined } })
    })
  })

  it('reads a field typed any as no file, so the route keeps taking JSON', () => {
    typeOnly(() => {
      void client.forms.notes.post({ body: { meta: { tags: ['a'] } } })
    })
  })

  // The server takes a field for a file only when it is one, or a list of them, so a union leaves the route on JSON:
  // with another type, null included, and with a list of files alike.
  it('reads a field that may be a file or something else, null and a list of files included, as JSON', () => {
    typeOnly(() => {
      void client.forms.attachments.post({ body: { link: 'https://example.com/rex.jpg', cover: null } })
      void client.forms.scans.post({ body: { pages: [] } })
      // @ts-expect-error -- the route reads JSON, so a multipart form never reaches its schema
      void client.forms.attachments.post({ body: new FormData() })
      // @ts-expect-error -- nor for a field that is a file or a list of files
      void client.forms.scans.post({ body: new FormData() })
    })
  })

  // The server looks for a file in the body and in its own properties, never inside a union.
  it('reads a union body as JSON, whatever its members hold', () => {
    typeOnly(() => {
      const avatar = new File(['jpeg'], 'rex.jpg', { type: 'image/jpeg' })

      void client.forms.changes.post({ body: { name: 'Rex' } })
      void client.forms.scan.post({ body: [] })
      // @ts-expect-error -- the server reads no multipart form into a union body
      void client.forms.changes.post({ body: new FormData() })
      // @ts-expect-error -- not even one whose every member holds the same file
      void client.forms.swaps.post({ body: client.$formData({ kind: 'a', avatar }) })
      // @ts-expect-error -- nor a body that is a file or a list of files
      void client.forms.scan.post({ body: new FormData() })
    })
  })

  it('leaves an undeclared body optional, and takes anything for it', () => {
    typeOnly(() => {
      expectTypeOf(client.forms.anything.post).toBeCallableWith()
      void client.forms.anything.post({ body: new Blob(['x']) })
      void client.forms.anything.post({ body: { any: 'thing' } })
    })
  })

  it('applies the same rules through the escape hatch', () => {
    typeOnly(() => {
      void client.$request('POST', '/uploads/profile', { body: new FormData() })
      void client.$request('POST', '/forms/adoptions', { body: new URLSearchParams({ name: 'Rex', age: '3' }) })
      // @ts-expect-error -- an object goes as JSON, where a file arrives as {}
      void client.$request('POST', '/uploads/profile', { body: { caption: 'Rex' } })
    })
  })
})

describe('the escape hatch', () => {
  it('addresses a route by method and path, params included', () => {
    typeOnly(async () => {
      const res = await client.$request('GET', '/pets/:id', { params: { id: 1 } })

      expectTypeOf(await res.json()).toEqualTypeOf<Pet>()
    })
  })

  it('lets an optional path parameter be left out, and takes no params for a path without any', () => {
    typeOnly(() => {
      const tags = new Router('/tags').get('/:name?').handler(() => [] as string[])
      const tagged = brewer<typeof tags>('http://localhost')

      void tagged.$request('GET', '/tags/:name?')
      void tagged.$request('GET', '/tags/:name?', { params: { name: 'cute' } })
      // @ts-expect-error -- /pets declares no path parameter
      void client.$request('GET', '/pets', { params: { id: 1 } })
    })
  })

  it('rejects a path the method does not answer', () => {
    typeOnly(() => {
      // @ts-expect-error -- there is no POST /pets/:id
      void client.$request('POST', '/pets/:id', { params: { id: 1 } })
    })
  })
})

describe('a segment holding more than one parameter, or text beside one', () => {
  const shapes = new Router('/shapes')
    .get('/near/:lat-:lng')
    .handler(() => ({ near: true }))
    .get('/files/:name.:ext')
    .handler(() => ({ file: true }))
    .get('/span/:from-:to-:step')
    .handler(() => ({ span: true }))
    .get('/ver/:major.:minor.:patch')
    .handler(() => ({ ver: true }))
    .get('/mixed/:a-:b.:c')
    .handler(() => ({ mixed: true }))
    .get('/at/:hour(^\\d{2})h:minute(^\\d{2})m')
    .handler(() => ({ at: true }))
    .get('/pair/:a(^\\d+)-:b')
    .handler(() => ({ pair: true }))
    .get('/two/:a(^\\d+)-:b(^\\d+)')
    .handler(() => ({ two: true }))
    .get('/doc/:name.json')
    .handler(() => ({ doc: true }))
    .get('/api/v:version')
    .handler(() => ({ api: true }))
    .get('/item/item-:id.json')
    .handler(() => ({ item: true }))
    .get('/radius/:lat-:lng/r/:r')
    .handler(() => ({ radius: true }))
    .get('/opt/:lat-:lng?')
    .handler(() => ({ opt: true }))
    .get('/rgx/:id(^(?:\\d+)$)')
    .handler(() => ({ rgx: true }))
    .get('/esc/a::b/:id')
    .handler(() => ({ esc: true }))
    .get('/tail/:id-:rev/*')
    .handler(() => ({ tail: true }))
    .get('/k/:lat:lng')
    .handler(() => ({ named: true }))
    .get('/tags/:id(^\\d+)?')
    .handler(() => ({ tags: true }))
    .get('/item2/item-:id?')
    .handler(() => ({ item2: true }))
    .get('/esc2/:id(^\\)x$)')
    .handler(() => ({ esc2: true }))
  const geo = new Router('/geo')
    .get('/:id')
    .handler(() => ({ lone: true }))
    .get('/:lat-:lng')
    .handler(() => ({ shared: true }))
  const typed = new Router('/typed')
    .get('/near/:lat-:lng')
    .schema({ params: $t.Object({ lat: $t.Number(), lng: $t.Number() }) })
    .handler(() => ({ typed: true }))
  const shaped = brewer<typeof shapes | typeof geo | typeof typed>('http://localhost')

  it('is addressed through $request, each parameter by its own name', () => {
    typeOnly(async () => {
      const near = await shaped.$request('GET', '/shapes/near/:lat-:lng', { params: { lat: '1', lng: '2' } })

      expectTypeOf(await near.json()).toEqualTypeOf<{ near: boolean }>()
      void shaped.$request('GET', '/shapes/files/:name.:ext', { params: { name: 'a', ext: 'b' } })
      void shaped.$request('GET', '/shapes/span/:from-:to-:step', { params: { from: '1', to: '9', step: '2' } })
      void shaped.$request('GET', '/shapes/ver/:major.:minor.:patch', {
        params: { major: '1', minor: '2', patch: '3' },
      })
      void shaped.$request('GET', '/shapes/mixed/:a-:b.:c', { params: { a: 'x', b: 'y', c: 'z' } })
      void shaped.$request('GET', '/shapes/at/:hour(^\\d{2})h:minute(^\\d{2})m', {
        params: { hour: '08', minute: '24' },
      })
      void shaped.$request('GET', '/shapes/pair/:a(^\\d+)-:b', { params: { a: '12', b: 'x' } })
      void shaped.$request('GET', '/shapes/two/:a(^\\d+)-:b(^\\d+)', { params: { a: '1', b: '2' } })
      void shaped.$request('GET', '/shapes/doc/:name.json', { params: { name: 'a' } })
      void shaped.$request('GET', '/shapes/api/v:version', { params: { version: '2' } })
      void shaped.$request('GET', '/shapes/item/item-:id.json', { params: { id: '7' } })
      void shaped.$request('GET', '/shapes/radius/:lat-:lng/r/:r', { params: { lat: '1', lng: '2', r: '3' } })
      void shaped.$request('GET', '/shapes/rgx/:id(^(?:\\d+)$)', { params: { id: '42' } })
      void shaped.$request('GET', '/shapes/esc/a::b/:id', { params: { id: '7' } })
      void shaped.$request('GET', '/shapes/tail/:id-:rev/*', { params: { id: '7', rev: '3', '*': 'a/b' } })
      void shaped.$request('GET', '/shapes/k/:lat:lng', { params: { 'lat:lng': 'x' } })
    })
  })

  it('refuses the segment read as one name, and a parameter left out', () => {
    typeOnly(() => {
      // @ts-expect-error -- `lat-:lng` is two parameters, not one
      void shaped.$request('GET', '/shapes/near/:lat-:lng', { params: { 'lat-:lng': '1-2' } })
      // @ts-expect-error -- `.json` is text after the parameter, not part of its name
      void shaped.$request('GET', '/shapes/doc/:name.json', { params: { 'name.json': 'a.json' } })
      // @ts-expect-error -- `lng` is required as well
      void shaped.$request('GET', '/shapes/near/:lat-:lng', { params: { lat: '1' } })
      // @ts-expect-error -- `step` is required as well
      void shaped.$request('GET', '/shapes/span/:from-:to-:step', { params: { from: '1', to: '9' } })
      // @ts-expect-error -- `::` is a literal colon, so `:b` is no parameter
      void shaped.$request('GET', '/shapes/esc/a::b/:id', { params: { id: '7', ':b': 'x' } })
    })
  })

  it('lets an optional shared segment be left out whole, and refuses it given only some of its parameters', () => {
    typeOnly(() => {
      void shaped.$request('GET', '/shapes/opt/:lat-:lng?')
      void shaped.$request('GET', '/shapes/opt/:lat-:lng?', { params: { lat: '1', lng: '2' } })
      // @ts-expect-error -- the router drops the segment whole, so `lng` comes with `lat` or neither does
      void shaped.$request('GET', '/shapes/opt/:lat-:lng?', { params: { lat: '1' } })
    })
  })

  it('requires a parameter whose ? the router does not read as optional', () => {
    typeOnly(() => {
      void shaped.$request('GET', '/shapes/tags/:id(^\\d+)?', { params: { id: '42' } })
      // @ts-expect-error -- a `?` after a constraint is text, so `id` is required
      void shaped.$request('GET', '/shapes/tags/:id(^\\d+)?')
      void shaped.$request('GET', '/shapes/item2/item-:id?', { params: { 'id?': '7' } })
      // @ts-expect-error -- the segment does not start with its parameter, so the router names it `id?`
      void shaped.$request('GET', '/shapes/item2/item-:id?', { params: { id: '7' } })
    })
  })

  it('takes the types a params schema declares', () => {
    typeOnly(() => {
      void shaped.$request('GET', '/typed/near/:lat-:lng', { params: { lat: 1.5, lng: 2.5 } })
      // @ts-expect-error -- the schema says both are numbers
      void shaped.$request('GET', '/typed/near/:lat-:lng', { params: { lat: '1.5', lng: '2.5' } })
    })
  })

  it('is not offered by the proxy, which never sees the text between and beside parameters', () => {
    typeOnly(() => {
      // @ts-expect-error -- two parameters share the segment: `$request` fills it
      void shaped.shapes.near({ lat: '1', lng: '2' })
      // @ts-expect-error -- two parameters share the segment: `$request` fills it
      void shaped.shapes.files({ name: 'a', ext: 'b' })
      // @ts-expect-error -- three parameters share the segment: `$request` fills it
      void shaped.shapes.span({ from: '1', to: '9', step: '2' })
      // @ts-expect-error -- three parameters share the segment: `$request` fills it
      void shaped.shapes.ver({ major: '1', minor: '2', patch: '3' })
      // @ts-expect-error -- three parameters share the segment: `$request` fills it
      void shaped.shapes.mixed({ a: 'x', b: 'y', c: 'z' })
      // @ts-expect-error -- two constrained parameters share the segment: `$request` fills it
      void shaped.shapes.at({ hour: '08', minute: '24' })
      // @ts-expect-error -- two parameters share the segment: `$request` fills it
      void shaped.shapes.pair({ a: '12', b: 'x' })
      // @ts-expect-error -- two constrained parameters share the segment, though it ends as a lone one would
      void shaped.shapes.two({ a: '1' })
      // @ts-expect-error -- `.json` follows the parameter: `$request` fills it
      void shaped.shapes.doc({ name: 'a' })
      // @ts-expect-error -- the shared segment comes first, so `:r` after it is out of reach too
      void shaped.shapes.radius({ lat: '1', lng: '2' })
      // @ts-expect-error -- an optional shared segment is still shared: `$request` fills it
      void shaped.shapes.opt({ lat: '1', lng: '2' })
      // @ts-expect-error -- two parameters share the segment before the wildcard: `$request` fills it
      void shaped.shapes.tail({ id: '7', rev: '3' })
      // @ts-expect-error -- a node holding a shared segment beside a lone one offers only the lone one
      void shaped.geo({ lat: '1', lng: '2' })
    })
  })

  it('offers no static child for a segment that holds a parameter', () => {
    typeOnly(() => {
      // @ts-expect-error -- `v:version` holds a parameter, which the proxy would send as text
      void shaped.shapes.api['v:version'].get()
      // @ts-expect-error -- `item-:id.json` holds a parameter, which the proxy would send as text
      void shaped.shapes.item['item-:id.json'].get()
      // @ts-expect-error -- `a::b` is matched as `a:b`, which the proxy would not send
      void shaped.shapes.esc['a::b']({ id: '7' }).get()
    })
  })

  it('still offers a segment that is one parameter alone, constrained or named with a colon', () => {
    typeOnly(async () => {
      expectTypeOf(await (await shaped.shapes.rgx({ id: '42' }).get()).json()).toEqualTypeOf<{ rgx: boolean }>()
      expectTypeOf(await (await shaped.shapes.k({ 'lat:lng': 'x' }).get()).json()).toEqualTypeOf<{ named: boolean }>()
      expectTypeOf(await (await shaped.geo({ id: '1' }).get()).json()).toEqualTypeOf<{ lone: boolean }>()
      // An escaped `)` does not close the constraint, so nothing follows it.
      expectTypeOf(await (await shaped.shapes.esc2({ id: ')x' }).get()).json()).toEqualTypeOf<{ esc2: boolean }>()
    })
  })

  it('does not offer a constrained parameter followed by a ?, which the proxy would send as the query', () => {
    typeOnly(() => {
      // @ts-expect-error -- the `?` after the constraint is text: `$request` sends it as `%3F`
      void shaped.shapes.tags({ id: '42' })
    })
  })

  // A params schema that declares no keys says nothing about the path, so the segment's own text decides.
  it('reads the segment from the path, not from a params schema that declares no keys', () => {
    const open = new Router('/open')
      .get('/files/:name.json')
      .schema({ params: $t.Record($t.String(), $t.String()) })
      .handler(() => ({ file: true }))
      .get('/pets/:id')
      .schema({ params: $t.Record($t.String(), $t.String()) })
      .handler(() => ({ pet: true }))
    const opened = brewer<typeof open>('http://localhost')

    typeOnly(async () => {
      // @ts-expect-error -- `.json` follows the parameter: `$request` fills it
      void opened.open.files({ name: 'report' })
      expectTypeOf(await (await opened.open.pets({ id: '1' }).get()).json()).toEqualTypeOf<{ pet: boolean }>()
      void opened.$request('GET', '/open/files/:name.json', { params: { name: 'report' } })
    })
  })
})

describe('what the client can be typed from', () => {
  it('accepts an application, a router, or the bare union', () => {
    typeOnly(async () => {
      const fromApp = brewer<App>('http://localhost')
      const fromRouter = brewer<typeof pets>('http://localhost')
      const fromUnion = brewer<RoutesOf<App>>('http://localhost')

      expectTypeOf(await (await fromApp.pets({ id: 1 }).get()).json()).toEqualTypeOf<Pet>()
      expectTypeOf(await (await fromRouter.pets({ id: 1 }).get()).json()).toEqualTypeOf<Pet>()
      expectTypeOf(await (await fromUnion.pets({ id: 1 }).get()).json()).toEqualTypeOf<Pet>()
    })
  })

  it('accepts a router whose routes were declared as separate statements and blended', () => {
    typeOnly(async () => {
      const owner = new Router('/tags')
      const list = owner.get('/').handler(() => [] as string[])
      const one = owner
        .get('/:name')
        .schema({ response: { 200: petSchema } })
        .handler(ctx => ctx.body())

      const blended = blend(list, one)
      const client = brewer<typeof blended>('http://localhost')

      expectTypeOf(await (await client.tags.get()).json()).toEqualTypeOf<string[]>()
      expectTypeOf(await (await client.tags({ name: 'x' }).get()).json()).toEqualTypeOf<Pet>()
    })
  })

  it('reads the surface off an application handed over as the target', () => {
    typeOnly(async () => {
      const client = brewer(app)

      expectTypeOf(await (await client.pets({ id: 1 }).get()).json()).toEqualTypeOf<Pet>()
      expectTypeOf(client.pets.post).toBeCallableWith({ body: { id: 1, name: 'Rex' } })
    })
  })

  it('types from one router while taking the application as the target', () => {
    typeOnly(async () => {
      const client = brewer<typeof pets>(app)

      expectTypeOf(await (await client.pets({ id: 1 }).get()).json()).toEqualTypeOf<Pet>()
    })
  })

  it('takes anything with a matching request, not only an application', () => {
    typeOnly(async () => {
      const stub: Requestable = { request: async () => new Response(null) }
      const client = brewer<App>(stub)

      expectTypeOf(await (await client.pets({ id: 1 }).get()).json()).toEqualTypeOf<Pet>()
    })
  })
})

describe('the client options', () => {
  it('take interceptors written on the platform types alone', () => {
    typeOnly(() => {
      const stamp: Interceptor = async (request, next) => {
        expectTypeOf(request).toEqualTypeOf<Request>()
        expectTypeOf(next).returns.toEqualTypeOf<Promise<Response>>()
        request.headers.set('x-request-id', '1')
        return next(request)
      }

      // Still typed from the application it is handed, with interceptors beside it.
      const client = brewer(app, { interceptors: [stamp] })

      expectTypeOf(client.pets.post).toBeCallableWith({ body: { id: 1, name: 'Rex' } })
    })
  })

  it('refuse an interceptor that resolves with nothing, the forgotten return', () => {
    typeOnly(() => {
      brewer(app, {
        interceptors: [
          // @ts-expect-error -- an interceptor resolves with the response it hands back
          async (request, next) => {
            await next(request)
          },
        ],
      })
    })
  })

  it('take an authenticator answering with a request or nothing, and a follow-up limit', () => {
    typeOnly(() => {
      const refresh: Authenticator = async (request, response, attempt) => {
        expectTypeOf(request).toEqualTypeOf<Request>()
        expectTypeOf(response).toEqualTypeOf<Response>()
        expectTypeOf(attempt).toEqualTypeOf<number>()
        return attempt > 1 ? null : request
      }

      const client = brewer(app, { authenticator: refresh, maxFollowUps: 2 })

      expectTypeOf(client.pets.post).toBeCallableWith({ body: { id: 1, name: 'Rex' } })
    })
  })

  it('refuse an authenticator answering with anything but a request', () => {
    typeOnly(() => {
      brewer(app, {
        // @ts-expect-error -- a follow-up is a request, not the URL to send one to
        authenticator: () => 'https://elsewhere.example/login',
      })
    })
  })
})

describe('a body a function opens', () => {
  it('is taken for a body the route does not declare, through $request too', () => {
    typeOnly(() => {
      const uploads = new Router('/uploads').post('/raw').handler(() => ({ stored: true }))
      const files = brewer<typeof uploads>('http://localhost')

      void files.uploads.raw.post({ body: () => new Blob(['upload']).stream() })
      void files.uploads.raw.post({ body: async () => new Blob(['upload']).stream() })
      void files.$request('POST', '/uploads/raw', { body: () => new Blob(['upload']).stream() })
    })
  })

  it('is refused for a body the route declares, which goes as JSON or a form', () => {
    typeOnly(() => {
      // @ts-expect-error -- a declared body is never streamed
      void client.pets.post({ body: () => new Blob(['upload']).stream() })
    })
  })
})

class Money {
  toJSON(): string {
    return '1.00'
  }
}

type UserID = string & { readonly __brand: 'UserID' }
type Count = number & { readonly __brand: 'Count' }

const dated = new Router('/dated')
  .get('/stamp')
  .handler(() => ({
    at: new Date(),
    maybe: null as Date | null,
    list: [new Date()],
    nested: { at: new Date() },
    name: 'x',
    price: new Money(),
    wrapped: { toJSON: () => new Date() },
    serialized: { toJSON: () => ({ at: new Date() }) },
    id: 'x' as UserID,
    count: 1 as Count,
  }))
  .get('/now')
  .handler(() => new Date())
  .get('/declared')
  .schema({ response: { 200: $t.Object({ at: $t.String({ format: 'date-time' }) }) } })
  .handler(() => ({ at: '2026-10-01T12:34:56.789Z' }))
  .get('/search')
  .schema({
    querystring: $t.Object({
      since: $t.String(),
      days: $t.Optional($t.Array($t.String())),
    }),
  })
  .handler(() => null)
  .get('/open')
  .handler(() => null)

const datedApp = createWebApplication({ adapter: node() }).mount(dated)
const datedClient = brewer<typeof datedApp>('http://localhost')

describe('Dates', () => {
  it('reads a Date a handler returns as a string, once per toJSON()', () => {
    typeOnly(async () => {
      expectTypeOf(await (await datedClient.dated.stamp.get()).json()).toEqualTypeOf<{
        at: string
        maybe: string | null
        list: string[]
        nested: { at: string }
        name: string
        price: string
        wrapped: Record<string, never>
        serialized: { at: string }
        id: UserID
        count: Count
      }>()
    })
  })

  it('reads a Date a toJSON() returns as an object with no members', () => {
    typeOnly(async () => {
      const body = await (await datedClient.dated.stamp.get()).json()
      // @ts-expect-error JSON.stringify writes that Date as {}, which has no getTime()
      void body.wrapped.getTime()
    })
  })

  it('keeps a branded string or number assignable to its primitive', () => {
    typeOnly(async () => {
      const body = await (await datedClient.dated.stamp.get()).json()
      const id: string = body.id
      const count: number = body.count
      void [id, count]
    })
  })

  it('reads a Date returned alone as a string', () => {
    typeOnly(async () => {
      expectTypeOf(await (await datedClient.dated.now.get()).json()).toEqualTypeOf<string>()
    })
  })

  it('a declared date-time stays a string', () => {
    typeOnly(async () => {
      expectTypeOf(await (await datedClient.dated.declared.get()).json()).toEqualTypeOf<{ at: string }>()
    })
  })

  it('a declared string query field takes the text its schema declares, not a Date', () => {
    typeOnly(() => {
      void datedClient.dated.search.get({ query: { since: new Date().toISOString(), days: ['x'] } })
      // @ts-expect-error -- a field declared a string takes a string
      void datedClient.dated.search.get({ query: { since: new Date() } })
      // @ts-expect-error -- a field declared a list of strings takes strings
      void datedClient.dated.search.get({ query: { since: 'x', days: [new Date()] } })
    })
  })

  it('an open query takes a Date and a list of them', () => {
    typeOnly(() => {
      void datedClient.dated.open.get({ query: { since: new Date(), days: [new Date()] } })
    })
  })
})

describe('server-sent events', () => {
  it('gives one member per named event that carries data, each typing its json()', () => {
    typeOnly(async () => {
      const orders = new Router('/orders').get('/watch').handler(() =>
        SSE(async function* () {
          yield { event: 'order', data: { total: 1, at: new Date() } }
          yield { event: 'note', data: 2 }
          yield { comment: 'ping' }
          yield { event: 'end' }
        }),
      )
      const client = brewer<typeof orders>('http://localhost')

      for await (const event of client.$events(await client.orders.watch.get())) {
        expectTypeOf(event.event).toEqualTypeOf<'order' | 'note'>()
        if (event.event === 'order') {
          expectTypeOf(event.json()).toEqualTypeOf<{ total: number; at: string }>()
        } else {
          expectTypeOf(event.json()).toEqualTypeOf<number>()
        }
        // @ts-expect-error -- an event without data is skipped, so its name is never read
        if (event.event === 'end') {
          return
        }
      }
    })
  })

  it('types a stream of strings as unnamed text', () => {
    typeOnly(async () => {
      const words = new Router('/words').get('/').handler(() =>
        SSE(async function* () {
          yield 'one'
        }),
      )
      const client = brewer<typeof words>('http://localhost')

      for await (const event of client.$events(await client.words.get())) {
        expectTypeOf(event.event).toEqualTypeOf<undefined>()
        expectTypeOf(event.data).toEqualTypeOf<string>()
        expectTypeOf(event.json()).toEqualTypeOf<unknown>()
      }
    })
  })

  it('types both the error body and the events of a route that declares only the error', () => {
    typeOnly(async () => {
      const chats = new Router('/chats')
        .get('/:id')
        .schema({ params: $t.Object({ id: $t.Integer() }), response: { 404: problemSchema } })
        .handler(async () =>
          SSE(async function* () {
            yield { event: 'message', data: { n: 1 } }
          }),
        )
      const client = brewer<typeof chats>('http://localhost')

      const res = await client.chats({ id: 1 }).get()

      if (res.status === 404) {
        expectTypeOf(await res.json()).toEqualTypeOf<Problem>()
      }
      for await (const event of client.$events(res)) {
        expectTypeOf(event.event).toEqualTypeOf<'message'>()
        expectTypeOf(event.json()).toEqualTypeOf<{ n: number }>()
      }
    })
  })

  it('leaves the events of a plain Response open, and takes their type from the caller', () => {
    typeOnly(async () => {
      const res = new Response()

      for await (const event of client.$events(res)) {
        expectTypeOf(event).toEqualTypeOf<BrewEvent<string | undefined, unknown>>()
      }
      for await (const event of client.$events<{ readonly event: 'order'; readonly data: Pet }>(res)) {
        expectTypeOf(event).toEqualTypeOf<BrewEvent<'order', Pet>>()
        expectTypeOf(event.json()).toEqualTypeOf<Pet>()
      }
    })
  })

  it('loses the inferred events of a route that declares a 200 schema for its body', () => {
    typeOnly(async () => {
      const declared = new Router('/declared')
        .get('/')
        .schema({ response: { 200: { content: { 'text/event-stream': { schema: $t.String() } } } } })
        .handler(() =>
          SSE(async function* () {
            yield { event: 'order', data: 1 }
          }),
        )
      const client = brewer<typeof declared>('http://localhost')

      for await (const event of client.$events(await client.declared.get())) {
        expectTypeOf(event).toEqualTypeOf<BrewEvent<string | undefined, unknown>>()
      }
    })
  })

  it('keeps the response type of a route with no event stream, whatever keys its body may hold', () => {
    typeOnly(async () => {
      const plain = new Router('/plain')
        .get('/object')
        .handler(() => ({ a: 1 }))
        .get('/record')
        .handler((): Record<string, string> => ({}))
      const client = brewer<typeof plain>('http://localhost')

      expectTypeOf(await client.plain.object.get()).toEqualTypeOf<BrewResponse<{ a: number }>>()
      expectTypeOf(await client.plain.record.get()).toEqualTypeOf<BrewResponse<Record<string, string>>>()
    })
  })
})
