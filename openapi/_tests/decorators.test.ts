import {
  Authentication,
  authentication,
  Authorize,
  Controller,
  createWebApplication,
  Get,
  Post,
  RouteOptions,
  type WebApplication,
} from '@caffeinejs/http'
import { node, type NodeAdapter } from '@caffeinejs/http-node'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { APIGroup, Operation } from '../decorators/index.js'
import { OpenAPI } from '../feature.js'
import { openapi } from '../openapi.js'
import type { OpenAPIDocument, OperationObject } from '../spec/spec.js'

const SECRET = 'test-secret-key-must-be-at-least-32-chars!!'

@APIGroup({
  name: 'Pets',
  description: 'Browse pets',
  servers: [{ url: 'https://pets.example' }],
  responses: { 500: { description: 'Something broke' } },
  'x-group': 'tag',
})
@Controller('/pets')
class PetsController {
  @Get('/')
  @Operation({ summary: 'List pets', tags: ['Animals'], deprecated: true })
  list() {
    return []
  }

  @Post('/')
  @Operation({ summary: 'Add a pet', responses: { 409: { description: 'Already there' } }, 'x-operation': 'post' })
  create() {
    return {}
  }

  @Get('/stacked')
  @Operation({ summary: 'Shown', responses: { 404: { description: 'None' } } })
  @Operation({ hidden: true })
  stacked() {
    return {}
  }
}

@APIGroup({ hidden: true, name: 'Hidden' })
@Controller('/hidden')
class HiddenController {
  @Get('/')
  list() {
    return []
  }

  @Get('/documented')
  @Operation({ summary: 'Shown?', responses: { 404: { description: 'None' } } })
  documented() {
    return {}
  }
}

// `described` sets every field that only describes the route, and an OpenAPI one left undefined.
@APIGroup({ servers: [{ url: 'https://group.example' }] })
@Controller('/fields')
class FieldsController {
  @Post('/described')
  @Operation({
    summary: 'a',
    description: 'a',
    operationId: 'described',
    tags: ['a'],
    deprecated: true,
    externalDocs: { url: 'https://docs.example' },
    responses: undefined,
  })
  described() {
    return {}
  }

  @Post('/responses')
  @Operation({ responses: {} })
  responses() {
    return {}
  }

  @Post('/security')
  @Operation({ security: [] })
  security() {
    return {}
  }

  @Post('/parameters')
  @Operation({ parameters: [] })
  parameters() {
    return {}
  }

  @Post('/request-body')
  @Operation({ requestBody: {} })
  requestBody() {
    return {}
  }

  @Post('/servers')
  @Operation({ servers: [{ url: 'https://route.example' }] })
  servers() {
    return {}
  }

  @Post('/extension')
  @Operation({ 'x-kind': 'a' })
  extension() {
    return {}
  }
}

// Shared with a reader of its own, so it holds a field this package does not know. The type lets a variable through.
const shared = { summary: 'Kept to itself', team: 'payments' }

@RouteOptions({ openapi: false })
@Controller('/unlisted')
class UnlistedController {
  @Get('/')
  @Operation(shared)
  list() {
    return []
  }
}

@APIGroup({ security: [{ Key: [] }] })
@Controller('/keyed')
class KeyedController {
  @Get('/')
  @Authorize({ schemes: ['Bearer'] })
  list() {
    return []
  }

  @Post('/')
  @Authorize({ schemes: ['Bearer'] })
  @Operation({ security: [{ Other: [] }] })
  create() {
    return {}
  }
}

@APIGroup('Stores')
@Controller('/stores')
class StoresController {
  @Get('/')
  list() {
    return []
  }
}
void [PetsController, HiddenController, FieldsController, UnlistedController, KeyedController, StoresController]

describe('@Operation and @APIGroup', () => {
  let app: WebApplication<never, never, unknown, NodeAdapter>
  let document: OpenAPIDocument

  const operation = (path: string, method = 'get') =>
    (document.paths?.[path] as Record<string, OperationObject> | undefined)?.[method]

  beforeEach(async () => {
    app = createWebApplication({ adapter: node() })
      .install(OpenAPI())
      .use(
        openapi(o =>
          o
            .docs(false)
            .public()
            .securityScheme('Key', { type: 'apiKey', in: 'header', name: 'x-key' })
            .securityScheme('Other', { type: 'apiKey', in: 'header', name: 'x-other' }),
        ),
      )
      .install(Authentication(auth => auth.addJWTBearer(j => j.secret(SECRET).allowAnyIssuer().allowAnyAudience())))
      .use(authentication()) as WebApplication<never, never, unknown, NodeAdapter>
    await app.bootstrap()
    document = (await (await app.request('/openapi.json')).json()) as OpenAPIDocument
  })

  afterEach(async () => {
    await app.close()
  })

  it('documents both the summary and the responses of one @Operation', () => {
    expect(operation('/pets', 'post')?.summary).toBe('Add a pet')
    expect(operation('/pets', 'post')?.responses?.['409']).toEqual({ description: 'Already there' })
  })

  // A summary, tags and a deprecation describe the route: they do not count as OpenAPI options of its own.
  it('applies the group’s servers and responses to a method that only describes itself', () => {
    expect(operation('/pets')).toMatchObject({
      summary: 'List pets',
      tags: ['Animals'],
      deprecated: true,
      servers: [{ url: 'https://pets.example' }],
    })
    expect(operation('/pets')?.responses?.['500']).toEqual({ description: 'Something broke' })
  })

  it('applies none of them to a method that sets one OpenAPI option of its own', () => {
    expect(operation('/pets', 'post')?.servers).toBe(undefined)
    expect(operation('/pets', 'post')?.responses?.['500']).toBe(undefined)
  })

  it('counts each OpenAPI field of @Operation as an option of its own, and no field that describes the route', () => {
    const paths = Object.keys(document.paths ?? {}).filter(path => path.startsWith('/fields'))
    const taking = paths.filter(path => operation(path, 'post')?.servers?.[0]?.url === 'https://group.example')

    expect(paths).toHaveLength(7)
    expect(taking).toEqual(['/fields/described'])
    expect(operation('/fields/servers', 'post')?.servers).toEqual([{ url: 'https://route.example' }])
  })

  it('takes no field it does not know for an OpenAPI option, which would list a route its controller left out', () => {
    expect(document.paths?.['/unlisted']).toBe(undefined)
  })

  it('documents the group’s security over what @Authorize implies, and the method’s own over both', () => {
    expect(operation('/keyed')?.security).toEqual([{ Key: [] }])
    expect(operation('/keyed', 'post')?.security).toEqual([{ Other: [] }])
  })

  it('puts the x- keys of @APIGroup on the tag and those of @Operation on the operation', () => {
    expect(document.tags).toContainEqual({ name: 'Pets', description: 'Browse pets', 'x-group': 'tag' })
    expect(operation('/pets', 'post')?.['x-operation']).toBe('post')
    expect(operation('/pets')?.['x-group']).toBe(undefined)
  })

  it('names the tag from the string form of @APIGroup', () => {
    expect(operation('/stores')?.tags).toEqual(['Stores'])
    expect(document.tags).toContainEqual({ name: 'Stores' })
  })

  it('keeps every route of a hidden @APIGroup out, one with its own @Operation responses included', () => {
    expect(Object.keys(document.paths ?? {}).filter(path => path.startsWith('/hidden'))).toEqual([])
    expect(document.tags?.map(tag => tag.name)).not.toContain('Hidden')
  })

  it('keeps a method hidden under a second @Operation', () => {
    expect(document.paths?.['/pets/stacked']).toBe(undefined)
  })
})
