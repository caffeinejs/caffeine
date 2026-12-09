import { describe, expect, it } from 'vitest'

import { createWebApplication } from '../application.js'
import { $p } from '../core/routing/picker.js'
import { Args, Body, Controller, Post, Router, type RouteExtension } from '../index.js'
import { adapter } from '../platform/adapter.testkit.js'

// A third party annotating a route it does not own: the namespace is declared here, exactly as
// `@caffeinejs/openapi` declares its own.
declare module '../core/routing/spec.js' {
  interface RouteDetail {
    testMark?: string
  }
}

describe('route extensions', () => {
  describe('given a route that reads its body raw', () => {
    it('should deliver the body the way its decorator does', async () => {
      const router = new Router('/ext-stream')
      router
        .post('/upload')
        .body('stream')
        .handler(async ctx => {
          const stream = ctx.req.body() as ReadableStream
          const chunks: Uint8Array[] = []
          for await (const chunk of stream) {
            chunks.push(chunk)
          }
          return { isStream: stream instanceof ReadableStream, size: chunks.reduce((n, c) => n + c.byteLength, 0) }
        })

      @Controller('/dec-stream')
      class DecoratedStreamController {
        @Body('stream')
        @Post('/upload')
        @Args([$p.body()])
        async upload(stream: ReadableStream) {
          const chunks: Uint8Array[] = []
          for await (const chunk of stream) {
            chunks.push(chunk)
          }
          return { isStream: stream instanceof ReadableStream, size: chunks.reduce((n, c) => n + c.byteLength, 0) }
        }
      }
      void [DecoratedStreamController]

      const app = createWebApplication({ adapter: adapter() }).mount(router)
      await app.bootstrap()

      const payload = Buffer.from('hello stream world')
      const send = (path: string) =>
        app.request(path, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: payload })

      const expected = { isStream: true, size: payload.byteLength }
      expect(await (await send('/ext-stream/upload')).json()).toEqual(expected)
      expect(await (await send('/dec-stream/upload')).json()).toEqual(expected)

      await app.close()
    })

    it('should read the body as bytes', async () => {
      const router = new Router('/ext-buffer')
      router
        .post('/upload')
        .body('buffer')
        .handler(ctx => {
          const body = ctx.req.body() as Uint8Array
          return {
            isBytes: body instanceof Uint8Array,
            isBuffer: Buffer.isBuffer(body),
            text: new TextDecoder().decode(body),
          }
        })

      const app = createWebApplication({ adapter: adapter() }).mount(router)
      await app.bootstrap()

      const res = await app.request('/ext-buffer/upload', {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: 'raw bytes',
      })

      expect(await res.json()).toEqual({ isBytes: true, isBuffer: false, text: 'raw bytes' })

      await app.close()
    })
  })

  describe('given several extensions in one call', () => {
    it('should apply them in argument order', () => {
      const seen: string[] = []
      const mark =
        (tag: string): RouteExtension =>
        route => {
          seen.push(tag)
          route.detail('testMark', tag)
        }

      const router = new Router('/order')
      router
        .get('/')
        .extend(mark('first'), mark('second'), mark('third'))
        .handler(() => null)

      expect(seen).toEqual(['first', 'second', 'third'])
    })

    it('should apply every group extension, the later winning where two write the same header', async () => {
      const router = new Router('/group-ext').extend(
        group => {
          group.header('x-first', 'yes')
          group.header('x-shared', 'first')
        },
        group => {
          group.header('x-second', 'yes')
          group.header('x-shared', 'second')
        },
      )
      router.get('/').handler(() => ({ ok: true }))

      const app = createWebApplication({ adapter: adapter() }).mount(router)
      await app.bootstrap()

      const res = await app.request('/group-ext')
      expect(res.headers.get('x-first')).toBe('yes')
      expect(res.headers.get('x-second')).toBe('yes')
      expect(res.headers.get('x-shared')).toBe('second')

      await app.close()
    })
  })

  // Detail is what a reader of the routes, such as the OpenAPI generator, finds on each level: never merged down
  // into a group's routes, but inherited by a group nested in it.
  describe('given detail on a group and on a route', () => {
    it('should keep each on its own level, and pass the group detail to a nested group', async () => {
      const router = new Router('/detailed').detail('http', { internal: true })
      router
        .get('/')
        .detail('testMark', 'route')
        .handler(() => null)
      router.group('/nested', nested => {
        nested.get('/').handler(() => null)
      })

      const app = createWebApplication({ adapter: adapter() }).mount(router)
      await app.bootstrap()

      const outer = app.routeGroups.find(group => group.path === '/detailed')!
      const nested = app.routeGroups.find(group => group.path === '/detailed/nested')!
      expect(outer.detail).toEqual({ http: { internal: true } })
      expect(outer.routes[0].detail).toEqual({ testMark: 'route' })
      expect(nested.detail).toEqual({ http: { internal: true } })
      expect(nested.routes[0].detail).toBeUndefined()

      await app.close()
    })
  })
})
