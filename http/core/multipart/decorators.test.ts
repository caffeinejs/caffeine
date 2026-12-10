import { CaffeineIoC } from '@caffeinejs/di'
import { afterEach, describe, expect, it } from 'vitest'

import { createWebApplication } from '../../application.js'
import type { IContext } from '../../context.js'
import { Controller } from '../../decorators/controller.js'
import { Args, Body } from '../../decorators/index.js'
import { Get, Post } from '../../decorators/verbs.js'
import { adapter } from '../../platform/adapter.testkit.js'
import { ErrConfiguration } from '../error/common.js'
import { $p } from '../routing/picker.js'
import { Multipart } from './decorators.js'
import { multipart, multipartBody } from './multipart.js'
import { encode, field, file, type RawPart } from './multipart.testkit.js'

const BOUNDARY = 'XyZ-boundary'

let app: { close(): Promise<void> } | undefined

afterEach(async () => {
  await app?.close().catch(() => undefined)
  app = undefined
})

function upload(parts: readonly RawPart[]): RequestInit {
  return {
    method: 'POST',
    headers: { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
    body: encode(parts, BOUNDARY),
  }
}

async function serve() {
  const built = createWebApplication({ adapter: adapter(), container: new CaffeineIoC() }).use(multipart())
  app = built
  await built.bootstrap()
  return built
}

async function refusedLimit(res: Response): Promise<void> {
  expect(res.status).toBe(413)
  expect(((await res.json()) as { code: string }).code).toBe('ERR_MULTIPART_LIMIT')
}

const names = async (ctx: IContext) => [...(await multipartBody(ctx).formData()).keys()]

const TWO_FILES = [file('a', 'a', 'A'), file('b', 'b', 'B')]
const TWO_FIELDS = [field('a', '1'), field('b', '2')]

// Each controller has a path of its own: `@Controller` registers into a registry every later container snapshots.
describe('@Multipart', () => {
  it("holds a method to its @Multipart settings, its sibling to the plugin's", async () => {
    @Controller('/mp-method')
    class Uploads {
      @Post('/one')
      @Multipart({ maxFiles: 1 })
      @Args([$p.context()])
      one(ctx: IContext) {
        return names(ctx)
      }

      @Post('/any')
      @Args([$p.context()])
      any(ctx: IContext) {
        return names(ctx)
      }
    }
    void Uploads

    const served = await serve()

    await refusedLimit(await served.request('/mp-method/one', upload(TWO_FILES)))
    expect((await served.request('/mp-method/any', upload(TWO_FILES))).status).toBe(200)
  })

  it("sets every method from a controller's @Multipart, a method's own replacing it whole, its GET left alone", async () => {
    @Controller('/mp-class')
    @Multipart({ maxFiles: 1, maxFields: 1 })
    class Uploads {
      @Post('/plain')
      @Args([$p.context()])
      plain(ctx: IContext) {
        return names(ctx)
      }

      @Post('/own')
      @Multipart({ maxFiles: 2 })
      @Args([$p.context()])
      own(ctx: IContext) {
        return names(ctx)
      }

      @Get('/')
      read(): string {
        return 'ok'
      }
    }
    void Uploads

    const served = await serve()

    await refusedLimit(await served.request('/mp-class/plain', upload(TWO_FILES)))
    expect((await served.request('/mp-class/own', upload(TWO_FILES))).status).toBe(200)
    expect((await served.request('/mp-class/own', upload(TWO_FIELDS))).status).toBe(200)
    const res = await served.request('/mp-class')
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('ok')
  })

  // Last in the file: the controller it registers refuses every later start-up.
  it("refuses at start-up a controller's @Multipart over a method that reads its body as a stream", async () => {
    @Controller('/mp-stream')
    @Multipart({ maxFiles: 1 })
    class Streamed {
      @Post('/')
      @Body('stream')
      post(): string {
        return 'stream'
      }
    }
    void Streamed

    const failure = await serve().then(
      () => undefined,
      (err: unknown) => err,
    )

    expect(failure).toBeInstanceOf(ErrConfiguration)
    expect((failure as Error).message.split('\n')[0]).toBe(
      'Cannot serve "POST /mp-stream": multipart() does not cover the route, so its multipart settings never apply',
    )
  })
})
