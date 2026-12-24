import { describe, expect, it } from 'vitest'

import { createWebApplication } from '../application.js'
import { $p } from '../core/routing/picker.js'
import { Args, Body, Controller, Post, Router } from '../index.js'
import { adapter } from '../platform/adapter.testkit.js'

describe('a router route that reads its body raw', () => {
  it('should deliver the body the way its decorator does', async () => {
    const router = new Router('/raw-stream')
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
    expect(await (await send('/raw-stream/upload')).json()).toEqual(expected)
    expect(await (await send('/dec-stream/upload')).json()).toEqual(expected)

    await app.close()
  })

  it('should read the body as bytes', async () => {
    const router = new Router('/raw-buffer')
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

    const res = await app.request('/raw-buffer/upload', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'raw bytes',
    })

    expect(await res.json()).toEqual({ isBytes: true, isBuffer: false, text: 'raw bytes' })

    await app.close()
  })
})
