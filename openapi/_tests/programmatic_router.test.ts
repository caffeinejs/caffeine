import { $t } from '@caffeinejs/application/schema'
import { Router, version, createWebApplication, type AnyRouter, type WebApplication } from '@caffeinejs/http'
import { node, type NodeAdapter } from '@caffeinejs/http-node'
import { afterEach, describe, expect, it } from 'vitest'

import { OpenAPI } from '../feature.js'
import { openapi } from '../openapi.js'
import type { OpenAPIDocument, OperationObject } from '../spec/spec.js'

const petSchema = $t.Object({ id: $t.String(), name: $t.String() }, { $id: 'ProgrammaticPet' })

function operationAt(document: OpenAPIDocument, path: string, method = 'get'): OperationObject | undefined {
  return (document.paths?.[path] as Record<string, OperationObject> | undefined)?.[method]
}

describe('openapi from a programmatic router', () => {
  let app: WebApplication<never, never, unknown, NodeAdapter> | undefined

  afterEach(async () => {
    if (app !== undefined) {
      await app.close()
      app = undefined
    }
  })

  it('documents a router from its detail and its openapi option', async () => {
    const pets = new Router('/documented-pets')
      .name('DocumentedPets')
      .detail({ name: 'Documented', description: 'Browse documented pets' })

    pets
      .get('/:id')
      .detail({ summary: 'Get a pet by ID', operationId: 'getDocumentedPet' })
      .config({ openapi: { responses: { 404: { description: 'No pet with that ID' } } } })
      .schema({ params: $t.Object({ id: $t.String() }), response: { 200: petSchema } })
      .handler(ctx => ctx.body({ id: ctx.req.param().id, name: 'Rex' }))

    pets
      .get('/hidden')
      .config({ openapi: false })
      .handler(() => ({}))

    app = createWebApplication({ adapter: node() })
      .install(OpenAPI())
      .use(openapi(o => o.info({ title: 'Documented', version: '1.0.0' }).docs(false).public()))
      .mount(pets) as WebApplication<never, never, unknown, NodeAdapter>

    await app.bootstrap()

    const document = (await (await app.request('/openapi.json')).json()) as OpenAPIDocument

    const get = operationAt(document, '/documented-pets/{id}')
    expect(get?.operationId).toBe('getDocumentedPet')
    expect(get?.summary).toBe('Get a pet by ID')
    expect(get?.tags).toEqual(['Documented'])
    expect(get?.responses?.['404']).toEqual({ description: 'No pet with that ID' })
    expect(document.tags).toContainEqual({ name: 'Documented', description: 'Browse documented pets' })

    expect(document.paths?.['/documented-pets/hidden']).toBeUndefined()
  })

  it("describes routes declared with a router the same way it describes a controller's", async () => {
    const pets = new Router('/programmatic-pets').name('ProgrammaticPets')

    pets
      .get('/')
      .name('list')
      .schema({ response: { 200: $t.Array(petSchema) } })
      .handler(() => [])

    pets
      .post('/:id')
      .schema({
        params: $t.Object({ id: $t.String() }),
        body: petSchema,
      })
      .status(201)
      .handler(ctx => ctx.body(ctx.req.body()))

    app = createWebApplication({ adapter: node() })
      .install(OpenAPI())
      .use(openapi(o => o.info({ title: 'Programmatic', version: '1.0.0' }).docs(false).public()))
      .mount(pets) as WebApplication<never, never, unknown, NodeAdapter>

    await app.bootstrap()

    const document = (await (await app.request('/openapi.json')).json()) as OpenAPIDocument

    const list = operationAt(document, '/programmatic-pets')
    expect(list?.operationId).toBe('ProgrammaticPets_list')
    expect(list?.tags).toEqual(['ProgrammaticPets'])

    // Unnamed routes are still identified, from the method and the path they answer.
    const create = operationAt(document, '/programmatic-pets/{id}', 'post')
    expect(create?.operationId).toBe('ProgrammaticPets_post_id')
    expect(create?.parameters).toContainEqual(expect.objectContaining({ name: 'id', in: 'path', required: true }))
    expect(create?.requestBody).toBeDefined()
    expect(Object.keys(create?.responses ?? {})).toContain('201')
  })

  it('identifies an unnamed route whose segment holds several parameters by every one of them', async () => {
    const geo = new Router('/geo').name('Geo')

    geo.get('/near/:lat-:lng').handler(() => ({ near: true }))

    app = createWebApplication({ adapter: node() })
      .install(OpenAPI())
      .use(openapi(o => o.info({ title: 'Geo', version: '1.0.0' }).docs(false).public()))
      .mount(geo) as WebApplication<never, never, unknown, NodeAdapter>

    await app.bootstrap()

    const document = (await (await app.request('/openapi.json')).json()) as OpenAPIDocument
    const near = operationAt(document, '/geo/near/{lat}-{lng}')

    expect(near?.operationId).toBe('Geo_get_near_lat-lng')
    expect(near?.parameters).toContainEqual(expect.objectContaining({ name: 'lat', in: 'path', required: true }))
    expect(near?.parameters).toContainEqual(expect.objectContaining({ name: 'lng', in: 'path', required: true }))
  })

  it('lists the Accept-Version header parameter for a versioned route, from the compiled constraint', async () => {
    const pets = new Router('/versioned-pets').name('VersionedPets').config(version('1.0.0'))
    pets
      .get('/')
      .name('list')
      .handler(() => [])

    app = createWebApplication({ adapter: node() })
      .install(OpenAPI())
      .use(openapi(o => o.info({ title: 'Versioned', version: '1.0.0' }).docs(false).public()))
      .mount(pets) as WebApplication<never, never, unknown, NodeAdapter>

    await app.bootstrap()

    const document = (await (await app.request('/openapi.json')).json()) as OpenAPIDocument
    const list = operationAt(document, '/versioned-pets')

    expect(list?.parameters).toContainEqual(
      expect.objectContaining({ name: 'Accept-Version', in: 'header', required: true }),
    )

    await app.close()
    app = undefined
  })

  /** The document an application serving `routers` generates. */
  async function documentOf(...routers: AnyRouter[]): Promise<OpenAPIDocument> {
    const built = createWebApplication({ adapter: node() })
      .install(OpenAPI())
      .use(openapi(o => o.docs(false).public()))
      .mount(...routers) as WebApplication<never, never, unknown, NodeAdapter>
    app = built
    await built.bootstrap()

    return (await (await built.request('/openapi.json')).json()) as OpenAPIDocument
  }

  it('deprecates every route of a deprecated router, except one that says otherwise', async () => {
    const document = await documentOf(
      new Router('/old')
        .detail({ deprecated: true })
        .get('/', () => null)
        .get('/kept')
        .detail({ deprecated: false })
        .handler(() => null)
        .group('/nested', nested => nested.get('/', () => null)),
    )

    expect(operationAt(document, '/old')?.deprecated).toBe(true)
    expect(operationAt(document, '/old/nested')?.deprecated).toBe(true)
    expect(operationAt(document, '/old/kept')?.deprecated).toBe(undefined)
  })

  it('lists a tag for a router with any detail, under its derived name', async () => {
    const document = await documentOf(
      new Router('/described').detail({ description: 'Only described' }).get('/', () => null),
      new Router('/bare').get('/', () => null),
    )

    expect(document.tags).toContainEqual({ name: 'Described', description: 'Only described' })
    expect(document.tags?.map(tag => tag.name)).not.toContain('Bare')
  })

  it('leaves out a route an onRoute hook marks internal after the document plugin', async () => {
    const built = createWebApplication({ adapter: node() })
      .install(OpenAPI())
      .use(openapi(o => o.docs(false).public()))
      .use(({ server }) => {
        server.onRoute(route => {
          if (route.url === '/marked') {
            route.detail!.internal = true
          }
        })
      })
      .mount(
        new Router()
          .get('/marked')
          .detail({ summary: 'Marked' })
          .handler(() => null)
          .get('/unmarked', () => null),
      ) as WebApplication<never, never, unknown, NodeAdapter>
    app = built
    await built.bootstrap()

    const document = (await (await built.request('/openapi.json')).json()) as OpenAPIDocument
    expect(document.paths?.['/marked']).toBe(undefined)
    expect(operationAt(document, '/unmarked')).not.toBe(undefined)
  })
})
