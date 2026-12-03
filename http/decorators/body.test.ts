import { CaffeineIoC } from '@caffeinejs/di'
import { afterEach, describe, expect, it } from 'vitest'

import { createWebApplication } from '../application.js'
import { $p } from '../core/routing/picker.js'
import { Args } from './args.js'
import { Body } from './body.js'
import { Controller } from './controller.js'
import { Post } from './verbs.js'

const JSON_BODY = '{"a":1}'

let app: { close(): Promise<void> } | undefined

afterEach(async () => {
  await app?.close().catch(() => undefined)
  app = undefined
})

async function post(path: string): Promise<Response> {
  const built = createWebApplication({ container: new CaffeineIoC() })
  app = built
  await built.bootstrap()

  return built.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON_BODY,
  })
}

// Each controller has a path of its own: `@Controller` registers into a registry every later container snapshots.
describe('@Body', () => {
  it("hands a 'buffer' method the bytes of a JSON body, unparsed", async () => {
    @Controller('/body-buffer')
    class Buffered {
      @Body('buffer')
      @Post('/')
      @Args([$p.body()])
      post(body: Uint8Array): number[] {
        return Array.from(body)
      }
    }
    void Buffered

    const res = await post('/body-buffer')

    expect(await res.json()).toEqual(Array.from(new TextEncoder().encode(JSON_BODY)))
  })

  it("hands a 'stream' method a JSON body as a stream, unparsed", async () => {
    @Controller('/body-stream')
    class Streamed {
      @Body('stream')
      @Post('/')
      @Args([$p.body()])
      async post(body: ReadableStream<Uint8Array>): Promise<{ stream: boolean; text: string }> {
        return { stream: body instanceof ReadableStream, text: await new Response(body).text() }
      }
    }
    void Streamed

    const res = await post('/body-stream')

    expect(await res.json()).toEqual({ stream: true, text: JSON_BODY })
  })
})
