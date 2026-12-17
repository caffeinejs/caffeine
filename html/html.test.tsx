import { Readable } from 'node:stream'

import {
  $p,
  Args,
  Catch,
  Controller,
  ErrHTTPServiceUnavailable,
  ErrorHandler,
  Get,
  Produces,
  Router,
  type ActionResult,
  type IContext,
  createWebApplication,
} from '@caffeinejs/http'
import { node } from '@caffeinejs/http-node'
import { Second } from '@caffeinejs/std/duration'
import { Suspense, renderToStream } from '@kitajs/html/suspense'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { HTML } from './index.js'

function Document({ title }: { title: string }) {
  return (
    <html>
      <body>
        <h1 safe>{title}</h1>
      </body>
    </html>
  )
}

function Snippet({ title }: { title: string }) {
  return <div safe>{title}</div>
}

async function AsyncDocument({ title }: { title: string }) {
  const resolved = await Promise.resolve(title)
  return (
    <html>
      <body>{resolved}</body>
    </html>
  )
}

const Nothing = () => null

class ErrRenderJSON extends Error {}

async function FailsForHTML(): Promise<string> {
  throw new ErrRenderHTML('missing')
}

async function FailsForJSON(): Promise<string> {
  throw new ErrRenderJSON()
}

function failsAfter(chunk: string | Uint8Array): ReadableStream {
  const chunks = [chunk]

  return new ReadableStream(
    {
      pull(controller) {
        const next = chunks.shift()
        if (next === undefined) {
          controller.error(new ErrRenderJSON())
        } else {
          controller.enqueue(next)
        }
      },
    },
    { highWaterMark: 0 },
  )
}

@Controller('/html')
class HTMLController {
  @Get('/document')
  document() {
    return HTML(<Document title="hello" />)
  }

  @Get('/fragment')
  fragment() {
    return HTML(<Snippet title="hello" />)
  }

  @Get('/async')
  async() {
    return HTML(<AsyncDocument title="hello" />)
  }

  @Get('/unsafe')
  unsafe() {
    return HTML(<div>{'<script>alert(1)</script>'}</div>)
  }

  @Get('/escaped')
  escaped() {
    return HTML(<div safe>{'<script>alert(1)</script>'}</div>)
  }

  @Get('/pre-doctyped')
  preDoctyped() {
    return HTML('<!doctype html><html><body>hello</body></html>')
  }

  @Get('/overridden')
  overridden() {
    return HTML(<Document title="hello" />, { doctype: false })
  }

  @Get('/produces')
  @Produces('application/xhtml+xml')
  produces() {
    return HTML(<Document title="hello" />)
  }

  @Get('/header-set')
  @Args([$p.context()])
  headerSet(ctx: IContext) {
    ctx.header('content-type', 'application/xhtml+xml')
    return HTML(<Document title="hello" />)
  }

  @Get('/commented')
  commented() {
    return HTML('<!-- a --> <!-- b -->\n<html></html>')
  }

  @Get('/commented-doctype')
  commentedDoctype() {
    return HTML('<!-- c --><!doctype html><html></html>')
  }

  @Get('/unclosed-comment')
  unclosedComment() {
    return HTML('<!-- <html>')
  }

  @Get('/nothing')
  nothing() {
    return HTML(<Nothing />)
  }

  @Get('/promised-nothing')
  promisedNothing() {
    return HTML(Promise.resolve(undefined))
  }

  @Get('/node-stream')
  nodeStream() {
    return HTML(Readable.from(['<html>', '</html>']))
  }

  @Get('/promised-stream')
  promisedStream() {
    return HTML(Promise.resolve(new Response('<p>a</p><p>b</p>').body!))
  }

  @Get('/empty-stream')
  emptyStream() {
    return HTML(new Response('').body!)
  }
}

class ErrRenderHTML extends Error {}

@Catch(ErrRenderHTML)
class RenderHTMLHandler implements ErrorHandler<ErrRenderHTML> {
  handle(ctx: IContext, error: ErrRenderHTML): ActionResult {
    ctx.status(404)
    return HTML(<Snippet title={error.message} />)
  }
}

