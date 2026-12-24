import type { ParameterPickOptions } from '@caffeinejs/application/framework'
import { $t } from '@caffeinejs/application/schema'
import { $p, type Route, type RouteValidationSchema } from '@caffeinejs/http'
import { describe, expect, it } from 'vitest'

import { ErrOpenAPIOperationConflict } from '../errors.js'
import { generateDocument } from '../generate/generator.js'
import { deriveSecurity } from '../generate/security.js'
import type { OperationObject } from '../spec/spec.js'
import { fixtureOptions, fixtureRoute, fixtureRouter } from './_fixtures.js'

const petSchema = $t.Object({ id: $t.String(), name: $t.String() }, { $id: 'Pet' })
const petIdParams = $t.Object({ id: $t.String({ format: 'uuid' }) })
const errorSchema = $t.Object({ message: $t.String(), statusCode: $t.Integer() })

function operationAt(document: ReturnType<typeof generateDocument>, path: string, method = 'get') {
  return (document.paths?.[path] as Record<string, OperationObject> | undefined)?.[method]
}

// The pickers a multipart package hands a route, by the type the generator reads them by.
const picks = {
  file: (name: string): ParameterPickOptions<unknown> => ({ type: 'multipart:file', name }),
  files: (): ParameterPickOptions<unknown> => ({ type: 'multipart:files' }),
  formData: (): ParameterPickOptions<unknown> => ({ type: 'multipart:formdata' }),
  parts: (): ParameterPickOptions<unknown> => ({ type: 'multipart:parts' }),
}

describe('generateDocument', () => {
  it('emits the version, info and a path per route', () => {
    const router = fixtureRouter('/pets', r => r.routes([fixtureRoute('GET', '/', 'list')]))

    const document = generateDocument({
      routes: router,
      options: fixtureOptions({ info: { title: 'Petstore', version: '2.0.0' } }),
    })

    expect(document.openapi).toBe('3.1.1')
    expect(document.info).toEqual({ title: 'Petstore', version: '2.0.0' })
    expect(Object.keys(document.paths ?? {})).toEqual(['/pets'])
    expect(operationAt(document, '/pets')?.operationId).toBe('Fixture_list')
  })

  it('derives the tag from the controller name and the operationId from the handler', () => {
    const router = fixtureRouter('/pets', r => r.routes([fixtureRoute('GET', '/', 'list')]), {
      name: 'PetsController',
    })

    const document = generateDocument({ routes: router, options: fixtureOptions() })

    expect(operationAt(document, '/pets')?.tags).toEqual(['Pets'])
    expect(operationAt(document, '/pets')?.operationId).toBe('Pets_list')
  })

  it('names an operation by what operationId derives from the route', () => {
    const router = fixtureRouter('/pets', r => r.routes([fixtureRoute('GET', '/', 'list')]), { name: 'Pets' })
    const options = fixtureOptions({
      operationId: route => `${route.group.name}.${String(route.name)}.${route.methods.join('|')}`,
    })

    const document = generateDocument({ routes: router, options })

    expect(operationAt(document, '/pets')?.operationId).toBe('Pets.list.GET')
  })

  // A hand-built route can list no method: nothing in the document can describe it.
  it('describes no operation for a route that lists no method', () => {
    const routes = fixtureRouter('/pets', r => r.routes([fixtureRoute('GET', '/', 'list')])).map(route => ({
      ...route,
      methods: [],
    }))

    const document = generateDocument({ routes, options: fixtureOptions() })

    expect(Object.keys(document.paths?.['/pets'] ?? {})).toEqual([])
  })

  it('applies the router prefix to the path', () => {
    const router = fixtureRouter('/pets', r => r.routes([fixtureRoute('GET', '/:id', 'get')]), {
      prefix: '/api',
    })

    const document = generateDocument({ routes: router, options: fixtureOptions() })

    expect(Object.keys(document.paths ?? {})).toEqual(['/api/pets/{id}'])
  })

  it('throws on a duplicate operationId, naming both sites', () => {
    const a = fixtureRouter(
      '/a',
      r => r.routes([fixtureRoute('GET', '/', 'list').detail({ operationId: 'listThings' })]),
      { name: 'AController' },
    )
    const b = fixtureRouter(
      '/b',
      r => r.routes([fixtureRoute('GET', '/', 'index').detail({ operationId: 'listThings' })]),
      { name: 'BController' },
    )

    expect(() => generateDocument({ routes: [...a, ...b], options: fixtureOptions() })).toThrow(
      ErrOpenAPIOperationConflict,
    )
    expect(() => generateDocument({ routes: [...a, ...b], options: fixtureOptions() })).toThrow(
      /AController\.list.*BController\.index/s,
    )
  })

  it('hoists a schema carrying $id into components and references it', () => {
    const router = fixtureRouter('/pets', r =>
      r.routes([fixtureRoute('GET', '/:id', 'get').schema({ params: petIdParams, response: { 200: petSchema } })]),
    )

    const document = generateDocument({ routes: router, options: fixtureOptions() })

    expect(document.components?.schemas?.Pet).toMatchObject({ type: 'object' })
    expect(operationAt(document, '/pets/{id}')?.responses?.['200'].content?.['application/json'].schema).toEqual({
      $ref: '#/components/schemas/Pet',
    })
  })

  it('explodes @Schema slots into parameters with the right required flags', () => {
    const router = fixtureRouter('/pets', r =>
      r.routes([
        fixtureRoute('GET', '/', 'list').schema({
          querystring: $t.Object({ page: $t.Optional($t.Integer()), status: $t.String() }),
        }),
      ]),
    )

    const document = generateDocument({ routes: router, options: fixtureOptions() })
    const parameters = operationAt(document, '/pets')?.parameters ?? []

    expect(parameters).toContainEqual(expect.objectContaining({ name: 'page', in: 'query', required: false }))
    expect(parameters).toContainEqual(expect.objectContaining({ name: 'status', in: 'query', required: true }))
  })

  it('falls back to $p pickers when a slot has no schema', () => {
    const router = fixtureRouter('/pets', r =>
      r.routes([fixtureRoute('GET', '/:id', 'get').parameters([$p.param('id'), $p.query('page')])]),
    )

    const document = generateDocument({ routes: router, options: fixtureOptions() })
    const parameters = operationAt(document, '/pets/{id}')?.parameters ?? []

    expect(parameters).toContainEqual(expect.objectContaining({ name: 'id', in: 'path', required: true }))
    expect(parameters).toContainEqual(expect.objectContaining({ name: 'page', in: 'query', required: false }))
  })

  it('marks a path parameter required even when the schema says otherwise', () => {
    const router = fixtureRouter('/pets', r =>
      r.routes([fixtureRoute('GET', '/:id', 'get').schema({ params: $t.Object({ id: $t.Optional($t.String()) }) })]),
    )

    const document = generateDocument({ routes: router, options: fixtureOptions() })
    const id = operationAt(document, '/pets/{id}')?.parameters?.find(p => p.name === 'id')

    expect(id?.required).toBe(true)
  })

  it('never documents credential headers as parameters', () => {
    const router = fixtureRouter('/pets', r =>
      r.routes([
        fixtureRoute('GET', '/', 'list').schema({
          headers: $t.Object({ authorization: $t.String(), 'x-trace-id': $t.Optional($t.String()) }),
        }),
      ]),
    )

    const document = generateDocument({ routes: router, options: fixtureOptions() })
    const names = (operationAt(document, '/pets')?.parameters ?? []).map(p => p.name)

    expect(names).not.toContain('authorization')
    expect(names).toContain('x-trace-id')
  })

  it('builds a request body from @Schema({ body })', () => {
    const router = fixtureRouter('/pets', r =>
      r.routes([fixtureRoute('POST', '/', 'create').schema({ body: petSchema }).statusCode(201)]),
    )

    const document = generateDocument({ routes: router, options: fixtureOptions() })
    const operation = operationAt(document, '/pets', 'post')

    expect(operation?.requestBody?.required).toBe(true)
    expect(operation?.requestBody?.content['application/json'].schema).toEqual({ $ref: '#/components/schemas/Pet' })
    expect(Object.keys(operation?.responses ?? {})).toContain('201')
  })

  // The picker yields `undefined` when the file is absent: a client may leave it out.
  it('synthesizes a multipart body from file pickers, the file optional as the picker allows', () => {
    const router = fixtureRouter('/pets', r =>
      r.routes([fixtureRoute('POST', '/:id/images', 'upload').parameters([$p.param('id'), picks.file('file')])]),
    )

    const document = generateDocument({ routes: router, options: fixtureOptions() })
    const body = operationAt(document, '/pets/{id}/images', 'post')?.requestBody

    expect(body?.content['multipart/form-data'].schema).toEqual({
      type: 'object',
      properties: { file: { type: 'string', format: 'binary' } },
    })
  })

  it('documents a $t.File body as multipart, which is all a handler taking no pickers can declare', () => {
    const router = fixtureRouter('/pets', r =>
      r.routes([
        fixtureRoute('POST', '/:id/images', 'upload').schema({
          body: $t.Object({ file: $t.File(), caption: $t.String() }),
        }),
      ]),
    )

    const document = generateDocument({ routes: router, options: fixtureOptions() })
    const body = operationAt(document, '/pets/{id}/images', 'post')?.requestBody

    expect(body?.required).toBe(true)
    expect(body?.content['application/json']).toBeUndefined()
    expect(body?.content['multipart/form-data'].schema).toMatchObject({
      properties: {
        file: { type: 'string', format: 'binary' },
        caption: { type: 'string' },
      },
    })
  })

  it('omits a request body on a GET', () => {
    const router = fixtureRouter('/pets', r => r.routes([fixtureRoute('GET', '/', 'list').parameters([$p.body()])]))

    const document = generateDocument({ routes: router, options: fixtureOptions() })

    expect(operationAt(document, '/pets')?.requestBody).toBeUndefined()
  })

  it('documents an upload body on DELETE and none on GET of one route', () => {
    const router = fixtureRouter('/pets', r =>
      r.routes([
        fixtureRoute('GET', '/:id/images', 'images')
          .method('DELETE')
          .schema({ body: $t.Object({ file: $t.File() }) }),
      ]),
    )

    const document = generateDocument({ routes: router, options: fixtureOptions() })
    const get = operationAt(document, '/pets/{id}/images', 'get')
    const remove = operationAt(document, '/pets/{id}/images', 'delete')

    expect(get?.requestBody).toBeUndefined()
    expect(remove?.requestBody?.required).toBe(true)
    expect(Object.keys(remove!.requestBody!.content)).toEqual(['multipart/form-data'])
  })

  it('emits no content for a 204', () => {
    const router = fixtureRouter('/pets', r => r.routes([fixtureRoute('DELETE', '/:id', 'remove').statusCode(204)]))

    const document = generateDocument({ routes: router, options: fixtureOptions() })
    const responses = operationAt(document, '/pets/{id}', 'delete')?.responses

    expect(responses?.['204']).toEqual({ description: 'No Content' })
  })
})

