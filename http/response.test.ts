import { token } from '@caffeinejs/di'
import { afterAll, beforeAll, describe, it, expect } from 'vitest'

import { createWebApplication } from './application.js'
import {
  Catch,
  type IContext,
  Controller,
  ErrHTTPNotFound,
  ErrorHandler,
  Get,
  Responder,
  type ResponderKit,
  Router,
  ActionResult,
} from './index.js'
import { adapter } from './platform/adapter.testkit.js'

// A custom response kind with NO view involvement: it renders itself through the platform-neutral
// Context API alone. Proves the adapter dispatches any ResponseResult subclass, not just ViewResult, and
// that a result can render without touching platform reply specifics.
class TextResult extends Responder {
  constructor(readonly body: string) {
    super()
  }

  respond(ctx: IContext): ActionResult {
    ctx.header('x-render', 'custom').header('content-type', 'text/plain').body(this.body)
  }
}

class ErrCustom extends Error {}

@Catch(ErrCustom)
class CustomErrorHandler implements ErrorHandler<ErrCustom> {
  handle(ctx: IContext, error: ErrCustom): ActionResult {
    ctx.status(422)
    return new TextResult(`caught: ${error.message}`)
  }
}

@Controller('/custom')
class CustomController {
  @Get('/sync')
  sync(): ActionResult {
    return new TextResult('hello sync')
  }

  @Get('/async')
  async async(): Promise<ActionResult> {
    return new TextResult('hello async')
  }

  @Get('/json')
  json(): ActionResult {
    return { ok: true }
  }

  @Get('/boom')
  boom(): ActionResult {
    throw new ErrCustom('kaboom')
  }
}

void [CustomController]

describe('custom ResponseResult dispatch', () => {
  async function buildApp() {
    const app = createWebApplication({ adapter: adapter() }).errorHandling(e => e.globalHandlers(CustomErrorHandler))
    await app.bootstrap()
    return app
  }

  it('dispatches a custom result returned from a sync handler', async () => {
    const app = await buildApp()

    const res = await app.request('/custom/sync')

    expect(res.status).toBe(200)
    expect(res.headers.get('x-render')).toBe('custom')
    expect(res.headers.get('content-type')).toMatch(/^text\/plain/)
    expect(await res.text()).toBe('hello sync')

    await app.close()
  })

  it('dispatches a custom result resolved from an async handler', async () => {
    const app = await buildApp()

    const res = await app.request('/custom/async')

    expect(res.status).toBe(200)
    expect(res.headers.get('x-render')).toBe('custom')
    expect(await res.text()).toBe('hello async')

    await app.close()
  })

  it('leaves a plain object untouched (still JSON) when no protocol symbol is present', async () => {
    const app = await buildApp()

    const res = await app.request('/custom/json')

    expect(res.headers.get('x-render')).toBeNull()
    expect(res.headers.get('content-type')).toMatch(/^application\/json/)
    expect(await res.json()).toEqual({ ok: true })

    await app.close()
  })

  it('dispatches a custom result returned from an error handler', async () => {
    const app = await buildApp()

    const res = await app.request('/custom/boom')

    expect(res.status).toBe(422)
    expect(res.headers.get('x-render')).toBe('custom')
    expect(await res.text()).toBe('caught: kaboom')

    await app.close()
  })
})

describe('number, boolean and null results', () => {
  @Controller('/scalar')
  class ScalarController {
    @Get('/sync/0')
    syncZero(): number {
      return 0
    }

    @Get('/sync/1')
    syncOne(): number {
      return 1
    }

    @Get('/sync/true')
    syncTrue(): boolean {
      return true
    }

    @Get('/sync/false')
    syncFalse(): boolean {
      return false
    }

    @Get('/sync/null')
    syncNull(): null {
      return null
    }

    @Get('/sync/undefined')
    syncUndefined(): undefined {
      return undefined
    }

    @Get('/async/0')
    async asyncZero(): Promise<number> {
      return 0
    }

    @Get('/async/1')
    async asyncOne(): Promise<number> {
      return 1
    }

    @Get('/async/true')
    async asyncTrue(): Promise<boolean> {
      return true
    }

    @Get('/async/false')
    async asyncFalse(): Promise<boolean> {
      return false
    }

    @Get('/async/null')
    async asyncNull(): Promise<null> {
      return null
    }
  }

  void [ScalarController]

  const app = createWebApplication({ adapter: adapter() })

  beforeAll(async () => {
    await app.bootstrap()
  })

  afterAll(async () => {
    await app.close()
  })

  describe.each(['sync', 'async'])('%s handler', handler => {
    // Each path names what its handler returns, written as the JSON text the body must be.
    it.each(['0', '1', 'true', 'false', 'null'])('sends %s as a JSON body', async json => {
      const res = await app.request(`/scalar/${handler}/${json}`)

      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toMatch(/^application\/json/)
      expect(await res.text()).toBe(json)
    })
  })

  it('still sends an empty body for undefined', async () => {
    const res = await app.request('/scalar/sync/undefined')

    expect(res.status).toBe(200)
    expect(await res.text()).toBe('')
  })
})