@Catch(ErrRenderJSON)
class RenderJSONHandler implements ErrorHandler<ErrRenderJSON> {
  handle(ctx: IContext): ActionResult {
    ctx.status(404)
    return { found: false }
  }
}

@Controller('/html-error')
class HTMLErrorController {
  @Get('/boom')
  boom(): ActionResult {
    throw new ErrRenderHTML('missing')
  }

  @Get('/async-page')
  asyncPage() {
    return HTML(<FailsForHTML />)
  }

  @Get('/async-json')
  asyncJSON() {
    return HTML(<FailsForJSON />)
  }

  @Get('/web-stream')
  webStream() {
    return HTML(new ReadableStream({ start: controller => controller.error(new ErrRenderJSON()) }))
  }

  @Get('/empty-text')
  emptyText() {
    return HTML(failsAfter(''))
  }

  @Get('/empty-bytes')
  emptyBytes() {
    return HTML(failsAfter(new Uint8Array(0)))
  }

  @Get('/node-stream')
  nodeStream() {
    return HTML(
      new Readable({
        read() {
          this.destroy(new ErrRenderJSON())
        },
      }),
    )
  }
}

void [HTMLController, HTMLErrorController]

function htmlApp() {
  return createWebApplication({ adapter: node() }).errorHandling(e =>
    e.globalHandlers(RenderHTMLHandler, RenderJSONHandler),
  )
}