describe('response inference', () => {
  // The error handler answers a failed body with 422 and failed parameters with 400; the document lists what a route
  // can answer, so a route validating both lists both.
  it.each([
    ['a body', { body: petSchema }, ['200', '422']],
    ['path parameters', { params: $t.Object({ id: $t.Integer() }) }, ['200', '400']],
    ['a query string', { querystring: $t.Object({ page: $t.Integer() }) }, ['200', '400']],
    ['headers', { headers: $t.Object({ 'x-tenant': $t.String() }) }, ['200', '400']],
    // A file body is streamed, never validated, so it cannot fail its schema.
    ['a file body', { body: $t.Object({ file: $t.File(), caption: $t.String() }) }, ['200']],
    [
      'a body and a query string',
      { body: petSchema, querystring: $t.Object({ page: $t.Integer() }) },
      ['200', '400', '422'],
    ],
  ])('adds the validation status of each slot it validates, for %s', (_name, schema, statuses) => {
    const router = fixtureRouter('/pets', r => r.routes([fixtureRoute('POST', '/', 'create').schema(schema)]))

    const document = generateDocument({ routes: router, options: fixtureOptions({ errorSchema: errorSchema }) })

    expect(Object.keys(operationAt(document, '/pets', 'post')?.responses ?? {})).toEqual(statuses)
  })

  it('honours a configured validation status', () => {
    const router = fixtureRouter('/pets', r =>
      r.routes([
        fixtureRoute('POST', '/', 'create').schema({ body: petSchema, querystring: $t.Object({ page: $t.Integer() }) }),
      ]),
    )

    const document = generateDocument({
      routes: router,
      options: fixtureOptions({
        errors: { bodyValidation: 400, parameterValidation: 409, unauthorized: 401, forbidden: 403 },
      }),
    })
    const statuses = Object.keys(operationAt(document, '/pets', 'post')?.responses ?? {})

    expect(statuses).toEqual(['200', '400', '409'])
  })

  it('adds 401 and 403 on a protected route', () => {
    const router = fixtureRouter('/pets', r =>
      r.routes([fixtureRoute('POST', '/', 'create').authorize({ roles: ['write:pets'] })]),
    )

    const document = generateDocument({ routes: router, options: fixtureOptions() })
    const statuses = Object.keys(operationAt(document, '/pets', 'post')?.responses ?? {})

    expect(statuses).toContain('401')
    expect(statuses).toContain('403')
  })

  it('infers nothing when inference is off', () => {
    const router = fixtureRouter('/pets', r =>
      r.routes([fixtureRoute('POST', '/', 'create').schema({ body: petSchema }).authorize()]),
    )

    const document = generateDocument({
      routes: router,
      options: fixtureOptions({ infer: { validation: false, auth: false } }),
    })
    const statuses = Object.keys(operationAt(document, '/pets', 'post')?.responses ?? {})

    expect(statuses).toEqual(['200'])
  })

  it('lets a declared response win over an inferred one', () => {
    const router = fixtureRouter('/pets', r =>
      r.routes([
        fixtureRoute('POST', '/', 'create').schema({
          body: petSchema,
          response: { 400: $t.Object({ detail: $t.String() }) },
        }),
      ]),
    )

    const document = generateDocument({ routes: router, options: fixtureOptions() })
    const declared = operationAt(document, '/pets', 'post')?.responses?.['400']

    expect(declared?.content?.['application/json'].schema).toMatchObject({
      properties: { detail: { type: 'string' } },
    })
  })

  // What the error handler sends: the document describes the body a client will parse in each format it can ask
  // for, not a placeholder.
  it('describes an inferred error as the problem the server sends, in every format', () => {
    const router = fixtureRouter('/pets', r =>
      r.routes([fixtureRoute('POST', '/', 'create').schema({ body: petSchema }).authorize()]),
    )

    const document = generateDocument({ routes: router, options: fixtureOptions() })
    const responses = operationAt(document, '/pets', 'post')?.responses ?? {}

    for (const status of ['422', '401', '403']) {
      expect(responses[status]?.content).toEqual({
        'application/json': { schema: { $ref: '#/components/schemas/Problem' } },
        'application/problem+json': { schema: { $ref: '#/components/schemas/Problem' } },
        'text/markdown': { schema: { type: 'string' } },
      })
    }
    expect(document.components?.schemas?.Problem).toMatchObject({
      type: 'object',
      required: ['type', 'title', 'status', 'detail', 'code'],
      properties: {
        category: { type: 'string' },
        what_you_should_do: { type: 'string' },
        instance: { type: 'string' },
        correlation_id: { type: 'string' },
        timestamp: { type: 'string', format: 'date-time' },
        errors: { type: 'array', items: { $ref: '#/components/schemas/ProblemIssue' } },
        stacktrace: { type: 'string' },
      },
    })
    expect(document.components?.schemas?.ProblemIssue).toMatchObject({
      type: 'object',
      required: ['code', 'detail'],
      properties: {
        source: {
          type: 'object',
          required: ['in'],
          properties: {
            in: {
              anyOf: ['body', 'query', 'path', 'header', 'cookie'].map(value => ({ const: value, type: 'string' })),
            },
            name: { type: 'string' },
            pointer: { type: 'string' },
          },
        },
        params: { type: 'object' },
      },
    })
  })

  it('lets the application errorSchema replace the problem schema', () => {
    const router = fixtureRouter('/pets', r =>
      r.routes([fixtureRoute('POST', '/', 'create').schema({ body: petSchema })]),
    )

    const document = generateDocument({ routes: router, options: fixtureOptions({ errorSchema }) })
    const content = operationAt(document, '/pets', 'post')?.responses?.['422'].content

    for (const mediaType of ['application/json', 'application/problem+json']) {
      expect(content?.[mediaType].schema).toMatchObject({
        properties: { message: { type: 'string' }, statusCode: { type: 'integer' } },
      })
    }
    expect(document.components?.schemas?.Problem).toBeUndefined()
  })

  // A format the application added is one more a client can ask for; only its serializer knows its shape.
  it('lists an inferred error under every format error handling negotiates', () => {
    const router = fixtureRouter('/pets', r =>
      r.routes([fixtureRoute('POST', '/', 'create').schema({ body: petSchema })]),
    )

    const document = generateDocument({
      routes: router,
      options: fixtureOptions(),
      problemMediaTypes: ['application/json', 'application/problem+json', 'text/markdown', 'text/html'],
    })
    const content = operationAt(document, '/pets', 'post')?.responses?.['422'].content ?? {}

    expect(Object.keys(content)).toEqual(['application/json', 'application/problem+json', 'text/markdown', 'text/html'])
    expect(content['text/html']).toEqual({})
  })

  // A declared status is a body the handler sends itself, through the serializer, as `application/json`:
  // labelling it a problem would tell a client to parse a shape the route never promised.
  it('keeps a declared error under the media type the handler sends it as', () => {
    const router = fixtureRouter('/pets', r =>
      r.routes([fixtureRoute('POST', '/', 'create').schema({ body: petSchema, response: { 404: errorSchema } })]),
    )

    const document = generateDocument({ routes: router, options: fixtureOptions() })
    const responses = operationAt(document, '/pets', 'post')?.responses ?? {}

    expect(Object.keys(responses['422']?.content ?? {})).toEqual([
      'application/json',
      'application/problem+json',
      'text/markdown',
    ])
    expect(Object.keys(responses['404']?.content ?? {})).toEqual(['application/json'])
  })

  it('normalizes a lowercase wildcard status to the spec form', () => {
    const router = fixtureRouter('/pets', r =>
      r.routes([fixtureRoute('GET', '/', 'list').schema({ response: { '4xx': errorSchema } })]),
    )

    const document = generateDocument({ routes: router, options: fixtureOptions() })

    expect(Object.keys(operationAt(document, '/pets')?.responses ?? {})).toContain('4XX')
  })
})

