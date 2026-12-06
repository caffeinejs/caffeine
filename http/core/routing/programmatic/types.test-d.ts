import { $t } from '@caffeinejs/application/schema'
import { expectTypeOf } from 'vitest'
import { z } from 'zod'

import { Router } from '../../../index.js'
import type { RouteResponse } from '../spec.js'
import type { JoinGroupPath, JoinPath, OutputOf, ResponsesOf, RoutesOf } from './types.js'

/**
 * A route's descriptor is what a typed client sends and receives, so a codec is the text on the wire there, while
 * the handler works with the value it decodes to. Nothing at run time checks either, so `npm run test:typecheck` is
 * the test.
 */

const jobs = new Router('/jobs')
  .post('/')
  .schema({
    querystring: $t.Object({ timeout: $t.Duration(), tags: $t.Optional($t.List($t.String())) }),
    body: z.object({ name: z.string().transform(name => name.length) }),
    response: { 200: $t.Object({ ttl: $t.Duration() }) },
  })
  .handler(ctx => {
    expectTypeOf(ctx.req.query()).toEqualTypeOf<{ timeout: number; tags?: string[] }>()
    expectTypeOf(ctx.req.body()).toEqualTypeOf<{ name: number }>()
    return { ttl: ctx.req.query().timeout }
  })

type Job = RoutesOf<typeof jobs>

expectTypeOf<Job['query']>().toEqualTypeOf<{ timeout: string; tags?: string | string[] }>()
expectTypeOf<Job['body']>().toEqualTypeOf<{ name: string }>()
expectTypeOf<Job['output']>().toEqualTypeOf<{ ttl: string }>()
expectTypeOf<Job['responses']>().toEqualTypeOf<{ 200: { ttl: string } }>()

// The type-level joins follow the server's: a group path is rooted without a trailing "/", a route path keeps its own,
// and a route at "/" is the group's own path.
expectTypeOf<JoinPath<'', '/'>>().toEqualTypeOf<'/'>()
expectTypeOf<JoinPath<'/r/', '/x'>>().toEqualTypeOf<'/r/x'>()
expectTypeOf<JoinPath<'r', 'x/'>>().toEqualTypeOf<'/r/x/'>()
expectTypeOf<JoinPath<'/r', '/'>>().toEqualTypeOf<'/r'>()
expectTypeOf<JoinGroupPath<'', '/'>>().toEqualTypeOf<''>()
expectTypeOf<JoinGroupPath<'/a/', 'b/'>>().toEqualTypeOf<'/a/b'>()
expectTypeOf<JoinPath<'/r', '/' | '/x'>>().toEqualTypeOf<'/r' | '/r/x'>()

// A path built at run time is no literal: its parameters stay the open record.
new Router().get('/x' as string, ctx => {
  expectTypeOf(ctx.req.param()).toEqualTypeOf<Record<string, string>>()
  return null
})

// A group path that is a union joins per member: the root route of each is that group's own path.
expectTypeOf<JoinPath<'' | '/admin', '/'>>().toEqualTypeOf<'/' | '/admin'>()
expectTypeOf<JoinGroupPath<'', string>>().toEqualTypeOf<string>()

// A group path built at run time is no literal either: the routes under it keep the open parameter record.
new Router().group('/x' as string, r =>
  r.get('/items', ctx => {
    expectTypeOf(ctx.req.param()).toEqualTypeOf<Record<string, string>>()
    return null
  }),
)

// A response object in the route's response schema: what a caller reads at each status.
const petSchema = $t.Object({ id: $t.Integer(), name: $t.String() })
type Pet = { id: number; name: string }

expectTypeOf<
  ResponsesOf<{
    response: {
      200: { content: { 'application/json': { schema: typeof petSchema } } }
      201: { description: 'x' }
      404: { content: { 'text/plain': {} } }
      422: { content: { 'application/json': { schema: typeof petSchema }; 'text/csv': {} } }
    }
  }>
>().toEqualTypeOf<{ 200: Pet; 201: unknown; 404: unknown; 422: unknown }>()

expectTypeOf<
  ResponsesOf<{
    response: {
      204: { content: { 'application/json': { schema: typeof petSchema } } }
      205: { content: { 'application/json': { schema: typeof petSchema } } }
      304: { content: { 'application/json': { schema: typeof petSchema } } }
    }
  }>
>().toEqualTypeOf<{ 204: undefined; 205: undefined; 304: undefined }>()

const tagSchema = $t.Object({ tag: $t.String() })
type Tag = { tag: string }

expectTypeOf<
  ResponsesOf<{
    response: {
      200: {
        content: {
          'application/json': { schema: typeof petSchema }
          'application/vnd.v1+json': { schema: typeof tagSchema }
        }
      }
    }
  }>
>().toEqualTypeOf<{ 200: Pet | Tag }>()

expectTypeOf<ResponsesOf<{ response: { 204: typeof petSchema } }>>().toEqualTypeOf<{ 204: Pet }>()
expectTypeOf<ResponsesOf<{ response: { 200: RouteResponse } }>>().toEqualTypeOf<{ 200: unknown }>()

expectTypeOf<
  OutputOf<{ response: { 200: { content: { 'application/json': { schema: typeof petSchema } } } } }, string>
>().toEqualTypeOf<Pet>()
expectTypeOf<
  OutputOf<
    {
      response: {
        200: {
          content: {
            'application/json': { schema: typeof petSchema }
            'application/vnd.v1+json': { schema: typeof tagSchema }
          }
        }
      }
    },
    string
  >
>().toEqualTypeOf<Pet | Tag>()
expectTypeOf<OutputOf<{ response: { 200: { content: { 'text/html': {} } } } }, string>>().toEqualTypeOf<string>()
expectTypeOf<
  OutputOf<
    { response: { 200: { content: { 'application/json': { schema: typeof petSchema }; 'text/html': {} } } } },
    string
  >
>().toEqualTypeOf<string>()
expectTypeOf<OutputOf<{ response: { 200: { headers: { etag: {} } } } }, string>>().toEqualTypeOf<string>()

expectTypeOf<OutputOf<{ response: { 200: ReturnType<typeof $t.Unknown> } }, string>>().toEqualTypeOf<unknown>()
expectTypeOf<OutputOf<{ response: { 200: ReturnType<typeof $t.Any> } }, string>>().toEqualTypeOf<any>()
expectTypeOf<OutputOf<{ response: { 200: ReturnType<typeof $t.Never> } }, string>>().toEqualTypeOf<string>()

const pets = new Router('/p')
  .get('/')
  .schema({ response: { 200: { content: { 'application/json': { schema: petSchema } } } } })
  .handler(() => ({ id: 1, name: 'a' }))

expectTypeOf<RoutesOf<typeof pets>['output']>().toEqualTypeOf<Pet>()