describe('HTML', () => {
  // Without a Responder setting it, a returned string is answered with text/plain and a browser shows
  // the markup as source. Answering HTML under the right content type is the package's reason to exist.
  it('answers with text/html', async () => {
    const app = htmlApp()
    await app.bootstrap()

    const res = await app.request('/html/document')

    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(await res.text()).toBe('<!doctype html><html><body><h1>hello</h1></body></html>')
  })

  // An async component makes the JSX expression a Promise<string> rather than a string, which is a
  // separate branch of respond() and a separate adapter dispatch path.
  it('awaits an asynchronous component', async () => {
    const app = htmlApp()
    await app.bootstrap()

    const res = await app.request('/html/async')

    expect(res.headers.get('content-type')).toMatch(/^text\/html/)
    expect(await res.text()).toBe('<!doctype html><html><body>hello</body></html>')
  })

  describe('auto doctype', () => {
    // A browser without a doctype falls into quirks mode, so a full document gets one it did not author.
    it('prefixes a document', async () => {
      const app = htmlApp()
      await app.bootstrap()

      expect(await (await app.request('/html/document')).text()).toMatch(/^<!doctype html><html>/)
    })

    // A fragment is spliced into an existing document, where a doctype would be invalid markup.
    it('leaves a fragment alone', async () => {
      const app = htmlApp()
      await app.bootstrap()

      expect(await (await app.request('/html/fragment')).text()).toBe('<div>hello</div>')
    })

    it('does not double an authored doctype', async () => {
      const app = htmlApp()
      await app.bootstrap()

      expect(await (await app.request('/html/pre-doctyped')).text()).toBe(
        '<!doctype html><html><body>hello</body></html>',
      )
    })

    it('prefixes a document that starts with comments', async () => {
      const app = htmlApp()
      await app.bootstrap()

      expect(await (await app.request('/html/commented')).text()).toBe(
        '<!doctype html><!-- a --> <!-- b -->\n<html></html>',
      )
    })

    it('does not double a doctype that follows a comment', async () => {
      const app = htmlApp()
      await app.bootstrap()

      expect(await (await app.request('/html/commented-doctype')).text()).toBe('<!-- c --><!doctype html><html></html>')
    })

    it('leaves markup with an unclosed comment alone', async () => {
      const app = htmlApp()
      await app.bootstrap()

      expect(await (await app.request('/html/unclosed-comment')).text()).toBe('<!-- <html>')
    })
  })

  // Rendering nothing is an ordinary outcome of a component, so it is an empty page and not a failure.
  it.each([
    ['a component that renders null', '/html/nothing'],
    ['a promise of undefined', '/html/promised-nothing'],
  ])('answers an empty page for %s', async (_, path) => {
    const app = htmlApp()
    await app.bootstrap()

    const res = await app.request(path)

    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(await res.text()).toBe('')
  })

  describe('streams', () => {
    // The point of a stream: the browser shows the page's start while its end is still being rendered.
    it('sends a web stream as it is produced', async () => {
      const held = Promise.withResolvers<void>()
      const app = createWebApplication({ adapter: node() }).mount(
        new Router('/live').get('/').handler(() =>
          HTML(
            new ReadableStream({
              async start(controller) {
                controller.enqueue('<p>a</p>')
                await held.promise
                controller.enqueue('<p>b</p>')
                controller.close()
              },
            }),
          ),
        ),
      )
      await app.bootstrap()

      const res = await app.request('/live')
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')

      const reader = res.body!.getReader()
      expect(new TextDecoder().decode((await reader.read()).value)).toBe('<p>a</p>')
      held.resolve()
      expect(new TextDecoder().decode((await reader.read()).value)).toBe('<p>b</p>')
      expect((await reader.read()).done).toBe(true)

      await app.close()
    })

    it.each([
      ['a Node stream, with no doctype added', '/html/node-stream', '<html></html>'],
      ['a promise of a stream', '/html/promised-stream', '<p>a</p><p>b</p>'],
      ['a stream with nothing in it', '/html/empty-stream', ''],
    ])('sends %s', async (_, path, text) => {
      const app = htmlApp()
      await app.bootstrap()

      const res = await app.request(path)

      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
      expect(await res.text()).toBe(text)
    })

    it('streams a Kita Suspense page', async () => {
      const held = Promise.withResolvers<string>()
      const app = createWebApplication({ adapter: node() }).mount(
        new Router('/suspense').get('/').handler(() =>
          HTML(
            renderToStream(rid => (
              <div>
                <Suspense rid={rid} fallback="wait" catch="failed">
                  {held.promise}
                </Suspense>
              </div>
            )),
          ),
        ),
      )
      await app.bootstrap()

      const reader = (await app.request('/suspense')).body!.getReader()
      const shell = new TextDecoder().decode((await reader.read()).value)
      expect(shell).toContain('wait')
      expect(shell).not.toContain('slow')

      held.resolve('slow')
      let rest = ''
      for (let next = await reader.read(); !next.done; next = await reader.read()) {
        rest += new TextDecoder().decode(next.value)
      }
      expect(rest).toContain('slow')

      await app.close()
    })
  })

  // What renders the page, or the upstream behind it, must not be held open for a browser that has gone.
  describe('a client that leaves', () => {
    function idleWeb(reading: () => void, released: () => void): ReadableStream {
      return new ReadableStream(
        {
          pull() {
            reading()
            return new Promise(() => undefined)
          },
          cancel: released,
        },
        { highWaterMark: 0 },
      )
    }

    function idleNode(reading: () => void, released: () => void): Readable {
      return new Readable({
        read: reading,
        destroy(err, done) {
          released()
          done(err)
        },
      })
    }

    it.each([
      ['web', idleWeb],
      ['Node', idleNode],
    ])('releases a %s stream that has sent nothing yet', async (_, idle) => {
      const reading = Promise.withResolvers<void>()
      const released = Promise.withResolvers<void>()
      const app = createWebApplication({ adapter: node() }).mount(
        new Router('/idle').get('/').handler(() => HTML(idle(reading.resolve, released.resolve))),
      )
      await app.bootstrap()

      const client = new AbortController()
      const answer = Promise.resolve(app.request('/idle', { signal: client.signal })).catch(() => undefined)
      await reading.promise
      client.abort()

      await released.promise
      await answer
      await app.close()
    })

    it.each([
      ['web', idleWeb],
      ['Node', idleNode],
    ])('releases a %s stream returned once the client has gone', async (_, idle) => {
      const handling = Promise.withResolvers<void>()
      const held = Promise.withResolvers<void>()
      const released = Promise.withResolvers<void>()
      const app = createWebApplication({ adapter: node() }).mount(
        new Router('/late').get('/').handler(async () => {
          handling.resolve()
          await held.promise
          return HTML(idle(() => undefined, released.resolve))
        }),
      )
      await app.bootstrap()

      const client = new AbortController()
      const answer = Promise.resolve(app.request('/late', { signal: client.signal })).catch(() => undefined)
      await handling.promise
      client.abort()
      held.resolve()

      await released.promise
      await answer
      await app.close()
    })

    it('releases a stream between two chunks', async () => {
      const released = Promise.withResolvers<void>()
      const app = createWebApplication({ adapter: node() }).mount(
        new Router('/started').get('/').handler(() =>
          HTML(
            new ReadableStream({
              start: controller => controller.enqueue('<p>a</p>'),
              cancel: () => released.resolve(),
            }),
          ),
        ),
      )
      await app.bootstrap()

      const reader = (await app.request('/started')).body!.getReader()
      await reader.read()
      const next = reader.read()
      await reader.cancel()

      await released.promise
      await next
      await app.close()
    })
  })

  // An error handler answers for a page that never started, in the type of its own answer and not the page's.
  it.each([
    ['an async component that failed', '/html-error/async-json'],
    ['a web stream that fails before its first chunk', '/html-error/web-stream'],
    ['a Node stream that fails before its first chunk', '/html-error/node-stream'],
    ['a stream that fails after empty text', '/html-error/empty-text'],
    ['a stream that fails after empty bytes', '/html-error/empty-bytes'],
  ])('lets an error handler answer JSON for %s', async (_, path) => {
    const app = htmlApp()
    await app.bootstrap()

    const res = await app.request(path)

    expect(res.status).toBe(404)
    expect(res.headers.get('content-type')).toMatch(/^application\/json/)
    expect(await res.json()).toEqual({ found: false })
  })

  it('renders an error page for an async component that failed', async () => {
    const app = htmlApp()
    await app.bootstrap()

    const res = await app.request('/html-error/async-page')

    expect(res.status).toBe(404)
    expect(res.headers.get('content-type')).toMatch(/^text\/html/)
    expect(await res.text()).toBe('<div>missing</div>')
  })

  // A page that writes its own prologue turns the prefix off.
  it('leaves the doctype out when the call says so', async () => {
    const app = htmlApp()
    await app.bootstrap()

    const res = await app.request('/html/overridden')

    expect(res.headers.get('content-type')).toMatch(/^text\/html; charset=utf-8/)
    expect(await res.text()).toBe('<html><body><h1>hello</h1></body></html>')
  })

  describe('content type', () => {
    // The default must not clobber a Content-Type the route already declared before the handler ran.
    it('does not override a route-declared Content-Type from @Produces', async () => {
      const app = htmlApp()
      await app.bootstrap()

      const res = await app.request('/html/produces')

      expect(res.headers.get('content-type')).toMatch(/^application\/xhtml\+xml/)
    })

    // The handler's own header call is just as much "already set" as a route-level @Produces.
    it('does not override a Content-Type the handler set itself', async () => {
      const app = htmlApp()
      await app.bootstrap()

      const res = await app.request('/html/header-set')

      expect(res.headers.get('content-type')).toMatch(/^application\/xhtml\+xml/)
    })
  })

  describe('escaping', () => {
    // @kitajs/html escapes on request, not by default, and this package does not change that. Encoding it
    // here means a change to that model breaks a test rather than silently shipping an XSS hole.
    // Only `<` and `&` are replaced — enough to stop tag injection, so `>` survives verbatim.
    it('escapes children marked safe', async () => {
      const app = htmlApp()
      await app.bootstrap()

      expect(await (await app.request('/html/escaped')).text()).toBe('<div>&lt;script>alert(1)&lt;/script></div>')
    })

    it('does not escape children that are not marked safe', async () => {
      const app = htmlApp()
      await app.bootstrap()

      expect(await (await app.request('/html/unsafe')).text()).toBe('<div><script>alert(1)</script></div>')
    })
  })

  // Error handlers dispatch Responders through http/error/error_handling.ts, not through the adapter, so
  // an error page is a genuinely separate path from a handler's response.
  it('renders from an error handler', async () => {
    const app = htmlApp()
    await app.bootstrap()

    const res = await app.request('/html-error/boom')

    expect(res.status).toBe(404)
    expect(res.headers.get('content-type')).toMatch(/^text\/html/)
    expect(await res.text()).toBe('<div>missing</div>')
  })

  // The page and the answer to its timeout share one response: what the page does late must not reach the other.
  describe('a page that settles after its route timed out', () => {
    afterEach(() => {
      vi.useRealTimers()
    })

    async function answerTimeout(page: () => ReturnType<typeof HTML>, settle: () => void) {
      const answering = Promise.withResolvers<void>()
      const held = Promise.withResolvers<void>()

      @Catch(ErrHTTPServiceUnavailable)
      class PlainTimeout implements ErrorHandler<ErrHTTPServiceUnavailable> {
        async handle(ctx: IContext): Promise<string> {
          answering.resolve()
          await held.promise
          ctx.status(503)
          return 'too slow'
        }
      }

      const late = new Router('/late').catchBy([PlainTimeout])
      late
        .get('/')
        .timeout(1 * Second)
        .handler(page)
      const app = createWebApplication({ adapter: node() }).mount(late)
      await app.bootstrap()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      const pending = Promise.resolve(app.request('/late'))
      await vi.advanceTimersByTimeAsync(1 * Second)
      await answering.promise
      settle()
      // One turn drains every reaction to the page settling, all of them microtasks of this in-process request.
      await new Promise(resolve => setImmediate(resolve))
      held.resolve()

      return { app, res: await pending }
    }

    it('leaves the type of the answer alone for markup', async () => {
      const page = Promise.withResolvers<string>()

      const { app, res } = await answerTimeout(
        () => HTML(page.promise),
        () => page.resolve('<p>late</p>'),
      )

      expect(res.status).toBe(503)
      expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8')
      expect(await res.text()).toBe('too slow')
      await app.close()
    })

    it('leaves the type of the answer alone for a stream, and releases it', async () => {
      const released = Promise.withResolvers<void>()
      const page = Promise.withResolvers<ReadableStream>()

      const { app, res } = await answerTimeout(
        () => HTML(page.promise),
        () => page.resolve(new ReadableStream({ cancel: () => released.resolve() })),
      )

      expect(res.status).toBe(503)
      expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8')
      expect(await res.text()).toBe('too slow')
      await released.promise
      await app.close()
    })

    // An unhandled rejection ends the process, and with it every other request.
    it('leaves no rejection unhandled when the handler returns a page that fails', async () => {
      const unhandled: unknown[] = []
      const onUnhandled = (reason: unknown) => unhandled.push(reason)
      const held = Promise.withResolvers<void>()
      const returned = Promise.withResolvers<void>()
      const late = new Router('/late')
      late
        .get('/')
        .timeout(1 * Second)
        .handler(async () => {
          await held.promise
          returned.resolve()
          return HTML(Promise.reject(new Error('the page failed')))
        })
      const app = createWebApplication({ adapter: node() }).mount(late)
      await app.bootstrap()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      process.on('unhandledRejection', onUnhandled)

      try {
        const pending = Promise.resolve(app.request('/late'))
        await vi.advanceTimersByTimeAsync(1 * Second)
        expect((await pending).status).toBe(503)
        held.resolve()
        await returned.promise
        // Node reports a rejection nothing handled once the microtasks have drained, before the next turn.
        await new Promise(resolve => setImmediate(resolve))
      } finally {
        process.off('unhandledRejection', onUnhandled)
      }

      expect(unhandled).toEqual([])
      await app.close()
    })

    // The request is over for the handler, not for the handler of its timeout: its page is the answer.
    it('still renders an asynchronous page that answers the timeout', async () => {
      @Catch(ErrHTTPServiceUnavailable)
      class TimeoutPage implements ErrorHandler<ErrHTTPServiceUnavailable> {
        handle(ctx: IContext) {
          ctx.status(503)
          return HTML(Promise.resolve('<p>too slow</p>'))
        }
      }

      const late = new Router('/late').catchBy([TimeoutPage])
      late
        .get('/')
        .timeout(1 * Second)
        .handler(() => HTML(new Promise<string>(() => undefined)))
      const app = createWebApplication({ adapter: node() }).mount(late)
      await app.bootstrap()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })

      const pending = Promise.resolve(app.request('/late'))
      await vi.advanceTimersByTimeAsync(1 * Second)
      const res = await pending

      expect(res.status).toBe(503)
      expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
      expect(await res.text()).toBe('<p>too slow</p>')
      await app.close()
    })
  })
})