describe('security', () => {
  const schemes = new Map([['Bearer', { kind: 'http' as const, scheme: 'bearer', bearerFormat: 'JWT' }]])

  it('derives securitySchemes from the registered authentication schemes', () => {
    const router = fixtureRouter('/pets', r => r.routes([fixtureRoute('GET', '/', 'list')]))

    const document = generateDocument({ routes: router, options: fixtureOptions(), schemes })

    expect(document.components?.securitySchemes?.Bearer).toEqual({
      type: 'http',
      scheme: 'bearer',
      bearerFormat: 'JWT',
    })
  })

  it('emits a security requirement from @Authorize', () => {
    const router = fixtureRouter(
      '/pets',
      r => r.routes([fixtureRoute('POST', '/', 'create').authorize({ schemes: ['Bearer'] })]),
      { defaultScheme: 'Bearer' },
    )

    const document = generateDocument({ routes: router, options: fixtureOptions(), schemes })

    expect(operationAt(document, '/pets', 'post')?.security).toEqual([{ Bearer: [] }])
  })

  it('emits an empty requirement for @AllowAnonymous, opting out of the document default', () => {
    const router = fixtureRouter('/pets', r =>
      r.routes([fixtureRoute('GET', '/', 'list').authorize({ allowAnonymous: true })]),
    )

    const document = generateDocument({ routes: router, options: fixtureOptions(), schemes })

    expect(operationAt(document, '/pets')?.security).toEqual([])
  })

  // The default is folded in while the route compiles, so the generator never asks what it is.
  it('documents the default scheme when the route names none', () => {
    const router = fixtureRouter(
      '/pets',
      r => r.routes([fixtureRoute('POST', '/', 'create').authorize({ roles: ['ops'] })]),
      { defaultScheme: 'Bearer' },
    )

    const document = generateDocument({ routes: router, options: fixtureOptions(), schemes })

    expect(operationAt(document, '/pets', 'post')?.security).toEqual([{ Bearer: [] }])
  })

  it('records roles in the description, since an http scheme has no scopes', () => {
    const router = fixtureRouter('/pets', r =>
      r.routes([fixtureRoute('POST', '/', 'create').authorize({ schemes: ['Bearer'], roles: ['write:pets'] })]),
    )

    const document = generateDocument({ routes: router, options: fixtureOptions(), schemes })

    expect(operationAt(document, '/pets', 'post')?.description).toContain('write:pets')
  })

  // A scope list means every scope in it. A `roles` list means any role in it, and several lists mean one role
  // of each, so the document has to say it with alternatives or it states a stricter rule than the one enforced.
  describe('roles, where the scheme has scopes', () => {
    const flows = {
      authorizationCode: { authorizationURL: 'https://idp.test/authorize', tokenURL: 'https://idp.test/token' },
    }
    const withScopes = new Map([
      ['OAuth', { kind: 'oauth2' as const, flows }],
      ['Bearer', { kind: 'http' as const, scheme: 'bearer' }],
    ])

    const securityOf = (...declarations: Array<{ schemes?: string[]; roles?: string[]; policy?: string }>) => {
      const route = fixtureRoute('POST', '/', 'create')
      for (const declaration of declarations) {
        route.authorize(declaration)
      }

      const router = fixtureRouter('/pets', r => r.routes([route]))
      const document = generateDocument({ routes: router, options: fixtureOptions(), schemes: withScopes })

      return operationAt(document, '/pets', 'post')
    }

    it('offers each role of one list as an alternative, not all of them at once', () => {
      const operation = securityOf({ schemes: ['OAuth'], roles: ['admin', 'manager'] })

      expect(operation?.security).toEqual([{ OAuth: ['admin'] }, { OAuth: ['manager'] }])
    })

    it('asks for one role of every list when there are several', () => {
      const operation = securityOf({ schemes: ['OAuth'], roles: ['admin', 'manager'] }, { roles: ['auditor'] })

      expect(operation?.security).toEqual([{ OAuth: ['admin', 'auditor'] }, { OAuth: ['manager', 'auditor'] }])
      expect(operation?.description).toContain('Requires roles: (admin or manager) and (auditor).')
    })

    it('names a role once when two lists share it', () => {
      const operation = securityOf({ schemes: ['OAuth'], roles: ['admin'] }, { roles: ['admin', 'auditor'] })

      expect(operation?.security).toEqual([{ OAuth: ['admin'] }, { OAuth: ['admin', 'auditor'] }])
    })

    // A controller and a method can name the same pair in a different order, and two ways of taking one role
    // out of each then arrive at the same set. Listed twice, it reads as two distinct ways in.
    it('names a requirement once when two lists reach the same set', () => {
      const operation = securityOf({ schemes: ['OAuth'], roles: ['admin', 'manager'] }, { roles: ['manager', 'admin'] })

      expect(operation?.security).toEqual([
        { OAuth: ['admin', 'manager'] },
        { OAuth: ['admin'] },
        { OAuth: ['manager'] },
      ])
    })

    it('asks for the scheme alone when no role was named', () => {
      expect(securityOf({ schemes: ['OAuth'] })?.security).toEqual([{ OAuth: [] }])
    })

    it('keeps the roles out of a scheme that has no scopes, next to one that has', () => {
      const operation = securityOf({ schemes: ['OAuth', 'Bearer'], roles: ['admin', 'manager'] })

      expect(operation?.security).toEqual([{ OAuth: ['admin'] }, { OAuth: ['manager'] }, { Bearer: [] }])
    })

    // An empty requirement list is how the specification spells "no security". A declaration assembled by hand
    // with a roles list that has nothing in it must not turn a guarded route into a public one on paper.
    it('never documents a guarded route as public because a roles list came out empty', () => {
      const route = {
        authorization: {
          hasProtection: true,
          schemes: ['OAuth'],
          options: { allowAnonymous: false, defaultPolicy: false, policies: [], roleGroups: [[]] },
        },
      } as unknown as Route

      expect(deriveSecurity(route, { OAuth: { type: 'oauth2', flows: {} } })).toEqual([{ OAuth: [] }])
    })

    it('describes one list without brackets, and the policies after the roles', () => {
      const operation = securityOf({ schemes: ['OAuth'], roles: ['admin', 'manager'], policy: 'adults-only' })

      expect(operation?.description).toContain('Requires roles: admin or manager; policy: adults-only.')
    })
  })
})