describe('ResponderKit', () => {
  const kGreeting = token<string>(Symbol('greeting'))

  class GreetingResult extends Responder {
    respond(_ctx: IContext, kit: ResponderKit): ActionResult {
      return kit.container.get(kGreeting)
    }
  }

  @Catch(ErrHTTPNotFound)
  class NotFoundGreeting {
    handle(ctx: IContext): ActionResult {
      ctx.status(404)
      return new GreetingResult()
    }
  }

  it("hands a Responder the application's bindings", async () => {
    const app = createWebApplication({ adapter: adapter() }).mount(
      new Router('/kit').get('/').handler(() => new GreetingResult()),
    )
    app.container.bind(kGreeting, t => t.toValue('hello'))
    await app.bootstrap()

    const res = await app.request('/kit')

    expect(res.status).toBe(200)
    expect(await res.text()).toBe('hello')
    await app.close()
  })

  it('keeps the kit for later requests when a Responder tries to replace its container', async () => {
    class ReplacingResult extends Responder {
      respond(_ctx: IContext, kit: ResponderKit): ActionResult {
        ;(kit as { container: ResponderKit['container'] }).container = {
          get: () => 'replaced',
          getOptional: () => 'replaced',
        } as unknown as ResponderKit['container']
        return 'replacing'
      }
    }
    const app = createWebApplication({ adapter: adapter() }).mount(
      new Router('/kit')
        .get('/')
        .handler(() => new GreetingResult())
        .get('/replace')
        .handler(() => new ReplacingResult()),
    )
    app.container.bind(kGreeting, t => t.toValue('hello'))
    await app.bootstrap()

    const replacing = await app.request('/kit/replace')
    const after = await app.request('/kit')

    expect(replacing.status).toBe(500)
    expect(await after.text()).toBe('hello')
    await app.close()
  })

  it('hands it the bindings on a request no route matched', async () => {
    const app = createWebApplication({ adapter: adapter() }).errorHandling(e => e.globalHandlers(NotFoundGreeting))
    app.container.bind(kGreeting, t => t.toValue('hello'))
    await app.bootstrap()

    const res = await app.request('/no-such-route')

    expect(res.status).toBe(404)
    expect(await res.text()).toBe('hello')
    await app.close()
  })

  describe('closing', () => {
    class HeldResult extends Responder {
      respond(ctx: IContext, kit: ResponderKit): ActionResult {
        ctx.header('content-type', 'text/plain')
        let onClosing: (() => void) | undefined
        return new ReadableStream<string>({
          start(controller) {
            onClosing = () => controller.close()
            controller.enqueue(String(kit.closing.aborted))
            kit.closing.addEventListener('abort', onClosing, { once: true })
          },
          cancel() {
            if (onClosing !== undefined) {
              kit.closing.removeEventListener('abort', onClosing)
            }
          },
        })
      }
    }

    function held() {
      return createWebApplication({ adapter: adapter() })
        .mount(new Router('/held').get('/').handler(() => new HeldResult()))
        .server(() => ({ listen: { host: '127.0.0.1', port: 0 } }))
    }

    it('hands a responder a closing signal that is not aborted while the application serves', async () => {
      const app = held()
      await app.run()

      const res = await fetch(`${app.address!.origin}/held`)
      const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader()
      const first = await reader.read()
      await reader.cancel()
      await app.close()

      expect(first).toEqual({ done: false, value: 'false' })
    })

    it(
      'aborts the closing signal when the application closes, so a held answer ends and close() resolves',
      { timeout: 10_000 },
      async () => {
        const app = held()
        await app.run()

        // A connection the client keeps alive past the answer would hold the close.
        const res = await fetch(`${app.address!.origin}/held`, { headers: { connection: 'close' } })
        const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader()
        await reader.read()
        const pending = reader.read()
        const closed = app.close()

        expect(await pending).toEqual({ done: true, value: undefined })
        await expect(closed).resolves.toBeUndefined()
      },
    )
  })
})