describe('decorator detail', () => {
  it('lets @Operation override the derived values', () => {
    const router = fixtureRouter('/pets', r =>
      r.routes([
        fixtureRoute('GET', '/:id', 'get').detail({
          summary: 'Get a pet',
          operationId: 'getPet',
          tags: ['Animals'],
          deprecated: true,
        }),
      ]),
    )

    const document = generateDocument({ routes: router, options: fixtureOptions() })
    const operation = operationAt(document, '/pets/{id}')

    expect(operation?.summary).toBe('Get a pet')
    expect(operation?.operationId).toBe('getPet')
    expect(operation?.tags).toEqual(['Animals'])
    expect(operation?.deprecated).toBe(true)
  })

  it('omits an operation marked hidden', () => {
    const router = fixtureRouter('/pets', r =>
      r.routes([
        fixtureRoute('GET', '/', 'list'),
        fixtureRoute('GET', '/secret', 'secret').options({ openapi: false }),
      ]),
    )

    const document = generateDocument({ routes: router, options: fixtureOptions() })

    expect(Object.keys(document.paths ?? {})).toEqual(['/pets'])
  })

  it('omits a route whose schema says hide: true', () => {
    const router = fixtureRouter('/pets', r =>
      r.routes([
        fixtureRoute('GET', '/', 'list'),
        fixtureRoute('POST', '/', 'create').schema({ hide: true, body: petSchema }),
      ]),
    )

    const document = generateDocument({ routes: router, options: fixtureOptions() })

    expect(Object.keys(document.paths?.['/pets'] ?? {})).toEqual(['get'])
    expect(document.components).toBe(undefined)
  })

  // A caller generating a document by hand must get the same selection the plugin serves.
  it('describes only the routes include selects, with no tag for a controller it leaves empty', () => {
    const pets = fixtureRouter('/pets', r => {
      r.detail({ name: 'Pets' })
      r.routes([fixtureRoute('GET', '/', 'list'), fixtureRoute('POST', '/', 'create').schema({ body: petSchema })])
    })
    const admin = fixtureRouter('/admin', r => {
      r.detail({ name: 'Admin' })
      r.routes([fixtureRoute('GET', '/', 'orders')])
    })

    const document = generateDocument({
      routes: [...pets, ...admin],
      options: fixtureOptions({ include: route => route.group.path === '/pets' && route.methods[0] === 'GET' }),
    })

    expect(Object.keys(document.paths ?? {})).toEqual(['/pets'])
    expect(Object.keys(document.paths?.['/pets'] ?? {})).toEqual(['get'])
    expect(document.components).toBe(undefined)
    expect(document.tags?.map(t => t.name)).toEqual(['Pets'])
  })

  it('omits a whole controller marked hidden', () => {
    const router = fixtureRouter('/internal', r => {
      r.detail({ internal: true })
      r.routes([fixtureRoute('GET', '/', 'list')])
    })

    const document = generateDocument({ routes: router, options: fixtureOptions() })

    expect(document.paths).toEqual({})
  })

  it('emits a top-level tag from @APIGroup', () => {
    const router = fixtureRouter('/pets', r => {
      r.detail({ name: 'Pets', description: 'Browse and manage pets' })
      r.routes([fixtureRoute('GET', '/', 'list')])
    })

    const document = generateDocument({ routes: router, options: fixtureOptions() })

    expect(document.tags).toEqual([{ name: 'Pets', description: 'Browse and manage pets' }])
    expect(operationAt(document, '/pets')?.tags).toEqual(['Pets'])
  })

  // A summary describes the route and sets no OpenAPI option, so the first route still takes the group's.
  it('gives a route its group’s responses unless it sets its own', () => {
    const router = fixtureRouter('/pets', r => {
      r.detail({ name: 'Pets' }).options({ openapi: { responses: { 500: { description: 'Something broke' } } } })
      r.routes([
        fixtureRoute('GET', '/', 'list').detail({ summary: 'List pets' }),
        fixtureRoute('DELETE', '/', 'clear').options({ openapi: { responses: { 409: { description: 'In use' } } } }),
      ])
    })

    const document = generateDocument({ routes: router, options: fixtureOptions() })

    expect(operationAt(document, '/pets')?.responses?.['500'].description).toBe('Something broke')
    expect(Object.keys(operationAt(document, '/pets', 'delete')?.responses ?? {})).toEqual(['200', '409'])
  })

  it('lets a group’s explicit security replace what authorization implies', () => {
    const router = fixtureRouter('/pets', r => {
      r.options({ openapi: { security: [{ Key: [] }] } })
      r.routes([fixtureRoute('GET', '/', 'list').authorize({ schemes: ['Bearer'] })])
    })

    const document = generateDocument({
      routes: router,
      options: fixtureOptions(),
      schemes: new Map([['Bearer', { kind: 'http' as const, scheme: 'bearer' }]]),
    })

    expect(operationAt(document, '/pets')?.security).toEqual([{ Key: [] }])
  })

  it('lists no tag for a group whose routes are all hidden', () => {
    const router = fixtureRouter('/pets', r => {
      r.detail({ name: 'Pets' })
      r.routes([
        fixtureRoute('GET', '/', 'list').options({ openapi: false }),
        fixtureRoute('POST', '/', 'create').detail({ internal: true }),
        fixtureRoute('PUT', '/', 'replace').schema({ hide: true }),
      ])
    })

    const document = generateDocument({ routes: router, options: fixtureOptions() })

    expect(document.paths).toEqual({})
    expect(document.tags).toBe(undefined)
  })

  // A route's option replaces its router's, `false` included. `internal` on the router is what hides them all.
  it('documents a route with its own openapi option under a group with openapi: false', () => {
    const router = fixtureRouter('/pets', r => {
      r.options({ openapi: false })
      r.routes([
        fixtureRoute('GET', '/', 'list').options({ openapi: { responses: { 404: {} } } }),
        fixtureRoute('POST', '/', 'create').detail({ summary: 'Add a pet' }),
      ])
    })

    const document = generateDocument({ routes: router, options: fixtureOptions() })

    expect(Object.keys(document.paths?.['/pets'] ?? {})).toEqual(['get'])
  })

  it('merges an authored parameter description over the derived parameter', () => {
    const router = fixtureRouter('/pets', r =>
      r.routes([
        fixtureRoute('GET', '/:id', 'get')
          .schema({ params: petIdParams })
          .options({ openapi: { parameters: [{ name: 'id', in: 'path', description: 'The pet ID' }] } }),
      ]),
    )

    const document = generateDocument({ routes: router, options: fixtureOptions() })
    const id = operationAt(document, '/pets/{id}')?.parameters?.find(p => p.name === 'id')

    expect(id?.description).toBe('The pet ID')
    expect(id?.schema).toMatchObject({ format: 'uuid' })
  })
})

describe('version differences', () => {
  it('drops a QUERY route from a 3.1.1 document and warns', () => {
    const warnings: string[] = []
    const router = fixtureRouter('/pets', r => r.routes([fixtureRoute('QUERY', '/', 'search')]))

    const document = generateDocument({
      routes: router,
      options: fixtureOptions({ version: '3.1.1' }),
      onWarning: message => warnings.push(message),
    })

    expect(document.paths?.['/pets']).toEqual({})
    expect(warnings[0]).toContain('cannot represent the "QUERY" method')
  })

  it('emits a QUERY route under additionalOperations in 3.2.0', () => {
    const router = fixtureRouter('/pets', r => r.routes([fixtureRoute('QUERY', '/', 'search')]))

    const document = generateDocument({ routes: router, options: fixtureOptions({ version: '3.2.0' }) })

    expect(document.openapi).toBe('3.2.0')
    expect(document.paths?.['/pets'].additionalOperations?.QUERY?.operationId).toBe('Fixture_search')
  })
})

describe('document-level facts', () => {
  // The generator runs without a warning sink when called directly, and must still drop what it cannot represent.
  it('drops an unrepresentable route without a warning sink', () => {
    const router = fixtureRouter('/pets', r => r.routes([fixtureRoute('QUERY', '/', 'search')]))

    const document = generateDocument({ routes: router, options: fixtureOptions({ version: '3.1.1' }) })

    expect(document.paths?.['/pets']).toEqual({})
  })

  it('emits the declared security, external docs and tags, keeping a declared tag over the derived one', () => {
    const router = fixtureRouter('/pets', r => {
      r.detail({ name: 'Pets', description: 'Derived' })
      r.routes([fixtureRoute('GET', '/', 'list')])
    })

    const document = generateDocument({
      routes: router,
      options: fixtureOptions({
        security: [{ Bearer: [] }],
        externalDocs: { url: 'https://docs.example.com' },
        tags: [{ name: 'Pets', description: 'Declared' }],
      }),
    })

    expect(document.security).toEqual([{ Bearer: [] }])
    expect(document.externalDocs).toEqual({ url: 'https://docs.example.com' })
    expect(document.tags).toEqual([{ name: 'Pets', description: 'Declared' }])
  })

  // `summary` on a tag is 3.2-only; emitting it under 3.1 makes the document invalid.
  it('carries a tag summary only under 3.2.0, and its external docs under both', () => {
    const router = (version: '3.1.1' | '3.2.0') =>
      generateDocument({
        routes: fixtureRouter('/pets', r => {
          r.detail({ name: 'Pets', summary: 'Pets', externalDocs: { url: 'https://pets.example' } })
          r.routes([fixtureRoute('GET', '/', 'list')])
        }),
        options: fixtureOptions({ version }),
      }).tags

    expect(router('3.1.1')).toEqual([{ name: 'Pets', externalDocs: { url: 'https://pets.example' } }])
    expect(router('3.2.0')).toEqual([{ name: 'Pets', summary: 'Pets', externalDocs: { url: 'https://pets.example' } }])
  })

  // Supplied components win, but a supplied block merges with the generated one instead of erasing it.
  it('merges supplied components over the generated ones, block by block', () => {
    const router = fixtureRouter('/pets', r =>
      r.routes([fixtureRoute('GET', '/', 'list').schema({ response: { 200: petSchema } })]),
    )

    const document = generateDocument({
      routes: router,
      options: fixtureOptions({
        components: {
          schemas: { Extra: { type: 'string' } },
          examples: { Rex: { value: { id: '1', name: 'Rex' } } },
        },
      }),
    })

    expect(Object.keys(document.components?.schemas ?? {})).toEqual(['Pet', 'Extra'])
    expect(document.components?.examples).toEqual({ Rex: { value: { id: '1', name: 'Rex' } } })
  })
})

describe('operation detail', () => {
  it('carries external docs and servers from @Operation, else servers from @APIGroup', () => {
    const router = fixtureRouter('/pets', r => {
      r.detail({ name: 'Pets' }).options({ openapi: { servers: [{ url: 'https://group.example' }] } })
      r.routes([
        fixtureRoute('GET', '/', 'list')
          .detail({ externalDocs: { url: 'https://list.example' } })
          .options({ openapi: { servers: [{ url: 'https://route.example' }] } }),
        fixtureRoute('GET', '/:id', 'get').parameters([$p.param('id')]),
      ])
    })

    const document = generateDocument({ routes: router, options: fixtureOptions() })

    expect(operationAt(document, '/pets')?.externalDocs).toEqual({ url: 'https://list.example' })
    expect(operationAt(document, '/pets')?.servers).toEqual([{ url: 'https://route.example' }])
    expect(operationAt(document, '/pets/{id}')?.servers).toEqual([{ url: 'https://group.example' }])
  })

  it('merges an authored request body over the derived one, media type by media type', () => {
    const router = fixtureRouter('/pets', r =>
      r.routes([
        fixtureRoute('POST', '/', 'create')
          .schema({ body: petSchema })
          .options({
            openapi: {
              requestBody: {
                description: 'The pet to add',
                content: { 'application/xml': { schema: { type: 'string' } } },
              },
            },
          }),
      ]),
    )

    const document = generateDocument({ routes: router, options: fixtureOptions() })

    expect(operationAt(document, '/pets', 'post')?.requestBody).toEqual({
      required: true,
      description: 'The pet to add',
      content: {
        'application/json': { schema: { $ref: '#/components/schemas/Pet' } },
        'application/xml': { schema: { type: 'string' } },
      },
    })
  })

  // Roles have no OpenAPI representation on an http scheme, so the description is where a reader learns of them.
  it('appends the authorization note to an authored description', () => {
    const router = fixtureRouter('/pets', r =>
      r.routes([
        fixtureRoute('DELETE', '/:id', 'remove')
          .parameters([$p.param('id')])
          .authorize({ roles: ['admin'] })
          .detail({ description: 'Removes a pet.' }),
        fixtureRoute('POST', '/', 'create').detail({ description: 'Adds a pet.' }),
      ]),
    )

    const document = generateDocument({ routes: router, options: fixtureOptions() })

    expect(operationAt(document, '/pets/{id}', 'delete')?.description).toBe('Removes a pet.\n\nRequires roles: admin.')
    expect(operationAt(document, '/pets', 'post')?.description).toBe('Adds a pet.')
  })

  it('hands tagFor the group and every route of it, whatever include leaves out', () => {
    const router = fixtureRouter(
      '/pets',
      r => r.routes([fixtureRoute('GET', '/', 'list'), fixtureRoute('GET', '/probe', 'probe')]),
      { name: 'Pets' },
    )
    const options = fixtureOptions({
      include: route => route.name !== 'probe',
      tagFor: (group, routes) => `${group.name}-${routes.length}`,
    })

    const document = generateDocument({ routes: router, options })

    expect(operationAt(document, '/pets')?.tags).toEqual(['Pets-2'])
  })
})

describe('parameters', () => {
  function parametersOf(route: ReturnType<typeof fixtureRoute>, path: string, method = 'get') {
    const document = generateDocument({
      routes: fixtureRouter('/pets', r => r.routes([route])),
      options: fixtureOptions(),
    })
    return operationAt(document, path, method)?.parameters ?? []
  }

  it('carries a property description and deprecation onto its parameter', () => {
    const parameters = parametersOf(
      fixtureRoute('GET', '/', 'list').schema({
        querystring: $t.Object({ page: $t.Optional($t.Integer({ description: 'Page number', deprecated: true })) }),
      }),
      '/pets',
    )

    expect(parameters).toEqual([
      {
        name: 'page',
        in: 'query',
        required: false,
        description: 'Page number',
        deprecated: true,
        schema: { type: 'integer' },
      },
    ])
  })

  // A boolean subschema is legal JSON Schema; it means "anything" and becomes an open parameter.
  it('treats a boolean property schema as an open parameter', () => {
    const parameters = parametersOf(
      fixtureRoute('GET', '/', 'list').schema({
        querystring: $t.Unsafe({ type: 'object', properties: { filter: true } }),
      }),
      '/pets',
    )

    expect(parameters).toEqual([{ name: 'filter', in: 'query', required: false, schema: {} }])
  })

  // A named slot is hoisted to components and referenced; its properties are no longer visible to explode.
  it('falls back to the template for a path slot that resolved to a reference', () => {
    const parameters = parametersOf(
      fixtureRoute('GET', '/:id', 'get').schema({ params: $t.Object({ id: $t.String() }, { $id: 'PetParams' }) }),
      '/pets/{id}',
    )

    expect(parameters).toEqual([{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }])
  })

  // A path property the template does not carry is not a path parameter, and documenting it would be invalid.
  it('drops a declared path property the template does not carry', () => {
    const parameters = parametersOf(
      fixtureRoute('GET', '/', 'list').schema({ params: $t.Object({ id: $t.String() }) }),
      '/pets',
    )

    expect(parameters).toEqual([])
  })

  it('lifts a path regex onto the declared schema as a pattern', () => {
    const parameters = parametersOf(
      fixtureRoute('GET', '/:id(^\\d+$)', 'get').schema({ params: $t.Object({ id: $t.String({ minLength: 1 }) }) }),
      '/pets/{id}',
    )

    expect(parameters).toEqual([
      { name: 'id', in: 'path', required: true, schema: { type: 'string', minLength: 1, pattern: '\\d+' } },
    ])
  })

  it('describes a wildcard, keeping a description the schema already gave it', () => {
    const undescribed = parametersOf(fixtureRoute('GET', '/*', 'files'), '/pets/{wildcard}')
    const described = parametersOf(
      fixtureRoute('GET', '/*', 'files').schema({
        params: $t.Object({ wildcard: $t.String({ description: 'The file path' }) }),
      }),
      '/pets/{wildcard}',
    )

    expect(undescribed[0]?.description).toBe('Matches the remainder of the path')
    expect(described[0]?.description).toBe('The file path')
    expect(described[0]?.['x-caffeine-wildcard']).toBe(true)
  })

  it('never documents a credential header picked with $p.header', () => {
    const parameters = parametersOf(
      fixtureRoute('GET', '/', 'list').parameters([$p.header('authorization'), $p.header('x-trace-id'), $p.query()]),
      '/pets',
    )

    expect(parameters).toEqual([{ name: 'x-trace-id', in: 'header', required: false, schema: { type: 'string' } }])
  })

  describe('from route constraints', () => {
    function constrained(constraints: Array<[string, { value: unknown; header?: string }]>, headers?: object) {
      const router = fixtureRouter('/pets', r =>
        r.routes([
          headers === undefined
            ? fixtureRoute('GET', '/', 'list')
            : fixtureRoute('GET', '/', 'list').schema({ headers: headers as never }),
        ]),
      )
      const [route] = router
      const withConstraints = { ...route!, options: { constraints: new Map(constraints) } }

      const document = generateDocument({
        routes: [withConstraints],
        options: fixtureOptions(),
      })
      return operationAt(document, '/pets')?.parameters ?? []
    }

    // A constraint that reads no header, or reads a credential, has nothing a client should send as a parameter.
    it('skips a constraint with no header and one reading a credential header', () => {
      expect(
        constrained([
          ['host', { value: 'example.com' }],
          ['auth', { value: 'x', header: 'Authorization' }],
        ]),
      ).toEqual([])
    })

    it('keeps the declared header schema over the one a constraint would add', () => {
      const parameters = constrained(
        [['version', { value: '1.0.0', header: 'accept-version' }]],
        $t.Object({ 'accept-version': $t.String({ description: 'API version' }) }),
      )

      expect(parameters).toEqual([
        {
          name: 'accept-version',
          in: 'header',
          required: true,
          description: 'API version',
          schema: { type: 'string' },
        },
      ])
    })
  })
})

describe('request bodies', () => {
  function bodyOf(route: ReturnType<typeof fixtureRoute>) {
    const document = generateDocument({
      routes: fixtureRouter('/pets', r => r.routes([route])),
      options: fixtureOptions(),
    })
    return operationAt(document, '/pets', 'post')?.requestBody
  }

  // `$p.body()` proves a body exists even though nobody described its shape.
  it('documents an untyped body for $p.body() in every declared media type', () => {
    expect(bodyOf(fixtureRoute('POST', '/', 'create').parameters([$p.body()]))).toEqual({
      required: true,
      content: { 'application/json': {} },
    })
    expect(
      bodyOf(
        fixtureRoute('POST', '/', 'create')
          .consumes(['application/json', 'application/xml', 'application/json'])
          .parameters([$p.body()]),
      ),
    ).toEqual({ required: true, content: { 'application/json': {}, 'application/xml': {} } })
  })

  it('documents nothing for a route that reads no body', () => {
    expect(bodyOf(fixtureRoute('POST', '/', 'create'))).toBe(undefined)
  })

  // An unnamed picker reads whatever was sent, so no field name is knowable.
  it('documents an open object for unnamed multipart pickers, and adds it beside named files', () => {
    expect(bodyOf(fixtureRoute('POST', '/', 'create').parameters([picks.files()]))?.content).toEqual({
      'multipart/form-data': { schema: { type: 'object', additionalProperties: true } },
    })
    expect(
      bodyOf(fixtureRoute('POST', '/', 'create').parameters([picks.file('avatar'), picks.formData()]))?.content,
    ).toEqual({
      'multipart/form-data': {
        schema: {
          type: 'object',
          properties: { avatar: { type: 'string', format: 'binary' } },
          additionalProperties: true,
        },
      },
    })
  })

  it('documents an open multipart object for a route that streams its parts', () => {
    expect(bodyOf(fixtureRoute('POST', '/', 'create').parameters([picks.parts()]))?.content).toEqual({
      'multipart/form-data': { schema: { type: 'object', additionalProperties: true } },
    })
  })
})

describe('responses', () => {
  function responsesOf(
    route: ReturnType<typeof fixtureRoute>,
    overrides: Parameters<typeof fixtureOptions>[0] = {},
    patch: Partial<Route> = {},
  ) {
    const router = fixtureRouter('/pets', r => r.routes([route]))
    const routes = router.map(compiled => ({ ...compiled, ...patch }))
    const document = generateDocument({ routes, options: fixtureOptions(overrides) })
    const item = document.paths?.['/pets'] as Record<string, OperationObject>
    return Object.values(item)[0]?.responses ?? {}
  }

  it('describes a status with no standard reason generically', () => {
    const responses = responsesOf(fixtureRoute('GET', '/', 'list').statusCode(299))

    expect(responses['299']?.description).toBe('Success')
  })

  // `@Header` promises a response header; the document must say so on the declared schema's status too.
  it('keeps the success headers on a declared success schema, leaving content-type to the content map', () => {
    // Set on the compiled route, as the adapter folds `@Header` into it; the fixture builds routes without any.
    const responses = responsesOf(
      fixtureRoute('GET', '/', 'list').schema({ response: { 200: petSchema } }),
      {},
      {
        header: new Map([
          ['cache-control', 'no-store'],
          ['Content-Type', 'application/json'],
        ]),
      },
    )

    expect(responses['200']).toEqual({
      description: 'OK',
      headers: { 'cache-control': { schema: { type: 'string' } } },
      content: { 'application/json': { schema: { $ref: '#/components/schemas/Pet' } } },
    })
  })

  it('declares no headers when content-type is the only one set', () => {
    const responses = responsesOf(
      fixtureRoute('GET', '/', 'list'),
      {},
      { header: new Map([['content-type', 'text/csv']]) },
    )

    expect(responses['200']).toEqual({ description: 'OK', content: { 'application/json': {} } })
  })

  // RFC 9110 renamed 422; Node still calls it "Unprocessable Entity".
  it('describes a declared 422 by its RFC 9110 name', () => {
    const responses = responsesOf(fixtureRoute('POST', '/', 'create').schema({ response: { 422: petSchema } }))

    expect(responses['422']?.description).toBe('Unprocessable Content')
  })

  it('emits no content for a declared 204 and names an unusual declared status generically', () => {
    const responses = responsesOf(
      fixtureRoute('DELETE', '/', 'clear').schema({ response: { 204: $t.Null(), 299: petSchema } }),
    )

    expect(responses['204']).toEqual({ description: 'No Content' })
    expect(responses['299']?.description).toBe('Response')
  })

  it('describes an inferred status with no standard reason generically', () => {
    const responses = responsesOf(
      fixtureRoute('POST', '/', 'create').schema({ body: petSchema }),
      fixtureOptions({ errors: { bodyValidation: 499, parameterValidation: 400, unauthorized: 401, forbidden: 403 } }),
    )

    expect(responses['499']).toEqual({
      description: 'Error',
      content: {
        'application/json': { schema: { $ref: '#/components/schemas/Problem' } },
        'application/problem+json': { schema: { $ref: '#/components/schemas/Problem' } },
        'text/markdown': { schema: { type: 'string' } },
      },
    })
  })

  it('adds an authored status that nothing derived, with no content of its own', () => {
    const responses = responsesOf(
      fixtureRoute('GET', '/', 'list').options({ openapi: { responses: { 599: {}, 404: { description: 'Gone' } } } }),
    )

    expect(responses['599']).toEqual({ description: 'Response' })
    expect(responses['404']).toEqual({ description: 'Gone' })
  })

  // An authored description alone must not erase the content the schema derived, and authored content adds to it.
  it('merges an authored response over the derived one, keeping its content', () => {
    const responses = responsesOf(
      fixtureRoute('GET', '/', 'list')
        .schema({ response: { 200: petSchema } })
        .options({
          openapi: { responses: { 200: { description: 'The pet' }, 400: { content: { 'text/plain': {} } } } },
        }),
    )

    expect(responses['200']).toEqual({
      description: 'The pet',
      content: { 'application/json': { schema: { $ref: '#/components/schemas/Pet' } } },
    })
    expect(responses['400']).toEqual({ description: 'Bad Request', content: { 'text/plain': {} } })
  })

  // The order a reader scans: numeric statuses, then ranges, then the catch-all.
  it('orders numeric statuses before ranges, and default last', () => {
    const responses = responsesOf(
      fixtureRoute('GET', '/', 'list').options({
        openapi: {
          responses: { default: { description: 'Anything else' }, '4XX': { description: 'Client error' }, 404: {} },
        },
      }),
    )

    expect(Object.keys(responses)).toEqual(['200', '404', '4XX', 'default'])
  })

  const PROBLEM = {
    'application/json': { schema: { $ref: '#/components/schemas/Problem' } },
    'application/problem+json': { schema: { $ref: '#/components/schemas/Problem' } },
    'text/markdown': { schema: { type: 'string' } },
  }
  const ERROR_FORMATS = { 'application/json': {}, 'application/problem+json': {}, 'text/markdown': {} }

  it("documents a response object's media types, each with its schema", () => {
    const responses = responsesOf(
      fixtureRoute('GET', '/', 'list').schema({
        response: { 200: { content: { 'text/plain': {}, 'application/json': { schema: petSchema } } } },
      }),
    )

    expect(responses).toEqual({
      '200': {
        description: 'OK',
        content: { 'text/plain': {}, 'application/json': { schema: { $ref: '#/components/schemas/Pet' } } },
      },
    })
  })

  it('assumes no success where every entry is a response object', () => {
    const responses = responsesOf(fixtureRoute('GET', '/', 'list').schema({ response: { 304: {} } }))

    expect(responses).toEqual({ '304': { description: 'Not Modified' } })
  })

  it('keeps the assumed success beside a bare schema', () => {
    const responses = responsesOf(
      fixtureRoute('GET', '/', 'list').schema({ response: { 404: { description: 'No pet' }, 422: petSchema } }),
    )

    expect(Object.keys(responses)).toEqual(['200', '404', '422'])
  })

  it('keeps a declared status beside response objects', () => {
    const responses = responsesOf(
      fixtureRoute('GET', '/', 'list')
        .statusCode(201)
        .schema({ response: { 404: { description: 'Missing' } } }),
      {},
      { header: new Map([['cache-control', 'no-store']]) },
    )

    expect(responses['201']).toEqual({
      description: 'Created',
      headers: { 'cache-control': { schema: { type: 'string' } } },
      content: { 'application/json': {} },
    })
    expect(responses['404']).toEqual({ description: 'Missing' })
  })

  it("takes a response object's description and headers", () => {
    const responses = responsesOf(
      fixtureRoute('GET', '/', 'list').schema({
        response: {
          301: {
            description: 'Redirects to the URL with a trailing slash',
            headers: {
              location: { description: 'The URL with a trailing slash' },
              'retry-after': { schema: $t.Integer() },
            },
          },
        },
      }),
    )

    expect(responses['301']).toEqual({
      description: 'Redirects to the URL with a trailing slash',
      headers: {
        location: { description: 'The URL with a trailing slash', schema: { type: 'string' } },
        'retry-after': { schema: { type: 'integer' } },
      },
    })
  })

  it.each([
    [204, 'No Content'],
    [205, 'Reset Content'],
    [304, 'Not Modified'],
  ])('documents no body for %s', (status, reason) => {
    const responses = responsesOf(
      fixtureRoute('GET', '/', 'list').schema({ response: { [status]: { content: { 'text/plain': {} } } } }),
    )

    expect(responses[String(status)]).toEqual({ description: reason })
  })

  it('documents a status listing every error format as the problem', () => {
    const responses = responsesOf(
      fixtureRoute('GET', '/', 'list').schema({ response: { 404: { content: ERROR_FORMATS } } }),
    )

    expect(responses['404']?.content).toEqual(PROBLEM)
  })

  it("keeps an error format's own schema where the other formats list none", () => {
    const responses = responsesOf(
      fixtureRoute('GET', '/', 'list').schema({
        response: {
          404: {
            content: { 'application/json': { schema: petSchema }, 'application/problem+json': {}, 'text/markdown': {} },
          },
        },
      }),
    )

    expect(responses['404']?.content).toEqual({
      'application/json': { schema: { $ref: '#/components/schemas/Pet' } },
      'application/problem+json': {},
      'text/markdown': {},
    })
  })

  it('leaves a lone JSON error body undescribed', () => {
    const responses = responsesOf(
      fixtureRoute('GET', '/', 'list').schema({ response: { 404: { content: { 'application/json': {} } } } }),
    )

    expect(responses['404']?.content).toEqual({ 'application/json': {} })
  })

  it('documents only Markdown without registering Problem', () => {
    const applicationProblem = $t.Object({ x: $t.String() }, { $id: 'Problem' })
    const router = fixtureRouter('/pets', r =>
      r.routes([
        fixtureRoute('GET', '/a', 'a').schema({ response: { 200: applicationProblem } }),
        fixtureRoute('GET', '/b', 'b').schema({
          querystring: $t.Object({ q: $t.String() }),
          response: { 404: { content: { 'text/markdown': {} } } },
        }),
      ]),
    )

    const document = generateDocument({
      routes: router,
      options: fixtureOptions(),
      problemMediaTypes: ['text/markdown'],
    })
    const responses = operationAt(document, '/pets/b')?.responses ?? {}

    expect(responses['404']?.content).toEqual({ 'text/markdown': { schema: { type: 'string' } } })
    expect(responses['400']?.content).toEqual({ 'text/markdown': { schema: { type: 'string' } } })
  })

  it('uses the configured error schema', () => {
    const responses = responsesOf(
      fixtureRoute('GET', '/', 'list').schema({ response: { 404: { content: ERROR_FORMATS } } }),
      { errorSchema },
    )

    for (const mediaType of ['application/json', 'application/problem+json']) {
      expect(responses['404']?.content?.[mediaType]?.schema).toMatchObject({
        properties: { message: { type: 'string' }, statusCode: { type: 'integer' } },
      })
    }
  })

  it("keeps an error format's own schema", () => {
    const responses = responsesOf(
      fixtureRoute('GET', '/', 'list').schema({
        response: { 404: { content: { 'application/json': { schema: petSchema } } } },
      }),
    )

    expect(responses['404']?.content).toEqual({
      'application/json': { schema: { $ref: '#/components/schemas/Pet' } },
    })
  })

  it('still infers validation errors beside response objects', () => {
    const responses = responsesOf(
      fixtureRoute('GET', '/', 'list').schema({
        querystring: $t.Object({ q: $t.String() }),
        response: { 200: { content: { 'text/plain': {} } } },
      }),
    )

    expect(Object.keys(responses)).toEqual(['200', '400'])
  })

  it('merges route headers under the success response, authored ones winning', () => {
    const responses = responsesOf(
      fixtureRoute('GET', '/', 'list').schema({
        response: { 200: { content: { 'text/plain': {} }, headers: { etag: { description: 'The version' } } } },
      }),
      {},
      {
        header: new Map([
          ['ETag', 'x'],
          ['cache-control', 'no-store'],
        ]),
      },
    )

    expect(responses['200']?.headers).toEqual({
      etag: { description: 'The version', schema: { type: 'string' } },
      'cache-control': { schema: { type: 'string' } },
    })
  })

  it('lets authored openapi detail merge over a response object', () => {
    const responses = responsesOf(
      fixtureRoute('GET', '/', 'list')
        .schema({ response: { 200: { content: { 'text/plain': {} } } } })
        .options({ openapi: { responses: { 200: { description: 'The file' } } } }),
    )

    expect(responses['200']).toEqual({ description: 'The file', content: { 'text/plain': {} } })
  })
})

describe('HEAD beside a GET route', () => {
  const response: NonNullable<RouteValidationSchema['response']> = {
    200: { content: { 'text/plain': {} }, headers: { etag: {} } },
    206: { content: { 'text/plain': {} } },
    304: {},
    412: { content: { 'application/problem+json': {} } },
    416: {},
  }
  const flagged = () => fixtureRoute('GET', '/', 'file').schema({ response }).detail({ head: true })
  const probe = () => fixtureRoute('HEAD', '/', 'probe')

  function documentOf(routes: Array<ReturnType<typeof fixtureRoute>>, options = fixtureOptions()) {
    const router = fixtureRouter('/file', r => r.routes(routes), { name: 'Files' })
    return generateDocument({ routes: router, options })
  }

  it('documents a HEAD operation beside a GET route whose detail sets head', () => {
    const document = documentOf([flagged()])
    const get = operationAt(document, '/file')

    expect(operationAt(document, '/file', 'head')).toEqual({
      ...get,
      operationId: 'Files_file_head',
      responses: {
        '200': { description: 'OK', headers: { etag: { schema: { type: 'string' } } } },
        '304': { description: 'Not Modified' },
        '412': { description: 'Precondition Failed' },
      },
    })
  })

  it('leaves HEAD out without the flag', () => {
    const document = documentOf([fixtureRoute('GET', '/', 'file').schema({ response })])

    expect(operationAt(document, '/file', 'head')).toBe(undefined)
  })

  it("keeps an explicit HEAD route's operation, declared before or after", () => {
    for (const routes of [
      [flagged(), probe()],
      [probe(), flagged()],
    ]) {
      expect(operationAt(documentOf(routes), '/file', 'head')?.operationId).toBe('Files_probe')
    }
  })

  it('documents no HEAD where a hidden or excluded explicit HEAD answers', () => {
    const hidden = () => probe().options({ openapi: false })
    const excluded = fixtureOptions({ include: route => route.name !== 'probe' })

    for (const [routes, options] of [
      [[flagged(), hidden()], fixtureOptions()],
      [[hidden(), flagged()], fixtureOptions()],
      [[flagged(), probe()], excluded],
      [[probe(), flagged()], excluded],
    ] as const) {
      expect(operationAt(documentOf([...routes], options), '/file', 'head')).toBe(undefined)
    }
  })

  it('keeps the generated HEAD beside a hidden explicit HEAD for one host', () => {
    const router = fixtureRouter('/file', r => r.routes([flagged(), probe().options({ openapi: false })]), {
      name: 'Files',
    })
    const routes = router.map(route =>
      route.name === 'probe'
        ? { ...route, options: { ...route.options, constraints: new Map([['host', { value: 'example.com' }]]) } }
        : route,
    )

    const document = generateDocument({ routes, options: fixtureOptions() })

    expect(operationAt(document, '/file', 'head')?.operationId).toBe('Files_file_head')
  })

  it('counts an empty constraints map on a hidden explicit HEAD as unconstrained', () => {
    const router = fixtureRouter('/file', r => r.routes([flagged(), probe().options({ openapi: false })]), {
      name: 'Files',
    })
    const routes = router.map(route =>
      route.name === 'probe' ? { ...route, options: { ...route.options, constraints: new Map() } } : route,
    )

    const document = generateDocument({ routes, options: fixtureOptions() })

    expect(operationAt(document, '/file', 'head')).toBe(undefined)
  })

  it('throws on a HEAD operationId another operation holds', () => {
    expect(() => documentOf([flagged(), fixtureRoute('GET', '/head', 'file_head')])).toThrow(
      ErrOpenAPIOperationConflict,
    )
  })
})
